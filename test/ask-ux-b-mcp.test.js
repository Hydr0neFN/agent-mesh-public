// Sub-phase B (ask UX) MCP side: the ask_post schema and descriptions for risk / auto_after_s (incl. the "never risk low for
// credentials, destructive data ops, deploy/merge, security settings, money" rule), the forwarded body, the hub's refusals, and the
// round trip: a low-risk ask with auto_after_s is answered by the hub sweeper and ask_get reports it. docs/MOBILE.md "Asks".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'
import { startSession } from './acceptance/helpers.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

async function withHub(fn) {
  const clock = { t: Date.now() }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  const r = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'sid-phone-mobile', chat: true, poll_wait_s: 0 })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const phone = { ...r.body, headers: hdr(r.body) }
  const s = await startSession({ hubUrls: h.url, session: 'dev' })
  try { await fn({ h, phone, s, clock }) } finally { await s.close(); await h.stop() }
}

test('MCP: ask_post advertises risk (enum low|high) and auto_after_s (integer 300..86400)', async () => {
  await withHub(async ({ s }) => {
    const { tools } = await s.client.listTools()
    const ask = tools.find(t => t.name === 'ask_post')
    assert.ok(ask)
    assert.equal(ask.inputSchema.properties.risk.type, 'string')
    assert.deepEqual(ask.inputSchema.properties.risk.enum, ['low', 'high'])
    assert.equal(ask.inputSchema.properties.auto_after_s.type, 'integer')
    assert.equal(ask.inputSchema.properties.auto_after_s.minimum, 300)
    assert.equal(ask.inputSchema.properties.auto_after_s.maximum, 86400)
    assert.deepEqual(ask.inputSchema.required, ['question', 'dedupe_key'], 'both stay optional')
  })
})

test('MCP: the descriptions say never risk low for credentials, destructive data ops, deploy/merge, security settings, money', async () => {
  await withHub(async ({ s }) => {
    const { tools } = await s.client.listTools()
    const ask = tools.find(t => t.name === 'ask_post')
    const rule = /NEVER risk "low" for credentials, destructive data operations, deploy\/merge, security settings or money/
    assert.match(ask.inputSchema.properties.risk.description, rule)
    assert.match(ask.inputSchema.properties.risk.description, /default: high/)
    assert.match(ask.inputSchema.properties.auto_after_s.description, /risk "low"/)
    assert.match(ask.inputSchema.properties.auto_after_s.description, /recommended/)
    assert.match(ask.inputSchema.properties.auto_after_s.description, /bad_auto/)
    assert.match(ask.description, /never risk "low" for credentials, destructive data operations, deploy\/merge, security settings, money/)
  })
})

test('MCP: the server instructions mention risk / auto_after_s and the never-low rule', async () => {
  await withHub(async ({ s }) => {
    const text = s.client.getInstructions?.() ?? ''
    assert.match(text, /ask_post \{question, dedupe_key, options\?, recommended\?, why\?, about\?, risk\?, auto_after_s\?/)
    assert.match(text, /never risk "low" for credentials, destructive data ops, deploy\/merge, security settings, money/)
    assert.match(text, /auto_after_s \(300\.\.86400\)/)
  })
})

test('MCP: ask_post forwards risk / auto_after_s and ask_get shows risk, auto_after_s and auto_at back', async () => {
  await withHub(async ({ s }) => {
    const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], recommended: 1, why: 'safe', risk: 'low', auto_after_s: 900 })
    assert.ok(a.ask_id)
    const g = await s.ok('ask_get', { ask_id: a.ask_id })
    assert.equal(g.ask.risk, 'low')
    assert.equal(g.ask.auto_after_s, 900)
    assert.equal(g.ask.auto_at, g.ask.created_at + 900_000)
    const plain = await s.ok('ask_post', { question: 'Which tag?', dedupe_key: 'k2', options: ['a', 'b'] })
    const gp = await s.ok('ask_get', { ask_id: plain.ask_id })
    assert.deepEqual([gp.ask.risk, gp.ask.auto_after_s, gp.ask.auto_at], ['high', null, null], 'risk absent is stored as high')
  })
})

test('MCP: bad risk / auto_after_s are refused (tool-side type checks, hub-side bad_risk / bad_auto)', async () => {
  await withHub(async ({ s }) => {
    const base = { question: 'Which branch?', options: ['main', 'next'], recommended: 0 }
    const risk = await s.call('ask_post', { ...base, dedupe_key: 'r1', risk: 'medium' })
    assert.equal(risk.isError, true)
    assert.match(risk.text, /risk must be "low" or "high"/)
    const type = await s.call('ask_post', { ...base, dedupe_key: 'r2', risk: 'low', auto_after_s: '600' })
    assert.equal(type.isError, true)
    assert.match(type.text, /auto_after_s must be an integer/)
    const range = await s.call('ask_post', { ...base, dedupe_key: 'r3', risk: 'low', auto_after_s: 100 })
    assert.equal(range.isError, true)
    assert.match(range.text, /bad_auto/)
    const noLow = await s.call('ask_post', { ...base, dedupe_key: 'r4', auto_after_s: 600 })
    assert.equal(noLow.isError, true)
    assert.match(noLow.text, /bad_auto/)
    const noRec = await s.call('ask_post', { question: 'Which branch?', options: ['main', 'next'], dedupe_key: 'r5', risk: 'low', auto_after_s: 600 })
    assert.equal(noRec.isError, true)
    assert.match(noRec.text, /bad_auto/)
  })
})

test('MCP: a low-risk ask with auto_after_s is auto-answered by the hub; ask_get reports answered_by auto, deferred and auto', async () => {
  await withHub(async ({ h, s, clock }) => {
    const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'auto', options: ['main', 'next'], recommended: 1, why: 'safe', risk: 'low', auto_after_s: 300 })
    clock.t += 299_000
    h.hub.sweep()
    assert.equal((await s.ok('ask_get', { ask_id: a.ask_id })).status, 'open')
    clock.t += 1000
    h.hub.sweep()
    const g = await s.ok('ask_get', { ask_id: a.ask_id })
    assert.equal(g.status, 'answered')
    assert.deepEqual([g.ask.answered_by, g.ask.deferred, g.ask.auto, g.ask.answer_picked, g.ask.answer_letter, g.ask.answer_option], ['auto', true, true, true, 'B', 'next'])
  })
})

test('MCP: without risk the same ask is never auto-answered', async () => {
  await withHub(async ({ h, s, clock }) => {
    const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'norisk', options: ['main', 'next'], recommended: 1 })
    clock.t += 20 * 3600_000
    h.hub.sweep()
    const g = await s.ok('ask_get', { ask_id: a.ask_id })
    assert.equal(g.status, 'open')
  })
})
