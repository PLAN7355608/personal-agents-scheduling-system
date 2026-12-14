// 定时层最小冒烟（周报 2026-12-14 · QA P2，风险 14：定时层 16 天零使用、补跑无界、catchup 死字段）。
// 基础建计划/幂等认领/arm 已在 scheduler.test.mjs；这里补：
//   1) 停机补跑语义：catchup='skip'（默认）有界——认领一次后跳到未来，不逐格重放；
//      catchup='all' 保留逐格重放（显式选择）。修复前 skip 也是无界（回拨 1 小时连续 8 次认领仍在过去）。
//   2) every 装配链：建计划→看门狗 tick 触发→建任务→终态（at/after_task 链见 assembly-integration 与 scheduler.test）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/db.js'
import { claimOccurrence, createSchedule, dueSchedules, getSchedule, occurrenceCount } from '../../src/scheduler.js'
import { nextCronAt } from '../../src/cron.js'
import { bootKernel, settle } from '../helpers/assembly.mjs'

const T0 = Date.parse('2026-12-14T10:00:00Z') // 18:00 Asia/Shanghai
const tpl = { text: '定时研究：只回复一个词：甲。然后 secretary_work_finish。', topic: 'research' }

test('定时冒烟：停机 1 小时 + 5 分钟 cron，catchup=skip 认领一次即跳到未来（有界补跑）', () => {
  const db = openDb()
  const s = createSchedule(db, { title: '每5分钟', kind: 'every', cron: '*/5 * * * *', tz: 'Asia/Shanghai', template: tpl, now: T0 })
  const downtime = T0 + 3600 * 1000 // 停机 1 小时后回来
  const due = dueSchedules(db, { now: downtime })
  assert.equal(due.length, 1)
  const claim = claimOccurrence(db, s, { now: downtime })
  assert.equal(claim.claimed, true)
  const after = getSchedule(db, s.id)
  // 关键断言：下一次必须落在未来（修复前：next_run_at 仍在过去，会连续认领 8+ 次）
  assert.ok(after.nextRunAt > downtime, 'skip 语义：补跑一次后必须跳到 now 之后的第一格')
  assert.ok(after.nextRunAt <= downtime + 5 * 60 * 1000, '跳到的格子不应超过一个 cron 间隔')
  assert.equal(dueSchedules(db, { now: downtime }).length, 0, '同一时刻不再有待补跑的格子')
  assert.equal(occurrenceCount(db, s.id), 1, '停机 1 小时只补跑 1 次，不是 12 次')
  db.close()
})

test('定时冒烟：catchup=all 显式选择逐格重放（语义写死，防止被悄悄改掉）', () => {
  const db = openDb()
  const s = createSchedule(db, { title: '每5分钟全补', kind: 'every', cron: '*/5 * * * *', tz: 'Asia/Shanghai', catchup: 'all', template: tpl, now: T0 })
  const downtime = T0 + 3600 * 1000
  const claim = claimOccurrence(db, s, { now: downtime })
  assert.equal(claim.claimed, true)
  const after = getSchedule(db, s.id)
  // all：从旧格子逐格推进（下一次仍在过去，直到追平）——这是显式选择的行为
  assert.ok(after.nextRunAt <= downtime)
  assert.equal(after.nextRunAt, claim.scheduledFor + 5 * 60 * 1000)
  db.close()
})

test('定时冒烟：正常节奏（无停机）skip 不影响逐格推进；同一格重复认领幂等', () => {
  const db = openDb()
  const s = createSchedule(db, { title: '每5分钟', kind: 'every', cron: '*/5 * * * *', tz: 'Asia/Shanghai', template: tpl, now: T0 })
  const t1 = s.nextRunAt
  const c1 = claimOccurrence(db, s, { now: t1 }) // 准点触发，无停机
  assert.equal(c1.claimed, true)
  assert.equal(getSchedule(db, s.id).nextRunAt, t1 + 5 * 60 * 1000, '准点时照常推进一格')
  const c2 = claimOccurrence(db, s, { now: t1 + 1000 }) // 旧快照重复认领
  assert.equal(c2.claimed, false)
  assert.equal(occurrenceCount(db, s.id), 1)
  db.close()
})

test('定时冒烟（装配）：every 计划到点→tick 建任务派单→finish 终态→下一格仍在未来', async () => {
  const h = await bootKernel()
  try {
    const add = await h.callTool('secretary_schedule', { action: 'add', kind: 'every', cron: '* * * * *', tz: 'Asia/Shanghai', title: '每分钟冒烟', text: tpl.text, topic: 'chat' })
    assert.equal(add.ok, true, JSON.stringify(add))
    const schId = add.schedule.id
    // 把 next_run_at 拨到 1 秒前（模拟到点；不真等一分钟）
    h.db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(Date.now() - 1000, schId)
    await h.tickWatchdog()
    await settle(150)
    const occ = h.db.prepare('SELECT * FROM occurrences WHERE schedule_id = ? ORDER BY fired_at DESC LIMIT 1').get(schId)
    assert.ok(occ && occ.workitem_id, '触发应建出任务并挂到 occurrence')
    const row = h.db.prepare('SELECT * FROM workitems WHERE id = ?').get(occ.workitem_id)
    assert.equal(row.origin, 'schedule')
    assert.equal(row.status, 'running')
    const fin = await h.callTool('secretary_work_finish', { workitem_id: occ.workitem_id, result: '甲', evidence: 'text|conversation|甲' }, h.workerExec(row.session_id))
    assert.equal(fin.ok, true, JSON.stringify(fin))
    assert.equal(fin.status, 'done')
    const sch = getSchedule(h.db, schId)
    assert.equal(sch.status, 'active', 'every 触发后仍是 active')
    assert.ok(sch.nextRunAt > Date.now() - 5000, '下一格应在未来（skip 有界）')
  } finally { h.dispose() }
})

test('定时冒烟：cron 换算边界（*/5 严格大于 from；每日 20:00 上海时区）', () => {
  const from = Date.parse('2026-12-14T10:00:00Z') // 18:00 上海
  const next = nextCronAt({ cron: '*/5 * * * *', tz: 'Asia/Shanghai', from })
  assert.equal(next, from + 5 * 60 * 1000)
  const daily = nextCronAt({ cron: '0 20 * * *', tz: 'Asia/Shanghai', from })
  assert.equal(new Date(daily).toISOString(), '2026-12-14T12:00:00.000Z') // 20:00 上海 = 12:00 UTC
})
