// 编排层装配测试（QA 任务 8/8 · P2-9/P2-10）：
// planDispatch / evaluateGuard 是从 index.js 抽出来的纯决策函数（src/orchestration.js），
// 这里覆盖 5 条关键路径：建单→派单→finish 全链路、planDispatch 决策矩阵、
// 守卫五类（终态停手/租约/系统边界/工人越权/删除护栏）、Relay 越权与兜底、看门狗超时。
import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/db.js'
import { appendEvent } from '../../src/events.js'
import { createWorkItem, finishWorkItem, getWorkItem, transition } from '../../src/workitems.js'
import { claimLane, ensureLane, getLaneById, nextQueuedOnLane, releaseLane, repairStuckLanes } from '../../src/lanes.js'
import { decideAdmission } from '../../src/resources.js'
import { evaluateGuard, guardFallbackDecision, planDispatch, STOP_STATUSES } from '../../src/orchestration.js'
import { findTimedOutRunning } from '../../src/recovery.js'
import { EVENT_TYPE } from '../../src/types.js'

test('全链路：建单→queued→planDispatch 派单→claim→running→finish→done→放线拉起下一单', () => {
  const db = openDb()
  const lane = ensureLane(db, { key: 'session:s-orch' })
  const a = createWorkItem(db, { channel: 'gui', peer: 'owner', intent: '第一单', laneId: lane.id }).item
  const b = createWorkItem(db, { channel: 'gui', peer: 'owner', intent: '第二单', laneId: lane.id, ts: Date.now() + 1 }).item
  for (const it of [a, b]) {
    transition(db, it.id, 'triaged', { reason: 'r' })
    transition(db, it.id, 'queued', { reason: 'r' })
  }
  const adm = decideAdmission({ plan: { desired: 2 }, running: 0 })
  assert.equal(adm.allow, true)

  // 第一单：可派（lane 模式），claim 后进 running（dispatchWorker 在 index.js 里做的两件事）
  let plan = planDispatch({ admission: adm, item: getWorkItem(db, a.id), lane: getLaneById(db, lane.id) })
  assert.equal(plan.action, 'dispatch')
  assert.equal(plan.mode, 'lane')
  assert.equal(claimLane(db, lane.id, a.id), true)
  transition(db, a.id, 'running', { reason: 'dispatch worker', payload: { sessionId: 'w1' } })
  assert.equal(getWorkItem(db, a.id).status, 'running')

  // 第二单：线被第一单占着 → 排队（线内串行）
  plan = planDispatch({ admission: adm, item: getWorkItem(db, b.id), lane: getLaneById(db, lane.id) })
  assert.equal(plan.action, 'queue')
  assert.equal(plan.reason, 'lane-busy')
  assert.equal(plan.currentWorkitemId, a.id)

  // finish → done（done 只能经 finish），事件账本留下完整链路
  const done = finishWorkItem(db, a.id, { result: '做完了', artifacts: ['/out/a.md'] })
  assert.equal(done.status, 'done')
  assert.equal(done.result, '做完了')
  const types = db.prepare('SELECT type FROM events WHERE workitem_id = ? ORDER BY seq ASC').all(a.id).map((r) => r.type)
  assert.ok(types.includes(EVENT_TYPE.ITEM_CREATED))
  assert.ok(types.includes(EVENT_TYPE.ITEM_FINISHED))

  // 放线后拉起排队的下一单：FIFO 取到第二单，可派
  releaseLane(db, lane.id)
  const next = nextQueuedOnLane(db, lane.id)
  assert.equal(next.id, b.id)
  plan = planDispatch({ admission: adm, item: getWorkItem(db, b.id), lane: getLaneById(db, lane.id) })
  assert.equal(plan.action, 'dispatch')
  db.close()
})

