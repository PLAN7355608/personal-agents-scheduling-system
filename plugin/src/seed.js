// seed 裁剪：把任意长的会话压成「适合复制进新工人会话」的一段事件。
// 长会话（几万条）整段 seed 既不现实也会把模型上下文撑爆，所以：
//   1) 只留对话相关事件（user/assistant/tool），丢掉 DSH 内部遥测（job/step/session-log…）
//   2) 裁到最近 N 条 / 若干字节
//   3) 开头补一条说明，告诉工人「前面还有多少被省略了」
//   4) 丢掉悬空的 tool/call（没有对应 tool/result 的），避免非法消息序列

const CONVERSATION_TYPES = new Set(['user/message'])
const TOOL_TYPES = new Set(['tool/call', 'tool/result'])

function keepSet(includeTools) {
  return includeTools ? new Set([...CONVERSATION_TYPES, ...TOOL_TYPES]) : CONVERSATION_TYPES
}

function textOf(event) {
  const c = event && event.data && event.data.content
  if (!Array.isArray(c)) return ''
  return c.filter((p) => p && p.type === 'text').map((p) => String(p.text || '')).join('\n')
}

/**
 * @returns {{ events: any[], kept: number, dropped: number, trimmed: boolean, bytes: number }}
 */
export function trimSeedEvents(events, { maxEvents = 800, maxBytes = 8 * 1024 * 1024, includeTools = false } = {}) {
  const all = Array.isArray(events) ? events : []
  // 默认不带工具事件：DSH/DeepSeek 要求 tool/call 后面紧跟对应结果，历史里裁一半容易破坏这条约束
  const kinds = keepSet(includeTools)
  const talk = all.filter((e) => e && kinds.has(e.type))
  const dropped = all.length - talk.length

  // 从尾部往前取，边取边算字节，超了停
  const picked = []
  let bytes = 0
  for (let i = talk.length - 1; i >= 0; i -= 1) {
    const e = talk[i]
    const size = Buffer.byteLength(JSON.stringify(e) || '')
    if (picked.length >= maxEvents) break
    if (bytes + size > maxBytes && picked.length > 0) break
    picked.push(e)
    bytes += size
  }
  picked.reverse()

  // 丢掉开头悬空的 tool/call：没有前置 user/assistant 就开不了头，模型的工具序列会不合法
  while (picked.length && (picked[0].type === 'tool/call' || picked[0].type === 'tool/result')) picked.shift()
  // 丢掉结尾悬空的 tool/call：没有结果，模型会以为还在等工具
  while (picked.length && picked[picked.length - 1].type === 'tool/call') picked.pop()

  const kept = picked.length
  const trimmed = kept < talk.length
  const omitted = talk.length - kept
  const out = []
  if (trimmed && kept > 0) {
    out.push({
      type: 'user/message',
      seq: 0,
      time: Date.now(),
      surfaceOp: 'append',
      data: {
        id: 'seed-note-' + Date.now().toString(36),
        role: 'user',
        content: [{
          type: 'text',
          text: '【上下文说明】这是从一个很长的老对话里复制过来的上下文：' +
            '共 ' + all.length + ' 条事件，其中对话相关 ' + talk.length + ' 条；' +
            '为了能装进新会话，只保留了最近 ' + kept + ' 条（省略了前面 ' + omitted + ' 条，以及 ' + dropped + ' 条内部遥测事件）。' +
            '需要更早的细节请问主人。',
        }],
        source: { kind: 'user', rpcId: 'seed-note-' + Date.now().toString(36) },
      },
    })
  }
  // seq 必须从 0 连续（DSH 校验）：说明事件占了 0，后面从 out.length 接着排
  const startSeq = out.length
  // 原 seq → 新 seq：sourceEventSeqs 里引用的是老序号，不重映射会被判「引用了后面的/不存在的」
  const seqMap = new Map()
  for (let i = 0; i < picked.length; i += 1) {
    if (typeof picked[i].seq === 'number') seqMap.set(picked[i].seq, startSeq + i)
  }
  const finalEvents = []
  for (let i = 0; i < picked.length; i += 1) {
    const e = withIds({ ...picked[i] }, i)
    // 内容块被清空的（只剩工具调用/图片那种）就整条不要，免得出现空消息
    if (Array.isArray(e.data.content) && e.data.content.length === 0) continue
    if (e.data.message && Array.isArray(e.data.message.content) && e.data.message.content.length === 0) continue
    if (Array.isArray(e.sourceEventSeqs)) {
      const mapped = e.sourceEventSeqs.map((s) => seqMap.get(s)).filter((v) => v != null && v < startSeq + i)
      if (mapped.length) e.sourceEventSeqs = mapped
      else delete e.sourceEventSeqs
    }
    finalEvents.push(e)
  }
  for (let i = 0; i < finalEvents.length; i += 1) finalEvents[i].seq = startSeq + i
  out.push(...finalEvents)
  return { events: out, kept: finalEvents.length, dropped, trimmed, bytes }
}

