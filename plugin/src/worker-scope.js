// 会话归属：worker 会话只能 finish/fail 自己绑定（sessions.workitem_id）的任务。
// 纯函数，方便单测；index.js 的 workerScopeOf 也复用 resolveWorkerScope 查绑定。
import { getWorkItem } from './workitems.js'

/** 从会话 id 解析它绑定的任务与线。没绑定/查不到时返回全 null。 */
export function resolveWorkerScope(db, sessionId) {
  if (!sessionId) return { sessionId: null, workitemId: null, laneId: null }
  try {
    const row = db.prepare("SELECT workitem_id FROM sessions WHERE id = ? AND role = 'worker' ORDER BY rowid DESC LIMIT 1").get(sessionId)
    const w = row && row.workitem_id ? getWorkItem(db, row.workitem_id) : null
    return { sessionId, workitemId: row ? row.workitem_id : null, laneId: w ? w.laneId : null }
  } catch {
    return { sessionId, workitemId: null, laneId: null }
  }
}

/** 归属校验：scope.workitemId 必须等于要结单的任务 id，否则拒绝。 */
export function checkWorkerOwnership(scope, workitemId) {
  if (!scope || !scope.workitemId || scope.workitemId !== workitemId) {
    return {
      ok: false,
      reason: '会话归属不符：当前会话绑定任务 ' + (scope && scope.workitemId ? scope.workitemId : '(无)') + '，不能结单 ' + workitemId,
    }
  }
  return { ok: true }
}