test('planDispatch 决策矩阵：资源满→排队；探测失败(null)/无线/线不存在→不拦；同单重派不算线忙', () => {
  const item = { id: 'wi_x', laneId: 'lane_1' }
  const lane = { id: 'lane_1', currentWorkitemId: null }
  // 资源准入不过 → queue/resource（带原因）
  const queued = planDispatch({ admission: { allow: false, reason: '并发已满' }, item, lane })
  assert.deepEqual(queued, { action: 'queue', reason: 'resource', detail: '并发已满' })
  // 资源探测失败（admission=null）不拦派单（与原 try/catch 行为一致）
  assert.equal(planDispatch({ admission: null, item, lane }).action, 'dispatch')
  // 无线路由：没有 laneId 或线查不到 → legacy
  assert.equal(planDispatch({ admission: { allow: true }, item: { id: 'wi_y' }, lane }).mode, 'legacy')
  assert.equal(planDispatch({ admission: { allow: true }, item, lane: null }).mode, 'legacy')
  // 线被别的任务占着 → queue/lane-busy
  const busy = planDispatch({ item, lane: { id: 'lane_1', currentWorkitemId: 'wi_other' } })
  assert.equal(busy.action, 'queue')
  assert.equal(busy.reason, 'lane-busy')
  assert.equal(busy.laneId, 'lane_1')
  // 同一任务重派（currentWorkitemId === item.id，如自动重试）不算线忙
  assert.equal(planDispatch({ item, lane: { id: 'lane_1', currentWorkitemId: 'wi_x' } }).action, 'dispatch')
})

test('守卫五类：终态停手 / 文件租约 / 系统边界 / 工人越权 / 删除护栏三态', () => {
  const base = { hasGrant: false }
  // ① 任务已终态 → 停手；主人接管（takeover）放行
  for (const st of STOP_STATUSES) {
    const stop = evaluateGuard({ toolName: 'read', worker: { ...base, status: st } })
    assert.equal(stop.verdict, 'block', st)
    assert.equal(stop.category, 'stop')
    assert.match(stop.message, new RegExp('已经是 ' + st + ' 状态'))
    assert.match(stop.message, /立即停止/)
  }
  assert.equal(evaluateGuard({ toolName: 'read', worker: { ...base, status: 'cancelled', takeover: true } }).verdict, 'allow')
  // ② 文件写租约冲突 → 拦，消息带占用方与路径
  const lease = evaluateGuard({
    toolName: 'write', args: { file_path: 'E:/ws/a.md' },
    worker: { ...base, status: 'running', leaseConflict: { holder: 'wi_other', target: 'E:/ws/a.md' } },
  })
  assert.equal(lease.verdict, 'block')
  assert.equal(lease.category, 'lease')
  assert.match(lease.message, /wi_other/)
  assert.match(lease.message, /E:\/ws\/a\.md/)
  // ③ 系统保护边界：写 C:\Windows → 拦；有授权（hasGrant）放行
  const boundary = evaluateGuard({ toolName: 'write', args: { file_path: 'C:\\Windows\\x.ini' }, worker: { ...base, status: 'running' } })
  assert.equal(boundary.verdict, 'block')
  assert.equal(boundary.category, 'boundary')
  assert.match(boundary.message, /系统保护边界/)
  assert.match(boundary.message, /secretary_request_tool/)
  assert.equal(evaluateGuard({ toolName: 'write', args: { file_path: 'C:\\Windows\\x.ini' }, worker: { ...base, status: 'running', hasGrant: true } }).verdict, 'allow')
  // ④ 工人越权：白名单外 → 拦；有授权放行；白名单内放行
  const deny = evaluateGuard({ toolName: 'ego_cli', worker: { ...base, status: 'running' } })
  assert.equal(deny.verdict, 'block')
  assert.equal(deny.category, 'allowlist')
  assert.match(deny.message, /不该用这个工具/)
  assert.match(deny.message, /secretary_request_tool/)
  assert.equal(evaluateGuard({ toolName: 'ego_cli', worker: { ...base, status: 'running', hasGrant: true } }).verdict, 'allow')
  assert.equal(evaluateGuard({ toolName: 'secretary_work_finish', worker: { ...base, status: 'running' } }).verdict, 'allow')
  // ⑤ 删除护栏三态：deny 拦 / escalate 转审批 / allow 放行且带审计
  const dd = evaluateGuard({ toolName: 'pwsh', args: { command: 'rm /' }, worker: { ...base, status: 'running', deletion: { kind: 'delete', action: 'deny', reason: '拒绝删除根目录' } } })
  assert.equal(dd.verdict, 'block')
  assert.equal(dd.category, 'delete-deny')
  assert.match(dd.message, /删除被拒绝：拒绝删除根目录/)
  const de = evaluateGuard({ toolName: 'pwsh', args: { command: 'rm -r x' }, worker: { ...base, status: 'running', deletion: { kind: 'delete', action: 'escalate', reason: '超过阈值', targets: ['a', 'b'] } } })
  assert.equal(de.verdict, 'escalate')
  // 审批键错位修复：主人批准过 file.delete（once，本任务）→ 这次删除放行并带审计，且告诉调用方「用掉这次批准」
  const used = evaluateGuard({ toolName: 'pwsh', args: { command: 'rm -r x' }, worker: { ...base, status: 'running', hasDeleteGrant: true, consumeDeleteGrant: true, deletion: { kind: 'delete', action: 'escalate', reason: '超过阈值', targets: ['a', 'b'], count: 2, bytes: 20 } } })
  assert.equal(used.verdict, 'allow')
  assert.deepEqual(used.audit, { targets: ['a', 'b'], count: 2, bytes: 20 })
  assert.equal(used.consumedDeleteGrant, true)
  // lane 级批准：放行但不消耗（有效期内这条线都能删）
  const laneGrant = evaluateGuard({ toolName: 'pwsh', args: { command: 'rm -r x' }, worker: { ...base, status: 'running', hasDeleteGrant: true, consumeDeleteGrant: false, deletion: { kind: 'delete', action: 'escalate', reason: '超过阈值', targets: ['a'], count: 1, bytes: 10 } } })
  assert.equal(laneGrant.verdict, 'allow')
  assert.equal(laneGrant.consumedDeleteGrant, undefined)
  // 没批准 file.delete：即使有 bash 的授权也仍然转审批（授权不跨键）
  const noKey = evaluateGuard({ toolName: 'pwsh', args: { command: 'rm -r x' }, worker: { ...base, status: 'running', hasGrant: true, deletion: { kind: 'delete', action: 'escalate', reason: '超过阈值', targets: ['a'] } } })
  assert.equal(noKey.verdict, 'escalate')
  // deny 不受批准影响
  const stillDeny = evaluateGuard({ toolName: 'pwsh', args: { command: 'rm /' }, worker: { ...base, status: 'running', hasDeleteGrant: true, consumeDeleteGrant: true, deletion: { kind: 'delete', action: 'deny', reason: '拒绝删除根目录' } } })
  assert.equal(stillDeny.verdict, 'block')
  assert.equal(de.reason, '超过阈值')
  assert.deepEqual(de.targets, ['a', 'b'])
  const da = evaluateGuard({ toolName: 'pwsh', args: { command: 'rm y.png' }, worker: { ...base, status: 'running', deletion: { kind: 'delete', action: 'allow', targets: ['E:/ws/y.png'], count: 1, bytes: 10 } } })
  assert.equal(da.verdict, 'allow')
  assert.deepEqual(da.audit, { targets: ['E:/ws/y.png'], count: 1, bytes: 10 })
  // 非删除命令：放行且不产生审计
  const plain = evaluateGuard({ toolName: 'pwsh', args: { command: 'ls' }, worker: { ...base, status: 'running', deletion: { kind: 'none', action: 'allow' } } })
  assert.equal(plain.verdict, 'allow')
  assert.equal(plain.audit, undefined)
})

