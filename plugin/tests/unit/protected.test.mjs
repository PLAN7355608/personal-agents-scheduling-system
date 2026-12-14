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

test('crontab 规则：只读列举与「只是提到 crontab」放行，真写入才拦', () => {
  const read = [
    'crontab -l',
    'crontab -u lab -l',
    'crontab --help',
    'crontab -h',
    'crontab -l > /tmp/cron.txt',
    // 只读命令，命令行里出现 crontab 字样
    "sed -n '80,115p' /home/lab/pass/plugin/src/protected.js | grep -n crontab",
    "sed -n '/crontab/,+2p' src/protected.js",
    'grep crontab -n src/protected.js',
    'grep -n crontab -A3 src/protected.js',
    'cat /etc/crontab',
    'echo "run crontab -e later"',
    'bash -c "crontab -l"',
  ]
  const write = [
    'crontab -e',
    'crontab -r',
    'crontab -er',
    'crontab -',
    'crontab file.txt',
    'crontab -u lab file.txt',
    'crontab -u lab -e',
    'crontab -uroot -r',
    'echo "* * * * * x" | crontab -',
    '(crontab -l; echo "* * * * * x") | crontab -',
    'crontab<file.txt',
    'crontab  -e',
    'sudo crontab -l >/dev/null; crontab -e',
  ]
  for (const c of read) assert.equal(escalationReason(c), null, '只读被误拦：' + c)
  for (const c of write) assert.match(String(escalationReason(c)), /定时任务/, '真写入没拦：' + c)
  // -l 与文件名互斥：出现了 -l 就是列举，后面的文字不当成文件
  assert.equal(escalationReason('crontab -l extra'), null)
  // PowerShell：反引号是转义符，不是命令分隔符；说明文字里提到 crontab 不算调用
  assert.equal(protectedBoundaryReason('pwsh', { command: 'Write-Output "误拦 `crontab -l` 与 `crontab file.txt`"' }), null)
  // 同样的文字按 bash 解析时，引号后面算命令位置（保守：字符串里的写入形态仍会拦）
  assert.ok(protectedBoundaryReason('bash', { command: 'echo "crontab file.txt"' }))
  assert.ok(protectedBoundaryReason('pwsh', { command: 'crontab file.txt' }))
})
