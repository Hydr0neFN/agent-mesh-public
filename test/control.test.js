// Session control on the hub (hub/control.js): the request queue (routing per node, expiry, one audit entry
// each) and the phone endpoints on the remote listener with the real hub/auth.js: reads need a phone
// session, start / stop need a fresh assertion (login or step-up within 5 minutes); the agentd side is authenticated by its session token.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startHub } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'
import { createControl, ControlError, MAX_PENDING_PER_NODE } from '../hub/control.js'
import { lookupPublicRoute } from '../hub/auth.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---- the queue --------------------------------------------------------------------------------------------

function unit(ttlMs = 1000) {
  let t = 1_000_000
  const entries = []
  const control = createControl({ now: () => t, ttlMs, audit: { record: e => entries.push(e) } })
  return { control, entries, advance: ms => { t += ms }, now: () => t }
}
const ask = (control, over = {}) => control.submit({ node: 'pc', action: 'start', params: { dir: '/x' }, who: 'my-phone', target: 'pc:/x', ...over })

test('queue: a request goes to its own node only, is handed out once, and the result settles the phone call', async () => {
  const { control, entries } = unit()
  const p = ask(control)
  assert.deepEqual(await control.poll('mac', 0), [], 'another machine sees nothing')
  const got = await control.poll('pc', 0)
  assert.equal(got.length, 1)
  assert.equal(got[0].action, 'start')
  assert.deepEqual(got[0].params, { dir: '/x' })
  assert.ok(got[0].expires_in_ms > 0 && got[0].expires_in_ms <= 1000)
  assert.deepEqual(await control.poll('pc', 0), [], 'handed out once')
  assert.throws(() => control.complete('mac', got[0].id, { ok: true }), e => e.status === 404, 'another machine cannot answer it')
  control.complete('pc', got[0].id, { ok: true, result: { id: 'abcdabcdabcdabcd' } })
  assert.deepEqual(await p, { state: 'ok', result: { id: 'abcdabcdabcdabcd' } })
  assert.throws(() => control.complete('pc', got[0].id, { ok: true }), e => e.status === 409, 'answered once')
  assert.deepEqual(entries, [{ who: 'my-phone', action: 'agentd.start', target: 'pc:/x', result: 'ok id=abcdabcdabcdabcd' }])
})

test('queue: a parked poll is woken by a new request; a newer poll replaces an older one', async () => {
  const { control } = unit()
  const parked = control.poll('pc', 5000)
  await sleep(10)
  ask(control).catch(() => {})
  const got = await parked
  assert.equal(got.length, 1)
  const first = control.poll('pc', 5000)
  const second = control.poll('pc', 5000)
  assert.deepEqual(await first, [], 'the older poll ended empty')
  const ac = new AbortController()
  const third = control.poll('mac', 5000, ac.signal)
  ac.abort()
  assert.deepEqual(await third, [])
  control.close()
  assert.deepEqual(await second, [])
})

test('queue: expiry. Nobody takes it: expired + audited once. Taken too late: the result is refused, the phone already got "expired"', async () => {
  const { control, entries, advance } = unit(1000)
  const a = ask(control)
  advance(1001)
  control.sweep()
  assert.equal((await a).state, 'expired')
  assert.deepEqual(await control.poll('pc', 0), [], 'an expired request is never handed out')
  control.sweep()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].result, 'expired')

  const b = ask(control, { action: 'stop', params: { id: '0123456789abcdef' }, target: 'pc:0123456789abcdef' })
  const got = await control.poll('pc', 0)
  advance(1001)
  assert.throws(() => control.complete('pc', got[0].id, { ok: true, result: {} }), e => e.status === 409 && e.code === 'expired')
  assert.equal((await b).state, 'expired')
  assert.deepEqual(entries.map(e => e.result), ['expired', 'expired'])
})

test('queue: an expired result says whether the agentd had already taken the request (handed), so a caller can tell "never ran" from "may still be running"', async () => {
  const { control, advance } = unit(1000)
  const never = ask(control)
  advance(1001)
  control.sweep()
  assert.deepEqual(await never, { state: 'expired', handed: false })
  const taken = ask(control)
  assert.equal((await control.poll('pc', 0)).length, 1)
  advance(1001)
  control.sweep()
  assert.deepEqual(await taken, { state: 'expired', handed: true })
  const closing = ask(control)
  await control.poll('pc', 0)
  control.close()
  assert.deepEqual(await closing, { state: 'expired', handed: true })
})

test('queue: real-time expiry settles a call nobody answers (the phone is never left hanging)', async () => {
  const { control, entries } = unit(60)
  const keep = setInterval(() => {}, 1000)      // the TTL timer is unref'd (a hub always has its listener); hold the loop like one
  try {
    const t0 = Date.now()
    const out = await ask(control)
    assert.equal(out.state, 'expired')
    assert.ok(Date.now() - t0 < 1000)
    assert.equal(entries.length, 1)
  } finally { clearInterval(keep) }
})

test('queue: offline machine and flooding are refused and audited; denied / error results carry code and message', async () => {
  const { control, entries } = unit()
  await assert.rejects(ask(control, { online: false }), e => e instanceof ControlError && e.status === 503 && e.code === 'agentd_offline')
  for (let i = 0; i < MAX_PENDING_PER_NODE; i++) ask(control, { target: `pc:${i}` }).catch(() => {})
  await assert.rejects(ask(control), e => e.status === 429)
  assert.deepEqual(entries.map(e => e.result), ['offline', 'rejected'])
  const [first] = await control.poll('pc', 0)
  control.complete('pc', first.id, { ok: false, denied: true, code: 'not_allowed', message: 'no' })
  assert.equal(entries.at(-1).result, 'denied:not_allowed')
  const second = (await control.poll('pc', 0))[0] ?? null
  if (second) { control.complete('pc', second.id, { ok: false, code: 'bad<>code', message: 'x'.repeat(1000) }); assert.equal(entries.at(-1).result, 'error:badcode') }
  control.close()
})

test('queue: an audit sink that throws does not break the request', async () => {
  const control = createControl({ ttlMs: 1000, audit: { record() { throw new Error('disk full') } } })
  const p = ask(control)
  const [r] = await control.poll('pc', 0)
  control.complete('pc', r.id, { ok: true, result: {} })
  assert.equal((await p).state, 'ok')
})

// ---- the endpoints ----------------------------------------------------------------------------------------

