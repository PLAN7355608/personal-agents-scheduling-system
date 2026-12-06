// 账本保留策略：明细会过期，结论不过期。
// 做法：任务终态 N 天后，把它高频低价值的明细事件聚合成一条 item.trace.rollup，
// 再删掉明细行。账本仍然 append-only——rollup 是新事件，「明细已归档」也是事实。
import { appendEvent } from './events.js'
import { EVENT_TYPE } from './types.js'

/** 会在聚合时被删掉的明细事件类型（不含 item.* 状态/验收/审批/授权/审计）。 */
export const PURGEABLE_TYPES = [
  'worker.tool',
  'worker.tool.start',
  'worker.user_message',
  'delivery.decided',
  'delivery.pending',
  'lane.routed',
  // item.metrics 故意不在这里：rebuildProjection 要靠它重建 workitems.metrics，
  // 明细一旦删掉指标就永久消失（测试环境周报 2026-12-06 实测：19 个任务已经中招）。
  // 它每个任务只有一条，留着成本极低，丢投影依据的代价很高。
]

/** 运维噪音（不属于任何任务）：只按天数清，不聚合。 */
export const OPS_NOISE_TYPES = [
  'kernel.started',
  'resource.sample',
  'session.error',
  'channel.health',
]

function placeholders(list) {
  return list.map(() => '?').join(',')
}

/**
 * 找可以聚合的任务：终态、updated_at 早于 cutoff、且还有可删的明细事件。
 * @returns {Array<{id:string, detailCount:number}>}
 */
export function findRollupCandidates(db, { olderThanMs = 7 * 86400000, now = Date.now(), limit = 200 } = {}) {
  const cutoff = now - olderThanMs
  const rows = db.prepare(
    `SELECT w.id AS id, COUNT(e.seq) AS detailCount
       FROM workitems w
       JOIN events e ON e.workitem_id = w.id
      WHERE w.status IN ('done','failed','cancelled','merged')
        AND w.updated_at < ?
        AND e.type IN (${placeholders(PURGEABLE_TYPES)})
      GROUP BY w.id
      HAVING detailCount > 0
      ORDER BY w.updated_at ASC
      LIMIT ?`,
  ).all(cutoff, ...PURGEABLE_TYPES, limit)
  return rows.map((r) => ({ id: r.id, detailCount: Number(r.detailCount) }))
}

/** 一个任务明细事件的统计（写进 rollup 事件用）。 */
export function summarizeDetails(db, workitemId) {
  const rows = db.prepare(
    `SELECT type, payload FROM events WHERE workitem_id = ? AND type IN (${placeholders(PURGEABLE_TYPES)})`,
  ).all(workitemId, ...PURGEABLE_TYPES)
  const tools = {}
  let toolCalls = 0
  let toolErrors = 0
  let userMessages = 0
  for (const r of rows) {
    if (r.type === 'worker.user_message') { userMessages += 1; continue }
    if (r.type !== 'worker.tool') continue
    toolCalls += 1
    try {
      const p = JSON.parse(r.payload)
      const name = String(p.tool || 'unknown')
      tools[name] = (tools[name] || 0) + 1
      if (p.ok === false) toolErrors += 1
    } catch { /* 坏行忽略 */ }
  }
  return {
    detailEvents: rows.length,
    toolCalls,
    toolErrors,
    userMessages,
    topTools: Object.entries(tools).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, n]) => ({ name, n })),
  }
}

/**
 * 把候选任务的明细聚合成 rollup 并删除明细。
 * @returns {{rolled:number, deleted:number, events:number}}
 */
export function applyRollup(db, { candidates = [], ownerId = 'owner', now = Date.now(), dryRun = false } = {}) {
  let rolled = 0
  let deleted = 0
  for (const c of candidates) {
    const summary = summarizeDetails(db, c.id)
    if (!summary.detailEvents) continue
    if (dryRun) { rolled += 1; deleted += summary.detailEvents; continue }
    appendEvent(db, {
      type: EVENT_TYPE.ITEM_TRACE_ROLLUP,
      ownerId,
      workitemId: c.id,
      actor: 'kernel',
      ts: now,
      payload: { ...summary, rolledAt: now, reason: '明细超过保留期，已聚合' },
    })
    const r = db.prepare(
      `DELETE FROM events WHERE workitem_id = ? AND type IN (${placeholders(PURGEABLE_TYPES)})`,
    ).run(c.id, ...PURGEABLE_TYPES)
    rolled += 1
    deleted += Number(r.changes || 0)
  }
  return { rolled, deleted, events: 0 }
}

/** 清运维噪音（按天数，不聚合）。 */
export function purgeOpsNoise(db, { olderThanMs = 30 * 86400000, now = Date.now(), dryRun = false } = {}) {
  const cutoff = now - olderThanMs
  const n = db.prepare(
    `SELECT COUNT(*) AS n FROM events WHERE type IN (${placeholders(OPS_NOISE_TYPES)}) AND ts < ?`,
  ).get(...OPS_NOISE_TYPES, cutoff).n
  if (dryRun || !n) return { deleted: Number(n || 0) }
  db.prepare(`DELETE FROM events WHERE type IN (${placeholders(OPS_NOISE_TYPES)}) AND ts < ?`).run(...OPS_NOISE_TYPES, cutoff)
  return { deleted: Number(n) }
}

/** 账本体量与最老事件（给 /status 和面板告警）。 */
export function ledgerStats(db, { now = Date.now() } = {}) {
  const events = db.prepare('SELECT COUNT(*) AS n FROM events').get().n
  const oldest = db.prepare('SELECT MIN(ts) AS ts FROM events').get().ts
  const rollups = db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'item.trace.rollup'").get().n
  return {
    events: Number(events || 0),
    rollups: Number(rollups || 0),
    oldestEventAt: oldest ? Number(oldest) : null,
    oldestAgeDays: oldest ? Math.round(((now - Number(oldest)) / 86400000) * 10) / 10 : null,
  }
}

/**
 * 一次完整的保留作业：聚合明细 + 清运维噪音。
 * 由看门狗每天跑一次（也可以命令行手动跑）。
 */
export function runRetention(db, {
  ownerId = 'owner',
  detailDays = 7,
  opsDays = 30,
  now = Date.now(),
  dryRun = false,
  limit = 200,
} = {}) {
  const candidates = findRollupCandidates(db, { olderThanMs: detailDays * 86400000, now, limit })
  const rolled = applyRollup(db, { candidates, ownerId, now, dryRun })
  const noise = purgeOpsNoise(db, { olderThanMs: opsDays * 86400000, now, dryRun })
  if (!dryRun && (rolled.rolled || noise.deleted)) {
    try {
      appendEvent(db, {
        type: EVENT_TYPE.LEDGER_COMPACTED,
        ownerId,
        actor: 'kernel',
        ts: now,
        payload: { rolledTasks: rolled.rolled, deletedDetailEvents: rolled.deleted, deletedOpsNoise: noise.deleted, detailDays, opsDays },
      })
    } catch { /* 记不了就算了，别把作业搞挂 */ }
  }
  return {
    candidates: candidates.length,
    rolledTasks: rolled.rolled,
    deletedDetailEvents: rolled.deleted,
    deletedOpsNoise: noise.deleted,
    dryRun,
  }
}
