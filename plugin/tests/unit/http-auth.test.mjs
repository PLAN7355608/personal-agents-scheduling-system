import { test } from 'node:test'
import assert from 'node:assert/strict'
import { httpAuthorized, isLoopback, tokenEqual } from '../../src/http-auth.js'

const loopReq = (headers = {}) => ({ headers, socket: { remoteAddress: '127.0.0.1' } })
const remoteReq = (headers = {}) => ({ headers, socket: { remoteAddress: '10.0.0.8' } })
const urlOf = (s) => new URL(s, 'http://x')
// 用例里的假 token（不是真实凭据）；preflight-ignore
const TOKEN = 's3cret'

test('tokenEqual：相等返回 true，不等/空值返回 false', () => {
  assert.equal(tokenEqual('abc123', 'abc123'), true)
  assert.equal(tokenEqual('abc123', 'abc124'), false)
  assert.equal(tokenEqual('abc123', 'abc1234'), false)
  assert.equal(tokenEqual('', 'abc'), false)
  assert.equal(tokenEqual('', ''), false)
})

test('配了 token：header 命中放行（向后兼容路径一）', () => {
  // 用例里的假 token，preflight-ignore
  const req = remoteReq({ 'x-secretary-token': TOKEN })
  // 同一个假 token，preflight-ignore
  assert.equal(httpAuthorized({ token: TOKEN, req, url: urlOf('/secretary/v1/panel') }), true)
})

test('配了 token：query 命中默认仍放行（向后兼容，不收紧）', () => {
  const req = remoteReq()
  assert.equal(httpAuthorized({ token: TOKEN, req, url: urlOf('/secretary/v1/panel?token=s3cret') }), true)
})

test('allowQueryToken=false 时只认 header，query 被拒（开关默认不开）', () => {
  const req = remoteReq()
  assert.equal(httpAuthorized({ token: TOKEN, allowQueryToken: false, req, url: urlOf('/secretary/v1/panel?token=s3cret') }), false)
  const req2 = remoteReq({ 'x-secretary-token': TOKEN })
  assert.equal(httpAuthorized({ token: TOKEN, allowQueryToken: false, req: req2, url: urlOf('/secretary/v1/panel') }), true)
})

test('配了 token：token 错误一律 401，连 loopback 也不放行', () => {
  const req = loopReq({ 'x-secretary-token': 'wrong' })
  assert.equal(httpAuthorized({ token: TOKEN, req, url: urlOf('/x') }), false)
})

test('没配 token：loopback GET 放行，外网拒绝', () => {
  assert.equal(httpAuthorized({ token: '', req: loopReq(), url: urlOf('/x') }), true)
  assert.equal(httpAuthorized({ token: '', req: remoteReq(), url: urlOf('/x') }), false)
})

test('没配 token：写操作同源 Origin 放行，外站 Origin 拒绝', () => {
  const okReq = loopReq({ origin: 'http://127.0.0.1:57166', host: '127.0.0.1:57166' })
  assert.equal(httpAuthorized({ token: '', req: okReq, url: urlOf('/x'), method: 'POST' }), true)
  const evilReq = loopReq({ origin: 'http://evil.example', host: '127.0.0.1:57166' })
  assert.equal(httpAuthorized({ token: '', req: evilReq, url: urlOf('/x'), method: 'POST' }), false)
  const noOrigin = loopReq()
  assert.equal(httpAuthorized({ token: '', req: noOrigin, url: urlOf('/x'), method: 'POST' }), true)
})

test('isLoopback 识别 v4/v6 回环', () => {
  assert.equal(isLoopback(loopReq()), true)
  assert.equal(isLoopback({ socket: { remoteAddress: '::1' } }), true)
  assert.equal(isLoopback({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), true)
  assert.equal(isLoopback(remoteReq()), false)
})




