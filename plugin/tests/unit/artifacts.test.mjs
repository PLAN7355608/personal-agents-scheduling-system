import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../src/db.js'
import { readEvents } from '../../src/events.js'
import { createWorkItem, finishWorkItem, transition } from '../../src/workitems.js'

function fresh() { return openDb() }

function makeRunning(db, workspace = null) {
  const { item } = createWorkItem(db, {
    channel: 'gui', peer: 'owner', msgId: `m_${Math.random().toString(36).slice(2)}`,
    kind: 'task', workspace,
  })
  transition(db, item.id, 'triaged', { reason: 'r' })
  transition(db, item.id, 'queued', { reason: 'r' })
  transition(db, item.id, 'running', { reason: 'dispatch' })
  return item
}

test('产物入库：存在的文件记录 size 与 sha256（绝对路径）', () => {
  const db = fresh()
  const dir = mkdtempSync(join(tmpdir(), 'pass-art-'))
  const art = join(dir, 'out.txt')
  writeFileSync(art, 'hello world')
  try {
    const item = makeRunning(db)
    finishWorkItem(db, item.id, { result: 'ok', artifacts: [art] })
    const row = db.prepare('SELECT * FROM artifacts WHERE workitem_id = ?').get(item.id)
    assert.ok(row)
    assert.equal(row.path, art)
    assert.equal(row.size, 11)
    assert.equal(row.sha256, createHash('sha256').update('hello world').digest('hex'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    db.close()
  }
})

test('产物入库：不存在的文件记 NULL 并写缺失事件', () => {
  const db = fresh()
  const item = makeRunning(db)
  const missing = join(tmpdir(), 'no-such-file-' + Math.random().toString(36).slice(2))
  finishWorkItem(db, item.id, { result: 'ok', artifacts: [missing] })
  const row = db.prepare('SELECT * FROM artifacts WHERE workitem_id = ?').get(item.id)
  assert.ok(row)
  assert.equal(row.path, missing)
  assert.equal(row.size, null)
  assert.equal(row.sha256, null)
  const errs = readEvents(db, { workitemId: item.id, type: 'error' })
  assert.equal(errs.length, 1)
  assert.equal(errs[0].payload.missing, true)
  assert.equal(errs[0].payload.path, missing)
  db.close()
})

test('产物入库：相对路径按任务 workspace 解析成绝对路径', () => {
  const db = fresh()
  const dir = mkdtempSync(join(tmpdir(), 'pass-art-'))
  const art = join(dir, 'rel.txt')
  writeFileSync(art, 'abc')
  try {
    const item = makeRunning(db, dir)
    finishWorkItem(db, item.id, { result: 'ok', artifacts: ['rel.txt'] })
    const row = db.prepare('SELECT * FROM artifacts WHERE workitem_id = ?').get(item.id)
    assert.ok(row)
    assert.equal(row.path, art)
    assert.equal(row.sha256, createHash('sha256').update('abc').digest('hex'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    db.close()
  }
})
