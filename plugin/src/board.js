// 共享黑板：同一条线上的工人把结论/待办/决定贴上来，后来的工人（以及主人）能读到。
// 只做「贴条 + 读条」，不做消息推送——黑板是共享状态，不是聊天。
//
// 内容治理（2026-12-01）：
//   - 每条有 status（active / superseded / archived / done）和 expires_at；
//   - 读默认只看 active 且没过期的（active_only）；
//   - 同一个 key 再贴一次会自动替代旧条（旧条 superseded），避免新旧结论打架；
//   - 每条线 active 上限 20、全局 pinned 上限 10，超了自动归档最老的 note。
import { newId } from './events.js'

export const BOARD_KINDS = ['note', 'fact', 'todo', 'decision', 'blocked']

export const BOARD_STATUS = ['active', 'superseded', 'archived', 'done']

/** 各类贴子的默认保鲜期（天）；decision 不过期。 */
export const DEFAULT_TTL_DAYS = {
  note: 7,
  todo: 7,
  blocked: 3,
  fact: 30,
  decision: null,
}

export const MAX_ACTIVE_PER_LANE = 20
export const MAX_PINNED = 10

export function normalizeKind(kind) {
  const k = String(kind || '').trim().toLowerCase()
  return BOARD_KINDS.includes(k) ? k : 'note'
}

function ttlFor(kind, ttlDays) {
  if (ttlDays != null) {
    const n = Number(ttlDays)
    return n > 0 ? n * 86400000 : null
  }
  const d = DEFAULT_TTL_DAYS[normalizeKind(kind)]
  return d == null ? null : d * 86400000
}

/**
 * 贴一条。
 * key：同线同 key 的新贴会替代旧贴（旧贴 status=superseded，默认读不到）。
 * supersedes：直接指定要替代的旧贴 id。
 */
