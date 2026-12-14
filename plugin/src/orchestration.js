// 编排层纯决策函数：从 index.js 的装配逻辑里抽出，只做判断、不做 I/O。
// 目的：内核最关键的「派单调度」与「工具守卫」决策可以被单测直接覆盖（P2-9/P2-10）。
// 纪律：本文件只放纯决策；一切副作用（DB 读写、租约、事件、建申请、日志、RPC）留在 index.js。
//      抽取时逐行对照原实现，不改变任何判定顺序、消息文本与放行/拦截语义。
import { relayDenialMessage, relayToolAllowed, workerDenialMessage, workerToolAllowed } from './guard.js'
import { protectedBoundaryReason } from './protected.js'

/** 需要工人立即停手的任务状态（与 index.js 守卫原内联列表一致）。 */
export const STOP_STATUSES = ['cancelled', 'merged', 'blocked', 'done', 'failed']

/**
 * 派单决策（index.js dispatchOrQueue 的纯函数版，只决策不 I/O）。
 * 输入均为调用方已算好的事实：
 *   admission  decideAdmission() 的结果；null = 资源探测失败，不拦派单（与原 try/catch 行为一致）
 *   item       任务快照（至少含 id、laneId）
 *   lane       getLaneById() 的结果；null = 线不存在
 * 输出：
 *   { action:'queue', reason:'resource', detail }                          并发已满，排队等看门狗拉起
 *   { action:'queue', reason:'lane-busy', laneId, currentWorkitemId }      线被别的任务占着，线内串行排队
 *   { action:'dispatch', mode:'legacy' }                                   无线路由（历史任务/线不存在）
 *   { action:'dispatch', mode:'lane', lane }                               可派；调用方仍需 claimLane，占用失败则排队
 */
export function planDispatch({ admission = null, item = null, lane = null } = {}) {
  if (admission && admission.allow === false) {
    return { action: 'queue', reason: 'resource', detail: String(admission.reason || '') }
  }
  if (!item || !item.laneId || !lane) return { action: 'dispatch', mode: 'legacy' }
  if (lane.currentWorkitemId && lane.currentWorkitemId !== item.id) {
    return { action: 'queue', reason: 'lane-busy', laneId: lane.id, currentWorkitemId: lane.currentWorkitemId }
  }
  return { action: 'dispatch', mode: 'lane', lane }
}

/**
 * 工具守卫决策（index.js ctx.tools.guard 回调的纯函数版）。
 * 有副作用的输入全部由调用方先算好传入（保持原判定顺序）：
 *   worker                null = 非工人会话；否则 {
 *     status,               绑定任务当前状态（null = 没绑任务）
 *     takeover,             任务已终态时主人是否手动接管（manualTakeover，仅终态才需要算）
 *     leaseConflict,        文件写租约冲突 { holder, target }（null = 无冲突/不适用）
 *     hasGrant,             hasToolGrant()：该工具是否已有批准授权
 *     deletion,             analyzeDeletionCommand() 结果（bash/pwsh 才需要传）
 *     hasDeleteGrant,       对 file.delete 有有效批准（删除转审批建的申请就是这个名字）
 *     consumeDeleteGrant,   该批准是 once（只管一次）：放行后返回 consumedDeleteGrant，调用方负责把它用掉
 *   }
 *   isRelay               会话是否 Relay 预设
 * 返回：
 *   { verdict:'allow', audit? }                 放行；audit 非空时调用方要补 file.deleted 审计事件
 *   { verdict:'block', category, message, ... } 拦截；message 原样回给模型，category 供调用方打日志
 *   { verdict:'escalate', reason, targets }     删除需主人审批：调用方建工具申请后拼提示语
 * 本函数对任意输入都不抛异常；index.js 外层 catch 放行（fail-open）与抽取前行为一致。
 */