test('守卫：Relay 越权拦/白名单放行、generate_video 参数冲突、非工人非 Relay 放行、畸形输入不抛', () => {
  // Relay：重活拦、传话放行
  const relay = evaluateGuard({ toolName: 'edit_image', isRelay: true })
  assert.equal(relay.verdict, 'block')
  assert.equal(relay.category, 'relay')
  assert.match(relay.message, /Relay 只负责传话/)
  assert.equal(evaluateGuard({ toolName: 'secretary_create_task', isRelay: true }).verdict, 'allow')
  assert.equal(evaluateGuard({ toolName: 'secretary_work_finish', isRelay: true }).verdict, 'block')
  // 视频参数纠错：size 与 resolution/aspect_ratio 同传 → 拦（对任何会话生效）
  const video = evaluateGuard({ toolName: 'generate_video', args: { size: '1280*720', aspect_ratio: '16:9' } })
  assert.equal(video.verdict, 'block')
  assert.match(video.message, /参数冲突/)
  assert.equal(evaluateGuard({ toolName: 'generate_video', args: { size: '1280*720', duration: 5 } }).verdict, 'allow')
  // 普通会话（非工人非 Relay）：任何工具都放行（守卫不管这类会话）
  assert.equal(evaluateGuard({ toolName: 'ego_cli' }).verdict, 'allow')
  // 畸形输入不抛异常（index.js 外层 catch 放行，与抽取前一致）
  assert.equal(evaluateGuard().verdict, 'allow')
  assert.equal(evaluateGuard({ toolName: null, args: 'raw-string', worker: null, isRelay: false }).verdict, 'allow')
  // 工人会话 + 空工具名：白名单外 → 拦（不抛）
  assert.equal(evaluateGuard({ toolName: '', worker: { status: 'running', hasGrant: false } }).verdict, 'block')
})

