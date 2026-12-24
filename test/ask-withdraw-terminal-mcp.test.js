// ask_withdraw with a reason (MCP side): the tool schema, the result, the validation (ToolError), what ask_get / ask_wait
// show for a withdrawn ask, and the local ask cache <MESH_HOME>/asks/<session_id>.json. docs/MOBILE.md "Asks".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { startHub } from './helpers.js'
import { startSession } from './acceptance/helpers.js'
import { askCachePath } from '../lib/askcache.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const read = (home, sid) => JSON.parse(fs.readFileSync(askCachePath(home, sid), 'utf8'))
const ids = (home, sid) => read(home, sid).items.map(i => i.ask_id)

async function withHub(fn) {
  const h = await startHub({ nodes: NODES })
  const phone = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'sid-phone-mobile', chat: true, poll_wait_s: 0 })
  assert.equal(phone.status, 200, JSON.stringify(phone.body))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askwt-home-'))
  const sid = randomUUID()
  const s = await startSession({ hubUrls: h.url, session: 'dev', home, sessionId: sid })
  try { await fn({ h, s, home, sid, phoneHeaders: { 'x-mesh-token': phone.body.token, 'x-mesh-session-id': phone.body.session_id } }) } finally { await s.close(); await h.stop() }
}

test('MCP: the ask_withdraw schema lists the reason enum and answer maxLength 200', () => withHub(async ({ s }) => {
  const { tools } = await s.client.listTools()
  const t = tools.find(x => x.name === 'ask_withdraw')
  assert.ok(t)
  assert.deepEqual(t.inputSchema.properties.reason.enum, ['answered_in_terminal', 'no_longer_needed'])
  assert.equal(t.inputSchema.properties.answer.type, 'string')
  assert.equal(t.inputSchema.properties.answer.maxLength, 200)
  assert.deepEqual(t.inputSchema.required, ['ask_id'])
}))

test('MCP: ask_withdraw with reason + answer returns {ask_id, status, reason, answer}', () => withHub(async ({ s }) => {
  const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'w1', options: ['main', 'next'] })
  const w = await s.ok('ask_withdraw', { ask_id: a.ask_id, reason: 'answered_in_terminal', answer: 'use option b' })
  assert.equal(w.ask_id, a.ask_id)
  assert.equal(w.status, 'withdrawn')
  assert.equal(w.reason, 'answered_in_terminal')
  assert.equal(w.answer, 'use option b')
}))

test('MCP: ask_withdraw without a reason defaults to no_longer_needed and has no answer', () => withHub(async ({ s }) => {
  const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'w2', options: ['main', 'next'] })
  const w = await s.ok('ask_withdraw', { ask_id: a.ask_id })
  assert.equal(w.status, 'withdrawn')
  assert.equal(w.reason, 'no_longer_needed')
  assert.ok(!('answer' in w))
}))

test('MCP: an invalid reason, a 201-character answer and an answer with no_longer_needed are refused; the ask stays open', () => withHub(async ({ s }) => {
  const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'w3', options: ['main', 'next'] })
  const badReason = await s.call('ask_withdraw', { ask_id: a.ask_id, reason: 'because' })
  assert.equal(badReason.isError, true); assert.match(badReason.text, /reason/)
  const long = await s.call('ask_withdraw', { ask_id: a.ask_id, reason: 'answered_in_terminal', answer: 'x'.repeat(201) })
  assert.equal(long.isError, true); assert.match(long.text, /200/)
  const wrong = await s.call('ask_withdraw', { ask_id: a.ask_id, reason: 'no_longer_needed', answer: 'b' })
  assert.equal(wrong.isError, true, wrong.text)
  assert.equal((await s.ok('ask_get', { ask_id: a.ask_id })).status, 'open')
  const edge = await s.ok('ask_withdraw', { ask_id: a.ask_id, reason: 'answered_in_terminal', answer: 'x'.repeat(200) })
  assert.equal(edge.answer.length, 200)
}))

test('MCP: ask_get and ask_wait of a withdrawn ask show status withdrawn with ask.withdraw_reason / withdraw_answer', () => withHub(async ({ s }) => {
  const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'w4', options: ['main', 'next'], from_agent: 'rev' })
  await s.ok('ask_withdraw', { ask_id: a.ask_id, reason: 'answered_in_terminal', answer: 'use option b' })
  const g = await s.ok('ask_get', { ask_id: a.ask_id })
  assert.equal(g.status, 'withdrawn')
  assert.equal(g.ask.withdraw_reason, 'answered_in_terminal')
  assert.equal(g.ask.withdraw_answer, 'use option b')
  const w = await s.ok('ask_wait', { ask_id: a.ask_id, timeout: 5 })
  assert.equal(w.status, 'withdrawn')
  assert.equal(w.ask.withdraw_reason, 'answered_in_terminal')
  assert.equal(w.ask.withdraw_answer, 'use option b')
}))

test('MCP: a parked ask_wait ends with withdrawn + the answer when the ask is withdrawn meanwhile', () => withHub(async ({ s }) => {
  const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'w5', options: ['main', 'next'], from_agent: 'rev' })
  const waiting = s.ok('ask_wait', { ask_id: a.ask_id, timeout: 20 })
  await new Promise(r => setTimeout(r, 300))
  await s.ok('ask_withdraw', { ask_id: a.ask_id, reason: 'answered_in_terminal', answer: 'use option b' })
  const w = await waiting
  assert.equal(w.status, 'withdrawn')
  assert.equal(w.ask.withdraw_answer, 'use option b')
}))

test('MCP: the ask cache lists a posted open ask, is empty after ask_withdraw, and drops an answered ask seen by ask_get', () => withHub(async ({ h, s, home, sid, phoneHeaders }) => {
  const deadline = Date.now() + 10000
  while (!fs.existsSync(askCachePath(home, sid)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
  assert.deepEqual(ids(home, sid), [], 'seeded empty')

  const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'w6', options: ['main', 'next'] })
  assert.deepEqual(ids(home, sid), [a.ask_id])
  await s.ok('ask_withdraw', { ask_id: a.ask_id, reason: 'answered_in_terminal', answer: 'use option b' })
  assert.deepEqual(ids(home, sid), [])
  assert.equal(read(home, sid).session_id, sid)

  const b = await s.ok('ask_post', { question: 'Which tag?', dedupe_key: 'w7', options: ['x', 'y'] })
  assert.deepEqual(ids(home, sid), [b.ask_id])
  const ans = await h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: b.ask_id, option: 0 }, phoneHeaders)
  assert.equal(ans.status, 200, JSON.stringify(ans.body))
  assert.equal((await s.ok('ask_get', { ask_id: b.ask_id })).status, 'answered')
  assert.deepEqual(ids(home, sid), [])
}))
