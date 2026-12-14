// 【已毕业 · 全绿】本周 P0 的回归断言（周报 2026-12-14 · QA P1-2）。修复已落地（后端线 + 主线补 review.unavailable/lastInFlightTool），已登记 run.mjs。
// 原 pending 说明（保留作历史）：修复落地后搬进 unit/ 并登记 run.mjs。
// 这些行为在本地仓库尚未修复（后端线正在改），所以本文件**不进 run.mjs**，
// 以免把红测试混进全绿套件。修复落地后：把对应用例搬进 unit/ 并登记 run.mjs，删掉这里对应段。
// 已毕业：P0-4 提示词边界、P0-5 面板计数——修复已由并行线落地（escapeSectionMarkers / activeOnly），
// 对应绿断言在 unit/p0-regression-2026-12-14.test.mjs（含改前红复现方法）。
//
// 运行：node plugin/tests/run.mjs（本条已纳入套件）
//   node plugin/tests/pending/p0-fixes.pending.mjs
// 预期：4 条全红（exit 1），失败信息各自指向具体缺陷。
//
// 各条对应的修复责任线：
//   P0-1 去重吞单（blocked 24h 内仍挡新单）        → 后端（去重键改「同一条消息」，blocked 不参与判重）
//   P0-2 在飞工具被判死（长工具调用无新事件即 stale）→ 后端（有在飞工具调用不算死）
//   P0-3 判死事件缺「最后在飞工具」字段             → 后端（判死事件带 lastInFlightTool 便于复盘）
//   P0-6 验收器不可用→升级人工路径崩溃（QA 装配测试新发现的 bug，修法已给出）→ 谁持有 index.js 租约谁顺手修
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendEvent } from '../../src/events.js'
import { bootKernel, settle } from '../helpers/assembly.mjs'

const TEXT = '研究一下国产大模型在长上下文任务里的表现，输出一份对比报告'

test('P0-1 去重：24h 内的 blocked 同题重发必须能新建单（blocked 不参与判重）', async () => {
  const h = await bootKernel()
  try {
    const r1 = await h.callTool('secretary_create_task', { text: TEXT, topic: 'research' })
    await settle(150)
    // 判死（新鲜 blocked，updated_at=now）
    h.db.prepare('UPDATE events SET ts = ts - 10800000 WHERE workitem_id = ?').run(r1.workitem_id)
    h.db.prepare('UPDATE workitems SET updated_at = updated_at - 10800000 WHERE id = ?').run(r1.workitem_id)
    await h.tickWatchdog()
    assert.equal(h.db.prepare('SELECT status FROM workitems WHERE id = ?').get(r1.workitem_id).status, 'blocked')
    // 同题重发（不带 force）：期望新建，而不是被僵尸 blocked 吞掉
    const r2 = await h.callTool('secretary_create_task', { text: TEXT + '。', topic: 'research' })
    assert.notEqual(r2.workitem_id, r1.workitem_id, '缺陷：新鲜 blocked 被当「在办」，同题新单被静默复用（周报风险3，16/16 吞单）')
  } finally { h.dispose() }
})

test('P0-2 进度：有在飞工具调用（start 无 post）的 running 任务不被判死', async () => {
  const h = await bootKernel()
  try {
    const r = await h.callTool('secretary_create_task', { text: '跑一个很长的构建然后总结', topic: 'code' })
    await settle(150)
    const id = r.workitem_id
    const sid = h.db.prepare('SELECT session_id FROM workitems WHERE id = ?').get(id).session_id
    // 20 分钟前开始了一个工具，至今在飞（只有 worker.tool.start，没有 worker.tool）
    const old = Date.now() - 20 * 60 * 1000
    h.db.prepare('UPDATE events SET ts = ? WHERE workitem_id = ?').run(old, id)
    h.db.prepare('UPDATE workitems SET updated_at = ?, created_at = ? WHERE id = ?').run(old, old, id)
    appendEvent(h.db, { type: 'worker.tool.start', workitemId: id, sessionId: sid, actor: 'worker', ts: old, payload: { tool: 'bash' } })
    await h.tickWatchdog()
    assert.equal(
      h.db.prepare('SELECT status FROM workitems WHERE id = ?').get(id).status,
      'running',
      '缺陷：在飞工具（start 无 post）不算进展，长工具调用被误杀（周报风险4，web-ui 线 6/6 判死）',
    )
  } finally { h.dispose() }
})

