// 出站队列：内核写 outbox，adapter 来拉、发完 ack。
// 这样通道挂掉不丢消息，重试有据；内核不直接碰任何通道协议。
//
// 投递语义（2026-12-06 修）：至少一次（at-least-once）。
//   - 抢单租约：listPending 取走的行带 lease_until，租约内别的消费者拿不到同一行；租约过期可被重取。
//   - 失败退避：ack 失败写 next_attempt_at = now + min(2^attempts × 5s, 5min)，到点前 listPending 不返回它。
//   - 失败终态：attempts ≥ MAX_ATTEMPTS 置 failed，并写一条 notify.failed 事件（payload.source = 'outbox'）。
//   - attempts 在「被取走」时计数（取走 = 一次投递尝试）；崩溃没 ack 的租约过期后重取会再计一次。
import { randomUUID } from 'node:crypto'
import { appendEvent } from './events.js'
import { ACTOR, EVENT_TYPE, OWNER_DEFAULT } from './types.js'

export const MAX_ATTEMPTS = 5
export const DEFAULT_LEASE_MS = 60 * 1000
const BASE_BACKOFF_MS = 5 * 1000
const MAX_BACKOFF_MS = 5 * 60 * 1000
/** events.js 的事件白名单里没有 delivery.failed / outbox.failed；types.js 不在本单改动范围，先用已有的 notify.failed。 */
export const FAILED_EVENT_TYPE = EVENT_TYPE.NOTIFY_FAILED

/** 退避时长：min(2^attempts × 5s, 5min)。attempts 至少按 1 算。 */
export function backoffMs(attempts) {
  const n = Math.max(1, Math.floor(Number(attempts) || 1))
  return Math.min(Math.pow(2, n) * BASE_BACKOFF_MS, MAX_BACKOFF_MS)
}

function newId() {
  return 'obx_' + Date.now().toString(36) + randomUUID().replace(/-/g, '').slice(0, 8)
}

/**
 * 给 outbox 表补租约/退避两列（幂等）。db.js 不在本单改动范围，所以不走 MIGRATIONS；
 * 每次进程内对同一个 db 只检查一次；并发的另一个进程先加了列时，SQLite 报 duplicate column，按已存在处理。
 */
const migrated = new WeakSet()
export function ensureColumns(db) {
  if (migrated.has(db)) return
  const have = new Set(db.prepare('PRAGMA table_info(outbox)').all().map((c) => c.name))
  for (const col of ['lease_until', 'next_attempt_at']) {
    if (have.has(col)) continue
    try {
      db.exec(`ALTER TABLE outbox ADD COLUMN ${col} INTEGER`)
    } catch (err) {
      const still = db.prepare('PRAGMA table_info(outbox)').all().some((c) => c.name === col)
      if (!still) throw err
    }
  }
  migrated.add(db)
}

/** 小事务：状态与事件要么一起落库，要么一起回滚。 */
function tx(db, fn) {
  db.exec('BEGIN')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw err
  }
}

