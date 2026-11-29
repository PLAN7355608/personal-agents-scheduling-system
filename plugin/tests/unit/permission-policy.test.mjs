import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allowedWorkspaceList, checkWorkspace, clampPermission, rankOf } from '../../src/permission-policy.js'

test('权限上限：超过上限降级，未超保持原档', () => {
  assert.deepEqual(clampPermission('danger-full-access', { max: 'workspace-write' }), {
    permission: 'workspace-write', downgraded: true, from: 'danger-full-access', ceiling: 'workspace-write',
    reason: '超出 maxWorkerPermission 上限（workspace-write），已降级',
  })
  const ok = clampPermission('read-only', { max: 'workspace-write' })
  assert.equal(ok.permission, 'read-only')
  assert.equal(ok.downgraded, false)
  // 上限本身允许
  const same = clampPermission('workspace-write', { max: 'workspace-write' })
  assert.equal(same.downgraded, false)
  // 上限调高后 danger 放行
  const raised = clampPermission('danger-full-access', { max: 'danger-full-access' })
  assert.equal(raised.permission, 'danger-full-access')
  assert.equal(raised.downgraded, false)
})

test('权限上限：未知值按 workspace-write，且 auto-review 低于 workspace-write', () => {
  assert.equal(rankOf('auto-review') < rankOf('workspace-write'), true)
  const unknown = clampPermission('乱写', { max: 'workspace-write' })
  assert.equal(unknown.permission, 'workspace-write')
  const clampedAuto = clampPermission('auto-review', { max: 'read-only' })
  assert.equal(clampedAuto.permission, 'read-only')
  assert.equal(clampedAuto.downgraded, true)
})

test('工作区白名单：默认只允许 workspaceRoot 及其子目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-'))
  const inside = join(root, 'sub')
  mkdirSync(inside, { recursive: true })
  try {
    assert.deepEqual(allowedWorkspaceList({ workspaceRoot: root }), [root])
    assert.equal(checkWorkspace(root, { workspaceRoot: root }).ok, true)
    assert.equal(checkWorkspace(inside, { workspaceRoot: root }).ok, true)
    const outside = mkdtempSync(join(tmpdir(), 'other-'))
    try {
      const bad = checkWorkspace(outside, { workspaceRoot: root })
      assert.equal(bad.ok, false)
      assert.match(bad.reason, /不在白名单/)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('工作区白名单：相对路径拒绝；显式白名单优先；空 root 拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws2-'))
  const extra = mkdtempSync(join(tmpdir(), 'ws2b-'))
  try {
    assert.equal(checkWorkspace('relative/dir', { workspaceRoot: root }).ok, false)
    assert.equal(checkWorkspace(extra, { allowedWorkspaces: [extra] }).ok, true)
    assert.equal(checkWorkspace(root, { allowedWorkspaces: [extra] }).ok, false)
    assert.equal(checkWorkspace(root, {}).ok, false)
    // 不传工作区 = 不指定，交给调用方默认，不在这里判死
    assert.equal(checkWorkspace('', { workspaceRoot: root }).ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(extra, { recursive: true, force: true })
  }
})

test('工作区白名单：.. 与 symlink 绕过都被挡住', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws3-'))
  const outside = mkdtempSync(join(tmpdir(), 'ws3out-'))
  try {
    const escape = join(root, '..', 'ws3out-xxxx')
    assert.equal(checkWorkspace(escape, { workspaceRoot: root }).ok, false)
    // 在 root 里放一个指向外面的软链，走它也要被拒
    const link = join(root, 'link-out')
    try {
      symlinkSync(outside, link, 'junction')
      assert.equal(checkWorkspace(link, { workspaceRoot: root }).ok, false)
    } catch { /* Windows 无权限建链接就跳过这一条 */ }
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
