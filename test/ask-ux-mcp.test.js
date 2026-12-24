// Sub-phase A (ask UX) MCP side: the ask_post / info_post schemas and descriptions for recommended / why / about,
// the forwarded body, and the round trip through the hub (ask_post with a recommended option, the owner taps
// "You decide" on the phone, ask_get reports deferred: true). docs/MOBILE.md "Asks", docs/ACCEPTANCE.md.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'
import { startSession } from './acceptance/helpers.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

async function withHub(fn) {
  const h = await startHub({ nodes: NODES })
  const phone = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const s = await startSession({ hubUrls: h.url, session: 'dev' })
  try { await fn({ h, phone, s }) } finally { await s.close(); await h.stop() }
}

test('MCP: ask_post advertises recommended (integer >= 0), why (<=160) and about (<=80); info_post advertises about', async () => {
  await withHub(async ({ s }) => {
    const { tools } = await s.client.listTools()
    const ask = tools.find(t => t.name === 'ask_post')
    const info = tools.find(t => t.name === 'info_post')
    assert.ok(ask && info)
    assert.equal(ask.inputSchema.properties.recommended.type, 'integer')
    assert.equal(ask.inputSchema.properties.recommended.minimum, 0)
    assert.equal(ask.inputSchema.properties.why.type, 'string')
    assert.equal(ask.inputSchema.properties.why.maxLength, 160)
    assert.equal(ask.inputSchema.properties.about.type, 'string')
    assert.equal(ask.inputSchema.properties.about.maxLength, 80)
    assert.equal(info.inputSchema.properties.about.type, 'string')
    assert.equal(info.inputSchema.properties.about.maxLength, 80)
  })
})

test('MCP: the ask/answer guidance (recommended + why -> You decide -> deferred: true; about = task label) is in the descriptions', async () => {
  await withHub(async ({ s }) => {
    const { tools } = await s.client.listTools()
    const ask = tools.find(t => t.name === 'ask_post')
    const info = tools.find(t => t.name === 'info_post')
    assert.match(ask.inputSchema.properties.recommended.description, /You decide/)
    assert.match(ask.inputSchema.properties.recommended.description, /deferred: true/)
    assert.match(ask.inputSchema.properties.why.description, /recommended/i)
    assert.match(ask.inputSchema.properties.about.description, /agent-mesh - step 3 deploy/)
    assert.match(info.inputSchema.properties.about.description, /agent-mesh - step 3 deploy/)
  })
})

test('MCP: ask_post forwards recommended / why / about and ask_get shows them back', async () => {
  await withHub(async ({ s }) => {
    const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], recommended: 1, why: 'next is the safe one', about: 'step 3 deploy' })
    assert.ok(a.ask_id)
    const g = await s.ok('ask_get', { ask_id: a.ask_id })
    assert.equal(g.ask.recommended, 1)
    assert.equal(g.ask.why, 'next is the safe one')
    assert.equal(g.ask.about, 'step 3 deploy')
  })
})

test('MCP: info_post forwards about', async () => {
  await withHub(async ({ s }) => {
    const a = await s.ok('info_post', { text: 'Deployed', about: 'step 3 deploy' })
    const g = await s.ok('ask_get', { ask_id: a.ask_id })
    assert.equal(g.ask.kind, 'info')
    assert.equal(g.ask.about, 'step 3 deploy')
  })
})

test('MCP: an out-of-range recommended is refused by the hub (bad_recommended)', async () => {
  await withHub(async ({ s }) => {
    const r = await s.call('ask_post', { question: 'Which branch?', dedupe_key: 'bad', options: ['main', 'next'], recommended: 5 })
    assert.equal(r.isError, true)
    assert.match(r.text, /bad_recommended/)
  })
})

test('MCP: the owner taps "You decide"; ask_get then reports deferred: true with the recommended option', async () => {
  await withHub(async ({ h, phone, s }) => {
    const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'decide', options: ['main', 'next'], recommended: 1, why: 'default' })
    const before = await s.ok('ask_get', { ask_id: a.ask_id })
    assert.ok(!('deferred' in before.ask), 'deferred only appears once answered')
    const ans = await h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: a.ask_id, decide: true }, phone.headers)
    assert.equal(ans.status, 200, JSON.stringify(ans.body))
    assert.equal(ans.body.ask.deferred, true)
    const g = await s.ok('ask_get', { ask_id: a.ask_id })
    assert.equal(g.status, 'answered')
    assert.equal(g.ask.deferred, true)
    assert.equal(g.ask.answer_index, 1)
    assert.equal(g.ask.answer_letter, 'B')
    assert.equal(g.ask.changed_at, null)
  })
})
