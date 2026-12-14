import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/db.js'
import { extractUsage, estimateCost, recordUsage, costTotals, costFor } from '../../src/cost.js'

test('extractUsage 汇总 assistant 消息里的 token 用量', () => {
  const events = [
    { type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 5 } } },
    { type: 'assistant/message', data: { usage: { inputTokens: 50, outputTokens: 10 } } },
    { type: 'tool/result', data: {} },
  ]
  const u = extractUsage(events)
  assert.equal(u.input, 150)
  assert.equal(u.output, 30)
  assert.equal(u.cacheRead, 80)
  assert.equal(u.total, 180)
})

test('estimateCost 按百万 token 单价折算', () => {
  const cost = estimateCost({ input: 1_000_000, output: 500_000, cacheRead: 0 }, { inputPerM: 2, outputPerM: 8 })
  assert.equal(cost, 6)
  assert.equal(estimateCost({ input: 100 }, null), 0)
})

test('recordUsage 写入并按任务查花费', () => {
  const db = openDb(':memory:')
  recordUsage(db, { workitemId: 'wi_cost1', usage: { input: 1000, output: 200 }, costCny: 0.01 })
  recordUsage(db, { workitemId: 'wi_cost2', usage: { input: 500, output: 100 }, costCny: 0.005 })
  const t = costTotals(db, { since: 0 })
  assert.equal(t.input, 1500)
  assert.equal(t.output, 300)
  assert.ok(t.costCny > 0.014)
  const c = costFor(db, 'wi_cost1')
  assert.equal(c.tokens, 1200)
})

test('costTotals 汇总 cache 读/写，tokensWithCache 含缓存', () => {
  const db = openDb(':memory:')
  recordUsage(db, { workitemId: 'wi_cache1', usage: { input: 100, output: 20, cacheRead: 80, cacheWrite: 5 }, costCny: 0 })
  recordUsage(db, { workitemId: 'wi_cache2', usage: { input: 50, output: 10, cacheRead: 40 }, costCny: 0 })
  const t = costTotals(db, { since: 0 })
  assert.equal(t.tokens, 180)
  assert.equal(t.cacheRead, 120)
  assert.equal(t.cacheWrite, 5)
  assert.equal(t.tokensWithCache, 305)
  assert.equal(t.costCny, 0)
})

test('recordUsage 同一任务多次扫描累加，不覆盖写', () => {
  const db = openDb(':memory:')
  recordUsage(db, { workitemId: 'wi_acc', usage: { input: 1000, output: 200 }, costCny: 0.01 })
  recordUsage(db, { workitemId: 'wi_acc', usage: { input: 500, output: 100 }, costCny: 0.005 })
  recordUsage(db, { workitemId: 'wi_acc', usage: { input: 300, output: 80 }, costCny: 0.002 })
  const c = costFor(db, 'wi_acc')
  assert.equal(c.tokens, 1000 + 200 + 500 + 100 + 300 + 80)
  assert.ok(Math.abs(c.costCny - (0.01 + 0.005 + 0.002)) < 1e-9)
  const row = db.prepare('SELECT * FROM cost_usage WHERE workitem_id = ?').get('wi_acc')
  assert.equal(row.input_tokens, 1800)
  assert.equal(row.output_tokens, 380)
  assert.equal(row.cost_cny, 0.017)
  db.close()
})