async function setup({ ttlMs } = {}) {
  let clock = Date.now()
  const h = await startHub({ nodes: NODES, config: CONFIG, now: () => clock, hubOptions: { pushOptions: { allowInsecure: true }, controlOptions: ttlMs ? { ttlMs } : {} } })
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
  // phone: enroll a passkey with a code from the tailnet side, log in, keep the cookie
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

  // an agentd on a node: registers as <node>/agentd, then polls / answers like bin/mesh-agentd.js
  async function agentd(node) {
    const reg = await h.call(node, 'POST', '/v1/register', { session: 'agentd', session_id: `agentd-${node}`, poll_wait_s: 25 })
    assert.equal(reg.status, 200, JSON.stringify(reg.body))
    const hd = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': `agentd-${node}` }
    return {
      token: reg.body.token, headers: hd,
      poll: (wait = 0) => h.call(node, 'GET', `/v1/control/poll?session=agentd&wait=${wait}`, undefined, hd),
      answer: (id, body) => h.call(node, 'POST', '/v1/control/result', { session: 'agentd', id, ...body }, hd),
    }
  }
  // a fresh passkey assertion for the session (what the page's stepUp() does)
  async function reauth() {
    const o = await rq('POST', '/chat/reauth', { body: {}, cookie })
    const g = auth.get({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
    return rq('POST', '/chat/reauth', { body: { challenge_id: o.body.challenge_id, response: { id: g.id, ...g.response } }, cookie })
  }
  const audit = () => h.hub.audit.list(100).reverse()     // oldest first
  return { h, rq, phone, agentd, cookie, reauth, audit, advance: ms => { clock += ms }, stop: () => h.stop() }
}

test('endpoints: phone auth. No session = 401; start / stop need a fresh assertion (403 and nothing queued); reads do not', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)                                            // online
    assert.equal((await x.rq('GET', '/v1/agentd/machines')).status, 401)
    assert.equal((await x.rq('POST', '/v1/agentd/start', { body: { node: 'pc', dir: '/x' } })).status, 401)

    const m = await x.phone('GET', '/v1/agentd/machines')
    assert.equal(m.status, 200, m.text)
    assert.deepEqual(m.body.machines.map(c => [c.node, c.online]), [['pc', true]])

    const fresh = x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/x', prompt: 'p' })
    const [first] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    await d.answer(first.id, { ok: true, result: { id: '0123456789abcdef' } })
    assert.equal((await fresh).status, 200, 'right after the passkey login the session is fresh')

    x.advance(6 * 60_000)
    const s = await x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/x', prompt: 'p' })
    assert.equal(s.status, 403)
    assert.equal(s.body.error, 'fresh_assertion_required')
    const st = await x.phone('POST', '/v1/agentd/stop', { node: 'pc', id: '0123456789abcdef' })
    assert.equal(st.status, 403)
    assert.equal(st.body.error, 'fresh_assertion_required')
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing was queued')
    assert.equal((await x.phone('GET', '/v1/agentd/machines')).status, 200, 'reads do not need it')

    // a read goes through without it
    const read = x.phone('GET', '/v1/agentd/dirs?node=pc')
    const [req] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    assert.equal(req.action, 'list_dirs')
    await d.answer(req.id, { ok: true, result: { dirs: [{ path: '/work', label: 'work', exists: true, has_prompt: false }], problems: [] } })
    const out = await read
    assert.equal(out.status, 200)
    assert.deepEqual(out.body.dirs.map(e => e.path), ['/work'])
    const log = x.audit()
    assert.deepEqual(log.map(e => [e.action, e.result]), [['agentd.start', 'ok id=0123456789abcdef'], ['agentd.list_dirs', 'ok']])
    assert.equal(log[1].who, 'my-phone')

    // a passkey step-up makes it fresh again
    assert.equal((await x.reauth()).status, 200)
    const again = x.phone('POST', '/v1/agentd/stop', { node: 'pc', id: '0123456789abcdef' })
    const [second] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    assert.equal(second.action, 'stop')
    await d.answer(second.id, { ok: true, result: { id: '0123456789abcdef', status: 'stopping' } })
    assert.equal((await again).status, 200)
  } finally { await x.stop() }
})

async function until(fn, ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timeout')
    await sleep(20)
  }
}

test('endpoints: start and stop end to end with a fresh assertion; denied, ok and error results reach the phone and the audit log (no prompt in it)', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]
    const SECRET = 'PROMPT-with-secret-sk-123'

    const denied = x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/etc', prompt: SECRET })
    let req = await next()
    assert.deepEqual(req.params, { dir: '/etc', prompt: SECRET })
    await d.answer(req.id, { ok: false, denied: true, code: 'not_allowed', message: 'that directory is not on this machine\'s allowlist' })
    const dr = await denied
    assert.equal(dr.status, 403)
    assert.equal(dr.body.error, 'denied')

    const started = x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/work', prompt: SECRET, name: 'Nightly run' })
    req = await next()
    assert.deepEqual(req.params, { dir: '/work', prompt: SECRET, name: 'Nightly run' })
    await d.answer(req.id, { ok: true, result: { id: '0123456789abcdef', dir: '/work', name: 'Nightly run', mode: 'terminal', status: 'running', pid: 4242 } })
    const sr = await started
    assert.equal(sr.status, 200)
    assert.equal(sr.body.id, '0123456789abcdef')

    const stopped = x.phone('POST', '/v1/agentd/stop', { node: 'pc', id: '0123456789abcdef' })
    req = await next()
    assert.deepEqual([req.action, req.params], ['stop', { id: '0123456789abcdef' }])
    await d.answer(req.id, { ok: false, code: 'not_running', message: 'that session is not running' })
    const er = await stopped
    assert.equal(er.status, 422)
    assert.equal(er.body.error, 'not_running')

    assert.deepEqual(x.audit().map(e => [e.who, e.action, e.target, e.result]), [
      ['my-phone', 'agentd.start', 'pc:/etc', 'denied:not_allowed'],
      ['my-phone', 'agentd.start', 'pc:/work', 'ok id=0123456789abcdef'],
      ['my-phone', 'agentd.stop', 'pc:0123456789abcdef', 'error:not_running'],
    ])
    assert.equal(JSON.stringify(x.audit()).includes(SECRET), false, 'the prompt is never logged')
  } finally { await x.stop() }
})

