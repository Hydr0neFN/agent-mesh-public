// The phone over the Cloudflare tunnel: the loopback listener (remote ingress) with passkey login.
// Enrollment codes minted on the tailnet side, WebAuthn with a software authenticator, the session cookie
// (attributes, sliding / absolute expiry, revocation), CSRF / Origin / Host rules, rate limit + lockout, the
// route allowlist (the hub's own surface is 404 there), and the phone flow end to end.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone', 'mac'] }
const DAY = 86_400_000
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function setup({ limits, dataDir, clock } = {}) {
  let t = Date.now()
  const h = await startHub({ nodes: NODES, config: CONFIG, dataDir, now: clock ? () => t : undefined, hubOptions: { pushOptions: { allowInsecure: true, remoteLimits: limits } } })
  const addr = await h.hub.listenRemote('127.0.0.1', 0)
  const base = `http://127.0.0.1:${addr.port}`
  const rq = (method, p, { body, cookie, origin = ORIGIN, host = HOST, headers = {}, ct = 'application/json', ip } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
    const hs = { host, ...headers }
    if (data !== undefined || method !== 'GET') hs['content-type'] = ct
    if (data !== undefined) hs['content-length'] = Buffer.byteLength(data)
    if (origin) hs.origin = origin
    if (cookie) hs.cookie = cookie
    if (ip) hs['cf-connecting-ip'] = ip
    const r = http.request({ host: '127.0.0.1', port: addr.port, method, path: p, headers: hs }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); let json = null; try { json = JSON.parse(text) } catch { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, text, body: json }) })
    })
    r.on('error', reject)
    r.end(data)
  })
  const cookieOf = res => { const c = [].concat(res.headers['set-cookie'] ?? [])[0]; return c ? c.split(';')[0] : null }
  const mint = (node = 'my-phone') => h.call(node, 'POST', '/v1/remote/enroll-code', {})
  async function enroll(auth, { node = 'my-phone', code } = {}) {
    code ??= (await mint(node)).body.code
    const o = await rq('POST', '/chat/enroll/options', { body: { code } })
    assert.equal(o.status, 200, o.text)
    const reg = auth.create({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
    return rq('POST', '/chat/enroll/verify', { body: { code, challenge_id: o.body.challenge_id, name: 'test phone', response: reg.response } })
  }
  async function login(auth, over = {}) {
    const o = await rq('POST', '/chat/login/options', { body: {}, ip: over.ip })
    assert.equal(o.status, 200, o.text)
    const a = auth.get({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST, ...over.get })
    const v = await rq('POST', '/chat/login/verify', { body: { challenge_id: over.challenge_id ?? o.body.challenge_id, response: over.response ?? { id: a.id, ...a.response } }, ip: over.ip })
    return { res: v, cookie: cookieOf(v), assertion: a, options: o }
  }
  return { h, base, rq, cookieOf, mint, enroll, login, setNow: v => { t = v }, getNow: () => t, stop: () => h.stop() }
}

const OWNER_PHONE = 'my-phone'

test('enrollment: only a code minted by an owner node on the tailnet listener starts it; single use; bound to the phone identity', async () => {
  const x = await setup()
  try {
    // minting: owner nodes only (the allowlist and remote_enroll_nodes), never from the remote listener
    assert.equal((await x.mint('pc')).status, 403, 'a tailnet node that is not an owner')
    assert.equal((await x.mint('stranger')).status, 403, 'not on the allowlist at all')
    assert.equal((await x.h.call('pc', 'GET', '/v1/remote/status')).status, 403)
    assert.equal((await x.h.call('pc', 'POST', '/v1/remote/revoke', { all: true })).status, 403)
    assert.equal((await x.rq('POST', '/v1/remote/enroll-code', { body: {} })).status, 401, 'not a route there (needs a session, and is not allowed with one either)')

    // the ceremony without a code, with a wrong code, with a guessed code
    assert.equal((await x.rq('POST', '/chat/enroll/options', { body: {} })).status, 403)
    assert.equal((await x.rq('POST', '/chat/enroll/options', { body: { code: 'x'.repeat(43) } })).status, 403)
    const auth = createAuthenticator()
    const mac = await x.mint('mac')
    assert.equal(mac.status, 200)
    assert.equal(mac.body.host, HOST)
    assert.ok(mac.body.code.length >= 40, 'at least 256 bits')

    const ok = await x.enroll(auth, { code: mac.body.code })
    assert.equal(ok.status, 200, ok.text)
    const status = await x.h.call('my-phone', 'GET', '/v1/remote/status')
    assert.deepEqual(status.body.credentials.map(c => [c.id, c.node, c.name]), [[auth.id, OWNER_PHONE, 'test phone']])
    assert.equal(JSON.stringify(status.body).includes('jwk'), false, 'no key material in the status')

    // the code is single use
    assert.equal((await x.rq('POST', '/chat/enroll/options', { body: { code: mac.body.code } })).status, 403)
    // the same passkey cannot be added twice
    const again = await x.mint()
    const dup = await x.enroll(auth, { code: again.body.code })
    assert.equal(dup.status, 409)
  } finally { await x.stop() }
})

test('enrollment refusals: wrong origin / rpId / challenge reuse, five bad tries burn the code, the CSRF rules apply', async () => {
  const x = await setup({ limits: { failsBeforeLock: 1000 } })
  try {
    const bad = createAuthenticator()
    const { code } = (await x.mint()).body
    const o = await x.rq('POST', '/chat/enroll/options', { body: { code } })
    const reg = over => bad.create({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST, ...over }).response
    const send = response => x.rq('POST', '/chat/enroll/verify', { body: { code, challenge_id: o.body.challenge_id, response } })
    assert.equal((await send(reg({ origin: 'https://evil.example' }))).status, 400)
    // the challenge is gone after one try, whatever the outcome
    assert.equal((await send(reg())).status, 400)
    assert.equal((await x.h.call('my-phone', 'GET', '/v1/remote/status')).body.credentials.length, 0)

    for (let i = 0; i < 5; i++) {
      const o2 = await x.rq('POST', '/chat/enroll/options', { body: { code } })
      if (o2.status !== 200) break
      await x.rq('POST', '/chat/enroll/verify', { body: { code, challenge_id: o2.body.challenge_id, response: bad.create({ challenge: o2.body.options.challenge, origin: 'https://evil.example', rpId: HOST }).response } })
    }
    assert.equal((await x.rq('POST', '/chat/enroll/options', { body: { code } })).status, 403, 'the code is burnt')

    const { code: c2 } = (await x.mint()).body
    assert.equal((await x.rq('POST', '/chat/enroll/options', { body: { code: c2 }, origin: 'https://evil.example' })).status, 403, 'forged Origin')
    assert.equal((await x.rq('POST', '/chat/enroll/options', { body: { code: c2 }, origin: null })).status, 403, 'no Origin')
    assert.equal((await x.rq('POST', '/chat/enroll/options', { body: JSON.stringify({ code: c2 }), ct: 'text/plain' })).status, 415)
    assert.equal((await x.rq('POST', '/chat/enroll/options', { body: { code: c2 }, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
    assert.equal((await x.rq('POST', '/chat/enroll/options', { body: { code: c2 }, host: 'other.test' })).status, 404, 'other hostnames learn nothing')
    assert.equal((await x.rq('POST', '/chat/enroll/options', { body: 'x'.repeat(40_000) })).status, 413, 'small bodies before login')
  } finally { await x.stop() }
})

test('login: cookie attributes; the replay of an assertion, a counter that does not advance, a tampered signature, an unknown passkey are all refused', async () => {
  const x = await setup({ limits: { failsBeforeLock: 1000 } })
  try {
    const auth = createAuthenticator()
    assert.equal((await x.enroll(auth)).status, 200)

    const ok = await x.login(auth)
    assert.equal(ok.res.status, 200, ok.res.text)
    const setCookie = ok.res.headers['set-cookie'][0]
    assert.match(setCookie, /^__Host-mesh_remote=[\w-]{40,}; Path=\/; Max-Age=34560000; HttpOnly; Secure; SameSite=Strict$/)
    assert.equal(setCookie.includes('Domain'), false)
    for (const [k, re] of [['strict-transport-security', /max-age=\d+/], ['cache-control', /no-store/], ['x-content-type-options', /nosniff/], ['referrer-policy', /no-referrer/]]) assert.match(ok.res.headers[k], re, k)

    // replaying the very same assertion against a fresh challenge: different challenge, refused
    const o = await x.rq('POST', '/chat/login/options', { body: {} })
    const replay = await x.rq('POST', '/chat/login/verify', { body: { challenge_id: o.body.challenge_id, response: { id: ok.assertion.id, ...ok.assertion.response } } })
    assert.equal(replay.status, 401)
    assert.equal(replay.body.error, 'login_failed')
    // the same challenge id twice: single use
    const o2 = await x.rq('POST', '/chat/login/options', { body: {} })
    const a2 = auth.get({ challenge: o2.body.options.challenge, origin: ORIGIN, rpId: HOST })
    assert.equal((await x.rq('POST', '/chat/login/verify', { body: { challenge_id: o2.body.challenge_id, response: { id: a2.id, ...a2.response } } })).status, 200)
    const again = await x.rq('POST', '/chat/login/verify', { body: { challenge_id: o2.body.challenge_id, response: { id: a2.id, ...a2.response } } })
    assert.equal(again.status, 400)
    // counter going backwards (a cloned authenticator)
    const o3 = await x.rq('POST', '/chat/login/options', { body: {} })
    const a3 = auth.get({ challenge: o3.body.options.challenge, origin: ORIGIN, rpId: HOST, count: 1 })
    assert.equal((await x.rq('POST', '/chat/login/verify', { body: { challenge_id: o3.body.challenge_id, response: { id: a3.id, ...a3.response } } })).status, 401)
    // tampered signature, unknown passkey, wrong origin, no user verification
    for (const [what, over, who] of [['tampered', { tamper: true }, auth], ['origin', { origin: 'https://evil.example' }, auth], ['uv', { flags: 0x01 }, auth], ['unknown', {}, createAuthenticator()]]) {
      const oo = await x.rq('POST', '/chat/login/options', { body: {} })
      const a = who.get({ challenge: oo.body.options.challenge, origin: ORIGIN, rpId: HOST, ...over })
      const r = await x.rq('POST', '/chat/login/verify', { body: { challenge_id: oo.body.challenge_id, response: { id: a.id, ...a.response } } })
      assert.equal(r.status, 401, what)
      assert.deepEqual([r.body.error, r.body.message], ['login_failed', 'sign-in failed'], `${what}: the same answer for everything`)
      assert.equal(r.headers['set-cookie'], undefined)
    }
    // the options reveal nothing about registered passkeys
    assert.deepEqual(o.body.options.allowCredentials, [])
    assert.equal(o.body.options.userVerification, 'required')
    assert.equal(o.body.options.rpId, HOST)
  } finally { await x.stop() }
})

test('rate limit: repeated failures lock the address out with backoff (per CF-Connecting-IP), a success resets, other addresses are unaffected', async () => {
  const x = await setup({ limits: { failsBeforeLock: 3, lockBaseMs: 60_000 } })
  try {
    const auth = createAuthenticator()
    await x.enroll(auth)
    const fail = async ip => {
      const o = await x.rq('POST', '/chat/login/options', { body: {}, ip })
      if (o.status !== 200) return o
      return x.rq('POST', '/chat/login/verify', { body: { challenge_id: o.body.challenge_id, response: { id: 'nope', clientDataJSON: '', authenticatorData: '', signature: '' } }, ip })
    }
    for (let i = 0; i < 3; i++) assert.equal((await fail('203.0.113.7')).status, 401)
    const locked = await fail('203.0.113.7')
    assert.equal(locked.status, 429)
    assert.ok(Number(locked.headers['retry-after']) > 0)
    // even the right passkey cannot get in from a locked address
    assert.equal((await x.rq('POST', '/chat/login/options', { body: {}, ip: '203.0.113.7' })).status, 429)
    // another address is fine and a success resets its own counter
    for (let i = 0; i < 2; i++) await fail('198.51.100.1')
    assert.equal((await x.login(auth, { ip: '198.51.100.1' })).res.status, 200)
    for (let i = 0; i < 2; i++) assert.equal((await fail('198.51.100.1')).status, 401, 'counter was reset by the success')
    // a forged header cannot be used to dodge the lock when it is not an address
    assert.equal((await fail('not an ip')).status, 401)
  } finally { await x.stop() }
  const y = await setup({ limits: { perIpPerMin: 5, globalPerMin: 1000 } })
  try {
    const codes = []
    for (let i = 0; i < 8; i++) codes.push((await y.rq('POST', '/chat/login/options', { body: {}, ip: '192.0.2.9' })).status)
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429, 429])
  } finally { await y.stop() }
  const z = await setup({ limits: { perIpPerMin: 1000, globalPerMin: 4 } })
  try {
    const codes = []
    for (let i = 0; i < 6; i++) codes.push((await z.rq('POST', '/chat/login/options', { body: {}, ip: `192.0.2.${i + 1}` })).status)
    assert.deepEqual(codes, [200, 200, 200, 200, 429, 429], 'global ceiling over all addresses')
  } finally { await z.stop() }
})

const AUTHED_ROUTES = [
  ['GET', '/chat/app.js'], ['GET', '/chat/sw.js'], ['GET', '/v1/peers'], ['GET', '/v1/chat/threads?session=mobile'], ['GET', '/v1/chat/thread?session=mobile&peer=pc%2Fdev'],
  ['GET', '/v1/chat/activity?session=mobile&peer=pc%2Fdev'], ['GET', '/v1/chat/sessions?session=mobile'], ['GET', '/v1/chat/stream?session=mobile&peer=pc%2Fdev'],
  ['GET', '/v1/chat/agents?session=mobile&peer=pc%2Fdev'], ['GET', '/v1/chat/push/key?session=mobile'], ['GET', '/v1/chat/push/prefs?session=mobile'], ['GET', '/v1/blob?session=mobile&msg_id=x&n=0'],
  ['POST', '/v1/register', { session: 'mobile', chat: true }], ['POST', '/v1/send', { to: 'pc/dev', text: 'x' }], ['POST', '/v1/upload?session=mobile&name=a', 'x'],
  ['POST', '/v1/chat/push/subscribe', {}], ['POST', '/v1/chat/push/unsubscribe', {}], ['POST', '/v1/chat/push/test', {}], ['POST', '/v1/chat/push/prefs', {}], ['POST', '/chat/logout', {}],
  ['GET', '/v1/activity'], ['POST', '/v1/activity', {}], ['POST', '/v1/reply', {}], ['POST', '/v1/read', {}], ['POST', '/v1/merge', {}], ['GET', '/v1/pages'], ['GET', '/anything'],
]

test('no cookie (or a bad one): 401 on every route, the page redirects to the login, only the login assets are public', async () => {
  const x = await setup()
  try {
    for (const [m, p, body] of AUTHED_ROUTES) {
      for (const cookie of [undefined, '__Host-mesh_remote=' + 'a'.repeat(43), '__Host-mesh_remote=', 'other=1']) {
        const ct = p.startsWith('/v1/upload') ? 'application/octet-stream' : 'application/json'
        const r = await x.rq(m, p, { body, cookie, ct })
        assert.equal(r.status, 401, `${m} ${p} (${cookie ?? 'no cookie'})`)
        assert.equal(r.body.error, 'login_required')
      }
    }
    const page = await x.rq('GET', '/chat')
    assert.equal(page.status, 302)
    assert.equal(page.headers.location, '/chat/login')
    assert.equal((await x.rq('GET', '/chat/')).status, 302)

    // public: login + enrollment pages and their scripts, styles, manifest, icons
    for (const p of ['/chat/login', '/chat/login.js', '/chat/enroll', '/chat/enroll.js', '/chat/app.css', '/chat/manifest.webmanifest', '/chat/icon.svg', '/chat/icon-192.png', '/chat/icon-512.png']) {
      assert.equal((await x.rq('GET', p)).status, 200, p)
    }
    const login = await x.rq('GET', '/chat/login')
    const csp = login.headers['content-security-policy']
    assert.match(csp, /script-src 'self'/)
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/)
    assert.match(csp, /frame-ancestors 'none'/)
    assert.match(login.headers['strict-transport-security'], /max-age=31536000/)
    assert.equal(login.headers['x-frame-options'], 'DENY')
    assert.equal(login.headers['x-content-type-options'], 'nosniff')
    assert.equal(login.headers['referrer-policy'], 'no-referrer')
    assert.doesNotMatch(login.text, /<script>|<style>|onclick=/i)
    // wrong host or no host match: nothing
    assert.equal((await x.rq('GET', '/chat/login', { host: 'evil.test' })).status, 404)
    assert.equal((await x.rq('GET', '/chat/login', { host: `${HOST}.evil.test` })).status, 404)
  } finally { await x.stop() }
})

test('with a session: the phone UI is served without inline script or style, the allowed routes work, the hub\'s own surface is 404, register is chat-only', async () => {
  const x = await setup()
  try {
    const auth = createAuthenticator()
    await x.enroll(auth)
    const { cookie } = await x.login(auth)
    assert.ok(cookie)

    const page = await x.rq('GET', '/chat', { cookie })
    assert.equal(page.status, 200)
    assert.doesNotMatch(page.text, /<script>|<style>/)
    assert.match(page.text, /<script src="\/chat\/app\.js\?v=[0-9a-f]{12}">/)
    assert.match(page.text, /<link rel="stylesheet" href="\/chat\/app\.css\?v=[0-9a-f]{12}">/)   // versioned: a deploy never meets a cached stylesheet
    const cssHref = page.text.match(/href="(\/chat\/app\.css\?v=[0-9a-f]+)"/)[1]
    const css = await x.rq('GET', cssHref)
    assert.equal(css.status, 200)
    assert.equal(css.headers['cache-control'], 'public, max-age=31536000, immutable')
    assert.equal((await x.rq('GET', '/chat/app.css')).headers['cache-control'], 'no-cache')
    assert.equal((await x.rq('GET', '/chat/app.css?v=wrong')).headers['cache-control'], 'no-cache')
    assert.equal((await x.rq('GET', cssHref + '&v=wrong')).headers['cache-control'], 'no-cache')
    assert.doesNotMatch(page.headers['content-security-policy'], /unsafe-/)
    assert.match(page.headers['content-security-policy'], /worker-src 'self'/)
    const jsHref = page.text.match(/src="(\/chat\/app\.js\?v=[0-9a-f]+)"/)[1]
    const js = await x.rq('GET', jsHref, { cookie })
    assert.match(js.headers['content-type'], /^text\/javascript/)
    assert.match(js.text, /^var REMOTE = true;/)
    assert.equal(js.headers['cache-control'], 'private, max-age=31536000, immutable')
    assert.equal((await x.rq('GET', '/chat/app.js', { cookie })).headers['cache-control'], 'no-store')
    assert.equal((await x.rq('GET', '/chat/app.js?v=wrong', { cookie })).headers['cache-control'], 'no-store')
    assert.equal((await x.rq('GET', jsHref + '&v=wrong', { cookie })).headers['cache-control'], 'no-store')
    const sw = await x.rq('GET', '/chat/sw.js', { cookie })
    assert.equal(sw.headers['service-worker-allowed'], '/chat')

    // not there, even with a valid session
    for (const [m, p, body] of [['POST', '/v1/activity', { session: 'mobile', events: [] }], ['POST', '/v1/reply', {}], ['POST', '/v1/read', {}], ['POST', '/v1/merge', {}], ['POST', '/v1/unregister', {}],
      ['GET', '/v1/pages'], ['POST', '/v1/pages', {}], ['GET', '/v1/inbox?session=mobile'], ['GET', '/v1/pointers?session=mobile'], ['GET', '/v1/status?session=mobile'],
      ['GET', '/v1/remote/status'], ['POST', '/v1/remote/enroll-code', {}], ['POST', '/v1/remote/revoke', { all: true }], ['POST', '/v1/remote/credentials/delete', {}], ['GET', '/nope']]) {
      const r = await x.rq(m, p, { body, cookie })
      assert.equal(r.status, 404, `${m} ${p}`)
    }
    // register: only the phone chat session
    const reg = body => x.rq('POST', '/v1/register', { body, cookie })
    assert.equal((await reg({ session: 'dev', session_id: 'x' })).status, 403)
    assert.equal((await reg({ session: 'dev', session_id: 'x', chat: true })).status, 403)
    assert.equal((await reg({ session: 'mobile', session_id: 'x' })).status, 403)
    const good = await reg({ session: 'mobile', session_id: 'web-1', chat: true, poll_wait_s: 0 })
    assert.equal(good.status, 200, good.text)
    // ... and it is registered under the phone identity, whatever the request says
    const peers = await x.rq('GET', '/v1/peers', { cookie })
    assert.equal(peers.body.you.node, OWNER_PHONE)
    const forged = await x.rq('POST', '/v1/register', { body: { session: 'mobile-2', session_id: 'web-2', chat: true, node: 'pc', from_node: 'pc' }, cookie })
    assert.equal(forged.status, 200)
    assert.ok((await x.rq('GET', '/v1/peers', { cookie })).body.peers.some(p => p.address === `${OWNER_PHONE}/mobile-2`))

    // CSRF on an authenticated POST: the Origin must be exactly the public one
    for (const [what, opts] of [['foreign origin', { origin: 'https://evil.example' }], ['no origin', { origin: null }], ['http origin', { origin: `http://${HOST}` }], ['subdomain', { origin: `https://x.${HOST}` }], ['cross-site', { headers: { 'sec-fetch-site': 'cross-site' } }], ['form post', { ct: 'application/x-www-form-urlencoded', body: 'a=b' }], ['text/plain', { ct: 'text/plain', body: '{}' }]]) {
      const r = await x.rq('POST', '/v1/send', { body: { to: 'pc/dev', text: 'x', from_session: 'mobile' }, cookie, ...opts })
      assert.ok([403, 415].includes(r.status), what)
    }
  } finally { await x.stop() }
})

test('phone flow over the tunnel: messages carry the phone identity and its trust, the feed and the stream work, sign-out and revoke close it', async () => {
  const x = await setup()
  try {
    const auth = createAuthenticator()
    await x.enroll(auth)
    const { cookie } = await x.login(auth)
    const dev = (await x.h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })).body
    const devHeaders = { 'x-mesh-token': dev.token, 'x-mesh-session-id': dev.session_id }
    const reg = await x.rq('POST', '/v1/register', { body: { session: 'mobile', session_id: 'web-1', chat: true, poll_wait_s: 0 }, cookie })
    const tok = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': 'web-1' }

    const sent = await x.rq('POST', '/v1/send', { body: { to: 'pc/dev', text: 'hello from the phone', from_session: 'mobile' }, cookie, headers: tok })
    assert.equal(sent.status, 200, sent.text)
    const msg = (await x.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: sent.body.msg_id }, devHeaders)).body.message
    assert.deepEqual([msg.from_node, msg.from_session, msg.trust, msg.text], [OWNER_PHONE, 'mobile', 'auto', 'hello from the phone'])

    await x.h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [{ id: 'e1', t: Date.now(), k: 'assistant', text: 'working on it' }], status: 'busy' }, devHeaders)
    const act = await x.rq('GET', '/v1/chat/activity?session=mobile&peer=pc%2Fdev', { cookie, headers: tok })
    assert.deepEqual(act.body.events.map(e => e.text), ['working on it'])
    const thread = await x.rq('GET', '/v1/chat/thread?session=mobile&peer=pc%2Fdev', { cookie, headers: tok })
    assert.equal(thread.body.entries.length, 1)

    // the cookie alone is not enough for a session endpoint (the session token is still needed)
    assert.equal((await x.rq('GET', '/v1/chat/activity?session=mobile&peer=pc%2Fdev', { cookie })).status, 401)
    // and the session token alone is not enough on this listener
    assert.equal((await x.rq('GET', '/v1/chat/activity?session=mobile&peer=pc%2Fdev', { headers: tok })).status, 401)

    // live stream, ended by a revocation
    const frames = await new Promise((resolve, reject) => {
      let buf = ''
      const r = http.request({ host: '127.0.0.1', port: new URL(x.base).port, path: '/v1/chat/stream?session=mobile&peer=pc%2Fdev', headers: { host: HOST, cookie, ...tok } }, rs => {
        assert.equal(rs.statusCode, 200)
        rs.on('data', c => { buf += c })
        rs.on('end', () => resolve(buf))
        setTimeout(async () => {
          await x.h.call('my-phone', 'POST', '/v1/remote/revoke', { all: true })      // from the tailnet side
        }, 150)
      })
      r.on('error', reject)
      r.end()
      setTimeout(() => reject(new Error('stream was not closed by the revocation')), 4000)
    })
    assert.match(frames, /event: activity/)
    assert.equal((await x.rq('GET', '/v1/peers', { cookie })).status, 401, 'the revoked session is gone')
  } finally { await x.stop() }
})

