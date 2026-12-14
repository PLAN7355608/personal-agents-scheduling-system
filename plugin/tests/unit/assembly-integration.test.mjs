// 装配层集成测试（周报 2026-12-14 · QA P1-1）：
// 此前 index.js 行覆盖 0%（测试从不 import 它）。这里用桩服务把真实 apply() 拉起来，
// 覆盖两条主链：建任务→派单→提交→验收→done，以及 看门狗判死→交付→人工认领。
// 另覆盖：定时触发链、守卫接线、HTTP 面板契约。桩边界见 helpers/assembly.mjs 头注。
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, settle } from '../helpers/assembly.mjs'

const TASK_TEXT = '只回复一个词：收到。然后立刻调用 secretary_work_finish（result 写「收到」），不要做别的。'

function itemOf(h, id) {
  return h.db.prepare('SELECT * FROM workitems WHERE id = ?').get(id)
}
function typesOf(h, id) {
  return h.db.prepare('SELECT type FROM events WHERE workitem_id = ? ORDER BY seq').all(id).map((r) => r.type)
}

test('装配主链（self）：建任务→派单→running→finish→done，账本与线都收尾', async () => {
  const h = await bootKernel()
  try {
    const r = await h.callTool('secretary_create_task', { text: TASK_TEXT, topic: 'chat' })
    assert.equal(r.ok, true, JSON.stringify(r))
    const id = r.workitem_id
    assert.ok(id)
    await settle(150) // dispatchDelayMs=0：等派单泵 + 桩 RPC 落定
    const row = itemOf(h, id)
    assert.equal(row.status, 'running')
    assert.ok(row.session_id, '应绑定工人会话')
    assert.ok(row.lane_id, '应落线')
    // 提示词真的投出去了，且带任务原文与完成要求
    assert.equal(h.prompts.length, 1)
    assert.match(h.prompts[0].text, /【任务】/)
    assert.ok(h.prompts[0].text.includes(id))
    assert.match(h.prompts[0].text, /【完成要求】/)
    // 工人会话只能结自己的单
    const wrong = await h.callTool('secretary_work_finish', { workitem_id: id, result: 'x' }, h.workerExec('w-not-mine'))
    assert.equal(wrong.ok, false)
    // 现行契约：任何验收模式提交都必须带 evidence（validateSubmission 统一闸门）
    const noEv = await h.callTool('secretary_work_finish', { workitem_id: id, result: '收到' }, h.workerExec(row.session_id))
    assert.equal(noEv.ok, false)
    assert.match(noEv.message, /evidence/)
    const fin = await h.callTool('secretary_work_finish', { workitem_id: id, result: '收到', evidence: 'text|conversation|收到' }, h.workerExec(row.session_id))
    assert.equal(fin.ok, true, JSON.stringify(fin))
    assert.equal(fin.status, 'done')
    const types = typesOf(h, id)
    for (const t of ['item.created', 'item.state', 'item.finished', 'session.bound']) assert.ok(types.includes(t), '缺事件 ' + t)
    // 线已释放
    const lane = h.db.prepare('SELECT current_workitem_id FROM lanes WHERE id = ?').get(row.lane_id)
    assert.equal(lane.current_workitem_id, null)
  } finally { h.dispose() }
})

test('装配主链（owner 验收）：无证据拒收→submitted→工人无权自验→主人 accept→done', async () => {
  const h = await bootKernel()
  try {
    const r = await h.callTool('secretary_create_task', { text: TASK_TEXT, topic: 'chat', review_mode: 'owner', acceptance: '甲项完成' })
    const id = r.workitem_id
    await settle(150)
    const sid = itemOf(h, id).session_id
    const noEv = await h.callTool('secretary_work_finish', { workitem_id: id, result: '收到' }, h.workerExec(sid))
    assert.equal(noEv.ok, false)
    assert.match(noEv.message, /evidence/)
    const sub = await h.callTool('secretary_work_finish', { workitem_id: id, result: '收到', evidence: 'text|conversation|甲项完成' }, h.workerExec(sid))
    assert.equal(sub.ok, true)
    assert.equal(sub.status, 'submitted')
    // 工人自己 accept → 拒
    const selfAccept = await h.callTool('secretary_review', { action: 'accept', workitem_id: id }, h.workerExec(sid))
    assert.equal(selfAccept.ok, false)
    assert.match(selfAccept.message, /工人会话无权验收/)
    // 主人侧 accept → done
    const acc = await h.callTool('secretary_review', { action: 'accept', workitem_id: id, note: 'smoke' })
    assert.equal(acc.ok, true, JSON.stringify(acc))
    assert.equal(acc.status, 'done')
    assert.equal(acc.recovered, false)
    assert.ok(typesOf(h, id).includes('item.accepted'))
  } finally { h.dispose() }
})

