import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { lastUserMessageAt, scanSessionHeaders } from '../../src/session-store.js'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function frame(obj) {
  // 真实的会话日志是「多个完整 zstd 帧」直接拼接，帧自带魔数
  return zstdCompressSync(Buffer.from(JSON.stringify(obj) + '\n', 'utf8'))
}

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'dshhome-'))
  const dir = join(home, 'sessions', 'desktop', 'session-abc')
  mkdirSync(dir, { recursive: true })
  const head = { type: 'session', id: 'session-abc', agentPreset: 'lead', cwd: '/work/x', createdAt: 1795000000000, version: 1 }
  const user = { type: 'user/message', ts: 1795000100000, content: [] }
  const tail = { type: 'assistant/message', ts: 1795000200000 }
  const file = join(dir, 'session.v1.jsonl.zstd')
  writeFileSync(file, Buffer.concat([frame(head), frame(user), frame(tail)]))
  const old = new Date(1795000300000)
  utimesSync(file, old, old)
  return { home, file }
}

test('会话嗅探：读出头信息与最后活跃时间，按活跃倒序', () => {
  const { home } = makeHome()
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const rows = scanSessionHeaders({ limit: 10 })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].sessionId, 'session-abc')
    assert.equal(rows[0].agentPreset, 'lead')
    assert.equal(rows[0].cwd, '/work/x')
    assert.equal(rows[0].createdAt, 1795000000000)
    assert.equal(rows[0].lastActiveAt, 1795000300000)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  }
})

test('会话嗅探：limit 生效，且空目录返回空数组', () => {
  const { home } = makeHome()
  const dir2 = join(home, 'sessions', 'desktop', 'session-def')
  mkdirSync(dir2, { recursive: true })
  writeFileSync(join(dir2, 'session.v1.jsonl.zstd'), frame({ type: 'session', id: 'session-def', agentPreset: 'secretary-worker', createdAt: 1 }))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    assert.equal(scanSessionHeaders({ limit: 1 }).length, 1)
    assert.ok(scanSessionHeaders({ limit: 10 }).length >= 2)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  }
  const empty = mkdtempSync(join(tmpdir(), 'dshhome-empty-'))
  const prev2 = process.env.DSH_HOME
  process.env.DSH_HOME = empty
  try {
    assert.deepEqual(scanSessionHeaders({ limit: 5 }), [])
  } finally {
    if (prev2 === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev2
    rmSync(empty, { recursive: true, force: true })
  }
})

test('最近一次主人输入：能读出来；不存在的会话返回 null', () => {
  const { home } = makeHome()
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    assert.equal(lastUserMessageAt('session-abc'), 1795000100000)
    assert.equal(lastUserMessageAt('session-nope'), null)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  }
})

