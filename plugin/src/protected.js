// 系统保护路径 / 提权命令识别：给工人守卫用，避免工人悄悄改系统配置或提权。
// Windows 与 Linux 各一套边界；路径先尽量 realpath 再比，防 `..` 和 symlink 绕过。
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, resolve, sep } from 'node:path'

const WIN_PROTECTED = [
  /^[a-z]:\\windows(\\|$)/i,
  /^[a-z]:\\program files( \(x86\))?(\\|$)/i,
  /^[a-z]:\\programdata(\\|$)/i,
  /^[a-z]:\\users\\[^\\]+\\appdata\\local\\microsoft\\windows\\inetcache(\\|$)/i,
]

// Linux/macOS：系统目录 + 用户级敏感目录（~/.ssh、~/.gnupg 等）
const POSIX_PROTECTED = [
  /^\/etc(\/|$)/,
  /^\/usr(\/|$)/,
  /^\/bin(\/|$)/,
  /^\/sbin(\/|$)/,
  /^\/lib(32|64)?(\/|$)/,
  /^\/boot(\/|$)/,
  /^\/root(\/|$)/,
  /^\/var(\/|$)/,
  /^\/proc(\/|$)/,
  /^\/sys(\/|$)/,
  /^\/dev(\/|$)/,
  /^\/System(\/|$)/,
  /^\/Library(\/|$)/,
]

const HOME = String(homedir() || '').replace(/\\/g, '/')

function normalise(input) {
  const s = String(input || '').trim().replace(/\\/g, '/')
  // 纯 POSIX 写法先做词法折叠（`/tmp/../etc/passwd` → `/etc/passwd`），否则 ../ 就绕过去了
  if (s.startsWith('/')) return posix.normalize(s)
  return s
}

/** 尽量解析真实路径：文件不存在时取「最近的已存在祖先」的 realpath 再拼剩余部分。 */
function resolveForMatch(p) {
  try { return realpathSync(p) } catch { /* 不存在就走下面的逐级回退 */ }
  let cur = resolve(p)
  const tail = []
  for (let i = 0; i < 12; i += 1) {
    try {
      const real = realpathSync(cur)
      return tail.length ? real + sep + tail.join(sep) : real
    } catch {
      const parent = resolve(cur, '..')
      if (parent === cur) break
      tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ''))
      cur = parent
    }
  }
  return resolve(p)
}

/** 是否系统保护路径（Windows 系统目录 / Linux 系统目录 / ~/.ssh 等）。 */
export function isProtectedPath(input) {
  const raw = normalise(input)
  if (!raw) return false
  const real = normalise(resolveForMatch(input))
  const candidates = [raw, real]
  for (const c of candidates) {
    if (WIN_PROTECTED.some((re) => re.test(c.replace(/\//g, '\\')))) return true
    if (POSIX_PROTECTED.some((re) => re.test(c))) return true
    // 用户级敏感目录：~/.ssh、~/.gnupg、~/.aws、~/.kube、~/.docker（只挡这些，不挡整个 home）
    if (HOME && (c === HOME || c.startsWith(HOME + '/'))) {
      const rel = c.slice(HOME.length).replace(/^\//, '')
      if (/^\.(ssh|gnupg|aws|kube|docker|config\/gcloud)(\/|$)/.test(rel)) return true
      if (rel === '.bashrc' || rel === '.profile' || rel === '.bash_profile' || rel === '.zshrc') return true
    }
    // 相对写法的 ~/.ssh（没展开成绝对路径时）
    if (/^~\/\.(ssh|gnupg|aws|kube|docker)(\/|$)/.test(c)) return true
  }
  return false
}

const WIN_ESCALATION = [
  { re: /-verb\s+runas/i, why: '用 RunAs 提权启动进程' },
  { re: /start-process[^\n]*-verb\s+runas/i, why: '用 Start-Process -Verb RunAs 提权' },
  { re: /schtasks(\.exe)?[^\n]*\/create/i, why: '创建计划任务（可绕开权限）' },
  { re: /takeown[^\n]*(windows|program files)/i, why: '修改系统文件所有权' },
  { re: /icacls[^\n]*(windows|program files)/i, why: '修改系统目录 ACL' },
  { re: /reg\s+add[^\n]*hklm/i, why: '修改 HKLM 注册表' },
  { re: /(set-content|add-content|copy-item|out-file)[^\n]*\\windows\\(system32\\)?drivers\\etc\\hosts/i, why: '写系统 hosts 文件' },
]

const POSIX_ESCALATION = [
  { re: /(^|[;&|]\s*)sudo\b/, why: '用 sudo 提权' },
  { re: /(^|[;&|]\s*)su\s+(-\S*\s*)?(root|\-)(\s|$)/, why: '切到 root' },
  { re: /\bsystemctl\s+(start|stop|restart|reload|enable|disable|mask|daemon-reload|poweroff|reboot)\b/, why: '改系统服务状态' },
  { re: /\bcrontab\s+(-[a-z]*[er]\b|-)/, why: '写系统定时任务' },
  { re: /\b(mount|umount|swapon|swapoff|insmod|modprobe|iptables|nft|ufw|systemd-run)\b/, why: '改系统级配置/挂载' },
  { re: /\b(useradd|usermod|userdel|groupadd|passwd|chpasswd|visudo)\b/, why: '改系统账号' },
  { re: /\b(mkfs(\.\w+)?|fdisk|parted|dd\s+[^\n]*of=\/dev\/)\b/, why: '改磁盘/裸设备' },
  { re: /\bchmod\s+(-R\s+)?[0-7]{3,4}\s+\/(etc|usr|bin|sbin|boot|var)\b/, why: '改系统目录权限' },
  { re: /\bchown\s+(-R\s+)?[^\n]+(\/etc|\/usr|\/bin|\/sbin|\/boot|\/var)\b/, why: '改系统目录属主' },
  { re: /(^|[^0-9])>>?\s*\/(etc|usr|bin|sbin|boot|root)\//, why: '重定向写系统目录' },
]

/** 命令是否包含提权/系统修改动作；返回命中说明，没有命中返回 null。 */
export function escalationReason(command) {
  const cmd = String(command || '')
  if (!cmd) return null
  for (const p of [...WIN_ESCALATION, ...POSIX_ESCALATION]) {
    if (p.re.test(cmd)) return p.why
  }
  return null
}

/**
 * 统一检查一个工具调用是否触碰系统保护边界。
 * 返回 { kind, detail } 或 null。
 */
export function protectedBoundaryReason(name, args) {
  const a = args && typeof args === 'object' ? args : {}
  if (name === 'write' || name === 'edit' || name === 'write_file' || name === 'apply_patch') {
    const target = a.file_path || a.path || a.file || ''
    if (isProtectedPath(target)) return { kind: 'path', detail: '写入系统目录：' + target }
    return null
  }
  if (name === 'bash' || name === 'pwsh') {
    const command = typeof args === 'string' ? args : String(a.command || a.script || '')
    const why = escalationReason(command)
    if (why) return { kind: 'command', detail: why }
    return null
  }
  return null
}