test('session lifetime: no absolute cap, 400 days cookie renewed on use, logout, revoke one / all, deleting a passkey ends its sessions', async () => {
  const x = await setup({ clock: true })
  try {
    const t0 = x.getNow()
    const auth = createAuthenticator()
    await x.enroll(auth)
    let { cookie } = await x.login(auth)
    const alive = async c => (await x.rq('GET', '/v1/peers', { cookie: c })).status === 200

    // used now and then (here every 300 days): never expires, however long ago it was created (no 30 / 90 day cap)
    for (const d of [30, 100, 300, 600, 900, 1200]) { x.setNow(t0 + d * DAY); assert.equal(await alive(cookie), true, `day ${d}`) }
    // renewed on use: the same cookie value is sent again (Max-Age restarts), at most once a day
    const renew = async () => (await x.rq('GET', '/v1/peers', { cookie })).headers['set-cookie']
    x.setNow(x.getNow() + 2 * DAY)
    const renewed = await renew()
    assert.match(renewed[0], new RegExp(`^__Host-mesh_remote=${cookie.split('=')[1]}; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Strict$`))
    assert.equal(await renew(), undefined, 'not again within a day')
    x.setNow(x.getNow() + DAY + 1000)
    assert.ok(await renew(), 'again after a day')
    // not used for longer than the cookie can live (400 days): gone
    x.setNow(x.getNow() + 401 * DAY)
    assert.equal(await alive(cookie), false)

    // logout
    cookie = (await x.login(auth)).cookie
    const out = await x.rq('POST', '/chat/logout', { body: {}, cookie })
    assert.equal(out.status, 200)
    assert.match(out.headers['set-cookie'][0], /Max-Age=0/)
    assert.equal(await alive(cookie), false)

    // revoke one session by id, then all
    const c1 = (await x.login(auth)).cookie, c2 = (await x.login(auth)).cookie
    const list = (await x.h.call('my-phone', 'GET', '/v1/remote/status')).body.sessions
    assert.equal(list.length, 2)
    assert.equal(JSON.stringify(list).includes(c1.split('=')[1]), false, 'the cookie value is never listed')
    assert.equal((await x.h.call('my-phone', 'POST', '/v1/remote/revoke', { session: list[0].id })).body.revoked, 1)
    assert.equal([await alive(c1), await alive(c2)].filter(Boolean).length, 1)
    assert.equal((await x.h.call('mac', 'POST', '/v1/remote/revoke', { all: true })).body.revoked, 1)
    assert.equal(await alive(c2), false)

    // deleting the passkey ends the sessions made with it and blocks the next login
    const c3 = (await x.login(auth)).cookie
    assert.equal((await x.h.call('my-phone', 'POST', '/v1/remote/credentials/delete', { id: auth.id })).body.removed, 1)
    assert.equal(await alive(c3), false)
    assert.equal((await x.login(auth)).res.status, 401)
  } finally { await x.stop() }
})

