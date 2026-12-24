// POST /v1/agentd/resume on the hub (hub/control.js): needs a fresh passkey assertion like stop, is validated,
// reaches the agentd as action resume and is audited as agentd.resume. Harness copied from test/control.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startHub } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'
import { ACTIONS } from '../hub/control.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ID = '0123456789abcdef'

async function until(fn, ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timeout')
    await sleep(20)
  }
}

async function setup() {
  let clock = Date.now()
  const h = await startHub({ nodes: NODES, config: CONFIG, now: () => clock, hubOptions: { pushOptions: { allowInsecure: true } } })
  const addr = await h.hub.listenRemote('127.0.0.1', 0)
  const rq = (method, p, { body, cookie, origin = ORIGIN } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const hs = { host: HOST }
    if (data !== undefined || method !== 'GET') hs['content-type'] = 'application/json'
    if (data !== undefined) hs['content-length'] = Buffer.byteLength(data)
    if (origin) hs.origin = origin
    if (cookie) hs.cookie = cookie
    const r = http.request({ host: '127.0.0.1', port: addr.port, method, path: p, headers: hs }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); let json = null; try { json = JSON.parse(text) } catch { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, text, body: json }) })
    })
    r.on('error', reject)
    r.end(data)
  })
  const auth = createAuthenticator()
  const code = (await h.call('my-phone', 'POST', '/v1/remote/enroll-code', {})).body.code
  const o = await rq('POST', '/chat/enroll/options', { body: { code } })
  const reg = auth.create({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
  assert.equal((await rq('POST', '/chat/enroll/verify', { body: { code, challenge_id: o.body.challenge_id, name: 'TEST_MOCK_phone', response: reg.response } })).status, 200)
  const lo = await rq('POST', '/chat/login/options', { body: {} })
  const a = auth.get({ challenge: lo.body.options.challenge, origin: ORIGIN, rpId: HOST })
  const lv = await rq('POST', '/chat/login/verify', { body: { challenge_id: lo.body.challenge_id, response: { id: a.id, ...a.response } } })
  assert.equal(lv.status, 200)
  const cookie = [].concat(lv.headers['set-cookie'])[0].split(';')[0]
  const phone = (method, p, body) => rq(method, p, { body, cookie })
  async function agentd(node) {
    const reg = await h.call(node, 'POST', '/v1/register', { session: 'agentd', session_id: `agentd-${node}`, poll_wait_s: 25 })
    assert.equal(reg.status, 200, JSON.stringify(reg.body))
    const hd = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': `agentd-${node}` }
    return {
      poll: (wait = 0) => h.call(node, 'GET', `/v1/control/poll?session=agentd&wait=${wait}`, undefined, hd),
      answer: (id, body) => h.call(node, 'POST', '/v1/control/result', { session: 'agentd', id, ...body }, hd),
    }
  }
  const audit = () => h.hub.audit.list(100).reverse()     // oldest first
  return { h, rq, phone, agentd, cookie, audit, advance: ms => { clock += ms }, stop: () => h.stop() }
}

test('resume is a known control action', () => {
  assert.ok(ACTIONS.includes('resume'))
})

test('POST /v1/agentd/resume: no session = 401; without a fresh assertion = 403 and nothing queued', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    assert.equal((await x.rq('POST', '/v1/agentd/resume', { body: { node: 'pc', id: ID } })).status, 401)
    x.advance(6 * 60_000)           // the login is no longer fresh
    const r = await x.phone('POST', '/v1/agentd/resume', { node: 'pc', id: ID })
    assert.equal(r.status, 403)
    assert.equal(r.body.error, 'fresh_assertion_required')
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing was queued')
    assert.deepEqual(x.audit(), [])
  } finally { await x.stop() }
})

test('POST /v1/agentd/resume: with a fresh assertion the agentd gets action resume {id} and its result reaches the phone; audited as agentd.resume', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const p = x.phone('POST', '/v1/agentd/resume', { node: 'pc', id: ID })
    const [req] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    assert.equal(req.action, 'resume')
    assert.deepEqual(req.params, { id: ID })
    await d.answer(req.id, { ok: true, result: { id: ID, status: 'idle', resumed: true } })
    const res = await p
    assert.equal(res.status, 200, res.text)
    assert.equal(res.body.id, ID)
    assert.equal(res.body.status, 'idle')
    assert.equal(res.body.resumed, true)

    const q = x.phone('POST', '/v1/agentd/resume', { node: 'pc', id: ID })
    const [req2] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    await d.answer(req2.id, { ok: false, code: 'session_busy', message: 'the stopped run is still ending; try again in a moment' })
    const busy = await q
    assert.equal(busy.status, 422)
    assert.equal(busy.body.error, 'session_busy')

    assert.deepEqual(x.audit().map(e => [e.who, e.action, e.target, e.result]), [
      ['my-phone', 'agentd.resume', `pc:${ID}`, 'ok'],
      ['my-phone', 'agentd.resume', `pc:${ID}`, 'error:session_busy'],
    ])
  } finally { await x.stop() }
})

test('POST /v1/agentd/resume: bad node = 400 bad_node, bad id = 400 bad_id', async () => {
  const x = await setup()
  try {
    for (const body of [{}, { id: ID }, { node: 7, id: ID }, { node: 'A B', id: ID }, { node: '../x', id: ID }]) {
      const r = await x.phone('POST', '/v1/agentd/resume', body)
      assert.equal(r.status, 400, JSON.stringify(body))
      assert.equal(r.body.error, 'bad_node', JSON.stringify(body))
    }
    for (const body of [{ node: 'pc' }, { node: 'pc', id: '../x' }, { node: 'pc', id: 'ABCDEFABCDEFABCD' }, { node: 'pc', id: 1 }]) {
      const r = await x.phone('POST', '/v1/agentd/resume', body)
      assert.equal(r.status, 400, JSON.stringify(body))
      assert.equal(r.body.error, 'bad_id', JSON.stringify(body))
    }
  } finally { await x.stop() }
})
