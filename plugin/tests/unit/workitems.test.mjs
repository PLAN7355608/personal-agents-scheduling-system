import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../src/db.js'
import { readEvents } from '../../src/events.js'
import {
  acceptWorkItem, cancelWorkItem, createWorkItem, finishWorkItem, getWorkItem, listWorkItems, recoverWorkItem,
  rebuildProjection, summaryCounts, transition,
} from '../../src/workitems.js'

function fresh() {
  return openDb()
}

function make(db, extra = {}) {
  return createWorkItem(db, {
    channel: 'gui', peer: 'owner', msgId: `m_${Math.random().toString(36).slice(2)}`,
    kind: 'task', ...extra,
  })
}

test('createWorkItem：初始状态 intake，并写 item.created 事件', () => {
  const db = fresh()
  const { item, created } = make(db)
  assert.equal(created, true)
  assert.equal(item.status, 'intake')
  assert.equal(item.needsHuman, false)
  const evs = readEvents(db, { workitemId: item.id })
  assert.equal(evs.length, 1)
  assert.equal(evs[0].type, 'item.created')
  assert.equal(summaryCounts(db).intake, 1)
  db.close()
})

test('createWorkItem：同一 msgId 幂等，不产生第二个任务', () => {
  const db = fresh()
  const a = createWorkItem(db, { channel: 'gui', peer: 'owner', msgId: 'same_1' })
  const b = createWorkItem(db, { channel: 'gui', peer: 'owner', msgId: 'same_1' })
  assert.equal(a.created, true)
  assert.equal(b.created, false)
  assert.equal(a.item.id, b.item.id)
  assert.equal(listWorkItems(db).length, 1)
  db.close()
})

test('listWorkItems activeOnly：先过滤终态再 LIMIT，最老 blocked 不被新终态挤掉', () => {
  const db = fresh()
  const blockedIds = []
  // 复刻周报形状：11 条较早的 blocked（都需要人）+ 1 条 running，共 12 条非终态。
  for (let i = 0; i < 11; i++) {
    const { item } = make(db, { intent: '较早的 blocked ' + i })
    transition(db, item.id, 'triaged', { reason: 'r' })
    transition(db, item.id, 'queued', { reason: 'r' })
    transition(db, item.id, 'blocked', { reason: '需要人处理', payload: { needsHuman: true } })
    blockedIds.push(item.id)
  }

  // 让 60 条更新的终态填满旧实现 LIMIT 50 的窗口。
  for (let i = 0; i < 60; i++) {
    const { item } = make(db, { intent: '终态 ' + i })
    transition(db, item.id, 'cancelled', { reason: '测试终态' })
  }
  const { item: running } = make(db, { intent: '仍在运行' })
  transition(db, running.id, 'triaged', { reason: 'r' })
  transition(db, running.id, 'queued', { reason: 'r' })
  transition(db, running.id, 'running', { reason: 'r' })

  const active = listWorkItems(db, { activeOnly: true, limit: 50 })
  assert.equal(active.length, 12)
  for (const id of blockedIds) assert.ok(active.some((w) => w.id === id), '最老 blocked 必须保留：' + id)
  assert.ok(active.some((w) => w.id === running.id), 'running 必须保留')
  assert.ok(active.every((w) => !['done', 'failed', 'cancelled', 'merged'].includes(w.status)))
  assert.equal(summaryCounts(db).blocked, 11)
  assert.equal(active.filter((w) => w.needsHuman).length, summaryCounts(db).blocked)
  db.close()
})

