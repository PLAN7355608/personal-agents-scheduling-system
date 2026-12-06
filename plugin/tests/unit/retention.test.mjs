import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/db.js'
import { appendEvent, readEvents } from '../../src/events.js'
import { createWorkItem, finishWorkItem, transition } from '../../src/workitems.js'
import { applyRollup, findRollupCandidates, ledgerStats, purgeOpsNoise, runRetention } from '../../src/retention.js'

const T0 = Date.parse('2026-12-01T10:00:00Z')

function doneItem(db, { ageDays = 30, tools = 3 } = {}) {
  const old = T0 - ageDays * 86400000
  const { item } = createWorkItem(db, { channel: 'gui', peer: 'owner', msgId: 'm_' + Math.random().toString(36).slice(2), kind: 'task', intent: '测试任务' })
  transition(db, item.id, 'triaged', { reason: 't', ts: old })
  transition(db, item.id, 'queued', { reason: 't', ts: old + 1000 })
  transition(db, item.id, 'running', { reason: 't', ts: old + 2000 })
  for (let i = 0; i < tools; i += 1) {
    appendEvent(db, { type: 'worker.tool', ownerId: 'owner', workitemId: item.id, sessionId: 's', actor: 'worker', ts: old + 3000 + i, payload: { tool: i % 2 ? 'pwsh' : 'read', ok: true } })
  }
  finishWorkItem(db, item.id, { result: 'ok' })
  db.prepare('UPDATE workitems SET updated_at = ? WHERE id = ?').run(old + 10000, item.id)
  return item.id
}

test('保留：终态任务满 7 天后可聚合，新任务不聚合', () => {
  const db = openDb()
  const oldId = doneItem(db, { ageDays: 30 })
  const newId = doneItem(db, { ageDays: 1 })
  const cands = findRollupCandidates(db, { olderThanMs: 7 * 86400000, now: T0 })
  const ids = cands.map((c) => c.id)
  assert.equal(ids.includes(oldId), true)
  assert.equal(ids.includes(newId), false)
  db.close()
})

test('保留：聚合后明细消失、rollup 事件留下、状态事件保留', () => {
  const db = openDb()
  const id = doneItem(db, { ageDays: 30, tools: 4 })
  const before = readEvents(db, { workitemId: id }).length
  const r = applyRollup(db, { candidates: findRollupCandidates(db, { olderThanMs: 7 * 86400000, now: T0 }), now: T0 })
  assert.equal(r.rolled, 1)
  // 4 条工具明细被聚合掉；item.metrics 要留着（rebuildProjection 靠它重建指标）
  assert.equal(r.deleted, 4)
  const after = readEvents(db, { workitemId: id })
  assert.equal(after.some((e) => e.type === 'worker.tool'), false)
  assert.equal(after.some((e) => e.type === 'item.metrics'), true)
  assert.equal(after.some((e) => e.type === 'item.trace.rollup'), true)
  assert.equal(after.some((e) => e.type === 'item.state'), true)
  assert.ok(after.length < before)
  const rollup = after.find((e) => e.type === 'item.trace.rollup')
  const payload = typeof rollup.payload === 'string' ? JSON.parse(rollup.payload) : rollup.payload
  assert.equal(payload.toolCalls, 4)
  assert.equal(payload.topTools[0].n >= 2, true)
  db.close()
})

test('保留：dryRun 不动数据；重复跑幂等', () => {
  const db = openDb()
  const id = doneItem(db, { ageDays: 30 })
  const dry = runRetention(db, { detailDays: 7, now: T0, dryRun: true })
  assert.ok(dry.deletedDetailEvents > 0)
  assert.equal(readEvents(db, { workitemId: id }).some((e) => e.type === 'worker.tool'), true)
  runRetention(db, { detailDays: 7, now: T0 })
  const again = runRetention(db, { detailDays: 7, now: T0 })
  assert.equal(again.deletedDetailEvents, 0)
  db.close()
})

test('保留：运维噪音按天数清，账本统计能读出来', () => {
  const db = openDb()
  appendEvent(db, { type: 'kernel.started', ownerId: 'owner', actor: 'kernel', ts: T0 - 40 * 86400000, payload: {} })
  appendEvent(db, { type: 'kernel.started', ownerId: 'owner', actor: 'kernel', ts: T0 - 1000, payload: {} })
  const r = purgeOpsNoise(db, { olderThanMs: 30 * 86400000, now: T0 })
  assert.equal(r.deleted, 1)
  const stats = ledgerStats(db, { now: T0 })
  assert.ok(stats.events >= 1)
  assert.ok(stats.oldestAgeDays >= 0)
  db.close()
})