test('state on disk: remote.json is 0600, holds no cookie values, and sessions and passkeys survive a restart', async () => {
  const dataDir = tmpDir('mesh-remote-')
  let x = await setup({ dataDir })
  const auth = createAuthenticator()
  await x.enroll(auth)
  const { cookie } = await x.login(auth)
  await x.stop()
  const file = path.join(dataDir, 'remote.json')
  const text = fs.readFileSync(file, 'utf8')
  assert.equal(text.includes(cookie.split('=')[1]), false)
  assert.ok(JSON.parse(text).sessions[0].h.length === 64)
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)

  x = await setup({ dataDir })
  try {
    assert.equal((await x.rq('GET', '/v1/peers', { cookie })).status, 200)
    assert.equal((await x.login(auth)).res.status, 200, 'the passkey is still registered, its counter was kept')
  } finally { await x.stop() }
})

test('the remote listener is loopback only; without remote_host nothing is served', async () => {
  const x = await setup()
  try {
    await assert.rejects(() => x.h.hub.listenRemote('0.0.0.0', 0), /loopback/i)
    await assert.rejects(() => x.h.hub.listenRemote('100.64.0.1', 0), /loopback/i)
  } finally { await x.stop() }
  const h = await startHub({ nodes: NODES })
  try {
    const addr = await h.hub.listenRemote('127.0.0.1', 0)
    const r = await fetch(`http://127.0.0.1:${addr.port}/chat/login`)
    assert.equal(r.status, 404)
    assert.equal((await h.call('my-phone', 'POST', '/v1/remote/enroll-code', {})).status, 404, 'remote_host is not set')
  } finally { await h.stop() }
})