test('合法链路：intake→triaged→queued→running→done（经 finish）', () => {
  const db = fresh()
  const dir = mkdtempSync(join(tmpdir(), 'pass-art-'))
  const art = join(dir, 'b.md')
  writeFileSync(art, 'hello')
  try {
    const { item } = make(db)
    transition(db, item.id, 'triaged', { reason: 'judge: 是任务' })
    transition(db, item.id, 'queued', { reason: 'route: default' })
    transition(db, item.id, 'running', { reason: 'dispatch worker' })
    const done = finishWorkItem(db, item.id, { result: '已把 A 整理成 B', artifacts: [art] })
    assert.equal(done.status, 'done')
    assert.equal(done.result, '已把 A 整理成 B')

    const types = readEvents(db, { workitemId: item.id }).map((e) => e.type)
    assert.deepEqual(types, ['item.created', 'item.state', 'item.state', 'item.state', 'item.state', 'item.finished', 'item.metrics'])
    assert.equal(summaryCounts(db).done, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    db.close()
  }
})

test('非法转移：intake 直接到 running 被拒绝', () => {
  const db = fresh()
  const { item } = make(db)
  assert.throws(() => transition(db, item.id, 'running', { reason: '跳步' }), /非法状态转移/)
  db.close()
})

test('done 不能绕过 finish()', () => {
  const db = fresh()
  const { item } = make(db)
  transition(db, item.id, 'triaged', { reason: 'ok' })
  transition(db, item.id, 'queued', { reason: 'ok' })
  transition(db, item.id, 'running', { reason: 'ok' })
  assert.throws(() => transition(db, item.id, 'done', { reason: '直接宣布完成' }), /只能由 finish/)
  db.close()
})

test('转移必须带 reason', () => {
  const db = fresh()
  const { item } = make(db)
  assert.throws(() => transition(db, item.id, 'triaged', {}), /必须带 reason/)
  db.close()
})

test('running 可取消；取消后是终态', () => {
  const db = fresh()
  const { item } = make(db)
  transition(db, item.id, 'triaged', { reason: 'r' })
  transition(db, item.id, 'queued', { reason: 'r' })
  transition(db, item.id, 'running', { reason: 'r' })
  const cancelled = cancelWorkItem(db, item.id, { reason: '主人叫停' })
  assert.equal(cancelled.status, 'cancelled')
  assert.throws(() => transition(db, item.id, 'queued', { reason: '想复活' }), /非法状态转移/)
  db.close()
})

test('waiting_human：needs_human 置位，回来可回 queued', () => {
  const db = fresh()
  const { item } = make(db)
  transition(db, item.id, 'triaged', { reason: 'r' })
  const waiting = transition(db, item.id, 'waiting_human', { reason: '要问主人', payload: { needsHuman: true } })
  assert.equal(waiting.needsHuman, true)
  const back = transition(db, item.id, 'queued', { reason: '主人答了', payload: { needsHuman: false } })
  assert.equal(back.needsHuman, false)
  db.close()
})

test('rebuildProjection：从事件重建与在线投影完全一致', () => {
  const db = fresh()
  const a = make(db).item
  const b = make(db).item
  transition(db, a.id, 'triaged', { reason: 'r' })
  transition(db, a.id, 'queued', { reason: 'r' })
  transition(db, b.id, 'triaged', { reason: 'r' })
  transition(db, b.id, 'waiting_human', { reason: '问主人', payload: { needsHuman: true } })

  const before = JSON.parse(JSON.stringify(db.prepare('SELECT * FROM workitems ORDER BY id').all()))
  const report = rebuildProjection(db)
  const after = JSON.parse(JSON.stringify(db.prepare('SELECT * FROM workitems ORDER BY id').all()))

  assert.equal(report.created, 2)
  assert.deepEqual(after, before)
  db.close()
})

test('getWorkItem：不存在返回 null', () => {
  const db = fresh()
  assert.equal(getWorkItem(db, 'wi_nope'), null)
  db.close()
})

test('重建投影：metrics 不丢（item.metrics 事件）', () => {
  const db = fresh()
  const { item } = make(db)
  transition(db, item.id, 'triaged', { reason: 'r' })
  transition(db, item.id, 'queued', { reason: 'r' })
  transition(db, item.id, 'running', { reason: 'r', payload: { sessionId: 'session-x' } })
  finishWorkItem(db, item.id, { result: 'ok' })
  const before = getWorkItem(db, item.id)
  assert.ok(before.metrics, '完成后应有 metrics')
  assert.equal(before.sessionId, 'session-x')
  rebuildProjection(db)
  const after = getWorkItem(db, item.id)
  assert.deepEqual(after.metrics, before.metrics)
  assert.equal(after.sessionId, 'session-x')
  db.close()
})
test('人工认领：blocked/failed 可置 done，且写 item.recovered；普通 accept 仍非法', () => {
  const db = fresh()
  const { item } = make(db)
  transition(db, item.id, 'triaged', { reason: 'r' })
  transition(db, item.id, 'queued', { reason: 'r' })
  transition(db, item.id, 'running', { reason: 'r', payload: { sessionId: 'session-x' } })
  transition(db, item.id, 'blocked', { reason: '看门狗误判' })
  // 普通验收路径不许从 blocked 直接 done
  assert.throws(() => acceptWorkItem(db, item.id, { note: 'x' }), /非法状态转移/)
  const done = recoverWorkItem(db, item.id, { note: '验收器解析故障兜底' })
  assert.equal(done.status, 'done')
  const ev = readEvents(db).filter((e) => e.type === 'item.recovered')
  assert.equal(ev.length, 1)
  assert.match(JSON.stringify(ev[0].payload), /blocked/)
  // 已完成的任务不能再认领
  assert.throws(() => recoverWorkItem(db, item.id, {}), /只有 blocked \/ failed/)
  db.close()
})