test('装配验收（auto）：验收员桩通过→done（验收器不可用→升级人工的红用例在 pending，见 qa.md 发现的 bug）', async () => {
  const h = await bootKernel()
  try {
    const r = await h.callTool('secretary_create_task', { text: TASK_TEXT, topic: 'chat', review_mode: 'auto' })
    const id = r.workitem_id
    await settle(150)
    const sid = itemOf(h, id).session_id
    const fin = await h.callTool('secretary_work_finish', { workitem_id: id, result: '收到', evidence: 'text|conversation|收到' }, h.workerExec(sid))
    assert.equal(fin.ok, true)
    assert.equal(fin.status, 'done')
    assert.equal(fin.accepted, true)
  } finally { h.dispose() }
})

test('装配判死链：无进展→看门狗 blocked+needsHuman→delivery.decided 入账→线释放→主人人工认领回 done', async () => {
  const h = await bootKernel()
  try {
    const r = await h.callTool('secretary_create_task', { text: TASK_TEXT, topic: 'chat' })
    const id = r.workitem_id
    await settle(150)
    assert.equal(itemOf(h, id).status, 'running')
    // 回拨 3 小时：账本事件与任务时间都老化（阈值自适应上限 15 分钟，绝对上限 2 小时）
    h.db.prepare('UPDATE events SET ts = ts - 10800000 WHERE workitem_id = ?').run(id)
    h.db.prepare('UPDATE workitems SET updated_at = updated_at - 10800000, created_at = created_at - 10800000 WHERE id = ?').run(id)
    await h.tickWatchdog()
    const row = itemOf(h, id)
    assert.equal(row.status, 'blocked')
    assert.equal(row.needs_human, 1)
    const dd = h.db.prepare("SELECT payload FROM events WHERE workitem_id = ? AND type = 'delivery.decided' ORDER BY seq DESC LIMIT 1").get(id)
    assert.ok(dd, '判死必须走打扰决策入账（delivery.decided）')
    assert.equal(JSON.parse(dd.payload).kind, 'blocked')
    const lane = h.db.prepare('SELECT current_workitem_id FROM lanes WHERE id = ?').get(row.lane_id)
    assert.equal(lane.current_workitem_id, null, '判死后线要释放')
    // 判死不是死刑：主人人工认领（recoverWorkItem）→ done
    const acc = await h.callTool('secretary_review', { action: 'accept', workitem_id: id, note: '误判兜底' })
    assert.equal(acc.ok, true)
    assert.equal(acc.recovered, true)
    assert.equal(acc.status, 'done')
  } finally { h.dispose() }
})

test('装配定时链（at）：建计划→tick 触发→建任务派单→occurrence 挂任务→计划 expired→finish done', async () => {
  const h = await bootKernel()
  try {
    const add = await h.callTool('secretary_schedule', { action: 'add', kind: 'at', at: Date.now() + 30, title: '冒烟一次性', text: '定时任务：只回复一个词：甲。然后 secretary_work_finish。', topic: 'chat' })
    assert.equal(add.ok, true, JSON.stringify(add))
    const schId = add.schedule.id
    await settle(60)
    await h.tickWatchdog() // 看门狗里跑 fireDueSchedules
    await settle(150)
    const occ = h.db.prepare('SELECT * FROM occurrences WHERE schedule_id = ?').get(schId)
    assert.ok(occ, '应有 occurrence')
    assert.equal(occ.status, 'fired')
    assert.ok(occ.workitem_id, 'occurrence 应挂到建出来的任务')
    const row = itemOf(h, occ.workitem_id)
    assert.equal(row.origin, 'schedule')
    assert.equal(row.status, 'running')
    assert.equal(h.db.prepare('SELECT status FROM schedules WHERE id = ?').get(schId).status, 'expired', 'at 一次性触发后必须 expired')
    const fin = await h.callTool('secretary_work_finish', { workitem_id: occ.workitem_id, result: '甲', evidence: 'text|conversation|甲' }, h.workerExec(row.session_id))
    assert.equal(fin.ok, true, JSON.stringify(fin))
    assert.equal(fin.status, 'done')
    const fired = h.db.prepare("SELECT payload FROM events WHERE type = 'schedule.fired' AND workitem_id = ?").get(occ.workitem_id)
    assert.ok(fired, 'schedule.fired 事件要带上任务 id')
  } finally { h.dispose() }
})

