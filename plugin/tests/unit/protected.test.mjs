import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isProtectedPath, escalationReason, protectedBoundaryReason } from '../../src/protected.js'

test('isProtectedPath 拦系统目录', () => {
  assert.equal(isProtectedPath('C:\\Windows\\System32\\drivers\\etc\\hosts'), true)
  assert.equal(isProtectedPath('C:/Windows/Temp/x.txt'), true)
  assert.equal(isProtectedPath('C:\\Program Files\\x'), true)
  assert.equal(isProtectedPath('C:\\ProgramData\\x'), true)
  assert.equal(isProtectedPath('E:\\workspace\\PASS\\x.txt'), false)
})

test('escalationReason 拦提权与系统修改命令', () => {
  assert.ok(escalationReason('Start-Process powershell -Verb RunAs -ArgumentList x'))
  assert.ok(escalationReason('schtasks /create /tn x /tr y'))
  assert.ok(escalationReason('takeown /f C:\\Windows\\System32\\x'))
  assert.ok(escalationReason('reg add HKLM\\Software\\x /v y'))
  assert.ok(escalationReason('Set-Content C:\\Windows\\System32\\drivers\\etc\\hosts -Value x'))
  assert.equal(escalationReason('Get-ChildItem E:\\workspace'), null)
})

test('protectedBoundaryReason 按工具和参数判断', () => {
  assert.deepEqual(protectedBoundaryReason('write', { file_path: 'C:\\Windows\\x.txt' }), { kind: 'path', detail: '写入系统目录：C:\\Windows\\x.txt' })
  assert.equal(protectedBoundaryReason('write', { file_path: 'E:\\tmp\\x.txt' }), null)
  assert.ok(protectedBoundaryReason('pwsh', { command: 'Start-Process cmd -Verb RunAs' }))
  assert.equal(protectedBoundaryReason('pwsh', { command: 'Get-Date' }), null)
})

test('Linux 边界：系统目录与用户敏感目录被拦，普通工作区放行', () => {
  assert.equal(isProtectedPath('/etc/hosts'), true)
  assert.equal(isProtectedPath('/etc/'), true)
  assert.equal(isProtectedPath('/usr/local/bin/foo'), true)
  assert.equal(isProtectedPath('/boot/grub.cfg'), true)
  assert.equal(isProtectedPath('/root/.ssh/authorized_keys'), true)
  assert.equal(isProtectedPath('/var/log/syslog'), true)
  // 用户级敏感目录
  assert.equal(isProtectedPath('~/.ssh/authorized_keys'), true)
  assert.equal(isProtectedPath('~/.aws/credentials'), true)
  // 正常路径不该误伤
  assert.equal(isProtectedPath('/home/lab/work/PASS/plugin/index.js'), false)
  assert.equal(isProtectedPath('/tmp/x.txt'), false)
  assert.equal(isProtectedPath('E:/workspace/a.txt'), false)
})

test('Linux 边界：.. 绕过被 realpath 挡住', () => {
  assert.equal(isProtectedPath('/etc/../etc/hosts'), true)
  assert.equal(isProtectedPath('/tmp/../etc/passwd'), true)
})

test('Linux 提权命令识别：sudo/systemctl 改状态/crontab 写入/裸设备', () => {
  assert.ok(escalationReason('sudo systemctl restart dsh-web'))
  assert.ok(escalationReason('su - root'))
  assert.ok(escalationReason('systemctl disable dsh-web'))
  assert.ok(escalationReason('crontab -e'))
  assert.ok(escalationReason('mount /dev/sdb1 /mnt'))
  assert.ok(escalationReason('dd if=/dev/zero of=/dev/sda'))
  assert.ok(escalationReason('useradd backdoor'))
  assert.ok(escalationReason('echo "x" >> /etc/hosts'))
  // 只读操作不拦
  assert.equal(escalationReason('systemctl status dsh-web'), null)
  assert.equal(escalationReason('cat /etc/hosts'), null)
  assert.equal(escalationReason('node plugin/tests/run.mjs'), null)
})
