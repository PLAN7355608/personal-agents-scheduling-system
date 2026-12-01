// 进度/心跳判定：决定「这个任务到底是死了还是在慢慢干」。
// 原则：进度来自**可观测的事实**（账本新事件、工人会话日志在增长），不靠工人主动上报；
// 工人也可以调 secretary_heartbeat 主动报一声（可选，不是前提）。
import { statSync } from 'node:fs'
import { findSessionLog } from './session-store.js'

export const MIN_THRESHOLD_MS = 3 * 60 * 1000
export const MAX_THRESHOLD_MS = 15 * 60 * 1000

/**
 * 阈值：按这条线最近几步的间隔自适应，夹在 3~15 分钟。
 * 没数据就用上限（保守，宁可晚点判死也不误杀）。
 */
export function progressThresholdMs({ p50StepGapMs = null, factor = 3, min = MIN_THRESHOLD_MS, max = MAX_THRESHOLD_MS } = {}) {
  const gap = Number(p50StepGapMs)
  if (!Number.isFinite(gap) || gap <= 0) return max
  return Math.min(max, Math.max(min, gap * factor))
}

/** 中位数（用于「最近的步间隔」）。 */
export function median(nums) {
  const arr = (nums || []).filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b)
  if (!arr.length) return null
  const mid = Math.floor(arr.length / 2)
  return arr.length % 2 ? arr[mid] : Math.round((arr[mid - 1] + arr[mid]) / 2)
}

/**
 * 判定一个 running 任务是不是该收掉。
 * @returns {{ stale:boolean, reason:string|null, idleMs:number }}
 */
export function probeProgress({
  lastProgressAt = 0,
  dispatchedAt = 0,
  now = Date.now(),
  thresholdMs = MAX_THRESHOLD_MS,
  absoluteCapMs = 2 * 3600 * 1000,
} = {}) {
  const last = Math.max(Number(lastProgressAt) || 0, Number(dispatchedAt) || 0)
  const idleMs = now - last
  if (absoluteCapMs > 0 && dispatchedAt && now - dispatchedAt > absoluteCapMs) {
    return { stale: true, reason: '超过绝对上限（' + Math.round(absoluteCapMs / 60000) + ' 分钟）', idleMs, kind: 'absolute' }
  }
  if (!last) return { stale: false, reason: null, idleMs }
  if (idleMs > thresholdMs) {
    return {
      stale: true,
      reason: '无进展 ' + Math.round(idleMs / 60000) + ' 分钟（阈值 ' + Math.round(thresholdMs / 60000) + ' 分钟）',
      idleMs,
      kind: 'stale',
    }
  }
  return { stale: false, reason: null, idleMs }
}

/** 工人会话日志的最后写入时间（作进度信号之一；拿不到就 null）。 */
export function sessionLogMtime(sessionId) {
  if (!sessionId) return null
  try {
    const file = findSessionLog(sessionId)
    if (!file) return null
    return statSync(file).mtimeMs
  } catch {
    return null
  }
}

/**
 * 这条线最近几步的平均间隔（毫秒）：取最近 N 个终态任务的 worker.tool 时间戳，
 * 算相邻间隔的中位数。没有样本返回 null。
 */
export function laneStepGapMs(db, laneId, { sampleTasks = 5 } = {}) {
  if (!laneId) return null
  try {
    const rows = db.prepare(
      `SELECT e.ts AS ts FROM events e
         JOIN workitems w ON w.id = e.workitem_id
        WHERE w.lane_id = ? AND e.type = 'worker.tool'
        ORDER BY e.ts DESC LIMIT ?`,
    ).all(laneId, Math.max(2, sampleTasks * 20))
    const gaps = []
    for (let i = 1; i < rows.length; i += 1) {
      const gap = Number(rows[i - 1].ts) - Number(rows[i].ts)
      if (gap > 0 && gap < 3600000) gaps.push(gap)
    }
    return median(gaps)
  } catch {
    return null
  }
}
