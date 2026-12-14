import test from 'node:test'
import assert from 'node:assert/strict'
import { appendEvent } from '../../src/events.js'
import { openDb } from '../../src/db.js'
import { inFlightToolSince, isSlowModel, median, probeProgress, progressThresholdMs } from '../../src/progress.js'

const MIN = 60 * 1000

test('进度阈值：没样本用上限，有样本按 3 倍步间隔并夹在 3~15 分钟', () => {
  assert.equal(progressThresholdMs({ p50StepGapMs: null }), 15 * MIN)
  assert.equal(progressThresholdMs({ p50StepGapMs: 500 }), 3 * MIN) // 太快 → 下限
  assert.equal(progressThresholdMs({ p50StepGapMs: 2 * MIN }), 6 * MIN)
  assert.equal(progressThresholdMs({ p50StepGapMs: 30 * MIN }), 15 * MIN) // 太慢 → 上限
})

test('进度阈值：慢模型给更宽阈值（qwen 等 ×2）', () => {
  assert.equal(isSlowModel('qwen/qwen3.8-max'), true)
  assert.equal(isSlowModel('deepseek-official/deepseek-v4'), false)
  assert.equal(progressThresholdMs({ p50StepGapMs: null, model: 'qwen/qwen3.8-max' }), 30 * MIN)
  assert.equal(progressThresholdMs({ p50StepGapMs: 2 * MIN, model: 'qwen/qwen3.8-max' }), 12 * MIN)
  assert.equal(progressThresholdMs({ p50StepGapMs: null, model: 'deepseek/deepseek-v4' }), 15 * MIN)
})

test('进度判定：有在飞工具调用就不算死', () => {
  const now = 1_800_000_000_000
  const r = probeProgress({ lastProgressAt: now - 8 * MIN, dispatchedAt: now - 20 * MIN, now, thresholdMs: 5 * MIN, inFlight: true })
  assert.equal(r.stale, false)
  assert.equal(r.kind, 'in-flight')
})

test('inFlightToolSince：最近是 start 且无 result → 在飞', () => {
  const db = openDb(':memory:')
  const t0 = 1_700_000_000_000
  appendEvent(db, { type: 'worker.tool.start', ownerId: 'owner', workitemId: 'wi_p', actor: 'worker', payload: { tool: 'bash' }, ts: t0 })
  appendEvent(db, { type: 'worker.tool', ownerId: 'owner', workitemId: 'wi_p', actor: 'worker', payload: { tool: 'bash', ok: true }, ts: t0 + 1000 })
  assert.equal(inFlightToolSince(db, 'wi_p', 0), false)

  appendEvent(db, { type: 'worker.tool.start', ownerId: 'owner', workitemId: 'wi_p', actor: 'worker', payload: { tool: 'bash' }, ts: t0 + 2000 })
  assert.equal(inFlightToolSince(db, 'wi_p', 0), true)
  db.close()
})

test('进度判定：有进展不判死；超过阈值才判死', () => {
  const now = 1_800_000_000_000
  const alive = probeProgress({ lastProgressAt: now - 2 * MIN, dispatchedAt: now - 10 * MIN, now, thresholdMs: 5 * MIN })
  assert.equal(alive.stale, false)
  const dead = probeProgress({ lastProgressAt: now - 8 * MIN, dispatchedAt: now - 20 * MIN, now, thresholdMs: 5 * MIN })
  assert.equal(dead.stale, true)
  assert.equal(dead.kind, 'stale')
  assert.match(dead.reason, /无进展/)
})

test('进度判定：绝对上限到了必收，不管有没有进展', () => {
  const now = 1_800_000_000_000
  const r = probeProgress({ lastProgressAt: now - 1000, dispatchedAt: now - 3 * 3600 * 1000, now, thresholdMs: 5 * MIN, absoluteCapMs: 2 * 3600 * 1000 })
  assert.equal(r.stale, true)
  assert.equal(r.kind, 'absolute')
})

test('进度判定：派单时间也算进度起点，不会刚派就被判死', () => {
  const now = 1_800_000_000_000
  const r = probeProgress({ lastProgressAt: 0, dispatchedAt: now - 1000, now, thresholdMs: 5 * MIN })
  assert.equal(r.stale, false)
})

test('中位数：偶数是中间两个的平均，坏值被过滤', () => {
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([1, 2, 3, 4]), 3)
  assert.equal(median([]), null)
  assert.equal(median([-5, NaN, 10, 20]), 15)
})
