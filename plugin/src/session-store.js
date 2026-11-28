// 读取 DSH 会话日志（只读）：找文件、读头、读全部事件。
// 用于「老会话登记」：检查它是什么预设、把它的事件 seed 进新工人会话。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function dshSessionsRoot() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'sessions')
}

/** 在所有 profile 目录里找某会话的最新日志文件。 */
export function findSessionLog(sessionId) {
  const root = dshSessionsRoot()
  if (!existsSync(root)) return null
  let best = null
  for (const profile of readdirSync(root)) {
    const dir = join(root, profile, sessionId)
    if (!existsSync(dir)) continue
    const files = readdirSync(dir).filter((f) => f.startsWith('session.v') && f.endsWith('.jsonl.zstd'))
    if (!files.length) continue
    const file = join(dir, files[files.length - 1])
    const mtime = statSync(file).mtimeMs
    if (!best || mtime > best.mtime) best = { file, mtime, profile }
  }
  return best ? best.file : null
}

function decodeAllFrames(file) {
  const raw = readFileSync(file)
  const starts = []
  for (let i = 0; i + 4 <= raw.length; i += 1) {
    if (raw[i] === MAGIC[0] && raw[i + 1] === MAGIC[1] && raw[i + 2] === MAGIC[2] && raw[i + 3] === MAGIC[3]) starts.push(i)
  }
  if (!starts.length) throw new Error('不是 zstd 会话日志：' + file)
  const parts = []
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : raw.length
    try { parts.push(zstdDecompressSync(raw.subarray(starts[i], end))) } catch { /* 假魔数跳过 */ }
  }
  return Buffer.concat(parts).toString('utf8')
}

/** 读会话头（创建时的 preset / cwd / 时间）。 */
export function readSessionHeader(sessionId) {
  const file = findSessionLog(sessionId)
  if (!file) return null
  const text = decodeAllFrames(file)
  const line = text.split('\n').find((l) => l.trim())
  if (!line) return null
  const head = JSON.parse(line)
  return {
    id: head.id || sessionId,
    createdAt: head.createdAt || 0,
    cwd: head.cwd || null,
    agentPreset: head.agentPreset || null,
    version: head.version || null,
    file,
  }
}

/** 读全部事件（seed 用）。坏行跳过。 */
export function readSessionEvents(sessionId) {
  const file = findSessionLog(sessionId)
  if (!file) return { events: [], header: null }
  const text = decodeAllFrames(file)
  const events = []
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try {
      const obj = JSON.parse(s)
      if (obj && obj.type && obj.type !== 'session') events.push(obj)
    } catch { /* 跳过坏行 */ }
  }
  return { events, header: readSessionHeader(sessionId) }
}

/** 工人资格检查：只有 worker 预设的会话默认能直接当工人。 */
export function vetWorkerPreset(preset, { workerPreset = 'secretary-worker', force = false } = {}) {
  const p = String(preset || '')
  if (p === workerPreset) return { ok: true, reason: '预设匹配' }
  if (force) return { ok: true, reason: '非工人预设，但已强制登记' }
  return {
    ok: false,
    reason: '这个会话的预设是「' + (p || '未知') + '」，不是工人预设（' + workerPreset + '），' +
      '直接当工人可能不会按工人方式干活（可能转手再派活、或假报完成）。确认要用就传 force=true，或改用 mode=seed 把它变成带记忆的新工人。',
  }
}

export function sessionAgeDays(createdAt, now = Date.now()) {
  if (!createdAt) return null
  return (now - createdAt) / 86400000
}

/** 只解第一帧拿会话头：扫描几十个会话时不至于把每个日志全解一遍。 */
function readHeaderLight(file) {
  try {
    const raw = readFileSync(file)
    const start = raw.indexOf(MAGIC)
    if (start < 0) return null
    const parse = (text) => {
      const line = text.split('\n').find((l) => l.trim())
      if (!line) return null
      const head = JSON.parse(line)
      return head && head.type === 'session' ? head : null
    }
    try {
      // 整个文件就是一个 zstd 帧时，直接解整段
      return parse(zstdDecompressSync(raw.subarray(start)).toString('utf8'))
    } catch {
      // 多帧拼接：只取第一帧
      const next = raw.indexOf(MAGIC, start + 4)
      if (next <= start) return null
      return parse(zstdDecompressSync(raw.subarray(start, next)).toString('utf8'))
    }
  } catch {
    return null
  }
}

/**
 * 会话嗅探：列出本机所有会话（按最后活跃时间倒序）。
 * 只读，不加载任何会话；给「把哪个会话拉进系统」做选择用。
 */
export function scanSessionHeaders({ limit = 40 } = {}) {
  const root = dshSessionsRoot()
  if (!existsSync(root)) return []
  const out = []
  for (const profile of readdirSync(root)) {
    let ids = []
    try { ids = readdirSync(join(root, profile)) } catch { continue }
    for (const sessionId of ids) {
      const dir = join(root, profile, sessionId)
      let files = []
      try {
        files = readdirSync(dir).filter((f) => f.startsWith('session.v') && f.endsWith('.jsonl.zstd'))
      } catch { continue }
      if (!files.length) continue
      const file = join(dir, files[files.length - 1])
      let st = null
      try { st = statSync(file) } catch { continue }
      const head = readHeaderLight(file)
      out.push({
        sessionId,
        profile,
        file,
        agentPreset: (head && head.agentPreset) || null,
        createdAt: (head && head.createdAt) || null,
        cwd: (head && head.cwd) || null,
        version: (head && head.version) || null,
        lastActiveAt: st.mtimeMs,
        sizeBytes: st.size,
      })
    }
  }
  out.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  return out.slice(0, Math.max(1, Number(limit) || 40))
}

/** 最近一次「主人说话」的时间（用来避免抢正在聊的会话）。读不完/太大就返回 null。 */
export function lastUserMessageAt(sessionId, { maxBytes = 32 * 1024 * 1024 } = {}) {
  const file = findSessionLog(sessionId)
  if (!file) return null
  try {
    if (statSync(file).size > maxBytes) return null
    const text = decodeAllFrames(file)
    let at = null
    for (const line of text.split('\n')) {
      const s = line.trim()
      if (!s) continue
      try {
        const obj = JSON.parse(s)
        if (!obj || obj.type !== 'user/message') continue
        // 只算主人自己发的；内核注入的（source.kind !== 'user'）不算占线
        const kind = obj.data && obj.data.source && obj.data.source.kind
        if (kind && kind !== 'user') continue
        const t = Number(obj.time ?? obj.ts ?? 0)
        if (t && (at === null || t > at)) at = t
      } catch { /* 跳过坏行 */ }
    }
    return at
  } catch {
    return null
  }
}
