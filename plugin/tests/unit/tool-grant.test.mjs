import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/db.js'
import {
  createToolRequest, decideToolRequest, learnedToolGrant, revokeToolGrant, toolGrant,
} from '../../src/tool-requests.js'

// 用「现在」做基准：learnedToolGrant 内部读真实时间，写死日期会随时间推移变成过期
const T0 = Date.now() - 60_000

function grant(db, { laneId = 'lane_a', workitemId = 'wi_a', scope = 'lane', now = T0 } = {}, tool = 'image_generate') {
  const req = createToolRequest(db, { tool, laneId, workitemId, reason: '要打印', wantScope: scope, now })
  return decideToolRequest(db, req.id, { approve: true, scope, decidedBy: 'owner', now })
}

test('统一授权判据：lane 授权对本线放行、对别的线不放行', () => {
  const db = openDb()
  grant(db, { laneId: 'lane_a', scope: 'lane' })
  assert.equal(toolGrant(db, { tool: 'image_generate', laneId: 'lane_a', now: T0 }).allow, true)
  assert.equal(toolGrant(db, { tool: 'image_generate', laneId: 'lane_b', now: T0 }).allow, false)
  assert.equal(toolGrant(db, { tool: 'image_generate', laneId: 'lane_a', now: T0 }).source, 'lane')
  db.close()
})

test('统一授权判据：once 只对同一任务放行；global 到处放行', () => {
  const db = openDb()
  grant(db, { workitemId: 'wi_a', scope: 'once' })
  assert.equal(toolGrant(db, { tool: 'image_generate', workitemId: 'wi_a', laneId: 'lane_x', now: T0 }).allow, true)
  assert.equal(toolGrant(db, { tool: 'image_generate', workitemId: 'wi_b', laneId: 'lane_x', now: T0 }).allow, false)
  const db2 = openDb()
  // global 只对低危只读工具生效（写入/终端会被降成 lane），这里用 read
  grant(db2, { scope: 'global' }, 'read')
  assert.equal(toolGrant(db2, { tool: 'read', laneId: 'lane_zzz', now: T0 }).allow, true)
  db.close()
  db2.close()
})

test('过期必查：lane 授权过了 expires_at 就不再放行（旧实现漏了这条）', () => {
  const db = openDb()
  grant(db, { laneId: 'lane_a', scope: 'lane', now: T0 })
  // lane 授权默认 24 小时
  assert.equal(learnedToolGrant(db, { tool: 'image_generate', laneId: 'lane_a', ownerId: 'owner' }).allow, true)
  const later = T0 + 25 * 3600 * 1000
  assert.equal(toolGrant(db, { tool: 'image_generate', laneId: 'lane_a', now: later }).allow, false)
  db.close()
})

test('收回授权：revoke 后立即失效，按工具批量收回也生效', () => {
  const db = openDb()
  const r = grant(db, { laneId: 'lane_a', scope: 'lane' })
  assert.equal(toolGrant(db, { tool: 'image_generate', laneId: 'lane_a', now: T0 }).allow, true)
  const rev = revokeToolGrant(db, { id: r.id, now: T0 + 1000 })
  assert.equal(rev.ok, true)
  assert.equal(toolGrant(db, { tool: 'image_generate', laneId: 'lane_a', now: T0 + 2000 }).allow, false)

  grant(db, { laneId: 'lane_b', scope: 'lane', now: T0 + 3000 })
  const batch = revokeToolGrant(db, { tool: 'image_generate', now: T0 + 4000 })
  assert.equal(batch.ok, true)
  assert.equal(batch.revoked, 1)
  assert.equal(toolGrant(db, { tool: 'image_generate', laneId: 'lane_b', now: T0 + 5000 }).allow, false)
  db.close()
})

test('收回后工人再申请：回到 pending（不会复用旧的 approved）', () => {
  const db = openDb()
  const r = grant(db, { laneId: 'lane_a', scope: 'lane' })
  revokeToolGrant(db, { id: r.id, now: T0 + 1000 })
  const again = createToolRequest(db, { tool: 'image_generate', laneId: 'lane_a', workitemId: 'wi_b', reason: '还要打印', wantScope: 'once', now: T0 + 2000 })
  assert.equal(again.status, 'pending')
  db.close()
})



