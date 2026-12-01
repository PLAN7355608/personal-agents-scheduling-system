// 备份：VACUUM INTO 出一份一致性快照，校验后轮转保留。
// 为什么不是直接拷文件：库是 WAL 模式，拷 .db 会漏掉未 checkpoint 的 WAL，VACUUM INTO 是原子的。
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const DAY = 86400000

function stamp(now) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes())
}

function countOf(file, table) {
  const db = new DatabaseSync(file)
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n || 0)
  } finally {
    db.close()
  }
}

function integrityOf(file) {
  const db = new DatabaseSync(file)
  try {
    const rows = db.prepare('PRAGMA integrity_check').all()
    const text = rows.map((r) => String(Object.values(r)[0] || '')).join(';')
    return { ok: /^ok$/i.test(text.trim()), detail: text.slice(0, 200) }
  } finally {
    db.close()
  }
}

/**
 * 跑一次备份。
 * @returns {{ok:boolean, file:string|null, bytes:number, integrity:string, counts:object, error?:string}}
 */
export function backupNow(db, { dir, now = Date.now() } = {}) {
  const target = dir || join(process.env.USERPROFILE || '.', '.dsh', 'secretary', 'backups', 'daily')
  mkdirSync(target, { recursive: true })
  const file = join(target, 'secretary-' + stamp(now) + '.db')
  try {
    if (existsSync(file)) unlinkSync(file)
    // 注意：VACUUM INTO 的路径要用正斜杠，Windows 反斜杠会被 SQLite 当转义
    db.exec("VACUUM INTO '" + file.replace(/\\/g, '/').replace(/'/g, "''") + "'")
    const integrity = integrityOf(file)
    const srcEvents = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n || 0)
    const bakEvents = countOf(file, 'events')
    const srcItems = Number(db.prepare('SELECT COUNT(*) AS n FROM workitems').get().n || 0)
    const bakItems = countOf(file, 'workitems')
    const counts = { events: bakEvents, workitems: bakItems, sourceEvents: srcEvents, sourceWorkitems: srcItems }
    const consistent = integrity.ok && bakEvents >= srcEvents - 2 && bakItems === srcItems
    return {
      ok: consistent,
      file,
      bytes: statSync(file).size,
      integrity: integrity.detail,
      counts,
      error: consistent ? undefined : '校验不一致（events ' + bakEvents + '/' + srcEvents + '，workitems ' + bakItems + '/' + srcItems + '）',
    }
  } catch (err) {
    return { ok: false, file: null, bytes: 0, integrity: 'n/a', counts: {}, error: String((err && err.message) || err) }
  }
}

/**
 * 轮转：最近 keepDays 天全留；更早的只留「每周一」和「每月 1 号」，再老的删。
 * @returns {{kept:number, deleted:number, files:string[]}}
 */
export function rotateBackups(dir, { now = Date.now(), keepDays = 7 } = {}) {
  if (!existsSync(dir)) return { kept: 0, deleted: 0, files: [] }
  const files = readdirSync(dir).filter((f) => /^secretary-\d{8}-\d{4}\.db$/.test(f)).sort()
  const cutoff = now - keepDays * DAY
  let deleted = 0
  const kept = []
  for (const f of files) {
    const full = join(dir, f)
    const m = /^secretary-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})\.db$/.exec(f)
    if (!m) continue
    const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime()
    const isMonday = new Date(ts).getDay() === 1
    const isMonthFirst = Number(m[3]) === 1
    const keep = ts > cutoff || isMonday || isMonthFirst
    if (keep) kept.push(f)
    else { try { unlinkSync(full); deleted += 1 } catch { /* ignore */ } }
  }
  return { kept: kept.length, deleted, files: kept }
}

/** 最新一份可用备份（给 /status 和恢复演练用）。 */
export function newestBackup(dir) {
  if (!existsSync(dir)) return null
  const files = readdirSync(dir).filter((f) => /^secretary-\d{8}-\d{4}\.db$/.test(f)).sort()
  if (!files.length) return null
  const file = join(dir, files[files.length - 1])
  const st = statSync(file)
  return { file, bytes: st.size, at: st.mtimeMs }
}

/** 备份现状（/status 用）。 */
export function backupStatus(dir, { now = Date.now() } = {}) {
  const newest = newestBackup(dir)
  if (!newest) return { has: false, ageHours: null, lastAt: null, file: null, sizeMB: 0 }
  return {
    has: true,
    ageHours: Math.round(((now - newest.at) / 3600000) * 10) / 10,
    lastAt: newest.at,
    file: newest.file,
    sizeMB: Math.round((newest.bytes / 1024 / 1024) * 10) / 10,
  }
}
