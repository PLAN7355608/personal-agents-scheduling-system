// 会话目录：把「本机有哪些会话」整理成给人和前端都能用的一张表。
// 只读；登记/注销在 lanes/adopt 那条路上做。
import { scanSessionHeaders, sessionAgeDays } from './session-store.js'

export function describeSessions(db, {
  limit = 20,
  unregistered = false,
  q = '',
  hours = 0,
  current = '',
  workerPreset = 'secretary-worker',
  now = Date.now(),
} = {}) {
  const needle = String(q || '').trim().toLowerCase()
  const cutoff = Number(hours) > 0 ? now - Number(hours) * 3600000 : 0
  const rows = scanSessionHeaders({ limit: 300 })
  const regs = db.prepare('SELECT id, session_id, label FROM lanes WHERE session_id IS NOT NULL').all()
  const regMap = new Map(regs.map((r) => [r.session_id, r]))
  const out = []
  for (const s of rows) {
    if (cutoff && s.lastActiveAt < cutoff) continue
    const reg = regMap.get(s.sessionId) || null
    if (unregistered && reg) continue
    if (needle) {
      const hay = (s.sessionId + ' ' + (s.cwd || '') + ' ' + (s.agentPreset || '')).toLowerCase()
      if (!hay.includes(needle)) continue
    }
    const age = sessionAgeDays(s.createdAt, now)
    out.push({
      sessionId: s.sessionId,
      preset: s.agentPreset || null,
      isWorkerPreset: (s.agentPreset || '') === workerPreset,
      isCurrent: current === s.sessionId,
      cwd: s.cwd || null,
      createdAt: s.createdAt || null,
      ageDays: age == null ? null : Math.round(age * 10) / 10,
      lastActiveAt: s.lastActiveAt,
      idleMinutes: Math.round((now - s.lastActiveAt) / 60000),
      sizeMB: Math.round((s.sizeBytes / 1024 / 1024) * 10) / 10,
      registered: reg ? { laneId: reg.id, label: reg.label } : null,
    })
    if (out.length >= Math.max(1, Number(limit) || 20)) break
  }
  return { sessions: out, unregisteredCount: out.filter((s) => !s.registered).length }
}
