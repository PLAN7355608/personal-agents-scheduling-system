import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/db.js'
import { readEvents } from '../../src/events.js'
import { DEFAULT_LEASE_MS, FAILED_EVENT_TYPE, MAX_ATTEMPTS, ack, backoffMs, enqueue, ensureColumns, listPending } from '../../src/outbox.js'

const T = Date.parse('2026-12-06T08:00:00Z')
const ids = (items) => items.map((i) => i.id)

test('抢单租约：同一行租约内只发给一个消费者', () => {
  const db = openDb()
  const a = enqueue(db, { channel: 'mock', peer: 'tester', content: 'a' })
  const b = enqueue(db, { channel: 'mock', peer: 'tester', content: 'b' })
  // 消费者 A 先拉 1 条：拿到 a
  const gotA = listPending(db, { channel: 'mock', limit: 1, now: T })
  assert.deepEqual(ids(gotA), [a.id])
  assert.equal(gotA[0].attempts, 1)
  assert.equal(gotA[0].leaseUntil, T + DEFAULT_LEASE_MS)
  // 消费者 B 再拉：拿不到 a，只拿到 b
  const gotB = listPending(db, { channel: 'mock', limit: 1, now: T + 1000 })
  assert.deepEqual(ids(gotB), [b.id])
  // 租约内再拉：两条都被占着，空
  assert.deepEqual(listPending(db, { channel: 'mock', now: T + DEFAULT_LEASE_MS - 1 }), [])
  db.close()
})

test('抢单租约：租约到期可被重取，并再计一次 attempts', () => {
  const db = openDb()
  const a = enqueue(db, { channel: 'mock', peer: 'tester', content: 'a' })
  listPending(db, { channel: 'mock', leaseMs: 5000, now: T })
  assert.deepEqual(listPending(db, { channel: 'mock', leaseMs: 5000, now: T + 4999 }), [])
  const again = listPending(db, { channel: 'mock', leaseMs: 5000, now: T + 5000 })
  assert.deepEqual(ids(again), [a.id])
  assert.equal(again[0].attempts, 2)
  assert.equal(again[0].leaseUntil, T + 10000)
  db.close()
})

test('失败退避：next_attempt_at = now + min(2^attempts × 5s, 5min)，到点前不出队', () => {
  const db = openDb()
  const a = enqueue(db, { channel: 'mock', peer: 'tester', content: 'a' })
  assert.equal(backoffMs(1), 10000)
  assert.equal(backoffMs(2), 20000)
  assert.equal(backoffMs(3), 40000)
  assert.equal(backoffMs(4), 80000)
  assert.equal(backoffMs(5), 160000)
  assert.equal(backoffMs(9), 300000) // 封顶 5 分钟

  listPending(db, { channel: 'mock', now: T })
  ack(db, a.id, { ok: false, error: 'boom', now: T + 1000 })
  let row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(a.id)
  assert.equal(row.status, 'pending')
  assert.equal(Number(row.next_attempt_at), T + 1000 + 10000)
  assert.equal(row.lease_until, null)
  assert.deepEqual(listPending(db, { channel: 'mock', now: T + 10999 }), [])
  assert.deepEqual(ids(listPending(db, { channel: 'mock', now: T + 11000 })), [a.id])

  // 第 2 次失败：退避 20s
  ack(db, a.id, { ok: false, error: 'boom', now: T + 12000 })
  row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(a.id)
  assert.equal(Number(row.next_attempt_at), T + 12000 + 20000)
  assert.deepEqual(listPending(db, { channel: 'mock', now: T + 31999 }), [])
  assert.deepEqual(ids(listPending(db, { channel: 'mock', now: T + 32000 })), [a.id])
  db.close()
})

test('失败终态：第 5 次尝试失败 → failed + notify.failed 事件，之后不再出队', () => {
  const db = openDb()
  const a = enqueue(db, { channel: 'mock', peer: 'tester', content: 'a', workitemId: 'wi_x' })
  let now = T
  let last = null
  for (let i = 1; i <= MAX_ATTEMPTS; i += 1) {
    assert.deepEqual(ids(listPending(db, { channel: 'mock', now })), [a.id])
    last = ack(db, a.id, { ok: false, error: 'network ' + i, now: now + 1 })
    now += 6 * 60 * 1000 // 越过退避窗口
  }
  assert.deepEqual(last, { ok: true, status: 'failed', attempts: 5 })
  assert.deepEqual(listPending(db, { channel: 'mock', now }), [])

  const row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(a.id)
  assert.equal(row.status, 'failed')
  assert.equal(row.lease_until, null)
  const ev = readEvents(db, { type: FAILED_EVENT_TYPE })
  assert.equal(ev.length, 1)
  assert.equal(ev[0].type, 'notify.failed')
  assert.equal(ev[0].workitemId, 'wi_x')
  assert.equal(ev[0].channel, 'mock')
  assert.equal(ev[0].actor, 'kernel')
  assert.equal(ev[0].payload.source, 'outbox')
  assert.equal(ev[0].payload.outboxId, a.id)
  assert.equal(ev[0].payload.attempts, 5)
  assert.equal(ev[0].payload.error, 'network 5')
  db.close()
})

