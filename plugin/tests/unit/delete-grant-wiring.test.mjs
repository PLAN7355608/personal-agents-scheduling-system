// 装配接线（代码审计 2026-12-14 · 审批键错位）：删除转审批建的是 file.delete 申请，
// 批准后重试同一条删除要真的放行（原来守卫查的是 bash/pwsh 的授权，批了也不生效，还会再建一张新申请）。
// 走真实的 index.js 守卫回调与真实的 secretary_decide_tool_request 工具。
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, settle } from '../helpers/assembly.mjs'

const TASK_TEXT = '只回复一个词：收到。然后立刻调用 secretary_work_finish（result 写「收到」），不要做别的。'
// 这条删除命令会被删除护栏判为「需要主人确认」
const DELETE_CMD = 'find . -exec rm -rf {} \\;'

function pendingDeleteRequests(h, id) {
  return h.db.prepare("SELECT * FROM tool_requests WHERE workitem_id = ? AND tool = 'file.delete' ORDER BY created_at").all(id)
}

test('装配守卫：批准 file.delete 后删除放行一次；once 批准用掉即收回，再删要重新确认', async () => {
  const h = await bootKernel()
  try {
    const r = await h.callTool('secretary_create_task', { text: TASK_TEXT, topic: 'chat' })
    const id = r.workitem_id
    await settle(150)
    const sid = h.db.prepare('SELECT session_id FROM workitems WHERE id = ?').get(id).session_id
    const call = () => h.guards[0]({ name: 'bash', arguments: { command: DELETE_CMD }, ...h.workerExec(sid) })

    // ① 未批准：转审批，建一张 file.delete 申请
    const first = call()
    assert.equal(typeof first, 'string')
    assert.match(first, /需要主人确认/)
    let reqs = pendingDeleteRequests(h, id)
    assert.equal(reqs.length, 1)
    assert.equal(reqs[0].status, 'pending')

    // ② 主人批准（once）。工人自己不能批
    const selfDecide = await h.callTool('secretary_decide_tool_request', { request_id: reqs[0].id, approve: true }, h.workerExec(sid))
    assert.equal(selfDecide.ok, false)
    const decide = await h.callTool('secretary_decide_tool_request', { request_id: reqs[0].id, approve: true, scope: 'once' })
    assert.equal(decide.ok, true, JSON.stringify(decide))

    // ③ 重试同一条删除：放行（守卫回调返回 undefined），留下 file.deleted 审计事件
    const second = call()
    assert.equal(second, undefined)
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM events WHERE workitem_id = ? AND type = 'file.deleted'").get(id).n, 1)
    // once 批准已经用掉：申请被收回，并留下收回事件
    reqs = pendingDeleteRequests(h, id)
    assert.equal(reqs[0].status, 'revoked')
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM events WHERE workitem_id = ? AND type = 'tool.grant.revoked'").get(id).n, 1)

    // ④ 再删一次：重新转审批，建的是新申请（不是复用已收回的那张）
    const third = call()
    assert.equal(typeof third, 'string')
    assert.match(third, /需要主人确认/)
    reqs = pendingDeleteRequests(h, id)
    assert.equal(reqs.length, 2)
    assert.equal(reqs[1].status, 'pending')
  } finally { h.dispose() }
})

test('装配守卫：只批了 bash 不算批了删除；lane 级批准在有效期内不消耗', async () => {
  const h = await bootKernel()
  try {
    const r = await h.callTool('secretary_create_task', { text: TASK_TEXT, topic: 'chat' })
    const id = r.workitem_id
    await settle(150)
    const sid = h.db.prepare('SELECT session_id FROM workitems WHERE id = ?').get(id).session_id
    const call = () => h.guards[0]({ name: 'bash', arguments: { command: DELETE_CMD }, ...h.workerExec(sid) })
    assert.match(String(call()), /需要主人确认/)
    // 直接给 bash 发一张 allowed 的授权（模拟「批了别的工具」）
    const other = h.db.prepare("SELECT * FROM tool_requests WHERE workitem_id = ? AND tool = 'file.delete'").get(id)
    assert.ok(other)
    h.db.prepare("UPDATE tool_requests SET tool = 'bash', status = 'allowed', scope_granted = 'once', expires_at = ? WHERE id = ?").run(Date.now() + 3600e3, other.id)
    assert.match(String(call()), /需要主人确认/, 'bash 的授权不能放行删除')

    // lane 级批准：连续两次都放行，申请不被收回
    const laneReq = h.db.prepare("SELECT * FROM tool_requests WHERE workitem_id = ? AND tool = 'file.delete' ORDER BY created_at DESC").get(id)
    h.db.prepare("UPDATE tool_requests SET status = 'allowed', scope_granted = 'lane', expires_at = ? WHERE id = ?").run(Date.now() + 3600e3, laneReq.id)
    assert.equal(call(), undefined)
    assert.equal(call(), undefined)
    assert.equal(h.db.prepare('SELECT status FROM tool_requests WHERE id = ?').get(laneReq.id).status, 'allowed')
  } finally { h.dispose() }
})
