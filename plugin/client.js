/**
 * 个人 Agent 秘书 · Client 半边（只读）
 *
 * 右下角一枚小药丸：显示「在办 N / 需要人 M」；点开是只读清单。
 * 数据源：Host 的 GET /secretary/v1/panel（同源，5 秒轮询）。
 * 规矩：面板可「批准/拒绝工具申请」（同源 POST），其它仍是只读；重活永远走对话。
 */
window.__ModuleLoader__.load({
  id: 'dsh-secretary-core',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const PATH = '/secretary/v1/panel'
    const POLL_MS = 5000

    // token 只从 localStorage / cookie 读，绝不拼进 URL query（query 会进访问日志和浏览器历史）。
    // 读不到就发空 header——服务端没配 token 时同源 loopback 本来就能用，不受影响。
    function getToken() {
      try {
        const ls = window.localStorage
        for (const k of ['secretary.token', 'secretary_token', 'pass.token', 'dsh.secretary.token']) {
          const v = ls && ls.getItem(k)
          if (v) return String(v)
        }
      } catch { /* ignore */ }
      try {
        for (const c of String(document.cookie || '').split(';')) {
          const i = c.indexOf('=')
          if (i < 0) continue
          const name = c.slice(0, i).trim()
          if (name === 'secretary_token' || name === 'pass_token' || name === 'dsh_secretary_token') {
            return decodeURIComponent(c.slice(i + 1).trim())
          }
        }
      } catch { /* ignore */ }
      return ''
    }
    function authHeaders(extra) {
      const h = { accept: 'application/json' }
      const t = getToken()
      if (t) h['x-secretary-token'] = t
      return Object.assign(h, extra || {})
    }

    // 今日/本月花费一行：主显示 tokensWithCache（含 cache 读/写），旁边小字保留 input+output 对照。
    // 拿不到 tokensWithCache 时退回旧逻辑（input+output+cache），兜底到 0，绝不显示 undefined/NaN。
    // 金额没配单价（0）时显示「未计价」。
    function costText(label, c) {
      const safe = (v) => { const n = Number(v); return isFinite(n) && n >= 0 ? n : 0 }
      const io = safe(c && c.input) + safe(c && c.output)
      const ioFallback = safe(c && c.tokens) // 旧字段 tokens = input+output
      const ioTotal = io > 0 ? io : ioFallback
      const cacheR = safe(c && c.cacheRead)
      const cacheW = safe(c && c.cacheWrite)
      // 主数字：优先 tokensWithCache；没有就退回 input+output+cache
      const tok = c && c.tokensWithCache != null
        ? safe(c.tokensWithCache)
        : ioTotal + cacheR + cacheW
      const cache = (cacheR + cacheW) > 0
        ? '（含缓存读 ' + cacheR + '/写 ' + cacheW + '）'
        : ''
      const price = safe(c && c.costCny) > 0 ? '/¥' + Number(c.costCny).toFixed(2) : '/未计价'
      return { label, tok, ioTotal, cache, price }
    }
    function costLine(label, c) {
      const r = costText(label, c)
      return h('span', { key: label },
        r.label + ' ' + r.tok + ' tok' + r.cache + r.price,
        h('span', { style: { fontSize: 9, color: C.dim, marginLeft: 4 } }, '（io ' + r.ioTotal + '）'))
    }

    const C = {
      bg: 'rgba(18,20,26,0.94)',
      card: 'rgba(26,29,37,0.97)',
      border: 'rgba(255,255,255,0.14)',
      fg: '#eef1f7',
      dim: 'rgba(235,238,245,0.60)',
      ok: '#5ad18a',
      warn: '#ffb84d',
      bad: '#ff7a7a',
      accent: '#8ea8ff',
    }

    // 状态、来源的中文名（界面只给人看，接口字段仍是英文）
    const STATUS_TEXT = {
      intake: '刚收到', triaged: '已分类', queued: '排队中', running: '在办',
      blocked: '卡住了', waiting_human: '等人拍板', done: '完成', failed: '失败',
      cancelled: '已取消', merged: '已合并',
    }
    const SOURCE_TEXT = { auto: '自动', suggest: '建议', manual: '手填' }
    function statusText(s) { return STATUS_TEXT[s] || String(s || '') }
    function fmtDurMs(ms) {
      if (ms == null || isNaN(ms) || ms < 0) return ''
      if (ms < 60000) return Math.round(ms / 1000) + 's'
      if (ms < 3600000) return Math.round(ms / 60000) + ' 分钟'
      return (ms / 3600000).toFixed(1) + ' 小时'
    }
    function baseName(p) { return String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '' }
    function scopeChip(w, laneById) {
      const project = baseName(w.projectRoot)
      const parts = []
      if (project) parts.push(project)
      if (w.scope) parts.push(w.scope)
      if (!parts.length) return null
      const lane = w.laneId ? laneById[w.laneId] : null
      return h('div', { style: { fontSize: 10.5, color: C.accent, marginTop: 1 } },
        (lane && lane.label ? lane.label + ' · ' : '') + parts.join(' / '))
    }

    function usePanel() {
      const [data, setData] = React.useState(null)
      const [err, setErr] = React.useState('')
      const [tick, setTick] = React.useState(0)
      React.useEffect(() => {
        let alive = true
        const tickFn = async () => {
          try {
            const res = await fetch(PATH, { headers: authHeaders() })
            if (!res.ok) throw new Error('HTTP ' + res.status)
            const json = await res.json()
            if (!alive) return
            setData(json)
            setErr('')
          } catch (e) {
            if (alive) setErr(String((e && e.message) || e))
          }
        }
        tickFn()
        const timer = setInterval(tickFn, POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [tick])
      return { data, err, refresh: () => setTick((t) => t + 1) }
    }

    function tabStyle(active) {
      return {
        fontSize: 10.8, padding: '2px 8px', borderRadius: 999, cursor: 'pointer',
        color: active ? C.fg : C.dim,
        background: active ? 'rgba(255,255,255,0.10)' : 'transparent',
        border: '1px solid ' + (active ? C.border : 'transparent'),
      }
    }

    function dot(color) {
      return h('span', {
        style: {
          display: 'inline-block', width: 7, height: 7, borderRadius: 99,
          background: color, marginRight: 6, verticalAlign: 'middle',
        },
      })
    }

// 任务视图：树（outline）+ 泳道（线时间条）。数据来自 /secretary/v1/tree。
function TreeAndLanes(props) {
  // 面板里任何渲染异常都不能把胶囊一起带走；但错误必须看得见（曾经静默 null，排查不到）
  try {
    return TreeAndLanesInner(props)
  } catch (e) {
    const bad = (props && props.C && props.C.bad) || '#ff7a7a'
    return h('div', { style: { fontSize: 10.5, color: bad, marginBottom: 6 } },
      '任务视图出错：' + String((e && e.message) || e))
  }
}

function TreeAndLanesInner({ C, h, openDetail, detailId }) {
  const [view, setView] = React.useState('')
  const [data, setData] = React.useState(null)
  const [err, setErr] = React.useState('')
  const [board, setBoard] = React.useState(null)
  const [boardDraft, setBoardDraft] = React.useState('')
  const [boardPosting, setBoardPosting] = React.useState(false)
  const [boardError, setBoardError] = React.useState('')
  const fetchBoard = async () => {
    const r = await fetch('/secretary/v1/board?limit=40', { headers: authHeaders() })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    return r.json()
  }
  const postBoardNote = async () => {
    const text = boardDraft.trim()
    if (!text || boardPosting) return
    setBoardPosting(true)
    setBoardError('')
    try {
      const res = await fetch('/secretary/v1/board', {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ kind: 'note', text }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json.ok || !json.post) throw new Error(String(json.error || json.reason || ('HTTP ' + res.status)))
      setBoardDraft('')
      // POST 回包就是完整贴子：先本地插入，无需等下一次 GET，立即出现在列表顶部。
      setBoard((prev) => Object.assign({}, prev, { ok: true, posts: [json.post, ...((prev && prev.posts) || [])] }))
      // 再用 GET 对齐服务端的 pinned/归档排序；失败也不撤掉刚才已成功的贴子。
      try { setBoard(await fetchBoard()) } catch { /* 已成功的 POST 不受影响 */ }
    } catch (e) {
      setBoardError(String((e && e.message) || e))
    } finally {
      setBoardPosting(false)
    }
  }
  React.useEffect(() => {
    if (!view) return
    let alive = true
    fetch('/secretary/v1/tree?limit=200', { headers: authHeaders() })
      .then((r) => r.json())
      .then((j) => { if (alive) { setData(j); setErr('') } })
      .catch((e) => { if (alive) setErr(String((e && e.message) || e)) })
    fetchBoard()
      .then((j) => { if (alive) setBoard(j) })
      .catch(() => { /* 黑板读不到不影响其他视图 */ })
    return () => { alive = false }
  }, [view])
  const color = (st) => (st === 'done' ? C.ok : st === 'failed' ? C.bad : st === 'submitted' ? '#c8a03c' : st === 'running' ? C.accent : st === 'blocked' ? C.warn : C.dim)
  const tab = (key, label) => h('span', {
    key,
    onClick: () => setView(view === key ? '' : key),
    style: {
      cursor: 'pointer', fontSize: 11, padding: '2px 8px', borderRadius: 999,
      background: view === key ? 'rgba(142,168,255,0.22)' : 'rgba(255,255,255,0.06)',
      color: view === key ? C.accent : C.dim,
    },
  }, label)
  const [collapsed, setCollapsed] = React.useState({})
  const stText = (st) => ({ done: '完成', failed: '失败', running: '进行中', submitted: '待验收', queued: '排队', triaged: '已分派', blocked: '卡住', cancelled: '取消', intake: '收件', merged: '已合并', running_noop: '进行中' }[st] || st || '')
  const fmtDur = (ms) => (ms == null ? '' : ms < 60000 ? Math.round(ms / 1000) + 's' : ms < 3600000 ? Math.round(ms / 60000) + 'm' : (ms / 3600000).toFixed(1) + 'h')
  const meta = (w) => [stText(w.status), fmtDur(w.durationMs != null ? w.durationMs : (w.status === 'running' ? Date.now() - w.createdAt : null)), w.acceptanceTotal ? '验收 ' + w.acceptanceDone + '/' + w.acceptanceTotal : '', w.evidenceCount ? '证据 ' + w.evidenceCount : '', w.reviewMode && w.reviewMode !== 'self' ? '验收方 ' + w.reviewMode : '']
    .filter(Boolean).join(' · ')
  const taskRow = (w, indent) => h('div', Object.assign({
    key: w.id,
    onClick: openDetail ? () => openDetail(w.id) : undefined,
    title: '点击查看详情',
    style: {
      marginLeft: indent || 0, padding: '2px 4px 2px 8px', borderLeft: '2px solid ' + C.border, marginBottom: 2,
      borderRadius: 4,
      cursor: openDetail ? 'pointer' : 'default',
      background: detailId === w.id ? 'rgba(142,168,255,0.12)' : 'transparent',
    },
  }, openDetail ? hoverable(detailId === w.id ? 'rgba(142,168,255,0.12)' : 'transparent') : {}),
  h('div', { style: { fontSize: 11.5, color: C.fg, display: 'flex', gap: 6, alignItems: 'baseline' } },
    dot(color(w.status)),
    h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, (w.intent || w.id).slice(0, 60)),
    h('span', { style: { fontSize: 10, color: color(w.status), flexShrink: 0 } }, stText(w.status)),
    openDetail ? h('span', { style: { fontSize: 11, color: C.dim, flexShrink: 0 } }, '›') : null),
  h('div', { style: { fontSize: 9.6, color: C.dim, marginLeft: 13 } }, meta(w)))
  const groupBlock = (g) => {
    const off = !!collapsed[g.id]
    return h('div', { key: g.id, style: { marginBottom: 7 } },
      h('div', {
        onClick: () => setCollapsed(Object.assign({}, collapsed, { [g.id]: !off })),
        style: { cursor: 'pointer', fontSize: 11.5, display: 'flex', gap: 6, alignItems: 'baseline', padding: '2px 0' },
      },
      h('span', { style: { color: C.dim, width: 8 } }, off ? '▸' : '▾'),
      h('span', { style: { flex: 1, color: C.fg, fontWeight: 600 } },
        (g.label || '线 ' + String(g.id).slice(5, 13)) +
        (g.model ? h('span', { style: { fontSize: 9.2, color: C.accent, fontWeight: 400, marginLeft: 5 } }, '· ' + String(g.model).split('/').slice(-1)[0]) : null)),
      h('span', { style: { fontSize: 9.6, color: C.dim } },
        (g.total ? '在办 ' + (g.running || 0) + ' / 共 ' + g.total : (g.isWorker ? '空闲工人' : '0 单')) +
        (g.failed ? ' · 卡 ' + g.failed : '') + (g.done ? ' · 完 ' + g.done : ''))),
      off ? null : h('div', { style: { marginLeft: 10 } }, (g.items || []).map((w) => taskRow(w, 0))))
  }
  const outline = () => {
    const groups = (data && data.groups) || []
    const loose = (data && data.loose) || []
    if (!groups.length && !loose.length) return h('div', { style: { fontSize: 11, color: C.dim } }, '还没有任务。')
    return h('div', {}, groups.map(groupBlock),
      loose.length
        ? h('div', { key: '__loose', style: { marginBottom: 7 } },
            h('div', { style: { fontSize: 11.5, color: C.dim, padding: '2px 0' } }, '游离（没有归属的线）'),
            h('div', { style: { marginLeft: 10 } }, loose.map((w) => taskRow(w, 0))))
        : null)
  }
  const swimlanes = () => {
    const lanes = (data && data.lanes) || []
    const all = lanes.flatMap((l) => l.items || [])
    if (!all.length) return h('div', { style: { fontSize: 11, color: C.dim } }, '线里还没有任务。')
    const t0 = Math.min(...all.map((i) => i.from))
    const t1 = Math.max(...all.map((i) => i.to), t0 + 60000)
    const span = Math.max(60000, t1 - t0)
    const label = (tMs) => new Date(tMs).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    const pct = (v) => Math.round(((v - t0) / span) * 100)
    const ticks = [0, 0.25, 0.5, 0.75, 1]
    const sorted = [...lanes].sort((a, b) => Number(b.latestAt || 0) - Number(a.latestAt || 0))
    return h('div', {},
      // 时间轴
      h('div', { style: { position: 'relative', height: 14, marginBottom: 4, marginLeft: 2 } },
        ticks.map((f, i) => h('div', {
          key: 'tick' + i,
          style: {
            position: 'absolute', left: Math.round(f * 100) + '%', transform: 'translateX(-50%)',
            fontSize: 9, color: C.dim, whiteSpace: 'nowrap',
          },
        }, i === 0 ? label(t0) : i === ticks.length - 1 ? label(t1) : label(t0 + span * f)))),
      sorted.map((l) => h('div', { key: l.id, style: { marginBottom: 7 } },
        h('div', { style: { fontSize: 10.5, color: C.dim, display: 'flex', gap: 6, alignItems: 'baseline' } },
          h('span', { style: { width: 6, height: 6, borderRadius: 9, background: l.status === 'active' ? C.accent : C.dim, display: 'inline-block' } }),
          h('span', { style: { color: C.fg, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, l.label || '线 ' + String(l.id).slice(5, 13)),
          h('span', { style: { fontSize: 9.6, flexShrink: 0 } },
            '在办 ' + (l.running || 0) + '/共 ' + (l.total || 0) + (l.failed ? ' · 卡 ' + l.failed : '') +
            (l.revisions ? ' · 修订 ' + l.revisions : '') +
            (l.reviewMode && l.reviewMode !== 'self' ? ' · 验收 ' + l.reviewMode : ''))),
        h('div', { style: { position: 'relative', height: 13, background: 'rgba(255,255,255,0.05)', borderRadius: 4 } },
          ticks.map((f, i) => h('div', {
            key: 'grid' + i,
            style: { position: 'absolute', left: f * 100 + '%', top: 0, bottom: 0, width: 1, background: 'rgba(255,255,255,0.07)' },
          })),
          (l.items || []).map((it) => h('div', {
            key: it.id,
            onClick: openDetail ? () => openDetail(it.id) : undefined,
            title: (it.intent || it.id) + ' · ' + stText(it.status) + (it.durationMs != null ? ' · ' + fmtDur(it.durationMs) : '') + (it.acceptanceTotal ? ' · 验收 ' + it.acceptanceDone + '/' + it.acceptanceTotal : '') + (openDetail ? ' · 点击查看详情' : ''),
            style: {
              position: 'absolute', top: 2, height: 9, borderRadius: 3,
              cursor: openDetail ? 'pointer' : 'default',
              outline: detailId === it.id ? '1px solid ' + C.accent : 'none',
              left: Math.max(0, pct(it.from)) + '%',
              width: Math.max(1.5, pct(Math.max(it.to, it.from + span * 0.004)) - Math.max(0, pct(it.from))) + '%',
              background: color(it.status), opacity: it.status === 'done' ? 0.55 : 0.9,
            },
          })))))
    )
  }
  const kindLabel = { note: '记', fact: '事实', todo: '待办', decision: '决定', blocked: '卡点' }
  const boardView = () => {
    const posts = (board && board.posts) || []
    const laneName = {}
    for (const g of (data && data.groups) || []) laneName[g.id] = g.label
    return h('div', null,
      // 面板发一条全局 note；kind 固定 note，长内容仍按后端 4000 字上限截在输入层。
      h('div', { style: { display: 'flex', gap: 6, marginBottom: 6 } },
        h('input', {
          value: boardDraft,
          onChange: (e) => setBoardDraft(e.target.value),
          onKeyDown: (e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); postBoardNote() }
          },
          placeholder: '贴一条全局 note…',
          title: '发到共享黑板（kind=note，全局），Enter 提交',
          maxLength: 4000,
          disabled: boardPosting,
          style: {
            flex: 1, minWidth: 0, fontSize: 10.5, color: C.fg,
            background: 'rgba(255,255,255,0.04)', border: '1px solid ' + C.border,
            borderRadius: 6, padding: '4px 7px', outline: 'none',
          },
        }),
        h('span', {
          onClick: () => { if (!boardPosting && boardDraft.trim()) postBoardNote() },
          style: {
            flexShrink: 0, fontSize: 10.5, padding: '4px 9px', borderRadius: 6,
            cursor: boardPosting || !boardDraft.trim() ? 'default' : 'pointer',
            color: boardPosting || !boardDraft.trim() ? C.dim : C.accent,
            background: 'rgba(142,168,255,0.10)', border: '1px solid ' + C.border,
            opacity: boardPosting ? 0.6 : 1,
          },
        }, boardPosting ? '发帖中…' : '贴 note')),
      boardError ? h('div', { style: { fontSize: 10.5, color: C.bad, marginBottom: 5 } }, '发帖失败：' + boardError) : null,
      !posts.length
        ? h('div', { style: { fontSize: 11, color: C.dim } }, '黑板还是空的。工人在任务里贴结论后会出现在这里。')
        : h('div', { style: { maxHeight: 200, overflow: 'auto' } }, posts.map((p) => h('div', {
            key: p.id,
            style: { marginBottom: 5, padding: '3px 6px', borderRadius: 6, background: 'rgba(255,255,255,0.04)' },
          },
          h('div', { style: { fontSize: 9.6, color: C.dim } },
            (kindLabel[p.kind] || p.kind) + (p.pinned ? ' · 钉住' : '') +
            (p.laneId ? ' · ' + (laneName[p.laneId] || '线 ' + String(p.laneId).slice(5, 13)) : ' · 全局') +
            ' · ' + new Date(p.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })),
          h('div', { style: { fontSize: 11, color: C.fg, whiteSpace: 'pre-wrap' } }, String(p.text || '').slice(0, 300))))))
  }
  return h('div', { style: { marginBottom: 8 } },
    h('div', { style: { display: 'flex', gap: 6, marginBottom: 6 } }, tab('tree', '任务树'), tab('lanes', '泳道'), tab('board', '黑板')),
    err ? h('div', { style: { fontSize: 10.5, color: C.bad } }, '视图接口错误：' + err) : null,
    view === 'tree'
      ? h('div', { style: { maxHeight: 220, overflow: 'auto' } }, data ? outline() : h('div', { style: { fontSize: 11, color: C.dim } }, '加载中…'))
      : (view === 'lanes'
          ? h('div', { style: { maxHeight: 220, overflow: 'auto' } }, data ? swimlanes() : h('div', { style: { fontSize: 11, color: C.dim } }, '加载中…'))
          : (view === 'board' ? boardView() : null)))
}


    function copyText(text) {
      try { navigator.clipboard.writeText(String(text)) } catch { /* ignore */ }
    }

    // 可点行的 hover 反馈（内联样式没有 :hover，用事件改背景）
    function hoverable(restBg) {
      return {
        onMouseEnter: (e) => { e.currentTarget.style.background = 'rgba(142,168,255,0.13)' },
        onMouseLeave: (e) => { e.currentTarget.style.background = restBg || '' },
      }
    }

    function Pill() {
      const { data, err, refresh } = usePanel()
      const [open, setOpen] = React.useState(false)
      const [showAll, setShowAll] = React.useState(false)
      const [detail, setDetail] = React.useState(null)
      const [busyId, setBusyId] = React.useState('')
      const [dismissedErr, setDismissedErr] = React.useState('')
      const counts = (data && data.counts) || {}
      const active = (data && data.active) || []
      const lanes = (data && data.lanes) || []
      const laneById = {}
      for (const l of lanes) laneById[l.id] = l
      const activeLanes = lanes.filter((l) => l.status === 'active').length
      const toolReqs = (data && data.toolRequests) || { pending: 0, items: [] }
      const costToday = (data && data.costToday) || { tokens: 0, tokensWithCache: 0, cacheRead: 0, cacheWrite: 0, costCny: 0 }
      const costMonth = (data && data.costMonth) || { tokens: 0, tokensWithCache: 0, cacheRead: 0, cacheWrite: 0, costCny: 0 }
      const httpResults = (data && data.httpResults) || []
      const needs = active.filter((w) => w.needsHuman)
      const submitted = active.filter((w) => w.status === 'submitted')
      const nActive = active.length
      const nNeeds = needs.length
      const tone = err ? C.bad : (nNeeds > 0 ? C.warn : C.ok)
      // 错误提示条：可关闭，但新错误来了会重新出现；成功时 err='' 自动消失
      const showErrBanner = !!err && err !== dismissedErr

      const openDetail = async (id) => {
        if (detail && detail.id === id) { setDetail(null); return }
        setDetail({ id, loading: true })
        try {
          const res = await fetch('/secretary/v1/workitems/' + encodeURIComponent(id) + '/trace', { headers: authHeaders() })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          setDetail({ id, data: await res.json() })
        } catch (e) {
          setDetail({ id, error: String((e && e.message) || e) })
        }
      }

      const decideRequest = async (id, approve) => {
        setBusyId(id)
        try {
          const res = await fetch('/secretary/v1/tool-requests/decide', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ id, approve, scope: 'once' }),
          })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          refresh()
        } catch (e) {
          setBusyId('')
          setDetail({ id: 'decide-error', error: String((e && e.message) || e) })
        } finally {
          setBusyId('')
        }
      }

      // 详情卡片：点开任务就出现在面板顶部，不用往下滚
      const detailView = () => detail
        ? h('div', {
            style: {
              margin: '0 0 8px', border: '1px solid ' + C.accent, borderRadius: 8,
              padding: '8px 10px', background: 'rgba(142,168,255,0.08)',
            },
          },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', marginBottom: 4 } },
            h('span', { style: { fontSize: 11.5, fontWeight: 600 } }, '详情 ' + detail.id.slice(0, 14)),
            h('span', { style: { fontSize: 10.5, color: C.dim, cursor: 'pointer' }, onClick: () => setDetail(null) }, '✕ 收起')),
          detail.loading ? h('div', { style: { fontSize: 11, color: C.dim } }, '加载中…') : null,
          detail.error ? h('div', { style: { fontSize: 11, color: C.bad } }, '加载失败：' + detail.error) : null,
          detail.data
            ? h('div', null,
                h('div', { style: { fontSize: 10.5, color: C.dim, margin: '4px 0' } },
                  '步骤 ' + (detail.data.summary ? detail.data.summary.steps : 0) +
                  (detail.data.summary && detail.data.summary.toolFail ? '（失败 ' + detail.data.summary.toolFail + '）' : '') +
                  ' · 产物 ' + (detail.data.summary ? detail.data.summary.artifacts : 0) +
                  (detail.data.summary && detail.data.summary.durationMs ? ' · ' + Math.round(detail.data.summary.durationMs / 1000) + 's' : '')),
                detail.data.workitem && detail.data.workitem.sessionId
                  ? h('div', {
                      style: { fontSize: 10.5, color: C.accent, cursor: 'pointer', marginBottom: 4 },
                      onClick: () => copyText(detail.data.workitem.sessionId),
                    }, '会话 ' + String(detail.data.workitem.sessionId).replace(/^session-/, '').slice(0, 8) + '（点击复制）')
                  : null,
                detail.data.workitem && detail.data.workitem.laneId
                  ? h('div', { style: { fontSize: 10.5, color: C.dim, marginBottom: 2 } },
                      '线 ' + (() => {
                        const lane = laneById[detail.data.workitem.laneId]
                        return lane ? (lane.label || String(lane.key || '').replace(/^session:/, '会话 ').replace(/^peer:/, '通道 ')) : detail.data.workitem.laneId
                      })())
                  : null,
                detail.data.workitem && detail.data.workitem.workspace
                  ? h('div', { style: { fontSize: 10.5, color: C.dim, marginBottom: 2 } },
                      '工作区 ' + detail.data.workitem.workspace)
                  : null,
                detail.data.workitem && (detail.data.workitem.projectRoot || detail.data.workitem.scope)
                  ? h('div', { style: { fontSize: 10.5, color: C.dim, marginBottom: 4 } },
                      '项目 ' + (baseName(detail.data.workitem.projectRoot) || '—') +
                      (detail.data.workitem.scope ? ' / ' + detail.data.workitem.scope : '') +
                      '（' + (SOURCE_TEXT[detail.data.workitem.scopeSource] || detail.data.workitem.scopeSource || '—') +
                      (detail.data.workitem.scopeConfidence ? ' ' + Math.round(detail.data.workitem.scopeConfidence * 100) + '%' : '') + '）')
                  : null,
                (detail.data.steps || []).slice(-8).map((s, i) => h('div', {
                  key: i,
                  style: { fontSize: 10.5, color: s.ok ? C.dim : C.bad, marginBottom: 2 },
                }, (s.ok ? '✓ ' : '✗ ') + (s.tool || '?') + (s.durationMs !== null && s.durationMs !== undefined ? ' ' + s.durationMs + 'ms' : ''))),
                (detail.data.artifacts || []).length
                  ? h('div', { style: { fontSize: 10.5, color: C.dim, marginTop: 4 } },
                      '产物：' + detail.data.artifacts.map((a) => String(a.path).split(/[\\/]/).pop()).join('、'))
                  : null,
                detail.data.summary && detail.data.summary.failure
                  ? h('div', { style: { fontSize: 10.5, color: C.bad, marginTop: 4 } }, '失败原因：' + String(detail.data.summary.failure).slice(0, 120))
                  : null)
            : null)
        : null

      return h('div', {
        style: {
          position: 'fixed', right: 16, bottom: 16, zIndex: 9000,
          fontFamily: 'system-ui, "Microsoft YaHei UI", sans-serif',
          color: C.fg, userSelect: 'none',
        },
      },
      open
        ? h('div', {
            style: {
              width: 'min(340px, calc(100vw - 24px))', maxHeight: '60vh', overflow: 'auto', marginBottom: 8,
              background: C.card, border: '1px solid ' + C.border, borderRadius: 12,
              boxShadow: '0 12px 32px rgba(0,0,0,0.35)', padding: '10px 12px',
            },
          },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
            h('div', { style: { fontSize: 13, fontWeight: 600 } }, '个人 Agent 秘书'),
            h('div', { style: { fontSize: 11, color: C.dim } }, '点任务看详情'),
          ),
          // 请求/视图错误：顶部红字提示，可关闭（✕），成功自动消失；不弹窗、不打断操作
          showErrBanner
            ? h('div', {
                style: {
                  display: 'flex', alignItems: 'flex-start', gap: 6,
                  marginBottom: 8, padding: '6px 8px', borderRadius: 8,
                  background: 'rgba(255,122,122,0.10)', border: '1px solid rgba(255,122,122,0.30)',
                },
              },
              h('div', {
                style: {
                  flex: 1, fontSize: 10.5, color: C.bad, lineHeight: 1.4,
                  display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
                  overflow: 'hidden', wordBreak: 'break-all',
                },
                title: err,
              }, '⚠ 请求失败：' + err),
              h('span', {
                onClick: () => setDismissedErr(err),
                title: '关闭（下次轮询失败会再出现）',
                style: { fontSize: 10.5, color: C.dim, cursor: 'pointer', flexShrink: 0, padding: '0 2px' },
              }, '✕'))
            : null,
          h('div', { style: { fontSize: 11.5, color: C.dim, marginBottom: 8 } },
            '在办 ' + nActive + ' · 干活线 ' + activeLanes + ' · 需要人 ' + nNeeds + ' · 完成 ' + (counts.done || 0) +
            ' · 失败 ' + (counts.failed || 0) + ' · 卡住 ' + (counts.blocked || 0)),
          h('div', { style: { fontSize: 10.5, color: (data && data.system && data.system.overloaded) ? C.warn : C.dim, marginBottom: 6 } },
            costLine('今日', costToday),
            ' ｜ ',
            costLine('本月', costMonth),
            data && data.system
              ? h('span', null,
                  ' ｜ 内存 ' + (data.system.memUsedPercent == null ? '—' : data.system.memUsedPercent + '%') +
                  ' · 工人 ' + (data.workers || 0) + '/' + (data.system.concurrency == null ? '?' : data.system.concurrency) +
                  (data.system.overloaded ? ' · 过载中' : ''))
              : null),
          ((data && data.alerts) || []).length
            ? h('div', { style: { marginBottom: 6 } },
                (data.alerts || []).slice(0, 4).map((a, i) => h('div', Object.assign({
                  key: 'alert' + i,
                  onClick: a.workitemId ? () => openDetail(a.workitemId) : undefined,
                  title: a.workitemId ? '点击查看这个任务的详情' : undefined,
                  style: {
                    fontSize: 10.5, marginBottom: 2, padding: '2px 6px', borderRadius: 6,
                    cursor: a.workitemId ? 'pointer' : 'default',
                    color: a.level === 'warn' ? C.warn : C.dim,
                    background: a.level === 'warn' ? 'rgba(220,170,60,0.12)' : 'rgba(255,255,255,0.05)',
                  },
                }, a.workitemId ? hoverable(a.level === 'warn' ? 'rgba(220,170,60,0.12)' : 'rgba(255,255,255,0.05)') : {}),
                (a.level === 'warn' ? '⚠ ' : '· ') + a.text + (a.workitemId ? ' →' : ''))))
            : null,
          h('div', {
            style: (submitted.length + toolReqs.pending) > 0
              ? {
                  marginBottom: 8, padding: '6px 8px', borderRadius: 8,
                  background: 'rgba(255,184,77,0.07)', border: '1px solid rgba(255,184,77,0.25)',
                }
              : {
                  marginBottom: 8, padding: '6px 8px', borderRadius: 8,
                  background: 'rgba(255,255,255,0.03)', border: '1px solid ' + C.border,
                },
          },
          h('div', {
            style: {
              fontSize: 11.5, fontWeight: 600, marginBottom: 4,
              color: (submitted.length + toolReqs.pending) > 0 ? C.warn : C.dim,
            },
          }, '需要你拍板（' + (submitted.length + toolReqs.pending) + '）'),
          (submitted.length + toolReqs.pending) === 0
            ? h('div', { style: { fontSize: 10.5, color: C.dim } }, '现在没有要你拍板的事。')
            : null,
          submitted.map((w) => h('div', Object.assign({
                key: 'sub-' + w.id,
                onClick: () => openDetail(w.id),
                title: '点击查看详情；验收请在对话里说「通过」或「驳回 + 理由」',
                style: {
                  fontSize: 11, color: C.fg, cursor: 'pointer', padding: '3px 6px', borderRadius: 6,
                  background: 'rgba(200,160,60,0.12)', marginBottom: 3,
                },
              }, hoverable('rgba(200,160,60,0.12)')),
              '待验收 · ' + (w.intent || w.id).slice(0, 36) + ' ›',
              h('span', { style: { fontSize: 9.6, color: C.dim, marginLeft: 6 } }, '对话里说「通过/驳回」'))),
              toolReqs.items.map((r) => h('div', {
                key: r.id,
                style: {
                  padding: '5px 7px', marginBottom: 5, borderRadius: 8,
                  background: 'rgba(255,184,77,0.10)', border: '1px solid rgba(255,184,77,0.25)',
                },
              },
              h('div', { style: { fontSize: 11, color: C.fg, lineHeight: 1.4 } }, '工具申请 · ' + r.tool + '：' + String(r.reason || '').slice(0, 60)),
              h('div', { style: { display: 'flex', gap: 6, marginTop: 4 } },
                h('span', {
                  onClick: () => busyId !== r.id && decideRequest(r.id, true),
                  style: {
                    fontSize: 11, padding: '2px 10px', borderRadius: 999, cursor: busyId === r.id ? 'default' : 'pointer',
                    background: 'rgba(90,209,138,0.20)', color: C.ok, opacity: busyId === r.id ? 0.6 : 1,
                  },
                }, '批准'),
                h('span', {
                  onClick: () => busyId !== r.id && decideRequest(r.id, false),
                  style: {
                    fontSize: 11, padding: '2px 10px', borderRadius: 999, cursor: busyId === r.id ? 'default' : 'pointer',
                    background: 'rgba(255,122,122,0.16)', color: C.bad, opacity: busyId === r.id ? 0.6 : 1,
                  },
                }, '拒绝'))))),
          detailView(),
          h('div', { style: { display: 'flex', gap: 6, marginBottom: 6 } },
            h('span', {
              onClick: () => setShowAll(false),
              style: tabStyle(!showAll),
            }, '只看在办'),
            h('span', {
              onClick: () => setShowAll(true),
              style: tabStyle(showAll),
            }, '看全部（含最近结束）')),
          h(TreeAndLanes, { C, h, openDetail, detailId: detail && detail.id }),
          httpResults.length
            ? h('div', { style: { marginBottom: 6 } },
                h('div', { style: { fontSize: 11, color: C.ok, marginBottom: 2 } }, '外部入口的结果：'),
                httpResults.map((r) => h('div', {
                  key: r.id,
                  onClick: () => openDetail(r.id),
                  style: { fontSize: 11, color: C.fg, cursor: 'pointer', padding: '3px 6px', borderRadius: 6, background: 'rgba(90,209,138,0.10)', marginBottom: 3 },
                },
                statusText(r.status) + ' · ' + (r.intent || r.id).slice(0, 34) +
                (r.artifacts && r.artifacts.length ? ' · 产物 ' + r.artifacts.length : ''))))
            : null,
          (data && (data.briefings || []).length)
            ? h('div', { style: { fontSize: 11, color: C.fg, marginBottom: 6, padding: '4px 6px', borderRadius: 6, background: 'rgba(120,160,255,0.10)' } },
                h('div', { style: { color: C.dim, marginBottom: 2 } }, '最新简报：'),
                String(data.briefings[0].text || '').slice(0, 200))
            : null,
          (data && data.archive)
            ? h('div', { style: { fontSize: 11, color: C.ok, marginBottom: 6 } }, '归档候选：' + (data.archive.count || 0) + ' 个（只提议）')
            : null,
          showAll
            ? ((data && data.recent && data.recent.length)
                ? data.recent.map((w) => h('div', Object.assign({
                    key: w.id,
                    onClick: () => openDetail(w.id),
                    style: {
                      padding: '6px 8px', marginBottom: 6, borderRadius: 8, cursor: 'pointer',
                      background: detail && detail.id === w.id ? 'rgba(142,168,255,0.14)' : 'rgba(255,255,255,0.03)',
                      borderLeft: '3px solid ' + (w.status === 'done' ? C.ok : (w.status === 'failed' ? C.bad : C.dim)),
                    },
                  }, hoverable(detail && detail.id === w.id ? 'rgba(142,168,255,0.14)' : 'rgba(255,255,255,0.03)')),
                  h('div', { style: { fontSize: 12, lineHeight: 1.4 } }, dot(w.status === 'done' ? C.ok : (w.status === 'failed' ? C.bad : C.dim)), (w.intent || '(无描述)').slice(0, 80)),
                  scopeChip(w, laneById),
                  h('div', { style: { fontSize: 10.5, color: C.dim, marginTop: 2 } },
                    statusText(w.status) + ' · ' + w.id.slice(0, 14) +
                    (w.guidance ? ' · 人工指导 ' + w.guidance : '') +
                    (w.revisions ? ' · 修订 ' + w.revisions : '') +
                    (w.cost && w.cost.tokens ? ' · ' + w.cost.tokens + ' tok' : '') +
                    (w.sessionId ? ' · 会话 ' + String(w.sessionId).replace(/^session-/, '').slice(0, 8) : '')),
                  w.latestRevision
                    ? h('div', { style: { fontSize: 10, color: C.ok, marginTop: 1 } },
                        '最新：' + baseName(w.latestRevision.path) + '（v' + w.latestRevision.revision + '）')
                    : null,
                  ))
                : h('div', { style: { fontSize: 12, color: C.dim } }, '最近没有结束的任务。'))
            : (nActive === 0
                ? h('div', { style: { fontSize: 12, color: C.dim } }, '现在没有在办的事。')
                : active.slice(0, 8).map((w) => h('div', Object.assign({
                    key: w.id,
                    onClick: () => openDetail(w.id),
                    style: {
                      padding: '6px 8px', marginBottom: 6, borderRadius: 8, cursor: 'pointer',
                      background: 'rgba(255,255,255,0.04)',
                      borderLeft: '3px solid ' + (w.needsHuman ? C.warn : C.accent),
                    },
                  }, hoverable('rgba(255,255,255,0.04)')),
                  h('div', { style: { fontSize: 12, lineHeight: 1.4 } },
                    dot(w.needsHuman ? C.warn : C.accent),
                    (w.intent || '(无描述)').slice(0, 80)),
                  scopeChip(w, laneById),
                  h('div', { style: { fontSize: 10.5, color: C.dim, marginTop: 2 } },
                    statusText(w.status) +
                    (w.status === 'running' || w.status === 'queued' ? ' · 已进行 ' + fmtDurMs(Date.now() - Number(w.createdAt || 0)) : '') +
                    ' · ' + w.id.slice(0, 14) +
                    (w.guidance ? ' · 人工指导 ' + w.guidance : '') +
                    (w.revisions ? ' · 修订 ' + w.revisions : '') +
                    (w.cost && w.cost.tokens ? ' · ' + w.cost.tokens + ' tok' : '') +
                    (w.sessionId ? ' · 会话 ' + String(w.sessionId).replace(/^session-/, '').slice(0, 8) : '')),
                  w.latestRevision
                    ? h('div', { style: { fontSize: 10, color: C.ok, marginTop: 1 } },
                        '最新：' + baseName(w.latestRevision.path) + '（v' + w.latestRevision.revision + '）')
                    : null,
                  w.lastStep
                    ? h('div', { style: { fontSize: 10.5, color: w.lastStep.running ? C.accent : (w.lastStep.ok ? C.dim : C.bad), marginTop: 1 } },
                        w.lastStep.running
                          ? '正在执行：' + w.lastStep.tool
                          : '最近一步：' + w.lastStep.tool +
                            (w.lastStep.durationMs !== null ? '（' + w.lastStep.durationMs + 'ms）' : '') +
                            (w.lastStep.ok ? '' : ' 失败'))
                    : null,
                ))),
          data && data.lastError
            ? h('div', { style: { fontSize: 10.5, color: C.bad, marginTop: 4 } }, '最近错误：' + String(data.lastError).slice(0, 120))
            : null,
        )
        : null,
      h('div', {
        onClick: () => setOpen((v) => !v),
        title: '个人 Agent 秘书面板',
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer',
          background: C.bg, border: '1px solid ' + C.border, borderRadius: 999,
          padding: '6px 12px', fontSize: 12, lineHeight: 1,
          boxShadow: '0 6px 20px rgba(0,0,0,0.30)', color: C.fg,
        },
      },
      dot(tone),
      h('span', null, '秘书'),
      h('span', { style: { color: C.dim } }, '在办 ' + nActive),
      submitted.length > 0 ? h('span', { style: { color: '#c8a03c', fontWeight: 600 } }, '待验收 ' + submitted.length) : null,
      nNeeds > 0 ? h('span', { style: { color: C.warn, fontWeight: 600 } }, '需要人 ' + nNeeds) : null))
    }

    function apply(ctx) {
      try {
        const slots = (ctx && ctx.slots) ||
          (ctx && typeof ctx.get === 'function' ? ctx.get('slots') : null)
        if (!slots || typeof slots.inject !== 'function') {
          console.warn('[secretary] 没有 slots 服务，面板跳过')
          return
        }
        const mount = () => slots.inject('shell.overlay', () => slots.register(
          { name: 'shell.overlay', id: 'secretary-status-pill', order: 8100, label: () => '个人 Agent 秘书' },
          Pill,
        ))
        if (typeof ctx.effect === 'function') ctx.effect(mount, 'secretary: 右下角只读药丸')
        else mount()
      } catch (e) {
        console.error('[secretary] 面板挂载失败：', e)
      }
    }

    return { inject: ['slots'], apply }
  },
})
