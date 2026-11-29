// 权限档上限与工作区白名单：内核级的越权边界，纯函数，方便单测。
// 为什么要它：任务可以由工人、Relay、HTTP、定时计划发起，只要有一处传了
// danger-full-access 或 workspace=/etc，就等于把整台机器的写权限交出去。
import { realpathSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'

export const PERMISSION_RANK = {
  'read-only': 0,
  'auto-review': 1,
  'workspace-write': 2,
  'danger-full-access': 3,
}

export const PERMISSION_ORDER = ['read-only', 'auto-review', 'workspace-write', 'danger-full-access']

export function rankOf(permission) {
  const p = String(permission || '').trim()
  return PERMISSION_RANK[p] == null ? PERMISSION_RANK['workspace-write'] : PERMISSION_RANK[p]
}

/** 按上限收敛权限档：超了就降级，并返回是否降级（调用方负责写事件）。 */
export function clampPermission(requested, { max = 'workspace-write' } = {}) {
  const want = String(requested || '').trim() || 'workspace-write'
  const ceiling = String(max || '').trim() || 'workspace-write'
  if (PERMISSION_RANK[want] == null) return { permission: 'workspace-write', downgraded: false, from: want, ceiling }
  if (PERMISSION_RANK[ceiling] == null) return { permission: want, downgraded: false, from: want, ceiling: null }
  if (rankOf(want) <= rankOf(ceiling)) return { permission: want, downgraded: false, from: want, ceiling }
  return {
    permission: ceiling,
    downgraded: true,
    from: want,
    ceiling,
    reason: '超出 maxWorkerPermission 上限（' + ceiling + '），已降级',
  }
}

/** 允许的工作区：显式配置优先，否则只有 workspaceRoot 本身。返回绝对路径数组。 */
export function allowedWorkspaceList({ allowedWorkspaces = [], workspaceRoot = null } = {}) {
  const list = (allowedWorkspaces || []).map((p) => String(p || '').trim()).filter(Boolean).map((p) => resolve(p))
  if (list.length) return list
  return workspaceRoot ? [resolve(String(workspaceRoot))] : []
}

function realOrResolved(p) {
  try { return realpathSync(p) } catch { return resolve(p) }
}

function isUnder(child, parent) {
  const c = process.platform === 'win32' ? child.toLowerCase() : child
  const p = process.platform === 'win32' ? parent.toLowerCase() : parent
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep)
}

/**
 * 工作区校验：必须落在允许目录内。
 * 用 realpath 再比前缀，避免 `..` 或者 symlink 绕过（Windows 上不区分大小写）。
 */
export function checkWorkspace(workspace, { allowedWorkspaces = [], workspaceRoot = null } = {}) {
  const raw = String(workspace || '').trim()
  if (!raw) return { ok: true, workspace: null, reason: null }
  if (!isAbsolute(raw)) {
    return { ok: false, workspace: raw, reason: '工作区必须是绝对路径：' + raw }
  }
  const allowed = allowedWorkspaceList({ allowedWorkspaces, workspaceRoot })
  if (!allowed.length) return { ok: false, workspace: raw, reason: '没有配置可用的工作区白名单（workspaceRoot 为空）' }
  const target = realOrResolved(raw)
  for (const dir of allowed) {
    if (isUnder(target, realOrResolved(dir))) return { ok: true, workspace: target, reason: null }
  }
  return {
    ok: false,
    workspace: target,
    reason: '工作区不在白名单内：' + target + '（允许：' + allowed.join('、') + '）',
  }
}