test('P0-3 判死事件带 lastInFlightTool：普通判死为 null；绝对上限判死时为在飞工具名', async () => {
  // 场景 A：没有在飞工具、空闲超阈值 → 判死，payload 里 lastInFlightTool 字段存在且为 null
  const h = await bootKernel()
  try {
    const r = await h.callTool('secretary_create_task', { text: '跑一个很长的构建然后总结', topic: 'code' })
    await settle(150)
    const id = r.workitem_id
    const old20 = Date.now() - 20 * 60 * 1000
    h.db.prepare('UPDATE events SET ts = ? WHERE workitem_id = ?').run(old20, id)
    h.db.prepare('UPDATE workitems SET updated_at = ?, created_at = ? WHERE id = ?').run(old20, old20, id)
    await h.tickWatchdog()
    assert.equal(h.db.prepare('SELECT status FROM workitems WHERE id = ?').get(id).status, 'blocked', '空闲超阈值应判死')
    const evA = h.db.prepare("SELECT payload FROM events WHERE workitem_id = ? AND type = 'item.state' ORDER BY seq DESC LIMIT 1").get(id)
    const payloadA = JSON.parse(evA.payload)
    assert.ok('lastInFlightTool' in payloadA, '判死事件应带 lastInFlightTool 字段（即使为 null）')
    assert.equal(payloadA.lastInFlightTool, null, '无在飞工具时 lastInFlightTool 应为 null')

    // 场景 B：绝对上限（2h）触发且有一个在飞工具 → 判死，payload 记下工具名
    const r2 = await h.callTool('secretary_create_task', { text: '再跑一个很长的构建然后总结', topic: 'code', force: true })
    await settle(150)
    const id2 = r2.workitem_id
    const sid2 = h.db.prepare('SELECT session_id FROM workitems WHERE id = ?').get(id2).session_id
    const old150 = Date.now() - 150 * 60 * 1000
    h.db.prepare('UPDATE events SET ts = ? WHERE workitem_id = ?').run(old150, id2)
    h.db.prepare('UPDATE workitems SET updated_at = ?, created_at = ? WHERE id = ?').run(old150, old150, id2)
    appendEvent(h.db, { type: 'worker.tool.start', workitemId: id2, sessionId: sid2, actor: 'worker', ts: Date.now() - 20 * 60 * 1000, payload: { tool: 'bash' } })
    await h.tickWatchdog()
    assert.equal(h.db.prepare('SELECT status FROM workitems WHERE id = ?').get(id2).status, 'blocked', '超过绝对上限应判死')
    const evB = h.db.prepare("SELECT payload FROM events WHERE workitem_id = ? AND type = 'item.state' ORDER BY seq DESC LIMIT 1").get(id2)
    const payloadB = JSON.parse(evB.payload)
    assert.equal(payloadB.lastInFlightTool, 'bash', '绝对上限判死时 payload 应记下在飞工具名')
  } finally { h.dispose() }
})

test('P0-6 验收器不可用：保留 submitted + needs_human=1 + review.unavailable 事件（QA 新发现的 bug）', async () => {
  // 缺陷定位：index.js work_finish 的 auto/model 分支里，appendEvent({type:'review.unavailable'})
  //   ① 类型不在 types.js 白名单（QA 已补 REVIEW_UNAVAILABLE，此半已修）；
  //   ② 缺 actor/ownerId → appendEvent 抛「事件必须有 actor」→ 整个升级人工路径失效，
  //      工具返回 ok:false，needs_human 永远是 0，任务卡 submitted 无人知晓。
  // 修法（3 行，等 index.js 租约释放后由持有者或 QA 补）：
  //   appendEvent(db, { ownerId: cfg.ownerId, workitemId: id, type: EVENT_TYPE.REVIEW_UNAVAILABLE, actor: ACTOR.KERNEL, payload: {...} })
  const h = await bootKernel()
  try {
    h.services.llm.stream = async function* () { throw new Error('验收器桩：不可用') }
    const r = await h.callTool('secretary_create_task', { text: '只回复一个词：收到。然后立刻调用 secretary_work_finish。', topic: 'chat', review_mode: 'auto' })
    const id = r.workitem_id
    await settle(150)
    const sid = h.db.prepare('SELECT session_id FROM workitems WHERE id = ?').get(id).session_id
    const fin = await h.callTool('secretary_work_finish', { workitem_id: id, result: '收到', evidence: 'text|conversation|收到' }, h.workerExec(sid))
    assert.equal(fin.ok, true, '缺陷：验收器不可用时升级人工路径抛错，工具返回 ok:false（appendEvent 缺 actor）')
    assert.equal(fin.status, 'submitted', '验收器挂了必须留在 submitted，不许自动通过')
    assert.equal(h.db.prepare('SELECT needs_human FROM workitems WHERE id = ?').get(id).needs_human, 1)
    assert.ok(h.db.prepare("SELECT 1 FROM events WHERE workitem_id = ? AND type = 'review.unavailable'").get(id))
  } finally { h.dispose() }
})