test('tailnet side: the management page needs an owner node; the tailnet listener never looks at the cookie or the remote host', async () => {
  const x = await setup()
  try {
    const page = await fetch(`${x.h.url}/chat/enroll`, { headers: { 'x-test-node': 'my-phone' } })
    assert.equal(page.status, 200)
    assert.match(await page.text(), /Create enrollment link/)
    assert.equal((await fetch(`${x.h.url}/chat/enroll`, { headers: { 'x-test-node': 'pc' } })).status, 403)
    const auth = createAuthenticator()
    await x.enroll(auth)
    const { cookie } = await x.login(auth)
    // a valid passkey cookie sent to the tailnet listener from a node that is not the phone does nothing
    const r = await fetch(`${x.h.url}/v1/peers`, { headers: { 'x-test-node': 'stranger', cookie } })
    assert.equal(r.status, 403)
    const same = await fetch(`${x.h.url}/v1/remote/status`, { headers: { 'x-test-node': 'pc', cookie } })
    assert.equal(same.status, 403)
  } finally { await x.stop() }
})

// ---- hub/auth.js: the interface other features code against ----

import { requirePhone, registerPublicRoute, clearPublicRoutes, HttpError } from '../hub/auth.js'

test('auth.js: requirePhone and registerPublicRoute - no cookie 401, cookie ok, fresh needs an assertion within 5 minutes, step-up renews it', async () => {
  clearPublicRoutes()
  const x = await setup({ clock: true, limits: { failsBeforeLock: 1000 } })
  try {
    const seen = []
    registerPublicRoute('GET', '/v1/control/ping', async ({ phone, url }) => { seen.push([phone, url.searchParams.get('q')]); return { status: 200, body: { pong: true } } })
    registerPublicRoute('POST', '/v1/control/danger', async ({ phone, readJson }) => ({ status: 200, body: { did: (await readJson()).what, as: phone.node } }), { fresh: true })
    registerPublicRoute('POST', '/v1/send', async () => ({ status: 200, body: { hijacked: true } }))      // built-ins win
    assert.throws(() => registerPublicRoute('GET', '/v1/x?y=1', () => null), /bad path/)
    assert.throws(() => registerPublicRoute('GET', '/etc/passwd', () => null), /bad path/)
    assert.throws(() => registerPublicRoute('TRACE', '/v1/x', () => null), /bad method/)
    assert.throws(() => registerPublicRoute('GET', '/v1/x', 'nope'), /handler/)

    const auth = createAuthenticator()
    await x.enroll(auth)
    // no passkey session: 401 before any handler runs
    assert.equal((await x.rq('GET', '/v1/control/ping')).status, 401)
    assert.equal((await x.rq('POST', '/v1/control/danger', { body: { what: 'x' } })).status, 401)
    assert.equal((await x.rq('POST', '/chat/stepup/options', { body: {} })).status, 401)
    assert.deepEqual(seen, [])

    let { cookie } = await x.login(auth)
    const t0 = x.getNow()
    const ping = await x.rq('GET', '/v1/control/ping?q=1', { cookie })
    assert.deepEqual([ping.status, ping.body], [200, { pong: true }])
    assert.deepEqual(seen, [[{ node: OWNER_PHONE, session: 'mobile' }, '1']])
    assert.equal((await x.rq('POST', '/v1/send', { body: { to: 'pc/nope', text: 'x' }, cookie })).body.hijacked, undefined)

    // CSRF rules apply to registered routes too
    assert.equal((await x.rq('POST', '/v1/control/danger', { body: { what: 'x' }, cookie, origin: 'https://evil.example' })).status, 403)
    assert.equal((await x.rq('POST', '/v1/control/danger', { body: { what: 'x' }, cookie, origin: null })).status, 403)

    // just signed in: fresh
    const ok = await x.rq('POST', '/v1/control/danger', { body: { what: 'stop' }, cookie })
    assert.deepEqual([ok.status, ok.body], [200, { did: 'stop', as: OWNER_PHONE }])
    // 6 minutes later the session is still valid but not fresh
    x.setNow(t0 + 6 * 60_000)
    assert.equal((await x.rq('GET', '/v1/control/ping', { cookie })).status, 200)
    const stale = await x.rq('POST', '/v1/control/danger', { body: { what: 'stop' }, cookie })
    assert.deepEqual([stale.status, stale.body.error], [403, 'fresh_assertion_required'])

    // step-up with the wrong passkey, a tampered one, a replay: refused and still stale
    const other = createAuthenticator()
    const step = async (who, over = {}) => {
      const o = await x.rq('POST', '/chat/stepup/options', { body: {}, cookie })
      assert.equal(o.status, 200, o.text)
      const a = who.get({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST, ...over })
      return { res: await x.rq('POST', '/chat/stepup/verify', { body: { challenge_id: o.body.challenge_id, response: { id: a.id, ...a.response } }, cookie }), a, o }
    }
    assert.equal((await step(other)).res.status, 401)
    assert.equal((await step(auth, { tamper: true })).res.status, 401)
    assert.equal((await step(auth, { count: 1 })).res.status, 401, 'counter did not advance')
    assert.equal((await x.rq('POST', '/v1/control/danger', { body: { what: 'stop' }, cookie })).status, 403)

    const good = await step(auth)
    assert.deepEqual([good.res.status, good.res.body.fresh_for_ms], [200, 300_000])
    assert.equal((await x.rq('POST', '/v1/control/danger', { body: { what: 'stop' }, cookie })).status, 200)
    // replaying that assertion on a new challenge fails
    const o2 = await x.rq('POST', '/chat/stepup/options', { body: {}, cookie })
    assert.equal((await x.rq('POST', '/chat/stepup/verify', { body: { challenge_id: o2.body.challenge_id, response: { id: good.a.id, ...good.a.response } }, cookie })).status, 401)
    // a challenge made for one session cannot be used by another
    const c2 = (await x.login(auth)).cookie
    const o3 = await x.rq('POST', '/chat/stepup/options', { body: {}, cookie })
    const a3 = auth.get({ challenge: o3.body.options.challenge, origin: ORIGIN, rpId: HOST })
    assert.equal((await x.rq('POST', '/chat/stepup/verify', { body: { challenge_id: o3.body.challenge_id, response: { id: a3.id, ...a3.response } }, cookie: c2 })).status, 401)
    // freshness lapses again after 5 minutes
    x.setNow(x.getNow() + 5 * 60_000 + 1000)
    assert.equal((await x.rq('POST', '/v1/control/danger', { body: { what: 'stop' }, cookie })).status, 403)
  } finally { clearPublicRoutes(); await x.stop() }
})