test('装配守卫接线：终态停手 / 工人白名单 / Relay 白名单，都经真实 guard 回调', async () => {
  const h = await bootKernel()
  try {
    const r = await h.callTool('secretary_create_task', { text: TASK_TEXT, topic: 'chat' })
    const id = r.workitem_id
    await settle(150)
    const sid = itemOf(h, id).session_id
    // 运行中：白名单外工具被拦
    const deny = h.guards[0]({ name: 'printer_list', arguments: {}, ...h.workerExec(sid) })
    assert.equal(typeof deny, 'string')
    assert.match(deny, /不该用这个工具/)
    // 白名单内放行
    assert.equal(h.guards[0]({ name: 'secretary_work_finish', arguments: {}, ...h.workerExec(sid) }), undefined)
    // 结单后：一切工具停手
    const fin = await h.callTool('secretary_work_finish', { workitem_id: id, result: '收到', evidence: 'text|conversation|收到' }, h.workerExec(sid))
    assert.equal(fin.ok, true, JSON.stringify(fin))
    const stop = h.guards[0]({ name: 'read', arguments: {}, ...h.workerExec(sid) })
    assert.equal(typeof stop, 'string')
    assert.match(stop, /立即停止/)
    // Relay：重活拦、传话放行
    const relayExec = { agent: { session: { id: 'relay-1' }, sessionId: 'relay-1' } }
    assert.match(String(h.guards[0]({ name: 'edit_image', arguments: {}, ...relayExec })), /Relay/)
    assert.equal(h.guards[0]({ name: 'secretary_create_task', arguments: {}, ...relayExec }), undefined)
  } finally { h.dispose() }
})

test('装配派单细节：同线第二单复用工人会话并按线模型 select；建会话失败→blocked 不卡 queued', async () => {
  const h = await bootKernel()
  try {
    // 建一个带固定模型的工人线
    const w = await h.callTool('secretary_worker', { op: 'create', name: 'QA', model: 'deepseek-official/deepseek-flash' })
    assert.equal(w.ok, true, JSON.stringify(w))
    const t1 = await h.callTool('secretary_create_task', { text: TASK_TEXT, topic: 'chat', lane: 'QA' })
    await settle(150)
    const row1 = itemOf(h, t1.workitem_id)
    assert.equal(row1.status, 'running')
    assert.ok(h.modelSelects.some((m) => m.model === 'deepseek-flash'), '线固定模型应被 select 到工人会话')
    await h.callTool('secretary_work_finish', { workitem_id: t1.workitem_id, result: '收到', evidence: 'text|conversation|收到' }, h.workerExec(row1.session_id))
    await settle(120) // 等线释放泵
    // 第二单同线：复用同一工人会话（agents.get 命中），不再新建
    const t2 = await h.callTool('secretary_create_task', { text: '接着上一单：只回复一个词：乙。然后 secretary_work_finish。', topic: 'chat', lane: 'QA' })
    await settle(150)
    const row2 = itemOf(h, t2.workitem_id)
    assert.equal(row2.status, 'running')
    assert.equal(row2.session_id, row1.session_id, '同线应复用同一工人会话')
    assert.equal(h.createdSessions.length, 1, '不应新建第二个会话')
    assert.equal(h.prompts.length, 2)
  } finally { h.dispose() }

  // 建会话失败：任务必须落 blocked（needsHuman），不能永远卡 queued
  const h2 = await bootKernel()
  try {
    h2.services.typertGateway.invoke = async () => { throw new Error('桩：建会话失败') }
    const r = await h2.callTool('secretary_create_task', { text: TASK_TEXT, topic: 'chat' })
    await settle(200)
    const row = itemOf(h2, r.workitem_id)
    assert.equal(row.status, 'blocked', '派单失败应标 blocked')
    assert.equal(row.needs_human, 1)
  } finally { h2.dispose() }
})

test('装配 HTTP：/status 自检、/panel 计数一致性（现状不变量）、/board 发帖读回', async () => {
  const h = await bootKernel()
  try {
    const st = await h.http('GET', '/secretary/v1/status')
    assert.equal(st.status, 200)
    assert.equal(st.json.ok, true)
    assert.ok(st.json.schemaVersion >= 22)
    assert.equal(st.json.guardErrors, 0)
    // 造一单 running 一单 blocked，面板计数必须与库一致
    const r = await h.callTool('secretary_create_task', { text: TASK_TEXT, topic: 'chat' })
    await settle(150)
    const id = r.workitem_id
    h.db.prepare('UPDATE events SET ts = ts - 10800000 WHERE workitem_id = ?').run(id)
    h.db.prepare('UPDATE workitems SET updated_at = updated_at - 10800000 WHERE id = ?').run(id)
    await h.tickWatchdog()
    const panel = await h.http('GET', '/secretary/v1/panel')
    assert.equal(panel.json.ok, true)
    const blockedDb = h.db.prepare("SELECT COUNT(*) AS n FROM workitems WHERE status = 'blocked'").get().n
    assert.equal(panel.json.counts.blocked, Number(blockedDb))
    assert.equal(panel.json.workers, panel.json.counts.running)
    for (const a of panel.json.active) assert.ok(!['done', 'failed', 'cancelled', 'merged'].includes(a.status), 'active 里不许混终态')
    // 黑板：POST 发帖 → GET 读回
    const post = await h.http('POST', '/secretary/v1/board', { text: '装配测试帖', kind: 'note' })
    assert.equal(post.json.ok, true)
    const get = await h.http('GET', '/secretary/v1/board?limit=50')
    assert.ok(get.json.posts.some((p) => p.id === post.json.post.id))
  } finally { h.dispose() }
})
