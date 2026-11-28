import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { openDb } from '../../src/db.js'
import { adoptSession, ensureLane } from '../../src/lanes.js'
import { describeSessions } from '../../src/session-catalog.js'

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'catalog-'))
  const mk = (id, preset) => {
    const dir = join(home, 'sessions', 'desktop', id)
    mkdirSync(dir, { recursive: true })
    const head = { type: 'session', id, agentPreset: preset, cwd: '/w', createdAt: Date.now() - 3600000 }
    writeFileSync(join(dir, 'session.v1.jsonl.zstd'), zstdCompressSync(Buffer.from(JSON.stringify(head) + '\n')))
  }
  mk('session-worker-1', 'secretary-worker')
  mk('session-chat-1', 'standard')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return fn()
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  }
}

test('会话目录：标注工人预设/是否已登记/当前会话', () => {
  withHome(() => {
    const db = openDb()
    const lane = ensureLane(db, { ownerId: 'owner', key: 'k', label: '后端架构' })
    adoptSession(db, lane.id, 'session-chat-1', { label: '后端架构' })
    const { sessions, unregisteredCount } = describeSessions(db, { limit: 10, current: 'session-worker-1' })
    assert.equal(sessions.length, 2)
    const chat = sessions.find((s) => s.sessionId === 'session-chat-1')
    const worker = sessions.find((s) => s.sessionId === 'session-worker-1')
    assert.equal(chat.isWorkerPreset, false)
    assert.equal(chat.registered.label, '后端架构')
    assert.equal(worker.isWorkerPreset, true)
    assert.equal(worker.registered, null)
    assert.equal(worker.isCurrent, true)
    assert.equal(unregisteredCount, 1)
    db.close()
  })
})

test('会话目录：unregistered / q 过滤生效', () => {
  withHome(() => {
    const db = openDb()
    const lane = ensureLane(db, { ownerId: 'owner', key: 'k', label: 'x' })
    adoptSession(db, lane.id, 'session-chat-1', {})
    assert.equal(describeSessions(db, { limit: 10, unregistered: true }).sessions.length, 1)
    assert.equal(describeSessions(db, { limit: 10, q: 'chat' }).sessions.length, 1)
    assert.equal(describeSessions(db, { limit: 10, q: 'nope-nothing' }).sessions.length, 0)
    db.close()
  })
})