export function postBoard(db, {
  ownerId = 'owner',
  laneId = null,
  workitemId = null,
  kind = 'note',
  text,
  pinned = false,
  key = null,
  supersedes = null,
  ttlDays = null,
  expiresAt = null,
  now = Date.now(),
} = {}) {
  const body = String(text || '').trim()
  if (!body) return { ok: false, reason: 'text 不能为空' }
  if (body.length > 4000) return { ok: false, reason: '一条最多 4000 字，太长的内容请放文件再贴路径' }
  const k = normalizeKind(kind)
  const subject = String(key || '').trim() || null
  const exp = expiresAt != null ? Number(expiresAt) : (ttlFor(k, ttlDays) ? now + ttlFor(k, ttlDays) : null)
  const id = newId('bp_')

  const superseded = []
  // 1) 显式指定要替代的旧贴
  const explicit = String(supersedes || '').trim()
  if (explicit) {
    const old = db.prepare("SELECT id FROM board_posts WHERE id = ? AND owner_id = ? AND status = 'active'").get(explicit, ownerId)
    if (old) {
      db.prepare("UPDATE board_posts SET status = 'superseded', updated_at = ? WHERE id = ?").run(now, explicit)
      superseded.push(explicit)
    }
  }
  // 2) 同线同 key 的旧贴自动替代（没有显式 supersedes 时）
  if (subject && !explicit) {
    const olds = db.prepare(
      "SELECT id FROM board_posts WHERE owner_id = ? AND key = ? AND status = 'active' AND (lane_id IS ? OR lane_id = ?)",
    ).all(ownerId, subject, laneId, laneId)
    for (const o of olds) {
      db.prepare("UPDATE board_posts SET status = 'superseded', updated_at = ? WHERE id = ?").run(now, o.id)
      superseded.push(o.id)
    }
  }

  db.prepare(
    `INSERT INTO board_posts (id, owner_id, lane_id, workitem_id, kind, text, pinned, status, key, supersedes, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
  ).run(id, ownerId, laneId, workitemId, k, body, pinned ? 1 : 0, subject, superseded[0] || null, exp, now, now)

  const trimmed = enforceCapacity(db, { ownerId, laneId, now })
  return { ok: true, post: toPost(db.prepare('SELECT * FROM board_posts WHERE id = ?').get(id)), superseded, trimmed }
}

/** 容量上限：每条线 active ≤ 20、全局 pinned ≤ 10；超了按「最老的 note → 其他最老」归档。 */
export function enforceCapacity(db, { ownerId = 'owner', laneId = null, now = Date.now() } = {}) {
  const archivedIds = []
  const archive = (row) => {
    db.prepare("UPDATE board_posts SET status = 'archived', updated_at = ? WHERE id = ?").run(now, row.id)
    archivedIds.push(row.id)
  }
  if (laneId) {
    const actives = db.prepare(
      "SELECT id, kind, pinned FROM board_posts WHERE owner_id = ? AND lane_id = ? AND status = 'active' ORDER BY pinned ASC, created_at ASC",
    ).all(ownerId, laneId)
    for (const row of actives.slice(0, Math.max(0, actives.length - MAX_ACTIVE_PER_LANE))) archive(row)
  }
  const pins = db.prepare("SELECT id, kind FROM board_posts WHERE owner_id = ? AND pinned = 1 AND status = 'active' ORDER BY created_at ASC").all(ownerId)
  for (const row of pins.slice(0, Math.max(0, pins.length - MAX_PINNED))) archive(row)
  return archivedIds
}

function toPost(row) {
  if (!row) return null
  return {
    id: row.id,
    laneId: row.lane_id,
    workitemId: row.workitem_id,
    kind: row.kind,
    text: row.text,
    pinned: !!row.pinned,
    status: row.status || 'active',
    key: row.key || null,
    supersedes: row.supersedes || null,
    expiresAt: row.expires_at == null ? null : Number(row.expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

/** 一条贴子现在算不算「还有效」：active 且没过期（todo 完成另有 status=done）。 */
export function isActive(post, now = Date.now()) {
  if (!post) return false
  if ((post.status || 'active') !== 'active') return false
  return post.expiresAt == null || Number(post.expiresAt) > now
}

/**
 * 读黑板：给了 laneId 只读这条线（pinned 的全局条也带上），不给就读最近的全量。
 * activeOnly（默认 true）只看生效中的；includeArchived 时才带 superseded/archived。
 */
export function listBoard(db, {
  ownerId = 'owner',
  laneId = null,
  kinds = null,
  limit = 50,
  since = null,
  query = null,
  activeOnly = true,
  now = Date.now(),
} = {}) {
  const lim = Math.max(1, Math.min(200, Number(limit) || 50))
  const where = ['owner_id = ?']
  const args = [ownerId]
  if (laneId) {
    where.push('(lane_id = ? OR pinned = 1 OR lane_id IS NULL)')
    args.push(laneId)
  }
  if (kinds && kinds.length) {
    where.push('kind IN (' + kinds.map(() => '?').join(',') + ')')
    args.push(...kinds)
  }
  if (since) {
    where.push('created_at > ?')
    args.push(Number(since))
  }
  if (activeOnly) {
    where.push("status = 'active' AND (expires_at IS NULL OR expires_at > ?)")
    args.push(now)
  }
  const q = String(query || '').trim()
  if (q) {
    where.push('(text LIKE ? OR kind LIKE ? OR COALESCE(key, \'\') LIKE ?)')
    const like = '%' + q + '%'
    args.push(like, like, like)
  }
  const rows = db.prepare(
    `SELECT * FROM board_posts WHERE ${where.join(' AND ')} ORDER BY pinned DESC, created_at DESC LIMIT ?`,
  ).all(...args, lim)
  return rows.map(toPost)
}

/** 过期/取代的清理：把超过 expires_at 的 active 贴子标 archived（不物理删）。 */
/**
 * 历史贴子补齐 expires_at：治理上线前的贴子没有这个字段，按 kind 的默认保鲜期
 * 从 created_at 起算补上，否则它们永远不会过期。
 */
export function backfillBoardExpiry(db, { ownerId = 'owner' } = {}) {
  let fixed = 0
  for (const row of db.prepare("SELECT id, kind, created_at FROM board_posts WHERE owner_id = ? AND status = 'active' AND expires_at IS NULL").all(ownerId)) {
    const days = DEFAULT_TTL_DAYS[normalizeKind(row.kind)]
    if (days == null) continue
    db.prepare('UPDATE board_posts SET expires_at = ? WHERE id = ?').run(Number(row.created_at) + days * 86400000, row.id)
    fixed += 1
  }
  return fixed
}

export function expireBoard(db, { ownerId = 'owner', now = Date.now() } = {}) {
  const r = db.prepare(
    "UPDATE board_posts SET status = 'archived', updated_at = ? WHERE owner_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?",
  ).run(now, ownerId, now)
  return Number(r.changes || 0)
}

export function removeBoard(db, id, { ownerId = 'owner' } = {}) {
  const r = db.prepare('DELETE FROM board_posts WHERE id = ? AND owner_id = ?').run(String(id), ownerId)
  return { ok: Number(r.changes || 0) > 0 }
}