test('endpoints: the agentd side. Token and the "agentd" session name are required; a machine only sees and answers its own requests', async () => {
  const x = await setup()
  try {
    const pc = await x.agentd('pc')
    const mac = await x.agentd('mac')
    await pc.poll(0)
    await mac.poll(0)
    const call = (node, method, p, body, headers = {}) => x.h.call(node, method, p, body, headers)
    assert.equal((await call('pc', 'GET', '/v1/control/poll?session=agentd&wait=0')).status, 401, 'no token')
    assert.equal((await call('pc', 'GET', '/v1/control/poll?session=agentd&wait=0', undefined, { 'x-mesh-token': mac.token, 'x-mesh-session-id': 'agentd-pc' })).status, 401, 'another machine\'s token')
    // an ordinary session (with its own valid token) is not an agentd
    const other = await call('pc', 'POST', '/v1/register', { session: 'work', session_id: 'sid-work' })
    const oh = { 'x-mesh-token': other.body.token, 'x-mesh-session-id': 'sid-work' }
    assert.equal((await call('pc', 'GET', '/v1/control/poll?session=work&wait=0', undefined, oh)).status, 403)
    assert.equal((await call('pc', 'POST', '/v1/control/result', { session: 'work', id: '0123456789abcdef', ok: true }, oh)).status, 403)

    const p = x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/work' })
    const [req] = await until(async () => { const r = (await pc.poll(0)).body.requests; return r.length ? r : null })
    assert.deepEqual((await mac.poll(0)).body.requests, [], 'the other machine sees nothing')
    assert.equal((await mac.answer(req.id, { ok: true, result: { id: 'ffffffffffffffff' } })).status, 404, 'and cannot answer it')
    assert.equal((await pc.answer('zz', { ok: true })).status, 400)
    assert.equal((await pc.answer(req.id, { ok: true, result: { id: '0123456789abcdef' } })).status, 200)
    assert.equal((await p).body.id, '0123456789abcdef')
    assert.equal((await pc.answer(req.id, { ok: true })).status, 409)

    // the remote listener has no control routes of the agentd
    assert.equal((await x.phone('GET', '/v1/control/poll?session=agentd&wait=0')).status, 404)
    // the tailnet listener has no phone routes at all, for any node (the phone uses the passkey origin only)
    for (const node of ['pc', 'my-phone']) {
      assert.equal((await call(node, 'GET', '/v1/agentd/machines')).status, 404, node)
      assert.equal((await call(node, 'POST', '/v1/agentd/start', { node: 'pc', dir: '/work' })).status, 404, node)
    }
  } finally { await x.stop() }
})

test('endpoints: an unanswered request expires (504, audited), a late answer is refused; offline machine 503; input checked', async () => {
  const x = await setup({ ttlMs: 250 })
  try {
    assert.equal((await x.phone('GET', '/v1/agentd/dirs?node=pc')).body.error, 'agentd_offline', 'no agentd registered at all')
    const d = await x.agentd('pc')
    await d.poll(0)
    const p = x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/work' })
    const [req] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    const r = await p
    assert.equal(r.status, 504)
    assert.equal(r.body.error, 'agentd_timeout')
    const late = await d.answer(req.id, { ok: true, result: { id: '0123456789abcdef' } })
    assert.equal(late.status, 409, 'it must not have run')
    assert.deepEqual(x.audit().map(e => e.result), ['offline', 'expired'])

    const bad = [
      ['GET', '/v1/agentd/dirs'], ['GET', '/v1/agentd/dirs?node=A%20B'], ['GET', '/v1/agentd/sessions?node=../x'],
    ]
    for (const [m, p] of bad) assert.equal((await x.phone(m, p)).status, 400, p)
    for (const body of [{}, { node: 'pc' }, { node: 'pc', dir: 5 }, { node: 'pc', dir: '/x', prompt: 5 }, { node: 'pc', dir: '/x', prompt: 'x'.repeat(8001) }, { node: 'pc', dir: '/x', name: '-rf' }, { node: 7, dir: '/x' }]) {
      assert.equal((await x.phone('POST', '/v1/agentd/start', body)).status, 400, JSON.stringify(body).slice(0, 60))
    }
    for (const body of [{}, { node: 'pc' }, { node: 'pc', id: '../x' }, { node: 'pc', id: 'ABCDEFABCDEFABCD' }, { node: 'pc', id: 1 }]) {
      assert.equal((await x.phone('POST', '/v1/agentd/stop', body)).status, 400, JSON.stringify(body))
    }
    // cross-site: the remote listener's CSRF rules apply to the new routes too
    assert.equal((await x.rq('POST', '/v1/agentd/start', { body: { node: 'pc', dir: '/x' }, cookie: x.cookie, origin: 'https://evil.test' })).status, 403)
  } finally { await x.stop() }
})

test('endpoints: send needs a fresh assertion like start, is validated, reaches the agentd as action send, audits without the text; mode is passed on to start', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]
    const SECRET = 'MESSAGE-with-secret-sk-999'
    const ID = '0123456789abcdef'

    for (const body of [{}, { node: 'pc', id: ID }, { node: 'pc', id: '../x', text: 'x' }, { node: 'pc', id: ID, text: '   ' }, { node: 'pc', id: ID, text: 'x'.repeat(8001) }, { node: 'pc', id: ID, text: 5 }, { node: 'A B', id: ID, text: 'x' }]) {
      assert.equal((await x.phone('POST', '/v1/agentd/send', body)).status, 400, JSON.stringify(body).slice(0, 60))
    }
    assert.equal((await x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/x', mode: 'remote' })).status, 400)
    assert.equal((await x.rq('POST', '/v1/agentd/send', { body: { node: 'pc', id: ID, text: 'x' } })).status, 401)

    const sent = x.phone('POST', '/v1/agentd/send', { node: 'pc', id: ID, text: SECRET })
    const req = await next()
    assert.deepEqual([req.action, req.params], ['send', { id: ID, text: SECRET }])
    await d.answer(req.id, { ok: true, result: { id: ID, status: 'queued', queued: 1 } })
    const r = await sent
    assert.equal(r.status, 200)
    assert.deepEqual([r.body.status, r.body.queued], ['queued', 1])

    const started = x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/work', prompt: 'p', mode: 'window' })
    const sreq = await next()
    assert.deepEqual(sreq.params, { dir: '/work', prompt: 'p', mode: 'window' })
    await d.answer(sreq.id, { ok: true, result: { id: ID } })
    await started

    const busy = x.phone('POST', '/v1/agentd/send', { node: 'pc', id: ID, text: 'again' })
    const breq = await next()
    await d.answer(breq.id, { ok: false, code: 'session_busy', message: 'an interactive claude holds that session' })
    const br = await busy
    assert.equal(br.status, 422)
    assert.equal(br.body.error, 'session_busy')

    x.advance(6 * 60_000)
    const stale = await x.phone('POST', '/v1/agentd/send', { node: 'pc', id: ID, text: 'x' })
    assert.equal(stale.status, 403)
    assert.equal(stale.body.error, 'fresh_assertion_required')
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing queued')

    const log = x.audit()
    assert.deepEqual(log.map(e => [e.action, e.target, e.result]), [
      ['agentd.send', `pc:${ID}`, 'ok'], ['agentd.start', 'pc:/work', `ok id=${ID}`], ['agentd.send', `pc:${ID}`, 'error:session_busy'],
    ])
    assert.equal(JSON.stringify(log).includes(SECRET), false, 'the message text is never logged')
  } finally { await x.stop() }
})

