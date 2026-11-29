import test from 'node:test'
import assert from 'node:assert/strict'
import { modelFromEvents, summarizeSeed, trimSeedEvents } from '../../src/seed.js'

const user = (text, ts) => ({ type: 'user/message', time: ts, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const assistant = (text, ts) => ({ type: 'assistant/message', time: ts, data: { message: { content: [{ type: 'text', text }] } } })
const toolCall = (name, ts) => ({ type: 'tool/call', time: ts, data: { name } })
const toolResult = (name, ts) => ({ type: 'tool/result', time: ts, data: { message: { content: [{ type: 'text', text: 'ok' }] } } })
const telemetry = (ts) => ({ type: 'job/registered', time: ts, data: {} })

test('seed 裁剪：只留主人发言（助手消息会破坏结算校验）+ 丢遥测 + 开头补说明', () => {
  const events = []
  for (let i = 0; i < 200; i += 1) {
    events.push(user('u' + i, i * 3))
    events.push(assistant('a' + i, i * 3 + 1))
    events.push(telemetry(i * 3 + 2))
  }
  const r = trimSeedEvents(events, { maxEvents: 20 })
  assert.equal(r.trimmed, true)
  assert.equal(r.kept, 20)
  assert.equal(r.dropped, 400) // 200 条遥测 + 200 条助手消息
  assert.equal(r.events.length, 21) // 20 条 + 1 条说明
  assert.match(r.events[0].data.content[0].text, /上下文说明/)
  assert.equal(r.events[1].type, 'user/message')
  assert.equal(r.events[r.events.length - 1].data.content[0].text, 'u199')
})

test('seed 裁剪：短会话不裁剪、不加说明；助手消息不进 seed', () => {
  const r = trimSeedEvents([user('hi', 1), assistant('yo', 2)], { maxEvents: 100 })
  assert.equal(r.trimmed, false)
  assert.equal(r.events.length, 1)
  assert.equal(r.events[0].data.content[0].text, 'hi')
})

test('seed 裁剪：工具事件默认不进 seed（避免 tool calls need immediate results）', () => {
  const r = trimSeedEvents([toolCall('a', 1), toolResult('a', 2), user('问', 3)], { maxEvents: 100 })
  assert.equal(r.kept, 1)
  assert.equal(r.events.length, 1)
  assert.equal(r.events[0].type, 'user/message')
  const onlyTools = trimSeedEvents([toolCall('x', 1), toolResult('x', 2)], { maxEvents: 10 })
  assert.equal(onlyTools.kept, 0)
  assert.equal(onlyTools.events.length, 0)
})

test('seed 裁剪：显式 includeTools 时才带工具事件，且会丢掉悬空的', () => {
  const r = trimSeedEvents([toolCall('a', 1), toolResult('a', 2), user('问', 3), toolCall('b', 4)], { maxEvents: 100, includeTools: true })
  assert.equal(r.events[0].type, 'user/message')
  assert.notEqual(r.events[r.events.length - 1].type, 'tool/call')
})

test('seed 摘要：取最后几条主人发言（不含内核注入）', () => {
  const events = [
    user('第一件事：做任务树', 1),
    { type: 'user/message', time: 2, data: { source: { kind: 'kernel' }, content: [{ type: 'text', text: '【任务】...' }] } },
    user('第二件事：前端交接', 3),
  ]
  assert.deepEqual(summarizeSeed(events, { limit: 5 }), ['第一件事：做任务树', '第二件事：前端交接'])
})

test('模型推断：从最后一次 request/header 里捡出 provider/model', () => {
  const events = [
    { type: 'request/header', time: 1, data: { header: { config: { provider: 'zai', model: 'glm-5.3' } } } },
    { type: 'request/header', time: 2, data: { header: { config: { provider: 'moonshotai-cn', model: 'kimi-k3' } } } },
  ]
  assert.deepEqual(modelFromEvents(events), { provider: 'moonshotai-cn', model: 'kimi-k3' })
  assert.equal(modelFromEvents([]), null)
})