test('看门狗超时：running 无活动 → 判超时 → blocked+needsHuman → 线可回收；有新工人事件则不超时', () => {
  const db = openDb()
  const lane = ensureLane(db, { key: 'session:s-wd' })
  const { item } = createWorkItem(db, { channel: 'gui', peer: 'owner', intent: '卡住的任务', laneId: lane.id })
  transition(db, item.id, 'triaged', { reason: 'r' })
  transition(db, item.id, 'queued', { reason: 'r' })
  assert.equal(claimLane(db, lane.id, item.id), true)
  transition(db, item.id, 'running', { reason: 'dispatch worker', payload: { sessionId: 'w-dead' } })
  const timeoutMs = 15 * 60 * 1000

  // 刚派单：不超时
  assert.equal(findTimedOutRunning(db, Date.now() - timeoutMs).length, 0)
  // 把全部事件时间拨回阈值之前（模拟 15 分钟无进展）→ 命中
  db.prepare('UPDATE events SET ts = ts - ?').run(timeoutMs + 60000)
  db.prepare('UPDATE workitems SET updated_at = updated_at - ? WHERE id = ?').run(timeoutMs + 60000, item.id)
  const rows = findTimedOutRunning(db, Date.now() - timeoutMs)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, item.id)
  assert.ok(rows[0].last_active < Date.now() - timeoutMs)

  // 看门狗动作：blocked + needsHuman；卡住的线随后可被回收
  transition(db, rows[0].id, 'blocked', { reason: 'worker 超时（超过 15 分钟无进展）', payload: { needsHuman: true } })
  const blocked = getWorkItem(db, item.id)
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.needsHuman, true)
  assert.equal(repairStuckLanes(db), 1)
  assert.equal(getLaneById(db, lane.id).status, 'idle')

  // 活跃度按「最近事件」算：补一条新的 worker.tool 事件后不再判超时
  transition(db, item.id, 'queued', { reason: '自动重试' })
  transition(db, item.id, 'running', { reason: 'dispatch worker', payload: { sessionId: 'w-dead' } })
  appendEvent(db, { type: EVENT_TYPE.WORKER_TOOL, ownerId: 'owner', workitemId: item.id, sessionId: 'w-dead', actor: 'worker', payload: { tool: 'read' } })
  assert.equal(findTimedOutRunning(db, Date.now() - timeoutMs).length, 0)
  db.close()
})

test('守卫 fail-closed 灰度：默认关闭时永远放行（保持旧行为）', () => {
  const fb = guardFallbackDecision({ enabled: false, context: { isWorker: true, permission: 'danger-full-access' }, error: new Error('db boom') })
  assert.equal(fb.deny, false)
})

test('守卫 fail-closed 灰度：工人 + danger 档命中时拒绝，并给出可读原因', () => {
  const fb = guardFallbackDecision({ enabled: true, context: { isWorker: true, permission: 'danger-full-access' }, error: new Error('db boom') })
  assert.equal(fb.deny, true)
  assert.match(fb.message, /fail-closed/)
  assert.match(fb.message, /db boom/)
})

test('守卫 fail-closed 灰度：不在灰度档（workspace-write）时仍放行，可自定义灰度档', () => {
  const fb = guardFallbackDecision({ enabled: true, context: { isWorker: true, permission: 'workspace-write' }, error: new Error('x') })
  assert.equal(fb.deny, false)
  const custom = guardFallbackDecision({ enabled: true, tiers: ['workspace-write'], context: { isWorker: true, permission: 'workspace-write' } })
  assert.equal(custom.deny, true)
})

test('守卫 fail-closed 灰度：主人自己的会话永远不被锁死；Relay 纳入保护', () => {
  const owner = guardFallbackDecision({ enabled: true, context: { isWorker: false, isRelay: false, permission: 'danger-full-access' }, error: new Error('x') })
  assert.equal(owner.deny, false)
  const relay = guardFallbackDecision({ enabled: true, context: { isRelay: true, permission: 'danger-full-access' }, error: new Error('x') })
  assert.equal(relay.deny, true)
})