test('endpoints: rename needs the passkey session but not a fresh assertion; validated; audited; reaches the agentd as action rename', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const ID = '0123456789abcdef'
    x.advance(6 * 60_000)          // the session is no longer fresh
    await d.poll(0)                // (and the agentd shows as online again)
    for (const body of [{}, { node: 'pc', id: ID }, { node: 'pc', id: '../x', name: 'ok' }, { node: 'pc', id: ID, name: '-rf' }, { node: 'pc', id: ID, name: 'x'.repeat(65) }, { node: 'A B', id: ID, name: 'ok' }]) {
      assert.equal((await x.phone('POST', '/v1/agentd/rename', body)).status, 400, JSON.stringify(body))
    }
    assert.equal((await x.rq('POST', '/v1/agentd/rename', { body: { node: 'pc', id: ID, name: 'ok' } })).status, 401)
    const p = x.phone('POST', '/v1/agentd/rename', { node: 'pc', id: ID, name: 'Better name' })
    const [req] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    assert.deepEqual([req.action, req.params], ['rename', { id: ID, name: 'Better name' }])
    await d.answer(req.id, { ok: true, result: { id: ID, title: '\u{1F4F1} Better name', status: 'pending' } })
    const r = await p
    assert.equal(r.status, 200)
    assert.equal(r.body.status, 'pending')
    assert.deepEqual(x.audit().map(e => [e.action, e.target, e.result]), [['agentd.rename', `pc:${ID}`, 'ok']])
  } finally { await x.stop() }
})

test('endpoints: browse is a read (passkey session, no fresh assertion), reaches the agentd as action browse with the path, is validated and audited like dirs', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]
    assert.equal((await x.rq('GET', '/v1/agentd/browse?node=pc')).status, 401)
    x.advance(6 * 60_000)                                       // not fresh any more: a read still works
    await d.poll(0)                                             // the agentd's presence went stale with the clock; it polls again

    const home = x.phone('GET', '/v1/agentd/browse?node=pc')
    let req = await next()
    assert.deepEqual([req.action, req.params], ['browse', {}], 'no path = the home directory, chosen by the agentd')
    await d.answer(req.id, { ok: true, result: { path: '/home/me', parent: '/home', home: '/home/me', entries: [{ name: 'code', path: '/home/me/code' }] } })
    const h = await home
    assert.equal(h.status, 200, h.text)
    assert.deepEqual(h.body.entries, [{ name: 'code', path: '/home/me/code' }])
    assert.equal(h.body.parent, '/home')

    const deep = x.phone('GET', `/v1/agentd/browse?node=pc&path=${encodeURIComponent('C:\\Users\\me & you')}`)
    req = await next()
    assert.deepEqual(req.params, { path: 'C:\\Users\\me & you' })
    await d.answer(req.id, { ok: false, denied: true, code: 'not_allowed', message: 'that directory is not allowed on this machine' })
    const dr = await deep
    assert.equal(dr.status, 403)
    assert.equal(dr.body.error, 'denied')

    for (const p of ['/v1/agentd/browse', '/v1/agentd/browse?node=A%20B', `/v1/agentd/browse?node=pc&path=${'x'.repeat(1025)}`, '/v1/agentd/browse?node=pc&path=%2Fa%00b']) {
      assert.equal((await x.phone('GET', p)).status, 400, p.slice(0, 60))
    }
    assert.deepEqual(x.audit().map(e => [e.who, e.action, e.target, e.result]), [
      ['my-phone', 'agentd.browse', 'pc', 'ok'],
      ['my-phone', 'agentd.browse', 'pc:C:\\Users\\me & you', 'denied:not_allowed'],
    ])
  } finally { await x.stop() }
})

test('endpoints: start takes an optional model (alias or full id), passes it on and shows it in the audit target; anything else is 400 bad_model and nothing is queued', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]
    for (const model of ['', 'x y', '-rf', 'opus;rm', 'a'.repeat(65), 5, null, ['opus']]) {
      const r = await x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/work', prompt: 'p', model })
      assert.deepEqual([r.status, r.body.error], [400, 'bad_model'], JSON.stringify(model))
    }
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing refused was queued')
    for (const model of ['opus', 'claude-opus-5-5']) {
      const p = x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/work', prompt: 'p', mode: 'headless', model })
      const req = await next()
      assert.deepEqual([req.action, req.params], ['start', { dir: '/work', prompt: 'p', mode: 'headless', model }])
      await d.answer(req.id, { ok: true, result: { id: '0123456789abcdef', model } })
      const r = await p
      assert.deepEqual([r.status, r.body.model], [200, model])
    }
    assert.deepEqual(x.audit().map(e => [e.action, e.target, e.result]), [
      ['agentd.start', 'pc:/work model=opus', 'ok id=0123456789abcdef'],
      ['agentd.start', 'pc:/work model=claude-opus-5-5', 'ok id=0123456789abcdef'],
    ])
    x.advance(6 * 60_000)
    const stale = await x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/work', prompt: 'p', model: 'opus' })
    assert.equal(stale.body.error, 'fresh_assertion_required', 'still needs the fresh step-up')
  } finally { await x.stop() }
})

test('endpoints: start takes an optional effort (low..max), passes it on and audits it; anything else is 400 bad_effort and nothing is queued', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    for (const effort of ['', 'ultra', 'HIGH', 5, null, ['low']]) {
      const r = await x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/work', prompt: 'p', effort })
      assert.deepEqual([r.status, r.body.error], [400, 'bad_effort'], JSON.stringify(effort))
    }
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing refused was queued')
    const p = x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/work', prompt: 'p', model: 'opus', effort: 'xhigh' })
    const [req] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    assert.deepEqual([req.action, req.params], ['start', { dir: '/work', prompt: 'p', model: 'opus', effort: 'xhigh' }])
    await d.answer(req.id, { ok: true, result: { id: '0123456789abcdef', model: 'opus', effort: 'xhigh' } })
    const r = await p
    assert.deepEqual([r.status, r.body.effort], [200, 'xhigh'])
    assert.deepEqual(x.audit().map(e => [e.action, e.target, e.result]), [['agentd.start', 'pc:/work model=opus effort=xhigh', 'ok id=0123456789abcdef']])
  } finally { await x.stop() }
})

