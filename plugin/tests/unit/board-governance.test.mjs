import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/db.js'
import {
  MAX_ACTIVE_PER_LANE, enforceCapacity, expireBoard, isActive, listBoard, postBoard,
} from '../../src/board.js'

const T0 = Date.parse('2026-11-27T10:00:00Z')
const DAY = 86400000

test('黑板治理：同线同 key 再贴会替代旧条，默认读不到旧条', () => {
  const db = openDb()
  const a = postBoard(db, { laneId: 'lane_a', kind: 'decision', key: '命名约定', text: '用 camelCase', now: T0 })
  assert.equal(a.ok, true)
  const b = postBoard(db, { laneId: 'lane_a', kind: 'decision', key: '命名约定', text: '改用 snake_case', now: T0 + DAY })
  assert.equal(b.ok, true)
  assert.equal(b.superseded.length, 1)
  const active = listBoard(db, { laneId: 'lane_a', now: T0 + 2 * DAY })
  assert.equal(active.length, 1)
  assert.equal(active[0].text, '改用 snake_case')
  const all = listBoard(db, { laneId: 'lane_a', now: T0 + 2 * DAY, activeOnly: false })
  assert.equal(all.length, 2)
  db.close()
})

test('黑板治理：note 默认 7 天过期，decision 不过期', () => {
  const db = openDb()
  postBoard(db, { laneId: 'lane_a', kind: 'note', text: '临时提醒', now: T0 })
  postBoard(db, { laneId: 'lane_a', kind: 'decision', text: '长期约定', now: T0 })
  const before = listBoard(db, { laneId: 'lane_a', now: T0 + 3 * DAY })
  assert.equal(before.length, 2)
  const later = listBoard(db, { laneId: 'lane_a', now: T0 + 8 * DAY })
  assert.equal(later.length, 1)
  assert.equal(later[0].kind, 'decision')
  // 过期清理把它标 archived，不会物理删
  const n = expireBoard(db, { now: T0 + 9 * DAY })
  assert.ok(n >= 1)
  const all = listBoard(db, { laneId: 'lane_a', now: T0 + 9 * DAY, activeOnly: false })
  assert.equal(all.length, 2)
  db.close()
})

test('黑板治理：TTL 可显式给；isActive 判定一致', () => {
  const db = openDb()
  const p = postBoard(db, { laneId: 'lane_a', kind: 'fact', text: '有截止的事实', ttlDays: 1, now: T0 })
  assert.equal(p.post.expiresAt, T0 + DAY)
  assert.equal(isActive(p.post, T0 + DAY - 1), true)
  assert.equal(isActive(p.post, T0 + DAY + 1), false)
  db.close()
})

test('黑板治理：关键词过滤只命中相关贴子', () => {
  const db = openDb()
  postBoard(db, { laneId: 'lane_a', kind: 'decision', key: '部署', text: '测试环境只推 Host 侧', now: T0 })
  postBoard(db, { laneId: 'lane_a', kind: 'note', text: '面板配色改成蓝色', now: T0 + 1 })
  const hit = listBoard(db, { laneId: 'lane_a', query: 'Host', now: T0 + 2 })
  assert.equal(hit.length, 1)
  const miss = listBoard(db, { laneId: 'lane_a', query: '不存在的词', now: T0 + 2 })
  assert.equal(miss.length, 0)
  db.close()
})

test('黑板治理：每条线 active 超上限时自动归档最老的（不删）', () => {
  const db = openDb()
  for (let i = 0; i < MAX_ACTIVE_PER_LANE + 5; i += 1) {
    postBoard(db, { laneId: 'lane_x', kind: 'decision', text: '决定 ' + i, now: T0 + i })
  }
  const active = listBoard(db, { laneId: 'lane_x', now: T0 + 100, limit: 200 })
  assert.equal(active.length, MAX_ACTIVE_PER_LANE)
  const all = listBoard(db, { laneId: 'lane_x', now: T0 + 100, activeOnly: false, limit: 200 })
  assert.equal(all.length, MAX_ACTIVE_PER_LANE + 5)
  db.close()
})

test('黑板治理：pinned 全局条不受线过滤，但总量有上限', () => {
  const db = openDb()
  postBoard(db, { laneId: 'lane_a', kind: 'decision', pinned: true, text: '全局约定 A', now: T0 })
  const seen = listBoard(db, { laneId: 'lane_b', now: T0 + 10 })
  assert.equal(seen.length, 1)
  for (let i = 0; i < 12; i += 1) {
    postBoard(db, { laneId: null, kind: 'decision', pinned: true, text: '全局 ' + i, now: T0 + 100 + i })
  }
  enforceCapacity(db, { laneId: null, now: T0 + 200 })
  const pins = listBoard(db, { now: T0 + 200, limit: 200 }).filter((p) => p.pinned)
  assert.ok(pins.length <= 10, 'pinned 应被限制到 10 条以内，实际 ' + pins.length)
  db.close()
})
