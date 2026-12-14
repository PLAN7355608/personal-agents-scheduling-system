// 装配层测试脚手架：用桩服务把真实内核 apply(ctx, config) 整个拉起来（进程内，无 spawn）。
// 覆盖的是 index.js 的装配逻辑本身：工具注册/守卫接线/派单泵/看门狗/定时 tick/HTTP 路由。
// 桩的边界（诚实声明）：
//   - '@deepseek-ai/dsh-tools' 用恒等桩（真实包在 app.asar 内，node 解析不到；index.js 只透传 defineTool）；
//   - DSH 服务（connection/typertGateway/agents/agentPresets/llm/approval/...）全部是记录型桩，
//     不发真实 RPC、不调真实模型；llm.stream 默认吐「验收通过」JSON，可改。
//   - 数据库是真 SQLite（临时文件，WAL），状态机/账本/迁移全走真代码。
// 临时库建在 PASS/artifacts/qa-asm-*（gitignored），dispose 时整目录删除。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from 'node:module'
import { openDb } from '../../src/db.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ROOT = join(HERE, '..', '..')
export const REPO_ROOT = join(PLUGIN_ROOT, '..')

export const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms))

let hooksRegistered = false
function ensureHooks() {
  if (hooksRegistered) return
  register('./resolve-stub.mjs', import.meta.url)
  hooksRegistered = true
}

/** 拉起一个内核实例。config 覆盖 DEFAULTS（dbPath/workspaceRoot 已给好）。 */
export async function bootKernel(config = {}) {
  ensureHooks()
  const { apply } = await import('../../index.js')

  const artifacts = join(REPO_ROOT, 'artifacts')
  mkdirSync(artifacts, { recursive: true })
  const tmp = mkdtempSync(join(artifacts, 'qa-asm-'))
  const dbPath = join(tmp, 'secretary.db')

  const disposers = []
  const handlers = {}
  const tools = new Map()
  const guards = []
  const routes = []
  const timers = []
  const prompts = []
  const createdSessions = []
  const modelSelects = []
  const policySets = []
  const permissionSets = []
  const agentsMap = new Map()
  let sessionSeq = 0

  const services = {
    connection: { createPeer: () => ({ principal: { kind: 'owner' } }) },
    typertGateway: {
      invoke: async ({ namespace, method, args }) => {
        const req = (args && args.request) || {}
        if (namespace === 'session' && method === 'create') {
          sessionSeq += 1
          const sid = 'w-stub-' + sessionSeq
          agentsMap.set(sid, {
            id: sid,
            model: { select: (m) => modelSelects.push({ sid, ...m }) },
            interrupt: () => {},
          })
          createdSessions.push({ sid, cwd: req.cwd, preset: req.agentPreset })
          return { sessionId: sid }
        }
        if (namespace === 'session' && method === 'prompt') {
          prompts.push({ sid: req.sessionId, text: (req.content && req.content[0] && req.content[0].text) || '' })
          return {}
        }
        if (namespace === 'session' && method === 'modelCatalog') return { providers: [] }
        return {}
      },
    },
    agents: {
      get: (sid) => agentsMap.get(sid) || null,
      resume: async ({ resumeSessionId }) => ({ agent: agentsMap.get(resumeSessionId) || { id: resumeSessionId } }),
      currentInitiator: () => null,
    },
    agentPresets: {
      resolve: async (id) => ({ id }),
      mount: async () => {},
      presetForSession: (sess) => {
        const sid = sess && (sess.id || sess.sessionId)
        if (sid && agentsMap.has(sid)) return 'secretary-worker'
        if (sid && String(sid).startsWith('relay')) return 'secretary-relay'
        return null
      },
    },
    llm: {
      resolveCallConfig: async () => ({}),
      // 默认：验收员桩输出「通过」。要测不可用/驳回，改 harness.services.llm.stream。
      stream: async function* () {
        yield { type: 'text-delta', text: '{"pass":true,"reason":"stub 验收通过","failed":[]}' }
      },
    },
    approval: { setPolicy: (agent, p) => policySets.push({ id: agent && agent.id, policy: p }) },
    sessions: { get: () => null },
    permissionPresets: { set: (session, target) => permissionSets.push({ target }) },
    workspaceRegistry: { pinSession: async () => {} },
    clientModules: { graph: () => ({ entries: [{ id: 'dsh-secretary-core' }], rev: 1 }) },
  }

  const ctx = {
    ...services,
    get(key) { return services[key] },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return d
    },
    on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
    inject(deps, cb) {
      if (deps.includes('webServer')) {
        cb({
          webServer: { register: (r) => { routes.push(r); return () => {} } },
          effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
        })
      }
    },
    tools: {
      register: (def) => { tools.set(def.name, def); return () => {} },
      guard: (fn) => { guards.push(fn); return () => {} },
    },
  }

  // 捕获 setInterval 回调（看门狗 30s / 简报 60s），测试里手动 tick，不等真实时间。
  const origSetInterval = globalThis.setInterval
  globalThis.setInterval = (fn, ms, ...rest) => {
    const id = origSetInterval(fn, ms, ...rest)
    timers.push({ fn, ms, id })
    return id
  }
  try {
    apply(ctx, {
      dbPath,
      workspaceRoot: REPO_ROOT,
      searchDirs: [],
      dispatchDelayMs: 0,
      guiNotify: { enabled: false },
      briefing: { enabled: false },
      archive: { enabled: false },
      backup: { enabled: false, offsite: false },
      retention: { enabled: false },
      judge: { enabled: false },
      ...config,
    })
  } finally {
    globalThis.setInterval = origSetInterval
  }

  // 第二条连接：断言/回拨时间戳用（WAL 允许多连接；内核自己的连接由 disposer 关）。
  const db = openDb({ path: dbPath })

  async function callTool(name, args, exec = {}) {
    const def = tools.get(name)
    if (!def) throw new Error('工具未注册：' + name)
    return def.execute(args, { name, arguments: args, ...exec })
  }

  function workerExec(sid) {
    return { agent: { session: { id: sid }, sessionId: sid } }
  }

  async function tickWatchdog() {
    const t = timers.find((x) => x.ms === 30000)
    if (!t) throw new Error('没捕获到 30s 看门狗定时器')
    await t.fn()
  }

  async function http(method, path, body = null) {
    const route = routes.find((r) => r.path === '/secretary/v1')
    if (!route) throw new Error('HTTP 路由未注册')
    const payload = body === null ? null : Buffer.from(JSON.stringify(body))
    const req = {
      url: path,
      method,
      headers: { host: '127.0.0.1:3080', ...(payload ? { 'content-type': 'application/json' } : {}) },
      socket: { remoteAddress: '127.0.0.1' },
      on(ev, cb) {
        if (ev === 'data' && payload) queueMicrotask(() => cb(payload))
        if (ev === 'end') queueMicrotask(() => cb())
        return req
      },
      destroy() {},
    }
    const res = { statusCode: 0, body: '', setHeader() {}, end(p) { this.body = p == null ? '' : String(p) } }
    await route.handler(req, res)
    let json = null
    try { json = JSON.parse(res.body) } catch { /* 非 JSON */ }
    return { status: res.statusCode, json, text: res.body }
  }

  function dispose() {
    for (const d of disposers.reverse()) { try { d() } catch { /* ignore */ } }
    try { db.close() } catch { /* ignore */ }
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  return {
    ctx, services, tools, guards, routes, handlers, timers,
    prompts, createdSessions, modelSelects, policySets, permissionSets, agentsMap,
    db, tmp, dbPath,
    callTool, workerExec, tickWatchdog, http, dispose,
  }
}
