// Hub control route POST /v1/agentd/stop-terminal (hub/control.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startHub } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' } }
const UUID = '11111111-2222-3333-4444-555555555555'
const sleep = ms => new Promise(r => setTimeout(r, ms))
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
  const h = await startHub({
    nodes: NODES,
    config: { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] },
    now: () => clock,
    hubOptions: { pushOptions: { allowInsecure: true } },
  })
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
  assert.equal((await rq('POST', '/chat/enroll/verify', { body: { code, challenge_id: o.body.challenge_id, name: 'test phone', response: reg.response } })).status, 200)
  const lo = await rq('POST', '/chat/login/options', { body: {} })
  const a = auth.get({ challenge: lo.body.options.challenge, origin: ORIGIN, rpId: HOST })
  const lv = await rq('POST', '/chat/login/verify', { body: { challenge_id: lo.body.challenge_id, response: { id: a.id, ...a.response } } })
  assert.equal(lv.status, 200)
  const cookie = [].concat(lv.headers['set-cookie'])[0].split(';')[0]
  const phone = (method, p, body) => rq(method, p, { body, cookie })

  async function agentd(node) {
    const r = await h.call(node, 'POST', '/v1/register', { session: 'agentd', session_id: `agentd-${node}`, poll_wait_s: 25 })
    const hd = { 'x-mesh-token': r.body.token, 'x-mesh-session-id': `agentd-${node}` }
    return {
      poll: (wait = 0) => h.call(node, 'GET', `/v1/control/poll?session=agentd&wait=${wait}`, undefined, hd),
      answer: (id, body) => h.call(node, 'POST', '/v1/control/result', { session: 'agentd', id, ...body }, hd),
    }
  }
  async function reauth() {
    const o = await rq('POST', '/chat/reauth', { body: {}, cookie })
    const g = auth.get({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
    return rq('POST', '/chat/reauth', { body: { challenge_id: o.body.challenge_id, response: { id: g.id, ...g.response } }, cookie })
  }
  const audit = () => h.hub.audit.list(100).reverse()
  return { h, phone, agentd, reauth, audit, advance: ms => { clock += ms }, stop: () => h.stop() }
}

test('POST /v1/agentd/stop-terminal: requires fresh assertion, validates claude_session, queues action and audits', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)

    const bad = await x.phone('POST', '/v1/agentd/stop-terminal', { node: 'pc', claude_session: 'not-a-uuid' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error, 'bad_request')

    x.advance(6 * 60_000)
    const stale = await x.phone('POST', '/v1/agentd/stop-terminal', { node: 'pc', claude_session: UUID })
    assert.equal(stale.status, 403)
    assert.equal(stale.body.error, 'fresh_assertion_required')
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing queued without fresh assertion')

    assert.equal((await x.reauth()).status, 200)
    const p = x.phone('POST', '/v1/agentd/stop-terminal', { node: 'pc', claude_session: UUID })
    const [req] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    assert.equal(req.action, 'stop_terminal')
    assert.deepEqual(req.params, { claude_session: UUID })
    await d.answer(req.id, { ok: true, result: { pid: 4242, name: 'dev' } })
    const res = await p
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true, pid: 4242, name: 'dev' })
    assert.deepEqual(x.audit().map(e => [e.who, e.action, e.target, e.result]), [
      ['my-phone', 'agentd.stop_terminal', `pc:${UUID}`, 'ok'],
    ])
  } finally { await x.stop() }
})
