// 只读 HTTP 的鉴权：token 用 crypto.timingSafeEqual 比（防时序侧信道）。
// 向后兼容纪律：
// - header x-secretary-token 与 query ?token= 两条原有路径默认都放行；
// - 「拒绝 ?token=」是新增收紧行为，只做开关（allowQueryToken=false），默认不开，
//   等面板/外部调用方都确认走 header 后再单独提交打开（query 会进访问日志/浏览器历史，这是要收掉它的原因）。
import { timingSafeEqual } from 'node:crypto'

// 常量时间比较。长度不同直接不等（长度不是秘密），但先自比一次，把长度差异带来的时序差压平。
export function tokenEqual(a, b) {
  const sa = Buffer.from(String(a ?? ''), 'utf8')
  const sb = Buffer.from(String(b ?? ''), 'utf8')
  if (sa.length === 0 || sb.length === 0) return false
  if (sa.length !== sb.length) {
    timingSafeEqual(sa, sa)
    return false
  }
  return timingSafeEqual(sa, sb)
}

export function isLoopback(req) {
  const ip = String((req && req.socket && req.socket.remoteAddress) || '')
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

// - 配了 token：header 或（allowQueryToken 时）query 命中即放行
// - 没配 token：只放行本机 loopback；且**写操作**必须没有外站 Origin
//   （浏览器跨站/同站 fetch 都会带 Origin，挡住 no-cors 打 localhost 的 CSRF；
//   curl/脚本不带 Origin，不受影响）
export function httpAuthorized({ token = '', allowQueryToken = true, req, url, method = 'GET' } = {}) {
  if (token) {
    const header = String((req && req.headers && req.headers['x-secretary-token']) || '')
    if (tokenEqual(header, token)) return true
    if (allowQueryToken && url && url.searchParams) {
      const query = String(url.searchParams.get('token') || '')
      if (tokenEqual(query, token)) return true
    }
    return false
  }
  if (!isLoopback(req)) return false
  const m = String(method || 'GET').toUpperCase()
  if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS') {
    const origin = String((req && req.headers && req.headers.origin) || '')
    if (origin) {
      const host = String((req && req.headers && req.headers.host) || '')
      try {
        const o = new URL(origin)
        if (!host || o.host !== host) return false
      } catch { return false }
    }
  }
  return true
}
