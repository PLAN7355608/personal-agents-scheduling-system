// 敏感信息处理：写入时打码 + 事后可检索的擦除。
// 原则：凭据类一律打码（保留 sha 前缀便于核对），人名/正文不动——那是主人自己的业务内容，
// 交给访问分级和保留期处理，脚本不要自作聪明替换人名。
import { createHash } from 'node:crypto'

const SECRET_PATTERNS = [
  // API key / token 形态
  /\bsk-[A-Za-z0-9._-]{12,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  // JWT（三段 base64url）
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  // key=value 形式的口令
  // 只认「像值」的 ASCII（避免中文散文里提一句 token= 就误报）
  /\b[A-Za-z0-9_]*(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9._\-\/+=]{6,}/gi,
  // 私钥块
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
]

export function hasSecret(text) {
  const s = String(text || '')
  if (!s) return false
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0
    if (re.test(s)) return true
  }
  return false
}

/** 打码：把命中片段换成 [已打码:sha=xxxxxxxx]（保留前 8 位 sha，方便核对一致性）。 */
export function scrubText(text) {
  let out = String(text == null ? '' : text)
  if (!out) return out
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0
    out = out.replace(re, (m) => {
      const sha = createHash('sha256').update(m).digest('hex').slice(0, 8)
      return '[已打码:sha=' + sha + ']'
    })
  }
  return out
}

/** 递归打码任意 JSON 值（只处理字符串，数字/布尔原样）。 */
export function scrubValue(value) {
  if (typeof value === 'string') return scrubText(value)
  if (Array.isArray(value)) return value.map((v) => scrubValue(v))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = scrubValue(v)
    return out
  }
  return value
}

/**
 * 扫一遍账本，找出含凭据形态的事件/任务（只读）。
 * @returns {Array<{kind:'event'|'workitem', id:string, workitemId:string|null, preview:string}>}
 */
export function scanLedger(db, { since = null, before = null, workitemId = null, q = null, limit = 50 } = {}) {
  const where = ['1 = 1']
  const args = []
  if (since) { where.push('ts >= ?'); args.push(Number(since)) }
  if (before) { where.push('ts < ?'); args.push(Number(before)) }
  if (workitemId) { where.push('workitem_id = ?'); args.push(String(workitemId)) }
  if (q) { where.push('payload LIKE ?'); args.push('%' + String(q) + '%') }
  const rows = db.prepare(`SELECT id, workitem_id, type, payload FROM events WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`).all(...args, Math.max(1, Math.min(2000, Number(limit) || 50) * 20))
  const hits = []
  for (const r of rows) {
    const before = String(r.payload || '')
    if (!hasSecret(before)) continue
    const after = scrubText(before)
    hits.push({ kind: 'event', id: r.id, workitemId: r.workitem_id, type: r.type, preview: diffPreview(before, after) })
    if (hits.length >= (Number(limit) || 50)) break
  }
  // 任务原文
  const wArgs = []
  const wWhere = ['1 = 1']
  if (workitemId) { wWhere.push('id = ?'); wArgs.push(String(workitemId)) }
  for (const w of db.prepare(`SELECT id, intent, result FROM workitems WHERE ${wWhere.join(' AND ')} ORDER BY updated_at DESC LIMIT 500`).all(...wArgs)) {
    if (hasSecret(w.intent) || hasSecret(w.result)) {
      hits.push({ kind: 'workitem', id: w.id, workitemId: w.id, preview: diffPreview(String(w.intent || '') + ' ' + String(w.result || ''), scrubText(String(w.intent || '') + ' ' + scrubText(String(w.result || '')))) })
      if (hits.length >= (Number(limit) || 50) * 2) break
    }
  }
  return hits
}

function diffPreview(before, after) {
  const i = before.split('').findIndex((ch, idx) => (after[idx] || '') !== ch)
  const pos = i < 0 ? 0 : Math.max(0, i - 20)
  return String(before).slice(pos, pos + 80).replace(/\s+/g, ' ')
}

/**
 * 真擦除：把命中事件 payload / 任务原文打码（不删行，写 ledger.scrubbed 留痕）。
 * @returns {{events:number, workitems:number}}
 */
export function scrubLedger(db, { since = null, before = null, workitemId = null, q = null, limit = 500 } = {}) {
  const where = ['1 = 1']
  const args = []
  if (since) { where.push('ts >= ?'); args.push(Number(since)) }
  if (before) { where.push('ts < ?'); args.push(Number(before)) }
  if (workitemId) { where.push('workitem_id = ?'); args.push(String(workitemId)) }
  if (q) { where.push('payload LIKE ?'); args.push('%' + String(q) + '%') }
  const rows = db.prepare(`SELECT id, payload FROM events WHERE ${where.join(' AND ')} LIMIT ?`).all(...args, Math.max(1, Math.min(5000, Number(limit) || 500)))
  let events = 0
  for (const r of rows) {
    const before = String(r.payload || '')
    if (!hasSecret(before)) continue
    const after = scrubText(before)
    if (after === before) continue
    db.prepare('UPDATE events SET payload = ? WHERE id = ?').run(after, r.id)
    events += 1
  }
  let workitems = 0
  for (const w of db.prepare('SELECT id, intent, result FROM workitems').all()) {
    const intent = String(w.intent || '')
    const result = String(w.result || '')
    const ni = hasSecret(intent) ? scrubText(intent) : intent
    const nr = hasSecret(result) ? scrubText(result) : result
    if (ni === intent && nr === result) continue
    db.prepare('UPDATE workitems SET intent = ?, result = ? WHERE id = ?').run(ni, nr, w.id)
    workitems += 1
  }
  return { events, workitems }
}


