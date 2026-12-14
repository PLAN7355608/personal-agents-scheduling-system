import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../src/db.js'
import { appendEvent } from '../../src/events.js'
import { backupNow, backupStatus, newestBackup, rotateBackups } from '../../src/backup.js'

const DAY = 86400000

test('备份：VACUUM INTO 出快照，能读、条数对得上', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bk-'))
  try {
    const db = openDb()
    appendEvent(db, { type: 'kernel.started', ownerId: 'owner', actor: 'kernel', payload: {} })
    const r = backupNow(db, { dir })
    assert.equal(r.ok, true, r.error)
    assert.ok(r.bytes > 0)
    assert.equal(r.counts.events, r.counts.sourceEvents)
    assert.ok(newestBackup(dir))
    const st = backupStatus(dir)
    assert.equal(st.has, true)
    assert.ok(st.sizeMB >= 0)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('轮转：7 天内全留；更早的只留周一和 1 号；其余删掉', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bk2-'))
  try {
    mkdirSync(dir, { recursive: true })
    // 用「本地时间」构造（rotateBackups 按文件名里的本地日期判断周一/1 号）：
    // 不用 +08:00 绝对时刻，否则 UTC 机器上会错日（2026-10-01T03:00+08:00 在 UTC 是 9 月 30 日）。
    const now = new Date(2026, 11, 1, 10, 0, 0).getTime() // 2026-12-01 本地 10:00（周二）
    const mk = (ts) => {
      const d = new Date(ts)
      const p = (n) => String(n).padStart(2, '0')
      const name = 'secretary-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + '.db'
      writeFileSync(join(dir, name), 'x')
      return name
    }
    const recent = mk(now - 2 * DAY)                              // 留（7 天内）
    const oldWed = mk(new Date(2026, 10, 11, 10, 0, 0).getTime()) // 删（11-11 周三，非周一非 1 号）
    const oldMonday = mk(new Date(2026, 10, 9, 10, 0, 0).getTime())  // 留（11-09 周一）
    const oldFirst = mk(new Date(2026, 9, 1, 10, 0, 0).getTime())    // 留（10-01 1 号）
    const r = rotateBackups(dir, { now, keepDays: 7 })
    assert.ok(r.files.includes(recent))
    assert.ok(r.files.includes(oldMonday))
    assert.ok(r.files.includes(oldFirst))
    assert.equal(r.files.includes(oldWed), false)
    assert.ok(r.deleted >= 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('备份状态：没有备份时 has=false；过期能算出来', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bk3-'))
  try {
    assert.equal(backupStatus(dir).has, false)
    const name = 'secretary-20261130-0300.db'
    writeFileSync(join(dir, name), 'x')
    const old = new Date(Date.now() - 40 * 3600 * 1000)
    utimesSync(join(dir, name), old, old)
    const st = backupStatus(dir)
    assert.equal(st.has, true)
    assert.ok(st.ageHours > 36)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
