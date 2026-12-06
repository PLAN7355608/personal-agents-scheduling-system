import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/db.js'
import { appendEvent } from '../../src/events.js'
import { createWorkItem } from '../../src/workitems.js'
import { hasSecret, scanLedger, scrubLedger, scrubText, scrubValue } from '../../src/scrub.js'

// 下面全是「结构像、内容假」的测试值，不是真实凭据；preflight-ignore
const CASES = [
  'key=sk-test-0123456789abcdefghij', // 假 key；preflight-ignore
  'Authorization: Bearer testtoken0123456789', // 假 token；preflight-ignore
  'password: "hunter2"', // 假口令；preflight-ignore
  'token=ghp_test0123456789abcdefghijklmn', // 假 GitHub token；preflight-ignore
  '-----BEGIN RSA PRIVATE KEY-----\nMIIE-fake-body\n-----END RSA PRIVATE KEY-----', // 假私钥块；preflight-ignore
]

test('打码：常见 key/口令/私钥形态被抹掉，保留 sha 前缀', () => {
  for (const c of CASES) {
    assert.equal(hasSecret(c), true, c)
    const out = scrubText(c)
    assert.match(out, /\[已打码:sha=[0-9a-f]{8}\]/, c)
    assert.equal(out.includes('hunter2'), false)
  }
})

test('打码：中文散文里提一句 token= 不误报，但 X_API_KEY=… 仍命中', () => {
  assert.equal(hasSecret('保留 header 与 ?token= 两条原有路径（默认不收紧）'), false)
  assert.equal(hasSecret('export QWEN_API_KEY=sk-test-abc'), true)
})

test('打码：普通文本/路径/人名不动', () => {
  const plain = '把示例名单整理成 xlsx，放在 E:\\work\\a.txt'
  assert.equal(hasSecret(plain), false)
  assert.equal(scrubText(plain), plain)
})

test('打码：嵌套对象递归处理，数字原样', () => {
  const out = scrubValue({ a: 'token=abc12345', b: { c: ['sk-test-0987654321abcdef'], n: 42 }, ok: true })
  assert.match(out.a, /已打码/)
  assert.match(out.b.c[0], /已打码/)
  assert.equal(out.b.n, 42)
  assert.equal(out.ok, true)
})

test('账本写入即打码：appendEvent 不会把凭据落库', () => {
  const db = openDb()
  const ev = appendEvent(db, { type: 'worker.tool', ownerId: 'owner', actor: 'worker', payload: { tool: 'pwsh', summary: 'curl -H "Authorization: Bearer abcdefghijklmnopqrst"' } })
  assert.match(JSON.stringify(ev.payload), /已打码/)
  assert.equal(JSON.stringify(ev.payload).includes('abcdefghijklmnopqrst'), false)
  db.close()
})

test('擦除：scan 找到、apply 擦掉、再 scan 归零；任务原文也处理', () => {
  const db = openDb()
  appendEvent(db, { type: 'worker.tool', ownerId: 'owner', actor: 'worker', payload: { tool: 'pwsh', summary: 'export QWEN_API_KEY=sk-test-aaaaaaaaaaaaaaaa' } })
  const { item } = createWorkItem(db, { channel: 'gui', peer: 'owner', msgId: 'm1', kind: 'task', intent: '用 sk-test-bbbbbbbbbbbbbbbb 调接口' })
  // 事件在写入时就已经打码了（第一道），所以 scan 只会命中「历史遗留」的任务原文
  const hits = scanLedger(db, {})
  assert.ok(hits.length >= 1)
  assert.equal(hits.every((h) => h.kind === 'workitem'), true)
  const r = scrubLedger(db, { limit: 500 })
  assert.ok(r.workitems >= 1)
  assert.equal(scanLedger(db, {}).length, 0)
  const row = db.prepare('SELECT intent FROM workitems WHERE id = ?').get(item.id)
  assert.match(row.intent, /已打码/)
  db.close()
})

