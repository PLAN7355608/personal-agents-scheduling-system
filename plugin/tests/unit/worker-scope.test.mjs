import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/db.js'
import { checkWorkerOwnership, resolveWorkerScope } from '../../src/worker-scope.js'
import { createWorkItem, getWorkItem, transition } from '../../src/workitems.js'

function fresh() {
  return openDb()
}

function make(db, extra = {}) {
  return createWorkItem(db, {
    channel: 'gui', peer: 'owner', msgId: `m_${Math.random().toString(36).slice(2)}`,
    kind: 'task', ...extra,
  }).item
}

function toRunning(db, item) {
  transition(db, item.id, 'triaged', { reason: 'r' })
  transition(db, item.id, 'queued', { reason: 'r' })
  transition(db, item.id, 'running', { reason: 'dispatch worker', payload: { sessionId: 'session-a' } })
}

function bindSession(db, sessionId, workitemId) {
  db.prepare(
    "INSERT INTO sessions (id, thread_id, workitem_id, role, preset, status, created_at, closed_at) VALUES (?, NULL, ?, 'worker', 'secretary-worker', 'live', ?, NULL)",
  ).run(sessionId, workitemId, Date.now())
}

test('checkWorkerOwnership：绑定任务可结单，越权任务被拒', () => {
  const db = fresh()
  const a = make(db)
  const b = make(db)
  toRunning(db, a)
  toRunning(db, b)
  bindSession(db, 'session-a', a.id)

  const scope = resolveWorkerScope(db, 'session-a')
  assert.equal(scope.workitemId, a.id)
  assert.equal(checkWorkerOwnership(scope, a.id).ok, true)
  assert.equal(checkWorkerOwnership(scope, b.id).ok, false)
  db.close()
})

test('工人 A 调 work_finish(B)：越权被拒，B 状态与 artifacts 不变', () => {
  const db = fresh()
  const a = make(db)
  const b = make(db)
  toRunning(db, a)
  toRunning(db, b)
  bindSession(db, 'session-a', a.id)

  // 模拟：工人 A（session-a）试图结单 B
  const scope = resolveWorkerScope(db, 'session-a')
  const own = checkWorkerOwnership(scope, b.id)
  assert.equal(own.ok, false)

  // 归属校验拦截后，B 仍是 running、没有 result、没有 artifacts
  const bAfter = getWorkItem(db, b.id)
  assert.equal(bAfter.status, 'running')
  assert.equal(bAfter.result, null)
  const artCount = db.prepare('SELECT COUNT(*) AS c FROM artifacts WHERE workitem_id = ?').get(b.id).c
  assert.equal(artCount, 0)
  db.close()
})

test('无会话绑定 / 未识别会话：拒绝结单', () => {
  const db = fresh()
  const a = make(db)
  toRunning(db, a)

  assert.equal(checkWorkerOwnership(resolveWorkerScope(db, ''), a.id).ok, false)
  assert.equal(checkWorkerOwnership(resolveWorkerScope(db, 'session-nope'), a.id).ok, false)
  db.close()
})