test('endpoints: configure needs the passkey session but no fresh assertion; validated (id, at least one field, model, effort); null clears; reaches the agentd as action configure; audited', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const ID = '0123456789abcdef'
    x.advance(6 * 60_000)          // the session is no longer fresh
    await d.poll(0)
    const bads = [
      [{}, 'bad_node'], [{ node: 'A B', id: ID, effort: 'low' }, 'bad_node'], [{ node: 'pc', effort: 'low' }, 'bad_id'], [{ node: 'pc', id: '../x', effort: 'low' }, 'bad_id'],
      [{ node: 'pc', id: ID }, 'bad_params'],
      [{ node: 'pc', id: ID, model: 'x y' }, 'bad_model'], [{ node: 'pc', id: ID, model: 5 }, 'bad_model'], [{ node: 'pc', id: ID, model: '-rf' }, 'bad_model'],
      [{ node: 'pc', id: ID, effort: 'ultra' }, 'bad_effort'], [{ node: 'pc', id: ID, effort: 5 }, 'bad_effort'], [{ node: 'pc', id: ID, model: 'opus', effort: 'LOW' }, 'bad_effort'],
    ]
    for (const [body, code] of bads) {
      const r = await x.phone('POST', '/v1/agentd/configure', body)
      assert.deepEqual([r.status, r.body.error], [400, code], JSON.stringify(body))
    }
    assert.equal((await x.rq('POST', '/v1/agentd/configure', { body: { node: 'pc', id: ID, effort: 'low' } })).status, 401)
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing refused was queued')
    const p = x.phone('POST', '/v1/agentd/configure', { node: 'pc', id: ID, model: null, effort: 'max' })
    const [req] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    assert.deepEqual([req.action, req.params], ['configure', { id: ID, model: null, effort: 'max' }])
    await d.answer(req.id, { ok: true, result: { id: ID, model: null, effort: 'max' } })
    const r = await p
    assert.equal(r.status, 200)
    assert.deepEqual([r.body.model, r.body.effort], [null, 'max'])
    const p2 = x.phone('POST', '/v1/agentd/configure', { node: 'pc', id: ID, model: '' })
    const [req2] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    assert.deepEqual(req2.params, { id: ID, model: '' })
    await d.answer(req2.id, { ok: false, code: 'window_live', message: 'a window session changes model at the machine (/model, /effort)' })
    assert.equal((await p2).body.error, 'window_live')
    assert.deepEqual(x.audit().map(e => [e.action, e.target]), [['agentd.configure', `pc:${ID} effort=max`], ['agentd.configure', `pc:${ID}`]])
  } finally { await x.stop() }
})

test('endpoints: away status is a read and the away switch needs only the passkey session; on must be a boolean, no path is taken; CSRF; audited as agentd.away_status / agentd.away_set', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]
    assert.equal((await x.rq('GET', '/v1/agentd/away?node=pc')).status, 401, 'no session')
    assert.equal((await x.rq('POST', '/v1/agentd/away', { body: { node: 'pc', on: true } })).status, 401, 'no session')
    x.advance(6 * 60_000)                          // the passkey is no longer fresh: neither route asks for that
    await d.poll(0)

    const st = x.phone('GET', '/v1/agentd/away?node=pc')
    let req = await next()
    assert.deepEqual([req.action, req.params], ['away_status', {}])
    await d.answer(req.id, { ok: true, result: { away: true, since: '2026-05-01T10:00:00.000Z' } })
    const sr = await st
    assert.equal(sr.status, 200, sr.text)
    assert.equal(sr.body.away, true)
    assert.equal(sr.body.since, '2026-05-01T10:00:00.000Z')

    const on = x.phone('POST', '/v1/agentd/away', { node: 'pc', on: true, path: '/etc/passwd', file: '../x' })
    req = await next()
    assert.deepEqual([req.action, req.params], ['away_set', { on: true }], 'only on is passed on, never a path')
    await d.answer(req.id, { ok: true, result: { away: true, since: '2026-05-01T10:00:00.000Z' } })
    const onr = await on
    assert.equal(onr.status, 200, onr.text)
    assert.equal(onr.body.away, true)

    const off = x.phone('POST', '/v1/agentd/away', { node: 'pc', on: false })
    req = await next()
    assert.deepEqual([req.action, req.params], ['away_set', { on: false }])
    await d.answer(req.id, { ok: true, result: { away: false } })
    assert.equal((await off).body.away, false)

    // errors of the machine reach the phone
    const bad = x.phone('POST', '/v1/agentd/away', { node: 'pc', on: true })
    req = await next()
    await d.answer(req.id, { ok: false, code: 'away_failed', message: 'could not write the away flag (EACCES)' })
    const br = await bad
    assert.equal(br.status, 422)
    assert.equal(br.body.error, 'away_failed')

    // validation: only a boolean and a good node name get queued
    for (const body of [{}, { node: 'pc' }, { node: 'pc', on: 1 }, { node: 'pc', on: 'true' }, { node: 'pc', on: null }, { node: 'pc', on: 'off' }, { node: 'A B', on: true }, { on: true }, { node: 5, on: true }]) {
      assert.equal((await x.phone('POST', '/v1/agentd/away', body)).status, 400, JSON.stringify(body))
    }
    assert.equal((await x.phone('GET', '/v1/agentd/away')).status, 400)
    assert.equal((await x.phone('GET', '/v1/agentd/away?node=A%20B')).status, 400)

    // CSRF / Origin rules of the remote listener apply
    assert.equal((await x.rq('POST', '/v1/agentd/away', { body: { node: 'pc', on: true }, cookie: x.cookie, origin: 'https://evil.test' })).status, 403)
    assert.equal((await x.rq('POST', '/v1/agentd/away', { body: { node: 'pc', on: true }, cookie: x.cookie, origin: null })).status, 403, 'no Origin header')
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing refused was queued')

    assert.deepEqual(x.audit().map(e => [e.who, e.action, e.target, e.result]), [
      ['my-phone', 'agentd.away_status', 'pc', 'ok'],
      ['my-phone', 'agentd.away_set', 'pc:on', 'ok'],
      ['my-phone', 'agentd.away_set', 'pc:off', 'ok'],
      ['my-phone', 'agentd.away_set', 'pc:on', 'error:away_failed'],
    ])
    // the tailnet listener has no phone routes
    assert.equal((await x.h.call('pc', 'POST', '/v1/agentd/away', { node: 'pc', on: true })).status, 404)
    assert.equal((await x.h.call('pc', 'GET', '/v1/agentd/away?node=pc')).status, 404)
  } finally { await x.stop() }
})

test('endpoints: away on an offline machine is 503 and audited; an unanswered request expires after the TTL as 504', async () => {
  const x = await setup({ ttlMs: 150 })
  try {
    assert.equal((await x.phone('GET', '/v1/agentd/away?node=pc')).status, 503)
    assert.equal((await x.phone('POST', '/v1/agentd/away', { node: 'pc', on: true })).status, 503)
    const d = await x.agentd('pc')
    await d.poll(0)
    assert.equal((await x.phone('POST', '/v1/agentd/away', { node: 'pc', on: false })).status, 504)
    assert.equal((await x.phone('GET', '/v1/agentd/away?node=pc')).status, 504)
    assert.deepEqual(x.audit().map(e => [e.action, e.target, e.result]), [
      ['agentd.away_status', 'pc', 'offline'], ['agentd.away_set', 'pc:on', 'offline'], ['agentd.away_set', 'pc:off', 'expired'], ['agentd.away_status', 'pc', 'expired'],
    ])
  } finally { await x.stop() }
})