/** 只留文本块：工具调用块和图片块在复制后的历史里容易造成序列不合法或找不到附件。 */
function textOnly(blocks) {
  if (!Array.isArray(blocks)) return blocks
  return blocks.filter((b) => b && b.type === 'text')
}

/** DSH 要求消息带 id（"lacks an identified message"），原样复制的事件补齐 id 再 seed。 */
function withIds(event, i) {
  const d = { ...(event.data || {}) }
  const out = { ...event, data: d }
  if (d.content) d.content = textOnly(d.content)
  if (d.message && Array.isArray(d.message.content)) {
    const original = d.message.content
    let kept = textOnly(original)
    // 只有工具调用的助手消息：把调用过的工具名写成一句文本，既留住线索又不会造成
    // 「tool calls need immediate results」那种非法序列
    if (!kept.length) {
      const names = [...new Set(original.filter((b) => b && b.type === 'tool-call').map((b) => b.name).filter(Boolean))]
      if (names.length) kept = [{ type: 'text', text: '（历史记录：调用了工具 ' + names.join('、') + '）' }]
    }
    d.message = { ...d.message, content: kept }
  }
  // surface 类事件必须带 surfaceOp 标记（真实日志里是 'append'）
  if (event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result') {
    out.surfaceOp = event.surfaceOp || 'append'
  }
  if (event.type === 'user/message') {
    d.id = d.id || 'seed-u-' + i
    d.source = { kind: (d.source && d.source.kind) || 'user', ...(d.source || {}), rpcId: (d.source && d.source.rpcId) || 'seed-rpc-' + i }
  } else if (event.type === 'assistant/message') {
    const msg = { ...(d.message || {}) }
    delete msg.replayState
    if (msg.source && typeof msg.source === 'object') {
      const src = { ...msg.source }
      delete src.replayState
      msg.source = src
    }
    msg.id = msg.id || 'seed-a-' + i
    d.message = msg
  } else if (event.type === 'tool/result') {
    d.message = { ...(d.message || {}), id: (d.message && d.message.id) || 'seed-r-' + i }
  }
  return out
}

/** 从老会话的历史里捡出它用的模型（最后一次 request/header 的 config）。 */
export function modelFromEvents(events) {
  for (let i = (events || []).length - 1; i >= 0; i -= 1) {
    const e = events[i]
    const cfg = e && e.data && e.data.header && e.data.header.config
    if (cfg && cfg.provider && cfg.model) return { provider: String(cfg.provider), model: String(cfg.model) }
  }
  return null
}

/** 给主人看的摘要：这个会话里都聊了些什么（取最后几条主人发言）。 */
export function summarizeSeed(events, { limit = 6 } = {}) {
  const users = []
  for (let i = events.length - 1; i >= 0 && users.length < limit; i -= 1) {
    const e = events[i]
    if (!e || e.type !== 'user/message') continue
    const kind = e.data && e.data.source && e.data.source.kind
    if (kind && kind !== 'user') continue
    const t = textOf(e).replace(/\s+/g, ' ').trim()
    if (t) users.push(t.slice(0, 120))
  }
  return users.reverse()
}


