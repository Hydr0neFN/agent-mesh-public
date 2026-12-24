// "Ask back" (docs/MOBILE.md "Asks"): the owner types a question on an open card; the session gets it as a normal chat message,
// the ask stays open, and a wait on that ask ends early once so a blocked session sees it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { startHub } from './helpers.js'
import { startSession } from './acceptance/helpers.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function withHub(fn, opts = {}) {
  const h = await startHub({ nodes: NODES, ...opts })
  const phone = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'sid-phone-mobile', chat: true, poll_wait_s: 0 })
  assert.equal(phone.status, 200, JSON.stringify(phone.body))
  const headers = { 'x-mesh-token': phone.body.token, 'x-mesh-session-id': phone.body.session_id }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askback-home-'))
  const s = await startSession({ hubUrls: h.url, session: 'dev', home, sessionId: randomUUID() })
  const back = (ask_id, text) => h.call('phone', 'POST', '/v1/chat/asks/back', { session: 'mobile', ask_id, text }, headers)
  const answer = (ask_id, body) => h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id, ...body }, headers)
  try { await fn({ h, s, back, answer }) } finally { await s.close(); await h.stop() }
}

test('ask back: a parked ask_wait ends early with the message id; the ask stays open; the message quotes id, question and text', () => withHub(async ({ s, back }) => {
  const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'b1', options: ['main', 'next'] })
  const t0 = Date.now()
  const waiting = s.ok('ask_wait', { ask_id: a.ask_id, timeout: 20 })
  await sleep(200)
  const r = await back(a.ask_id, 'what is in next?')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.ask.status, 'open')
  const w = await waiting
  assert.ok(Date.now() - t0 < 10_000, 'it did not wait out the timeout')
  assert.equal(w.status, 'pending')
  assert.equal(w.owner_message, r.body.msg_id)
  assert.match(w.owner_message_note, /still open/)
  const m = await s.ok('mesh_read', { msg_id: w.owner_message })
  const all = JSON.stringify(m)
  for (const part of [a.ask_id, 'STILL OPEN', 'what is in next?', 'Which branch?']) assert.ok(all.includes(part), `${part} in ${all}`)
  assert.equal((await s.ok('ask_get', { ask_id: a.ask_id })).status, 'open')
}))

test('ask back while nothing waits: the next ask_wait returns at once, the one after it waits again', () => withHub(async ({ s, back }) => {
  const a = await s.ok('ask_post', { question: 'Which tag?', dedupe_key: 'b2', options: ['x', 'y'] })
  const r = await back(a.ask_id, 'why a tag?')
  const t0 = Date.now()
  assert.equal((await s.ok('ask_wait', { ask_id: a.ask_id, timeout: 20 })).owner_message, r.body.msg_id)
  assert.ok(Date.now() - t0 < 10_000)
  const again = await s.ok('ask_wait', { ask_id: a.ask_id, timeout: 1 })
  assert.equal(again.status, 'pending')
  assert.ok(!('owner_message' in again), 'reported once')
}))

test('ask back: empty text 400, a closed ask 409 ask_closed, an unknown one 404, a tap-only card 409 tap_required', () => withHub(async ({ s, back, answer }) => {
  const a = await s.ok('ask_post', { question: 'Go?', dedupe_key: 'b3', options: ['yes', 'no'] })
  assert.equal((await back(a.ask_id, '   ')).status, 400)
  assert.equal((await back(a.ask_id, 'x'.repeat(2001))).status, 400)
  assert.equal((await back('ask_nosuchask0000', 'hi')).status, 404)
  assert.equal((await answer(a.ask_id, { option: 0 })).status, 200)
  assert.equal((await back(a.ask_id, 'hi')).body.error, 'ask_closed')
  const g = await s.ok('ask_post', { question: 'Run?', dedupe_key: 'b4', options: ['approve', 'reject'], from_agent: 'worker-gate' })
  assert.equal((await back(g.ask_id, 'hi')).body.error, 'tap_required')
}))

test('ask back stops the auto-answer timer: the ask stays open past auto_after_s', async () => {
  const clock = { t: Date.now() }
  await withHub(async ({ h, s, back }) => {
    const a = await s.ok('ask_post', { question: 'Keep it?', dedupe_key: 'b9', options: ['keep', 'drop'], risk: 'low', recommended: 0, auto_after_s: 300 })
    clock.t += 290_000
    const r = await back(a.ask_id, 'what is in it?')
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.ask.auto_at, null, 'the card drops its countdown')
    clock.t += 11_000
    h.hub.sweep()
    assert.equal((await s.ok('ask_get', { ask_id: a.ask_id })).status, 'open')
  }, { now: () => clock.t })
})