test('endpoints: night mode / perm given status is a read; the switch needs a fresh assertion; only mode and on are passed on; validated; CSRF; audited as agentd.mode_status / agentd.mode_set', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]
    assert.equal((await x.rq('GET', '/v1/agentd/mode?node=pc')).status, 401, 'no session')
    assert.equal((await x.rq('POST', '/v1/agentd/mode', { body: { node: 'pc', mode: 'night', on: true } })).status, 401, 'no session')

    // the status is a read: still works when the passkey is not fresh
    x.advance(6 * 60_000)
    await d.poll(0)
    const st = x.phone('GET', '/v1/agentd/mode?node=pc')
    let req = await next()
    assert.deepEqual([req.action, req.params], ['mode_status', {}])
    await d.answer(req.id, { ok: true, result: { night: true, perm: true, night_since: '2026-05-01T10:00:00.000Z', perm_since: '2026-05-01T10:00:00.000Z' } })
    const sr = await st
    assert.equal(sr.status, 200, sr.text)
    assert.deepEqual([sr.body.night, sr.body.perm, sr.body.night_since], [true, true, '2026-05-01T10:00:00.000Z'])

    // the switch is privileged: no fresh assertion, nothing queued
    const stale = await x.phone('POST', '/v1/agentd/mode', { node: 'pc', mode: 'night', on: true })
    assert.equal(stale.status, 403)
    assert.equal(stale.body.error, 'fresh_assertion_required')
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing was queued')

    // a step-up makes it fresh again
    assert.equal((await x.reauth()).status, 200)
    const on = x.phone('POST', '/v1/agentd/mode', { node: 'pc', mode: 'night', on: true, path: '/etc/passwd', file: '../x' })
    req = await next()
    assert.deepEqual([req.action, req.params], ['mode_set', { mode: 'night', on: true }], 'only mode and on are passed on, never a path')
    await d.answer(req.id, { ok: true, result: { night: true, perm: true, night_since: '2026-05-01T10:00:00.000Z', perm_since: '2026-05-01T10:00:00.000Z' } })
    const onr = await on
    assert.equal(onr.status, 200, onr.text)
    assert.deepEqual([onr.body.night, onr.body.perm], [true, true])

    const off = x.phone('POST', '/v1/agentd/mode', { node: 'pc', mode: 'perm', on: false })
    req = await next()
    assert.deepEqual([req.action, req.params], ['mode_set', { mode: 'perm', on: false }])
    await d.answer(req.id, { ok: true, result: { night: true, perm: false } })
    const offr = await off
    assert.equal(offr.status, 200, offr.text)
    assert.deepEqual([offr.body.night, offr.body.perm], [true, false])

    // errors of the machine reach the phone
    const failed = x.phone('POST', '/v1/agentd/mode', { node: 'pc', mode: 'perm', on: true })
    req = await next()
    await d.answer(req.id, { ok: false, code: 'mode_failed', message: 'could not set the perm flag (EACCES)' })
    const fr = await failed
    assert.equal(fr.status, 422)
    assert.equal(fr.body.error, 'mode_failed')

    // validation: a node, night|perm and a boolean get queued; anything else is 400 and nothing is queued
    const bads = [
      [{}, 'bad_node'], [{ node: 'A B', mode: 'night', on: true }, 'bad_node'], [{ mode: 'night', on: true }, 'bad_node'], [{ node: 5, mode: 'night', on: true }, 'bad_node'],
      [{ node: 'pc', on: true }, 'bad_mode'], [{ node: 'pc', mode: 'away', on: true }, 'bad_mode'], [{ node: 'pc', mode: 'Night', on: true }, 'bad_mode'], [{ node: 'pc', mode: 5, on: true }, 'bad_mode'],
      [{ node: 'pc', mode: 'night' }, 'bad_on'], [{ node: 'pc', mode: 'night', on: 1 }, 'bad_on'], [{ node: 'pc', mode: 'perm', on: 'true' }, 'bad_on'], [{ node: 'pc', mode: 'perm', on: null }, 'bad_on'],
    ]
    for (const [body, code] of bads) {
      const r = await x.phone('POST', '/v1/agentd/mode', body)
      assert.deepEqual([r.status, r.body.error], [400, code], JSON.stringify(body))
    }
    assert.equal((await x.phone('GET', '/v1/agentd/mode')).status, 400)
    assert.equal((await x.phone('GET', '/v1/agentd/mode?node=A%20B')).status, 400)

    // CSRF / Origin rules of the remote listener apply
    assert.equal((await x.rq('POST', '/v1/agentd/mode', { body: { node: 'pc', mode: 'night', on: true }, cookie: x.cookie, origin: 'https://evil.test' })).status, 403)
    assert.equal((await x.rq('POST', '/v1/agentd/mode', { body: { node: 'pc', mode: 'night', on: true }, cookie: x.cookie, origin: null })).status, 403, 'no Origin header')
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing refused was queued')

    assert.deepEqual(x.audit().map(e => [e.who, e.action, e.target, e.result]), [
      ['my-phone', 'agentd.mode_status', 'pc', 'ok'],
      ['my-phone', 'agentd.mode_set', 'pc:night:on', 'ok'],
      ['my-phone', 'agentd.mode_set', 'pc:perm:off', 'ok'],
      ['my-phone', 'agentd.mode_set', 'pc:perm:on', 'error:mode_failed'],
    ])
    // the tailnet listener has no phone routes
    assert.equal((await x.h.call('pc', 'POST', '/v1/agentd/mode', { node: 'pc', mode: 'night', on: true }, d.headers)).status, 404)
    assert.equal((await x.h.call('pc', 'GET', '/v1/agentd/mode?node=pc')).status, 404)
  } finally { await x.stop() }
})

test('endpoints: mode_set announces once after success, even if the announcement throws; denied, error and timeout do not announce', async () => {
  const { handler } = lookupPublicRoute('POST /v1/agentd/mode')
  const { control, advance } = unit()
  const calls = []
  const announceMode = (...args) => {
    calls.push(args)
    if (args[2] === false) throw new Error('announcement failed')
  }
  const switchMode = (mode, on) => handler({
    phone: { node: 'my-phone' },
    readJson: async () => ({ node: 'pc', mode, on }),
    req: { meshControl: { control, agentd: { online: () => true }, announceMode } },
  })
  try {
    for (const [mode, on, answer, status] of [
      ['night', true, { ok: true }, 200],
      ['perm', false, { ok: true }, 200],
      ['night', false, { ok: false, denied: true }, 403],
      ['perm', true, { ok: false, code: 'mode_failed' }, 422],
      ['perm', true, null, 504],
    ]) {
      calls.length = 0
      const pending = switchMode(mode, on)
      const [req] = await control.poll('pc', 1)
      assert.deepEqual([req.action, req.params], ['mode_set', { mode, on }])
      assert.deepEqual(calls, [], 'not announced before the agentd answers')
      if (answer) control.complete('pc', req.id, answer)
      else { advance(1001); control.sweep() }
      assert.equal((await pending).status, status)
      assert.deepEqual(calls, status === 200 ? [['pc', mode, on]] : [])
    }
  } finally { control.close() }
})