test('auth.js: POST /chat/reauth does both steps and stamps the session; a passkey itself never expires', async () => {
  clearPublicRoutes()
  const x = await setup({ clock: true, limits: { failsBeforeLock: 1000 } })
  try {
    registerPublicRoute('POST', '/v1/control/danger', async () => ({ status: 200, body: { ok: true } }), { fresh: true })
    const auth = createAuthenticator()
    await x.enroll(auth)
    const { cookie } = await x.login(auth)
    const danger = () => x.rq('POST', '/v1/control/danger', { body: {}, cookie })
    assert.equal((await danger()).status, 200)
    x.setNow(x.getNow() + 10 * 60_000)
    assert.equal((await danger()).body.error, 'fresh_assertion_required')
    assert.equal((await x.rq('POST', '/chat/reauth', { body: {} })).status, 401, 'needs the cookie')
    const o = await x.rq('POST', '/chat/reauth', { body: {}, cookie })
    assert.equal(o.status, 200)
    assert.equal(o.body.options.userVerification, 'required')
    const a = auth.get({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
    const v = await x.rq('POST', '/chat/reauth', { body: { challenge_id: o.body.challenge_id, response: { id: a.id, ...a.response } }, cookie })
    assert.equal(v.status, 200, v.text)
    assert.equal((await danger()).status, 200)
    // the passkey outlives everything: years later it still signs in (its counter was kept)
    x.setNow(x.getNow() + 1500 * DAY)
    assert.equal((await x.login(auth)).res.status, 200)
  } finally { clearPublicRoutes(); await x.stop() }
})

test('auth.js: requirePhone on a bare request', () => {
  assert.throws(() => requirePhone({}), e => e instanceof HttpError && e.status === 401 && e.code === 'login_required')
  assert.throws(() => requirePhone({ phoneSession: { node: 'my-phone', fresh: false } }, { fresh: true }), e => e instanceof HttpError && e.status === 403 && e.code === 'fresh_assertion_required')
  assert.deepEqual(requirePhone({ phoneSession: { node: 'my-phone', fresh: false } }), { node: 'my-phone', session: 'mobile' })
  assert.deepEqual(requirePhone({ phoneSession: { node: 'my-phone', fresh: true } }, { fresh: true }), { node: 'my-phone', session: 'mobile' })
})

test('tailnet listener: the phone UI is gone, only the passkey management page and the session APIs are served there', async () => {
  const x = await setup()
  try {
    const call = (node, method, p, body) => x.h.call(node, method, p, body)
    const raw = (node, p) => fetch(x.h.url + p, { headers: { 'x-test-node': node } })
    // management page and its API: owner nodes only
    assert.equal((await raw('my-phone', '/chat/enroll')).status, 200)
    assert.equal((await raw('pc', '/chat/enroll')).status, 403)
    assert.equal((await call('my-phone', 'GET', '/v1/remote/status')).status, 200)
    assert.equal((await call('my-phone', 'POST', '/v1/remote/enroll-code', {})).status, 200)
    assert.equal((await call('my-phone', 'POST', '/v1/remote/revoke', { all: true })).status, 200)
    // everything of the phone UI is 404 on this listener, for the phone node and everybody else
    for (const node of ['my-phone', 'pc']) {
      for (const p of ['/chat', '/chat/', '/chat/app.js', '/chat/app.css', '/chat/sw.js', '/chat/manifest.webmanifest', '/chat/icon.svg', '/chat/icon-192.png',
        '/v1/chat/threads?session=mobile', '/v1/chat/thread?session=mobile&peer=pc%2Fdev', '/v1/chat/activity?session=mobile&peer=pc%2Fdev', '/v1/chat/sessions?session=mobile',
        '/v1/chat/stream?session=mobile&peer=pc%2Fdev', '/v1/chat/agents?session=mobile&peer=pc%2Fdev', '/v1/chat/push/key?session=mobile', '/v1/chat/push/prefs?session=mobile', '/v1/agentd/machines']) {
        assert.equal((await raw(node, p)).status, 404, `${node} GET ${p}`)
      }
      for (const p of ['/v1/chat/push/subscribe', '/v1/chat/push/unsubscribe', '/v1/chat/push/test', '/v1/chat/push/prefs', '/v1/agentd/start', '/v1/agentd/send', '/v1/agentd/stop', '/chat/reauth', '/chat/stepup/options']) {
        assert.equal((await call(node, 'POST', p, {})).status, 404, `${node} POST ${p}`)
      }
    }
    // the phone's chat session cannot be registered here; ordinary sessions can
    assert.equal((await call('my-phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-1', chat: true })).status, 403)
    assert.equal((await call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })).status, 200)
    // and the approvals prototype is gone
    assert.equal((await call('pc', 'POST', '/v1/approvals', {})).status, 404)
  } finally { await x.stop() }
})