test('失败终态：取走后一直没人 ack，次数用尽 → failed + 事件（看门狗兜底）', () => {
  const db = openDb()
  const a = enqueue(db, { channel: 'mock', peer: 'tester', content: 'a' })
  let now = T
  for (let i = 1; i <= MAX_ATTEMPTS; i += 1) {
    assert.deepEqual(ids(listPending(db, { channel: 'mock', leaseMs: 1000, now })), [a.id])
    now += 1000 // 租约到期，消费者始终不 ack
  }
  // 第 6 次拉取：不再发出去，直接判 failed
  assert.deepEqual(listPending(db, { channel: 'mock', leaseMs: 1000, now }), [])
  const row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(a.id)
  assert.equal(row.status, 'failed')
  assert.equal(Number(row.attempts), 5)
  assert.equal(readEvents(db, { type: 'notify.failed' }).length, 1)
  db.close()
})

test('终态不可改：重复 ack / 迟到的 ack 不改 sent、failed', () => {
  const db = openDb()
  const a = enqueue(db, { channel: 'mock', peer: 'tester', content: 'a' })
  const b = enqueue(db, { channel: 'mock', peer: 'tester', content: 'b' })
  listPending(db, { channel: 'mock', now: T })
  assert.deepEqual(ack(db, a.id, { ok: true, now: T }), { ok: true, status: 'sent', attempts: 1 })
  // 已 sent 的行再回失败：不能退回 pending 重发
  assert.deepEqual(ack(db, a.id, { ok: false, error: 'late', now: T + 1 }), { ok: true, status: 'sent', attempts: 1, noop: true })
  let now = T
  for (let i = 1; i <= MAX_ATTEMPTS; i += 1) {
    listPending(db, { channel: 'mock', now })
    ack(db, b.id, { ok: false, error: 'x', now: now + 1 })
    now += 6 * 60 * 1000
  }
  assert.equal(ack(db, b.id, { ok: true, now }).status, 'failed')
  const row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(b.id)
  assert.equal(row.status, 'failed')
  assert.equal(row.sent_at, null)
  assert.equal(readEvents(db, { type: 'notify.failed' }).length, 1, '终态只写一条事件')
  assert.deepEqual(ack(db, 'obx_missing', { ok: true }), { ok: false, reason: 'not found' })
  db.close()
})

test('旧数据兼容：没经过 listPending 直接 ack 失败，也按第 1 次尝试计，之后照常走租约/退避', () => {
  const db = openDb()
  const a = enqueue(db, { channel: 'mock', peer: 'tester', content: 'a' })
  assert.equal(db.prepare('SELECT attempts FROM outbox WHERE id = ?').get(a.id).attempts, 0)
  assert.deepEqual(ack(db, a.id, { ok: false, error: 'legacy', now: T }), { ok: true, status: 'pending', attempts: 1 })
  let last = null
  for (let i = 2; i <= MAX_ATTEMPTS; i += 1) {
    const t = T + i * 600000 // 越过上一轮退避窗口（最长 80s），重新取走（attempts +1）再失败
    assert.deepEqual(ids(listPending(db, { channel: 'mock', now: t })), [a.id])
    last = ack(db, a.id, { ok: false, error: 'legacy', now: t })
  }
  assert.deepEqual(last, { ok: true, status: 'failed', attempts: 5 })
  db.close()
})

test('加列幂等：ensureColumns 重复调用不报错，新库/旧库都有 lease_until、next_attempt_at', () => {
  const db = openDb()
  ensureColumns(db)
  ensureColumns(db)
  const cols = db.prepare('PRAGMA table_info(outbox)').all().map((c) => c.name)
  assert.ok(cols.includes('lease_until'))
  assert.ok(cols.includes('next_attempt_at'))
  // 新入队的行：两列都是 NULL
  const a = enqueue(db, { channel: 'mock', peer: 'tester', content: 'a' })
  assert.equal(a.leaseUntil, null)
  assert.equal(a.nextAttemptAt, null)
  db.close()
})