test('hub: a successful mode switch queues one phone message per online session of that node', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const register = async (node, session) => {
      const r = await x.h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}` })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      return { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id }
    }
    const live = [['dev', await register('pc', 'dev')], ['idle', await register('pc', 'idle')]]
    const offline = await register('pc', 'offline')
    const other = await register('mac', 'dev')
    assert.equal((await x.h.call('pc', 'POST', '/v1/unregister', { session: 'offline' }, offline)).status, 200)
    const pointers = async (node, session, headers) => {
      const r = await x.h.call(node, 'GET', `/v1/pointers?session=${session}&wait=0`, undefined, headers)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      return r.body.pointers
    }
    for (const [mode, on, text] of [
      ['night', true, '[owner-mode] The owner switched NIGHT MODE and PERM GIVEN on from the phone (passkey). Run one tool call now, for example `cat ~/.claude/state/night ~/.claude/state/perm-given`: the owner-mode hook then shows the full rules (skill night, skill perm-given).'],
      ['perm', true, '[owner-mode] The owner switched PERM GIVEN on from the phone (passkey). Run one tool call now, for example `cat ~/.claude/state/perm-given`: the owner-mode hook then shows the full rules (skill perm-given).'],
      ['night', false, '[owner-mode] The owner switched NIGHT MODE and PERM GIVEN off from the phone (passkey). Stop following skill night and skill perm-given. Run one tool call now: the owner-mode hook confirms the change.'],
      ['perm', false, '[owner-mode] The owner switched PERM GIVEN off from the phone (passkey). Stop following skill perm-given. Run one tool call now: the owner-mode hook confirms the change.'],
    ]) {
      const pending = x.phone('POST', '/v1/agentd/mode', { node: 'pc', mode, on })
      const [req] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
      await d.answer(req.id, { ok: true })
      assert.equal((await pending).status, 200)
      assert.equal(x.h.hub.stats().queued, live.length)
      assert.deepEqual(await pointers('pc', 'agentd', d.headers), [], 'the agentd session is not told')
      for (const [session, headers] of live) {
        const ptr = await pointers('pc', session, headers)
        assert.equal(ptr.length, 1, session)
        assert.equal(ptr[0].from, 'my-phone/mobile')
        const r = await x.h.call('pc', 'POST', '/v1/read', { session, msg_id: ptr[0].msg_id }, headers)
        assert.equal(r.status, 200, JSON.stringify(r.body))
        assert.equal(r.body.message.text, text)
      }
      assert.deepEqual(await pointers('mac', 'dev', other), [])
    }
    assert.deepEqual(await pointers('pc', 'offline', offline), [])
  } finally { await x.stop() }
})

test('endpoints: night mode / perm given on an offline machine is 503 and audited', async () => {
  const x = await setup()
  try {
    assert.equal((await x.phone('GET', '/v1/agentd/mode?node=pc')).status, 503)
    assert.equal((await x.phone('POST', '/v1/agentd/mode', { node: 'pc', mode: 'night', on: true })).status, 503)
    assert.deepEqual(x.audit().map(e => [e.action, e.target, e.result]), [
      ['agentd.mode_status', 'pc', 'offline'], ['agentd.mode_set', 'pc:night:on', 'offline'],
    ])
  } finally { await x.stop() }
})

test('endpoints: interrupt needs the passkey session but not a fresh assertion; validated; reaches the agentd as action interrupt; errors surface; audited without text', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    x.advance(6 * 60_000)          // the session is no longer fresh
    await d.poll(0)
    const ID = '0123456789abcdef'
    for (const body of [{}, { node: 'pc' }, { node: 'pc', id: '../x' }, { node: 'pc', id: 'ABCDEFABCDEFABCD' }, { node: 'pc', id: 1 }, { node: 'A B', id: ID }, { id: ID }]) {
      assert.equal((await x.phone('POST', '/v1/agentd/interrupt', body)).status, 400, JSON.stringify(body))
    }
    assert.equal((await x.rq('POST', '/v1/agentd/interrupt', { body: { node: 'pc', id: ID } })).status, 401, 'no session')
    // an old assertion is enough for an interrupt, while stop with the same session is refused
    const stop = await x.phone('POST', '/v1/agentd/stop', { node: 'pc', id: ID })
    assert.equal(stop.status, 403)
    assert.equal(stop.body.error, 'fresh_assertion_required')
    const p = x.phone('POST', '/v1/agentd/interrupt', { node: 'pc', id: ID })
    const [req] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    assert.deepEqual([req.action, req.params], ['interrupt', { id: ID }])
    await d.answer(req.id, { ok: true, result: { id: ID, status: 'interrupting', pid: 4242, dropped: 1 } })
    const r = await p
    assert.equal(r.status, 200, r.text)
    assert.deepEqual([r.body.status, r.body.pid, r.body.dropped], ['interrupting', 4242, 1])

    // the agentd's own error code reaches the phone as 422
    const bad = x.phone('POST', '/v1/agentd/interrupt', { node: 'pc', id: ID })
    const [req2] = await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null })
    await d.answer(req2.id, { ok: false, code: 'interrupt_unavailable', message: 'only a headless session can be interrupted from here' })
    const br = await bad
    assert.equal(br.status, 422)
    assert.equal(br.body.error, 'interrupt_unavailable')

    assert.deepEqual(x.audit().map(e => [e.who, e.action, e.target, e.result]), [
      ['my-phone', 'agentd.interrupt', `pc:${ID}`, 'ok'],
      ['my-phone', 'agentd.interrupt', `pc:${ID}`, 'error:interrupt_unavailable'],
    ])
    assert.equal(JSON.stringify(x.audit()).includes('only a headless session'), false, 'the agentd message is not logged')
  } finally { await x.stop() }
})

test('endpoints: repo / diff / fs / file are reads (passkey session, no fresh assertion) limited to a cwd a session of that node reported; validated; audited', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const reg = await x.h.call('pc', 'POST', '/v1/register', { session: 'work', session_id: 'work-1', cwd: '/home/me/proj', poll_wait_s: 25 })
    assert.equal(reg.status, 200, JSON.stringify(reg.body))
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]
    for (const p of ['repo', 'repo/diff', 'fs', 'file']) assert.equal((await x.rq('GET', `/v1/agentd/${p}?node=pc&dir=%2Fhome%2Fme%2Fproj&path=a`)).status, 401, p)
    x.advance(6 * 60_000)                                        // not fresh any more: reads still work
    await d.poll(0)

    const dir = encodeURIComponent('/home/me/proj')
    const st = x.phone('GET', `/v1/agentd/repo?node=pc&dir=${dir}`)
    let req = await next()
    assert.deepEqual([req.action, req.params], ['repo_status', { dir: '/home/me/proj' }])
    await d.answer(req.id, { ok: true, result: { repo: true, branch: 'main', files: [{ path: 'a.js', status: 'M', add: 1, del: 0 }] } })
    const s = await st
    assert.equal(s.status, 200, s.text)
    assert.equal(s.body.files[0].path, 'a.js')

    const df = x.phone('GET', `/v1/agentd/repo/diff?node=pc&dir=${dir}&path=${encodeURIComponent('src/a b.js')}`)
    req = await next()
    assert.deepEqual([req.action, req.params], ['repo_diff', { dir: '/home/me/proj', path: 'src/a b.js' }])
    await d.answer(req.id, { ok: true, result: { path: 'src/a b.js', status: 'M', diff: '@@', truncated: false, binary: false } })
    assert.equal((await df).body.diff, '@@')

    const ls = x.phone('GET', `/v1/agentd/fs?node=pc&dir=${dir}`)
    req = await next()
    assert.deepEqual([req.action, req.params], ['fs_list', { dir: '/home/me/proj' }], 'no path = the folder itself')
    await d.answer(req.id, { ok: true, result: { path: '', entries: [] } })
    assert.equal((await ls).status, 200)

    const rd = x.phone('GET', `/v1/agentd/file?node=pc&dir=${dir}&path=..%2F..%2Fetc%2Fpasswd`)
    req = await next()
    assert.deepEqual([req.action, req.params.path], ['fs_read', '../../etc/passwd'], 'the hub forwards it; the agentd refuses')
    await d.answer(req.id, { ok: false, denied: true, code: 'bad_path', message: 'path is not allowed' })
    assert.equal((await rd).status, 403)

    // a folder no session of this node reported is refused before anything is queued
    const other = await x.phone('GET', `/v1/agentd/repo?node=pc&dir=${encodeURIComponent('/home/me')}`)
    assert.equal(other.status, 403)
    assert.equal(other.body.error, 'unknown_dir')
    assert.equal((await x.phone('GET', `/v1/agentd/repo?node=other&dir=${dir}`)).status, 403, 'a cwd of another node does not count')
    for (const p of ['/v1/agentd/repo', '/v1/agentd/repo?node=A%20B&dir=x', `/v1/agentd/repo?node=pc&dir=${'x'.repeat(1025)}`, '/v1/agentd/repo?node=pc&dir=a%00b',
      `/v1/agentd/file?node=pc&dir=${dir}`, `/v1/agentd/repo/diff?node=pc&dir=${dir}`, `/v1/agentd/file?node=pc&dir=${dir}&path=${'x'.repeat(1025)}`, `/v1/agentd/fs?node=pc&dir=${dir}&path=a%00b`]) {
      assert.equal((await x.phone('GET', p)).status, 400, p.slice(0, 70))
    }
    assert.deepEqual(x.audit().map(e => [e.action, e.result]), [
      ['agentd.repo_status', 'ok'], ['agentd.repo_diff', 'ok'], ['agentd.fs_list', 'ok'], ['agentd.fs_read', 'denied:bad_path'],
    ])
  } finally { await x.stop() }
})

test('endpoints: night_status is a read; night_cancel requires fresh assertion, validates node, and announces once when cancelled:true', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]

    assert.equal((await x.rq('GET', '/v1/agentd/night?node=pc')).status, 401, 'no session')
    assert.equal((await x.rq('POST', '/v1/agentd/night/cancel', { body: { node: 'pc' } })).status, 401, 'no session')

    // read works without fresh assertion
    x.advance(6 * 60_000)
    await d.poll(0)
    const st = x.phone('GET', '/v1/agentd/night?node=pc')
    let req = await next()
    assert.deepEqual([req.action, req.params], ['night_status', {}])
    await d.answer(req.id, { ok: true, result: { active: true, id: 'b1', shutdown: 'armed', gate: 'waiting', sessions: [] } })
    const sr = await st
    assert.equal(sr.status, 200)
    assert.deepEqual([sr.body.ok, sr.body.active, sr.body.id], [true, true, 'b1'])

    // bad node on GET -> 400
    assert.equal((await x.phone('GET', '/v1/agentd/night')).status, 400)
    assert.equal((await x.phone('GET', '/v1/agentd/night?node=A%20B')).status, 400)

    // stale assertion -> 403 fresh_assertion_required
    const stale = await x.phone('POST', '/v1/agentd/night/cancel', { node: 'pc' })
    assert.equal(stale.status, 403)
    assert.equal(stale.body.error, 'fresh_assertion_required')
    assert.deepEqual((await d.poll(0)).body.requests, [])

    // register sessions to verify announcement on cancelled:true
    const reg = async (node, session) => {
      const r = await x.h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}` })
      assert.equal(r.status, 200)
      return { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id }
    }
    const devHeaders = await reg('pc', 'dev')
    const otherHeaders = await reg('mac', 'dev')

    assert.equal((await x.reauth()).status, 200)
    // bad node on POST (checked once session is fresh) -> 400
    assert.equal((await x.phone('POST', '/v1/agentd/night/cancel', {})).status, 400)
    assert.equal((await x.phone('POST', '/v1/agentd/night/cancel', { node: 'A B' })).status, 400)
    const can = x.phone('POST', '/v1/agentd/night/cancel', { node: 'pc' })
    req = await next()
    assert.deepEqual([req.action, req.params], ['night_cancel', {}])
    await d.answer(req.id, { ok: true, result: { active: false, cancelled: true } })
    const cr = await can
    assert.equal(cr.status, 200)
    assert.equal(cr.body.cancelled, true)

    const ptr = await x.h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, devHeaders)
    assert.equal(ptr.body.pointers.length, 1)
    const read = await x.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: ptr.body.pointers[0].msg_id }, devHeaders)
    assert.equal(read.body.message.text, "[owner-mode] Owner cancelled tonight's PC shutdown from the phone (night board closed). Night mode switch state is unchanged.")
    assert.deepEqual((await x.h.call('mac', 'GET', '/v1/pointers?session=dev&wait=0', undefined, otherHeaders)).body.pointers, [])
  } finally { await x.stop() }
})