export function enqueue(db, {
  channel, peer, threadId = null, workitemId = null,
  content, files = [], level = 'L2',
} = {}) {
  ensureColumns(db)
  const text = String(content || '').trim()
  if (!channel || !peer) throw new Error('enqueue 需要 channel 与 peer')
  if (!text) throw new Error('enqueue 内容不能为空')
  const id = newId()
  db.prepare(
    `INSERT INTO outbox (id, channel, peer, thread_id, workitem_id, content, files, level, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(id, String(channel), String(peer), threadId, workitemId, text,
    JSON.stringify(Array.isArray(files) ? files : []), String(level), Date.now())
  return hydrate(db.prepare('SELECT * FROM outbox WHERE id = ?').get(id))
}

/** 置 failed 并写事件（同一事务）。 */
function markFailed(db, row, { now, error }) {
  return tx(db, () => {
    db.prepare('UPDATE outbox SET status = ?, last_error = ?, lease_until = NULL WHERE id = ?')
      .run('failed', error === null || error === undefined ? row.last_error : String(error || 'adapter failed'), row.id)
    appendEvent(db, {
      type: FAILED_EVENT_TYPE,
      ownerId: OWNER_DEFAULT,
      workitemId: row.workitem_id,
      channel: row.channel,
      peer: row.peer,
      actor: ACTOR.KERNEL,
      ts: now,
      payload: {
        source: 'outbox',
        outboxId: row.id,
        seq: Number(row.seq),
        attempts: Number(row.attempts),
        error: String(error === null || error === undefined ? (row.last_error || '') : error || 'adapter failed').slice(0, 200),
      },
    })
  })
}

/**
 * 取待发行（带抢单租约）。
 * 返回的行已 leased：leaseMs 内其它消费者拿不到；到期未 ack 可被重取并再计一次 attempts。
 * now 可注入，便于测试退避/租约到期。
 */
export function listPending(db, { channel, afterSeq = 0, limit = 50, leaseMs = DEFAULT_LEASE_MS, now = Date.now(), claim = true } = {}) {
  ensureColumns(db)
  const t = Number(now) || Date.now()
  const leaseMsN = Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS)

  // 先收拾「取走次数用尽、租约已过期、一直没人 ack」的行：置 failed + 写事件，不再发出去。
  // claim=false（只读查询，比如面板/调试 GET /outbox）时不做任何清理写。
  if (claim) {
    const abandoned = db.prepare(
      `SELECT * FROM outbox WHERE status = 'pending' AND attempts >= ? AND (lease_until IS NULL OR lease_until <= ?) LIMIT 200`,
    ).all(MAX_ATTEMPTS, t)
    for (const row of abandoned) markFailed(db, row, { now: t, error: null })
  }

  const where = [
    "status = 'pending'",
    'seq > ?',
    '(lease_until IS NULL OR lease_until <= ?)',
    '(next_attempt_at IS NULL OR next_attempt_at <= ?)',
  ]
  const args = [Number(afterSeq) || 0, t, t]
  if (channel) { where.push('channel = ?'); args.push(String(channel)) }
  args.push(Math.max(1, Math.min(200, Number(limit) || 50)))
  const candidates = db.prepare(
    `SELECT * FROM outbox WHERE ${where.join(' AND ')} ORDER BY seq ASC LIMIT ?`,
  ).all(...args)

  const out = []
  for (const row of candidates) {
    if (!claim) { out.push(hydrate(row)); continue }
    const leaseUntil = t + leaseMsN
    // 条件更新即抢单：lease 条件写进 WHERE，两个消费者（同进程或跨进程）不会同时改中同一行。
    const res = db.prepare(
      `UPDATE outbox SET lease_until = ?, attempts = attempts + 1
       WHERE id = ? AND status = 'pending'
         AND (lease_until IS NULL OR lease_until <= ?)
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
    ).run(leaseUntil, row.id, t, t)
    if (Number(res.changes) !== 1) continue // 被别的消费者抢先了
    out.push(hydrate(db.prepare('SELECT * FROM outbox WHERE id = ?').get(row.id)))
  }
  return out
}

/**
 * adapter 回执。成功 → sent；失败 → 退避后回 pending，attempts ≥ MAX_ATTEMPTS 时 failed + 事件。
 * sent / failed 是终态：重复 ack 或迟到的 ack 不再改动状态。
 */
export function ack(db, id, { ok = true, receipt = null, error = null, now = Date.now() } = {}) {
  ensureColumns(db)
  const row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(String(id))
  if (!row) return { ok: false, reason: 'not found' }
  if (row.status === 'sent' || row.status === 'failed') {
    return { ok: true, status: row.status, attempts: Number(row.attempts), noop: true }
  }
  // 这一行不是经 listPending 取走的（旧版本 adapter、手工写的行）：把这次 ack 记作第 1 次尝试
  const attempts = Math.max(1, Number(row.attempts) || 0)
  const t = Number(now) || Date.now()

  if (ok) {
    db.prepare('UPDATE outbox SET status = ?, attempts = ?, sent_at = ?, last_error = NULL, lease_until = NULL WHERE id = ?')
      .run('sent', attempts, t, String(id))
    return { ok: true, status: 'sent', attempts }
  }

  const lastError = String(error || 'adapter failed')
  if (attempts >= MAX_ATTEMPTS) {
    const fresh = { ...row, attempts }
    markFailed(db, fresh, { now: t, error: lastError })
    return { ok: true, status: 'failed', attempts }
  }
  db.prepare(
    'UPDATE outbox SET status = ?, attempts = ?, sent_at = NULL, last_error = ?, lease_until = NULL, next_attempt_at = ? WHERE id = ?',
  ).run('pending', attempts, lastError, t + backoffMs(attempts), String(id))
  return { ok: true, status: 'pending', attempts }
}

export function stats(db, { channel } = {}) {
  const rows = db.prepare(
    `SELECT channel, status, COUNT(*) AS n FROM outbox ${channel ? 'WHERE channel = ?' : ''} GROUP BY channel, status`,
  ).all(...(channel ? [channel] : []))
  const out = {}
  for (const r of rows) {
    out[r.channel] = out[r.channel] || {}
    out[r.channel][r.status] = Number(r.n)
  }
  return out
}

function numOrNull(v) {
  return v === null || v === undefined ? null : Number(v)
}

function hydrate(row) {
  if (!row) return null
  let files = []
  try { files = JSON.parse(row.files || '[]') } catch { files = [] }
  return {
    seq: Number(row.seq),
    id: row.id,
    channel: row.channel,
    peer: row.peer,
    threadId: row.thread_id,
    workitemId: row.workitem_id,
    content: row.content,
    files,
    level: row.level,
    status: row.status,
    attempts: Number(row.attempts),
    createdAt: Number(row.created_at),
    sentAt: numOrNull(row.sent_at),
    lastError: row.last_error,
    leaseUntil: numOrNull(row.lease_until),
    nextAttemptAt: numOrNull(row.next_attempt_at),
  }
}