test('rate limit: one address cannot use up the global budget and lock the owner out of login and re-authentication', async () => {
  const x = await setup()          // default limits: 30 per address and minute, 120 overall
  try {
    const auth = createAuthenticator()
    await x.enroll(auth)
    const { cookie } = await x.login(auth, { ip: '198.51.100.1' })
    const codes = []
    for (let i = 0; i < 125; i++) codes.push((await x.rq('POST', '/chat/login/options', { body: {}, ip: '203.0.113.66' })).status)
    assert.equal(codes.filter(c => c === 200).length, 30, 'the flooding address gets its own 30 and no more')
    assert.equal(codes.at(-1), 429)
    // the owner, from another address, is not affected: login and re-authentication both work
    assert.equal((await x.login(auth, { ip: '198.51.100.1' })).res.status, 200)
    const re = await x.rq('POST', '/chat/reauth', { body: {}, cookie, ip: '198.51.100.1' })
    assert.equal(re.status, 200, re.text)
    const so = await x.rq('POST', '/chat/stepup/options', { body: {}, cookie, ip: '198.51.100.1' })
    assert.equal(so.status, 200)
  } finally { await x.stop() }
  // the global ceiling still holds for many addresses, but a signed-in re-authentication is not part of it
  const y = await setup({ limits: { perIpPerMin: 1000, globalPerMin: 5 } })
  try {
    const auth = createAuthenticator()
    await y.enroll(auth)
    const { cookie } = await y.login(auth, { ip: '198.51.100.1' })
    for (let i = 0; i < 6; i++) await y.rq('POST', '/chat/login/options', { body: {}, ip: `192.0.2.${i + 1}` })
    assert.equal((await y.rq('POST', '/chat/login/options', { body: {}, ip: '192.0.2.99' })).status, 429, 'the budget is used up')
    assert.equal((await y.rq('POST', '/chat/reauth', { body: {}, cookie, ip: '198.51.100.1' })).status, 200, 'but the owner can still step up')
  } finally { await y.stop() }
})