test('endpoints: night/cancel announces once only on 200 with cancelled:true, and announcement failure never fails the route', async () => {
  const { handler } = lookupPublicRoute('POST /v1/agentd/night/cancel')
  const { control, advance } = unit()
  const calls = []
  let shouldThrow = false
  const announceMode = (...args) => {
    calls.push(args)
    if (shouldThrow) throw new Error('boom')
  }
  const postCancel = () => handler({
    phone: { node: 'my-phone' },
    readJson: async () => ({ node: 'pc' }),
    req: { meshControl: { control, agentd: { online: () => true }, announceMode } },
  })
  try {
    for (const [answer, status, expectAnnounce, throwErr] of [
      [{ ok: true, result: { active: false, cancelled: true } }, 200, true, true],
      [{ ok: true, result: { active: false, cancelled: false } }, 200, false, false],
      [{ ok: false, code: 'cancel_failed', message: 'err' }, 422, false, false],
      [null, 504, false, false],
    ]) {
      calls.length = 0
      shouldThrow = throwErr
      const pending = postCancel()
      const [req] = await control.poll('pc', 1)
      assert.equal(req.action, 'night_cancel')
      if (answer) control.complete('pc', req.id, answer)
      else { advance(1001); control.sweep() }
      assert.equal((await pending).status, status)
      assert.deepEqual(calls, expectAnnounce ? [['pc', 'night_cancel']] : [])
    }
  } finally { control.close() }
})
