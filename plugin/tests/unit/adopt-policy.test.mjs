import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/db.js'
import { adoptSession, ensureLane, lanesBySession, releaseLane } from '../../src/lanes.js'
import { ACTIVE_WINDOW_MS, decideAdoptMode } from '../../src/adopt-policy.js'

const T0 = Date.parse('2026-11-28T12:00:00Z')

test('登记策略：工人预设且空闲 → 默认复用', () => {
  const p = decideAdoptMode({ preset: 'secretary-worker', workerPreset: 'secretary-worker', now: T0 })
  assert.equal(p.ok, true)
  assert.equal(p.mode, 'reuse')
})

test('登记策略：默认对话预设 → 自动 seed（不抢原会话）', () => {
  const p = decideAdoptMode({ preset: 'lead', workerPreset: 'secretary-worker', now: T0 })
  assert.equal(p.ok, true)
  assert.equal(p.mode, 'seed')
  assert.equal(p.warning, null)
})

test('登记策略：显式 reuse 非工人预设 → 拒绝并提示 seed', () => {
  const p = decideAdoptMode({ requestedMode: 'reuse', preset: 'lead', workerPreset: 'secretary-worker', now: T0 })
  assert.equal(p.ok, false)
  assert.match(p.reason, /work_finish|seed/)
})

test('登记策略：显式 reuse + force 非工人预设 → 放行但带警告', () => {
  const p = decideAdoptMode({ requestedMode: 'reuse', preset: 'lead', workerPreset: 'secretary-worker', force: true, now: T0 })
  assert.equal(p.ok, true)
  assert.equal(p.mode, 'reuse')
  assert.match(p.warning, /卡 running/)
})

test('登记策略：5 分钟内还有主人输入 → 不许 reuse', () => {
  const p = decideAdoptMode({
    requestedMode: 'reuse',
    preset: 'secretary-worker',
    workerPreset: 'secretary-worker',
    lastUserMessageAt: T0 - 60 * 1000,
    now: T0,
  })
  assert.equal(p.ok, false)
  assert.match(p.reason, /别抢/)
})

test('登记策略：正在聊且默认策略 → seed；force 时放行', () => {
  const recent = T0 - 30 * 1000
  const auto = decideAdoptMode({ preset: 'secretary-worker', workerPreset: 'secretary-worker', lastUserMessageAt: recent, now: T0 })
  assert.equal(auto.mode, 'seed')
  const forced = decideAdoptMode({ requestedMode: 'reuse', preset: 'secretary-worker', workerPreset: 'secretary-worker', lastUserMessageAt: recent, now: T0, force: true })
  assert.equal(forced.ok, true)
  assert.equal(forced.mode, 'reuse')
})

test('登记策略：显式 seed 永远 seed；窗口外的旧消息不算占线', () => {
  assert.equal(decideAdoptMode({ requestedMode: 'seed', preset: 'secretary-worker', now: T0 }).mode, 'seed')
  const p = decideAdoptMode({
    requestedMode: 'reuse',
    preset: 'secretary-worker',
    lastUserMessageAt: T0 - ACTIVE_WINDOW_MS - 1000,
    now: T0,
  })
  assert.equal(p.ok, true)
  assert.equal(p.mode, 'reuse')
})

test('线：按会话反查线 + 注销后绑定被清掉（原会话不受影响）', () => {
  const db = openDb()
  const lane = ensureLane(db, { ownerId: 'owner', key: 'k1', label: '后端架构' })
  adoptSession(db, lane.id, 'session-a', { label: '后端架构' })
  const found = lanesBySession(db, 'session-a')
  assert.equal(found.length, 1)
  assert.equal(found[0].label, '后端架构')
  releaseLane(db, lane.id, { keepSession: false })
  assert.equal(lanesBySession(db, 'session-a').length, 0)
  db.close()
})