test('step-up has its own challenge kind: a login challenge does not complete a step-up and the other way round', async () => {
  const x = await setup()
  try {
    const auth = createAuthenticator()
    await x.enroll(auth)
    const { cookie } = await x.login(auth)
    const sign = o => { const a = auth.get({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST }); return { id: a.id, ...a.response } }
    // a login challenge used for the step-up
    const lo = await x.rq('POST', '/chat/login/options', { body: {} })
    const r1 = await x.rq('POST', '/chat/stepup/verify', { body: { challenge_id: lo.body.challenge_id, response: sign(lo) }, cookie })
    assert.deepEqual([r1.status, r1.body.error], [400, 'bad_challenge'])
    // a step-up challenge used to sign in
    const so = await x.rq('POST', '/chat/stepup/options', { body: {}, cookie })
    const r2 = await x.rq('POST', '/chat/login/verify', { body: { challenge_id: so.body.challenge_id, response: sign(so) } })
    assert.deepEqual([r2.status, r2.body.error], [400, 'bad_challenge'])
    assert.equal(x.cookieOf(r2), null, 'no session was issued')
    // and the proper pairs still work
    const so2 = await x.rq('POST', '/chat/stepup/options', { body: {}, cookie })
    assert.equal((await x.rq('POST', '/chat/stepup/verify', { body: { challenge_id: so2.body.challenge_id, response: sign(so2) }, cookie })).status, 200)
    assert.equal((await x.login(auth)).res.status, 200)
  } finally { await x.stop() }
})
