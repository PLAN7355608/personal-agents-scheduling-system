// 登记策略：一个会话能不能直接当工人，集中在这里判断（纯函数，好测）。
// 结论只有两种执行形态：
//   reuse = 直接复用这个会话当工人（要求工人预设；非工人预设硬来会没有 work_finish → 卡 running）
//   seed  = 把它的历史复制进一个全新工人会话，原会话一个字不动

export const ACTIVE_WINDOW_MS = 5 * 60 * 1000

export function decideAdoptMode({
  requestedMode = '',
  preset = null,
  workerPreset = 'secretary-worker',
  lastUserMessageAt = null,
  now = Date.now(),
  activeWindowMs = ACTIVE_WINDOW_MS,
  force = false,
} = {}) {
  const req = String(requestedMode || '').toLowerCase()
  const presetName = preset || '未知'
  const isWorker = !!preset && String(preset) === String(workerPreset)
  const recent = lastUserMessageAt != null && now - Number(lastUserMessageAt) <= activeWindowMs
  const activeHint = recent ? '（这个会话 ' + Math.round((now - Number(lastUserMessageAt)) / 60000) + ' 分钟前还有主人输入）' : ''

  if (req === 'seed') {
    return { ok: true, mode: 'seed', reason: '显式 seed：复制历史到新工人会话，原会话不动', warning: null }
  }

  if (req === 'reuse') {
    if (!isWorker && !force) {
      return {
        ok: false,
        mode: 'seed',
        reason: '这个会话的预设是「' + presetName + '」，不是工人预设（' + workerPreset + '）：直接复用没有 work_finish，任务会卡在 running。' +
          '用 mode=seed 复制一份工人会话；确实要硬来就加 force=true。',
      }
    }
    if (recent && !force) {
      return { ok: false, mode: 'seed', reason: '别抢正在聊的会话' + activeHint + '：改用 mode=seed 复制一份。' }
    }
    return {
      ok: true,
      mode: 'reuse',
      reason: isWorker ? '显式 reuse（工人预设）' : '显式 reuse + force（非工人预设）',
      warning: isWorker ? null : '非工人预设硬复用：它没有 secretary_work_finish，任务可能卡 running，需要人工收尾',
    }
  }

  // 默认策略：工人预设且不忙 → reuse；其它情况一律 seed
  if (!isWorker) {
    return { ok: true, mode: 'seed', reason: '非工人预设（' + presetName + '）默认 seed：复制历史，原会话不动', warning: null }
  }
  if (recent) {
    return { ok: true, mode: 'seed', reason: '会话最近还有人在聊' + activeHint + '，默认改成 seed 避免抢会话', warning: null }
  }
  return { ok: true, mode: 'reuse', reason: '工人预设且空闲，默认复用', warning: null }
}