export function evaluateGuard({ toolName = '', args = null, worker = null, isRelay = false } = {}) {
  const name = String(toolName || '')
  if (worker) {
    const status = worker.status ? String(worker.status) : null
    // ① 任务已结束：工人默认必须停手；主人手动接管（批注、改稿）时放行
    if (status && STOP_STATUSES.includes(status) && !worker.takeover) {
      return { verdict: 'block', category: 'stop', status, message: '这个任务已经是 ' + status + ' 状态，立即停止，不要再调用任何工具，也不要继续修改系统或文件。' }
    }
    // ② 文件写租约：同路径同时只允许一个任务写（读不限）
    if (worker.leaseConflict) {
      const lc = worker.leaseConflict
      return {
        verdict: 'block', category: 'lease', holder: lc.holder, target: lc.target,
        message: '这个文件正被另一个任务（' + lc.holder + '）写入：' + lc.target + '。等它完成或换文件，不要强行覆盖。',
      }
    }
    // ③ 系统保护边界：写系统目录 / 提权命令，必须走工具申请
    const boundary = protectedBoundaryReason(name, args)
    if (boundary && !worker.hasGrant) {
      return {
        verdict: 'block', category: 'boundary', detail: boundary.detail,
        message: '这个操作触碰系统保护边界（' + boundary.detail + '）：工人不允许直接改系统目录/提权。' +
          '如果任务确实需要，先调 secretary_request_tool(tool="' + name + '", reason="需要修改系统配置") 申请，由主人单独批准。',
      }
    }
    // ④ 工人白名单：只放行干活类工具
    if (!workerToolAllowed(name) && !worker.hasGrant) {
      return { verdict: 'block', category: 'allowlist', message: workerDenialMessage(name) + ' 需要的话先调 secretary_request_tool 申请。' }
    }
    // ⑤ 删除护栏：deny 拦、escalate 转审批、allow 放行并带回审计信息
    const del = worker.deletion
    if (del && del.kind === 'delete') {
      if (del.action === 'deny') {
        return { verdict: 'block', category: 'delete-deny', reason: String(del.reason || ''), message: '删除被拒绝：' + del.reason + '。把要删的清单先发给主人确认，或改到工作区内。' }
      }
      if (del.action === 'escalate') {
        // 审批键对齐：删除转审批建的是 file.delete 申请；主人批准过（本任务 once 或本线 lane）就放行并留审计。
        // once 批准只管一次：告诉调用方用掉它（consumedDeleteGrant），下次再删要重新确认。
        if (worker.hasDeleteGrant) {
          const used = evaluateCommonChecks({ name, args, isRelay })
          if (used.verdict !== 'allow') return used
          return {
            verdict: 'allow',
            audit: { targets: Array.isArray(del.targets) ? del.targets : [], count: del.count || 0, bytes: del.bytes || 0 },
            ...(worker.consumeDeleteGrant ? { consumedDeleteGrant: true } : {}),
          }
        }
        return { verdict: 'escalate', reason: String(del.reason || ''), targets: Array.isArray(del.targets) ? del.targets : [] }
      }
      // allow：不直接返回，继续走后面的通用检查（与原实现的落穿一致），审计信息由调用方写事件
      const rest = evaluateCommonChecks({ name, args, isRelay })
      return rest.verdict === 'allow'
        ? { verdict: 'allow', audit: { targets: Array.isArray(del.targets) ? del.targets : [], count: del.count || 0, bytes: del.bytes || 0 } }
        : rest
    }
  }
  return evaluateCommonChecks({ name, args, isRelay })
}

/** 工人与 Relay 之外的通用检查：视频参数纠错 + Relay 白名单（顺序与原实现一致）。 */
function evaluateCommonChecks({ name, args, isRelay }) {
  // 视频类工具参数纠错：size 与 resolution/aspect_ratio 同时传会报协议冲突
  if (name === 'generate_video') {
    const va = args && typeof args === 'object' ? args : {}
    if (va.size && (va.resolution || va.aspect_ratio)) {
      return { verdict: 'block', category: 'video-args', message: 'generate_video 参数冲突：size 不能和 resolution / aspect_ratio 同时传。只传 size（如 "1280*720"）+ duration（如 5），其余参数省略。' }
    }
  }
  // Relay：只放行传话/交付类工具
  if (isRelay && !relayToolAllowed(name)) {
    return { verdict: 'block', category: 'relay', message: relayDenialMessage(name) }
  }
  return { verdict: 'allow' }
}

/**
 * 守卫异常时的兜底（fail-closed 灰度）：
 * 正常情况下守卫内部出错就放行（fail-open），避免误伤主人自己的会话；
 * 但工人/Relay 会话在「危险权限档」下出错时放行代价太大，改成拒绝并要求人工确认。
 *
 * 灰度方式：enabled 默认 false；tiers 默认只覆盖 danger-full-access。
 * 非工人/非 Relay 会话永远放行——主人自己的会话不能被守卫 bug 锁死。
 */
export function guardFallbackDecision({
  enabled = false,
  tiers = ['danger-full-access'],
  context = null,
  error = null,
} = {}) {
  if (!enabled) return { deny: false, reason: 'fail-closed 未开启' }
  const ctx = context || {}
  if (!ctx.isWorker && !ctx.isRelay) return { deny: false, reason: '非工人/Relay 会话，照常放行' }
  const list = Array.isArray(tiers) ? tiers.map(String) : []
  const permission = String(ctx.permission || '')
  if (list.length && !list.includes(permission)) {
    return { deny: false, reason: '权限档 ' + (permission || '(未知)') + ' 不在灰度范围 ' + list.join('/') }
  }
  return {
    deny: true,
    reason: '守卫判定异常（fail-closed 灰度：' + (permission || '未知档') + '）',
    message: '工具守卫判定异常，已按 fail-closed 拒绝这次调用（不是你的错）。' +
      '请先把要做的事写进 secretary_work_fail 的说明，等主人看过日志再继续；' +
      '错误：' + String((error && error.message) || error || '').slice(0, 200),
  }
}
