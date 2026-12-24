// Passkey-signed config approval on the hub (hub/configapproval.js, hub/remote.js verifyChallenge, wiring in hub/meshd.js):
// real hub, software passkey enrolled over the remote listener, the agent talks to the tailnet listener. The hub is a relay: the
// phone signs sha256 over (patch, canonical meta); only a valid assertion over exactly that digest turns a proposal approved.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'
import { canonicalMeta, challengeFor, validateProposal, ttlSeconds, jwkFingerprint, ConfigError } from '../hub/configapproval.js'
import { REMOTE_PAGE_HEADERS, LOGIN_JS } from '../hub/chat.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }

// the golden vector shared with the broker and the phone page (docs: DESIGN, CANONICAL ENCODING)
const GOLDEN = {
  patch: '--- a/CLAUDE.md\n+++ b/CLAUDE.md\n@@ -1,2 +1,3 @@\n line one\n line two\n+<!-- tést 中文 😀 "q" \\\\ -->\n',
  meta: {
    id: 'cfg_abcdef0123',
    project_root: '/home/o/.claude',
    files: ['CLAUDE.md'],
    base_hashes: { 'CLAUDE.md': 'a'.repeat(64) },
    tier: 1,
    summary: 'adds a comment line — tést 中文 😀 "q"\n\tx\u007f',
    nonce: '0123456789abcdef0123456789abcdef',
    created_at: 1790000000,
  },
  canonical_meta: '{"base_hashes":{"CLAUDE.md":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"created_at":1790000000,"files":["CLAUDE.md"],"id":"cfg_abcdef0123","nonce":"0123456789abcdef0123456789abcdef","project_root":"/home/o/.claude","summary":"adds a comment line \\u2014 t\\u00e9st \\u4e2d\\u6587 \\ud83d\\ude00 \\"q\\"\\n\\tx\\u007f","tier":1}',
  digest_b64u: 'k3QxECEaOW8_VwnXBAWd4vxmAMOHgtzp1lb682l-L0w',
}

let seq = 0
const newId = () => `cfg_${Date.now().toString(36)}${(seq++).toString(36).padStart(4, '0')}x`
const PATCH = '--- a/CLAUDE.md\n+++ b/CLAUDE.md\n@@ -1 +1,2 @@\n a\n+b\n'
// a valid meta whose created_at is the hub's clock
const mkMeta = (now, over = {}) => ({
  id: newId(), project_root: '/home/o/.claude', files: ['CLAUDE.md'], base_hashes: { 'CLAUDE.md': 'b'.repeat(64) },
  tier: 1, summary: 'adds a line', nonce: '0123456789abcdef0123456789abcdef', created_at: Math.floor(now / 1000), ...over,
})

async function setup({ dataDir = tmpDir(), t0 = Date.now() } = {}) {
  let clock = t0
  const h = await startHub({ nodes: NODES, config: CONFIG, dataDir, now: () => clock, hubOptions: { pushOptions: { allowInsecure: true } } })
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
  async function agent(node, session) {
    const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}` })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const hd = { 'x-mesh-token': r.body.token, 'x-mesh-session-id': `sid-${node}-${session}` }
    return {
      propose: (meta, patch = PATCH, extra = {}) => h.call(node, 'POST', '/v1/config/propose', { session, meta, patch, ...extra }, hd),
      status: id => h.call(node, 'GET', `/v1/config/status?session=${session}&id=${encodeURIComponent(id)}`, undefined, hd),
    }
  }
  // the response body the phone page posts for a challenge
  const sign = (id, challenge, authn = auth, opts = {}) => {
    const g = authn.get({ challenge, origin: ORIGIN, rpId: HOST, ...opts })
    return { id, response: { id: g.id, ...g.response } }
  }
  const approve = (id, challenge, authn, opts) => phone('POST', '/v1/config/approve', sign(id, challenge, authn, opts))
  const audit = () => h.hub.audit.list(500).reverse()
  return { h, rq, phone, cookie, auth, agent, sign, approve, audit, advance: ms => { clock += ms }, now: () => clock, stop: () => h.stop() }
}

test('canonical encoding and digest reproduce the golden vector; ttl and fingerprint shapes', () => {
  assert.equal(canonicalMeta(GOLDEN.meta), GOLDEN.canonical_meta)
  assert.equal(challengeFor(GOLDEN.patch, GOLDEN.meta), GOLDEN.digest_b64u)
  // key order of the input does not matter, files order does
  const shuffled = Object.fromEntries(Object.entries(GOLDEN.meta).reverse())
  assert.equal(canonicalMeta(shuffled), GOLDEN.canonical_meta)
  assert.notEqual(canonicalMeta({ ...GOLDEN.meta, files: ['b', 'a'] }), canonicalMeta({ ...GOLDEN.meta, files: ['a', 'b'] }))
  assert.notEqual(challengeFor(GOLDEN.patch + ' ', GOLDEN.meta), GOLDEN.digest_b64u)
  assert.equal(ttlSeconds(1), 600)
  assert.equal(ttlSeconds(2), 120)
  assert.match(jwkFingerprint({ kty: 'EC', crv: 'P-256', x: 'xx', y: 'yy' }), /^([0-9a-f]{4}:){7}[0-9a-f]{4}$/)
  validateProposal(GOLDEN.meta, GOLDEN.patch)
})

test('validateProposal: shape rules, each violation is 400 bad_proposal', () => {
  const m = () => structuredClone(GOLDEN.meta)
  const cases = {
    'extra key': { ...m(), extra: 1 }, 'missing key': (() => { const x = m(); delete x.nonce; return x })(),
    'bad id': { ...m(), id: 'cfg_ABC' }, 'short id': { ...m(), id: 'cfg_abc' },
    'relative root': { ...m(), project_root: 'home/o' },
    'no files': { ...m(), files: [], base_hashes: {} }, 'dotdot': { ...m(), files: ['../x'], base_hashes: { '../x': 'absent' } },
    'leading slash': { ...m(), files: ['/etc/x'], base_hashes: { '/etc/x': 'absent' } },
    'backslash': { ...m(), files: ['a\\b'], base_hashes: { 'a\\b': 'absent' } }, 'empty segment': { ...m(), files: ['a//b'], base_hashes: { 'a//b': 'absent' } },
    'dup files': { ...m(), files: ['a', 'a'], base_hashes: { a: 'absent' } },
    'hash key set differs': { ...m(), base_hashes: { other: 'absent' } }, 'bad hash': { ...m(), base_hashes: { 'CLAUDE.md': 'ABC' } },
    'tier 3': { ...m(), tier: 3 }, 'tier string': { ...m(), tier: '1' }, 'empty summary': { ...m(), summary: '' }, 'long summary': { ...m(), summary: 'x'.repeat(2001) },
    'bad nonce': { ...m(), nonce: 'xyz' }, 'float time': { ...m(), created_at: 1.5 }, 'ms time as string': { ...m(), created_at: '1790000000' },
  }
  for (const [name, meta] of Object.entries(cases)) {
    assert.throws(() => validateProposal(meta, GOLDEN.patch), e => e instanceof ConfigError && e.status === 400 && e.code === 'bad_proposal', name)
  }
  for (const [name, patch] of Object.entries({ empty: '', number: 5, huge: 'x'.repeat(262145), 'lone surrogate': 'a\ud800b' })) {
    assert.throws(() => validateProposal(GOLDEN.meta, patch), e => e instanceof ConfigError && e.code === 'bad_proposal', name)
  }
  validateProposal({ ...m(), files: ['a', 'b/c'], base_hashes: { a: 'absent', 'b/c': 'c'.repeat(64) }, tier: 2 }, 'x'.repeat(262144))
})

test('propose through the tailnet: pending, the challenge is the golden digest, phone views, unauthenticated phone requests refused', async () => {
  const x = await setup({ t0: GOLDEN.meta.created_at * 1000 })
  try {
    const a = await x.agent('pc', 'worker')
    const r = await a.propose(GOLDEN.meta, GOLDEN.patch)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.ok, true)
    assert.equal(r.body.id, GOLDEN.meta.id)
    assert.equal(r.body.status, 'pending')
    assert.equal(r.body.expires_at, GOLDEN.meta.created_at + 600)
    assert.equal(r.body.challenge, GOLDEN.digest_b64u)
    assert.equal(r.body.challenge, challengeFor(GOLDEN.patch, GOLDEN.meta))
    assert.equal(r.body.phone_path, `/chat/config?id=${GOLDEN.meta.id}`)
    const row = x.audit().find(e => e.action === 'config.propose')
    assert.equal(row.target, GOLDEN.meta.id)
    assert.equal(row.who, 'pc/worker')

    // idempotent: the same proposal again is 200 with the same answer and no second audit row
    const again = await a.propose(GOLDEN.meta, GOLDEN.patch)
    assert.equal(again.status, 200)
    assert.equal(again.body.challenge, r.body.challenge)
    assert.equal(x.audit().filter(e => e.action === 'config.propose').length, 1)

    const fp = (await x.phone('GET', '/v1/config/pending')).body
    assert.equal(fp.ok, true)
    assert.equal(fp.items.length, 1)
    assert.deepEqual(Object.keys(fp.items[0]).sort(), ['created_at', 'expires_at', 'files', 'id', 'node', 'status', 'summary', 'tier'])
    assert.equal(fp.items[0].id, GOLDEN.meta.id)
    assert.equal(fp.items[0].node, 'pc')
    assert.equal(fp.rp_id, HOST)
    assert.equal(fp.origin, ORIGIN)
    assert.equal(fp.key_fingerprints.length, 1)
    assert.match(fp.key_fingerprints[0], /^([0-9a-f]{4}:){7}[0-9a-f]{4}$/)
    // the fingerprint of the enrolled key, computed from the software authenticator's public key
    const pub = (await import('node:crypto')).createPublicKey(x.auth.privateKey).export({ format: 'jwk' })
    assert.equal(fp.key_fingerprints[0], jwkFingerprint(pub))

    const g = (await x.phone('GET', `/v1/config/get?id=${GOLDEN.meta.id}`)).body
    assert.equal(g.ok, true)
    assert.deepEqual(g.meta, GOLDEN.meta)
    assert.equal(g.patch, GOLDEN.patch)
    assert.equal(g.challenge, GOLDEN.digest_b64u)
    assert.equal(g.status, 'pending')
    assert.equal(g.expires_at, GOLDEN.meta.created_at + 600)
    assert.equal(g.rp_id, HOST)
    assert.equal(g.origin, ORIGIN)
    assert.deepEqual(g.credential_ids, [x.auth.id])
    assert.deepEqual(g.key_fingerprints, fp.key_fingerprints)
    assert.equal((await x.phone('GET', '/v1/config/get?id=cfg_doesnotexist')).status, 404)
    assert.equal((await x.phone('GET', '/v1/config/get?id=bad')).status, 400)

    // no passkey session: 401 for the data routes, a redirect to the login for the page
    assert.equal((await x.rq('GET', '/v1/config/pending')).status, 401)
    assert.equal((await x.rq('GET', `/v1/config/get?id=${GOLDEN.meta.id}`)).status, 401)
    assert.equal((await x.rq('POST', '/v1/config/approve', { body: {} })).status, 401)
    assert.equal((await x.rq('POST', '/v1/config/reject', { body: { id: GOLDEN.meta.id } })).status, 401)
    assert.equal((await x.rq('POST', '/v1/config/trace', { body: { id: GOLDEN.meta.id, step: 'open' } })).status, 401)
    // page diagnostics: audit only, strict shape, printable text only, never changes the proposal
    assert.equal((await x.phone('POST', '/v1/config/trace', { id: GOLDEN.meta.id, step: 'error', detail: 'NotAllowedError: x\u4e2d\n' })).status, 200)
    assert.equal(x.audit().find(e => e.action === 'config.trace')?.result, 'error NotAllowedError: x?\n'.replace('\n', '?'))
    assert.equal((await x.phone('POST', '/v1/config/trace', { id: GOLDEN.meta.id, step: 'Bad Step' })).status, 400)
    assert.equal((await x.phone('POST', '/v1/config/trace', { id: 'bad', step: 'open' })).status, 400)
    const red = await x.rq('GET', `/chat/config?id=${GOLDEN.meta.id}`)
    assert.equal(red.status, 302)
    assert.equal(red.headers.location, `/chat/login?next=${encodeURIComponent(`/chat/config?id=${GOLDEN.meta.id}`)}`)
    assert.equal((await x.rq('GET', '/chat/config')).headers.location, '/chat/login?next=%2Fchat%2Fconfig')
    assert.equal((await x.rq('GET', '/chat/config.js')).status, 401)
    // the state-changing phone routes keep the CSRF rules
    assert.equal((await x.rq('POST', '/v1/config/reject', { body: { id: GOLDEN.meta.id }, cookie: x.cookie, origin: 'https://evil.test' })).status, 403)
  } finally { await x.stop() }
})

test('spec test 8: auto_after_s (any value) and risk other than "high" are 400 bad_auto; nothing is stored', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'worker')
    for (const extra of [{ auto_after_s: 300 }, { auto_after_s: 0 }, { auto_after_s: null }, { auto_after_s: 'x' }, { risk: 'low' }, { risk: 'medium' }, { risk: null }, { risk: 'low', auto_after_s: 300 }]) {
      const m = mkMeta(x.now())
      const r = await a.propose(m, PATCH, extra)
      assert.equal(r.status, 400, JSON.stringify(extra))
      assert.equal(r.body.error, 'bad_auto', JSON.stringify(extra))
      assert.equal((await a.status(m.id)).status, 404, 'not stored')
    }
    assert.deepEqual((await x.phone('GET', '/v1/config/pending')).body.items, [])
    assert.equal(x.audit().some(e => e.action === 'config.propose'), false)
    const m = mkMeta(x.now())
    const ok = await a.propose(m, PATCH, { risk: 'high' })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal((await x.phone('GET', '/v1/config/pending')).body.items.length, 1)
    // malformed proposals are 400 bad_proposal and not stored either
    const bad = await a.propose({ ...mkMeta(x.now()), tier: 7 })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error, 'bad_proposal')
    // the clock rule: created_at more than 600 s away from the hub clock
    for (const skew of [-601, 601]) {
      const r = await a.propose(mkMeta(x.now(), { created_at: Math.floor(x.now() / 1000) + skew }))
      assert.equal(r.status, 400, `skew ${skew}`)
      assert.equal(r.body.error, 'bad_proposal')
    }
    assert.equal((await a.propose(mkMeta(x.now(), { created_at: Math.floor(x.now() / 1000) - 599 }))).status, 200)
    assert.equal((await x.phone('GET', '/v1/config/pending')).body.items.length, 2)
  } finally { await x.stop() }
})

test('approve with a valid assertion over the challenge: approved; the agent gets exactly the four assertion keys', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'worker')
    const m = mkMeta(x.now())
    const p = await a.propose(m)
    assert.equal(p.status, 200)
    const before = await a.status(m.id)
    assert.equal(before.status, 200)
    assert.equal(before.body.status, 'pending')
    assert.equal('assertion' in before.body, false)

    const r = await x.approve(m.id, p.body.challenge)
    assert.equal(r.status, 200, r.text)
    assert.equal(r.body.status, 'approved')
    const st = await a.status(m.id)
    assert.equal(st.body.status, 'approved')
    assert.deepEqual(Object.keys(st.body.assertion).sort(), ['authenticatorData', 'clientDataJSON', 'credential_id', 'signature'])
    assert.equal(st.body.assertion.credential_id, x.auth.id)
    for (const v of Object.values(st.body.assertion)) assert.match(v, /^[A-Za-z0-9_-]+$/)
    // clientDataJSON really carries the digest as its challenge
    assert.equal(JSON.parse(Buffer.from(st.body.assertion.clientDataJSON, 'base64url')).challenge, challengeFor(PATCH, m))
    assert.equal(typeof st.body.decided_at, 'number')
    const row = x.audit().find(e => e.action === 'config.approve')
    assert.equal(row.target, m.id)
    assert.equal(row.who, 'phone:my-phone')
    // a second approve is refused (not pending any more); reject cannot undo it
    assert.equal((await x.approve(m.id, p.body.challenge)).status, 409)
    assert.equal((await x.phone('POST', '/v1/config/reject', { id: m.id })).status, 409)
    assert.equal((await a.status(m.id)).body.status, 'approved')
  } finally { await x.stop() }
})

test('refused approvals: bad signature, other challenge, unenrolled key, malformed body, and one after expiry; the proposal stays unapproved', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'worker')
    const m = mkMeta(x.now())
    const p = await a.propose(m)
    const ch = p.body.challenge
    const stillPending = async () => {
      const s = await a.status(m.id)
      assert.equal(s.body.status, 'pending')
      assert.equal('assertion' in s.body, false)
    }
    const refused = async (r, label) => { assert.equal(r.status, 401, `${label}: ${r.text}`); assert.equal(r.body.error, 'approval_refused', label); await stillPending() }

    await refused(await x.approve(m.id, ch, x.auth, { tamper: true }), 'bad signature')
    await refused(await x.approve(m.id, challengeFor(PATCH, { ...m, summary: 'something else' })), 'assertion for another challenge')
    await refused(await x.approve(m.id, Buffer.from('not the digest').toString('base64url')), 'assertion for a random challenge')
    await refused(await x.approve(m.id, ch, createAuthenticator()), 'unenrolled key')
    await refused(await x.approve(m.id, ch, x.auth, { flags: 0x01 }), 'no user verification')
    const wrongType = x.sign(m.id, ch, x.auth, { type: 'webauthn.create' })
    await refused(await x.phone('POST', '/v1/config/approve', wrongType), 'wrong ceremony type')
    // the refusals are audited
    assert.equal(x.audit().filter(e => e.action === 'config.approve_refused' && e.target === m.id).length, 6)
    assert.equal(x.audit().some(e => e.action === 'config.approve'), false)

    // malformed requests are 400, never reach the verifier
    for (const body of [{}, { id: m.id }, { id: m.id, response: {} }, { id: 'nope', response: { id: 'a', clientDataJSON: 'a', authenticatorData: 'a', signature: 'a' } },
      { id: m.id, response: { id: 'a', clientDataJSON: 'a'.repeat(4097), authenticatorData: 'a', signature: 'a' } },
      { id: m.id, response: { id: 'a', clientDataJSON: 5, authenticatorData: 'a', signature: 'a' } }]) {
      assert.equal((await x.phone('POST', '/v1/config/approve', body)).status, 400, JSON.stringify(body).slice(0, 80))
    }
    assert.equal((await x.phone('POST', '/v1/config/approve', { id: 'cfg_doesnotexist', response: { id: 'a', clientDataJSON: 'a', authenticatorData: 'a', signature: 'a' } })).status, 404)
    await stillPending()

    // a valid assertion works afterwards (the failed attempts did not use up anything)...
    // ...but not after the proposal ran out (tier 2: 120 s)
    const m2 = mkMeta(x.now(), { tier: 2, summary: 'runs a hook' })
    const p2 = await a.propose(m2)
    assert.equal(p2.body.expires_at, m2.created_at + 120)
    x.advance(121_000)
    const late = await x.approve(m2.id, p2.body.challenge)
    assert.equal(late.status, 409)
    assert.equal(late.body.error, 'not_pending')
    const s2 = await a.status(m2.id)
    assert.equal(s2.body.status, 'expired')
    assert.equal('assertion' in s2.body, false)
    assert.equal((await x.phone('POST', '/v1/config/reject', { id: m2.id })).status, 409, 'an expired proposal cannot be rejected either')
    const listed = (await x.phone('GET', '/v1/config/pending')).body.items.find(i => i.id === m2.id)
    assert.equal(listed.status, 'expired')

    // the first one was created at the same time with ttl 600: still approvable
    assert.equal((await x.approve(m.id, ch)).status, 200)
    assert.equal((await a.status(m.id)).body.status, 'approved')
  } finally { await x.stop() }
})

test('reject, other node cannot read status, conflicts, pending cap and rate limit per session, persistence across a restart', async () => {
  const dataDir = tmpDir()
  const x = await setup({ dataDir })
  let kept
  try {
    const a = await x.agent('pc', 'worker')
    const other = await x.agent('mac', 'worker')
    const m = mkMeta(x.now())
    const p = await a.propose(m)
    assert.equal(p.status, 200)
    // another node: 404 on status (never a hint that the id exists), and it cannot take over the id
    assert.equal((await other.status(m.id)).status, 404)
    assert.equal((await other.propose(m)).status, 409)
    // same id, different content: 409 conflict
    assert.equal((await a.propose(m, PATCH + '+c\n')).status, 409)
    assert.equal((await a.propose({ ...m, summary: 'changed' })).status, 409)
    assert.equal((await a.propose(m)).status, 200, 'the original is still idempotent')
    // another session of the same node may read it
    const sibling = await x.agent('pc', 'second')
    assert.equal((await sibling.status(m.id)).body.status, 'pending')

    const rej = await x.phone('POST', '/v1/config/reject', { id: m.id })
    assert.equal(rej.status, 200, rej.text)
    assert.equal(rej.body.status, 'rejected')
    assert.equal((await a.status(m.id)).body.status, 'rejected')
    const late = await x.approve(m.id, p.body.challenge)
    assert.equal(late.status, 409)
    const s = await a.status(m.id)
    assert.equal(s.body.status, 'rejected')
    assert.equal('assertion' in s.body, false)
    assert.equal(x.audit().find(e => e.action === 'config.reject').target, m.id)
    assert.equal((await x.phone('POST', '/v1/config/reject', { id: 'cfg_doesnotexist' })).status, 404)
    assert.equal((await x.phone('POST', '/v1/config/reject', { id: 'bad' })).status, 400)

    // 10 proposals a minute per session (429), at most 10 pending per node (409); the cap is per node
    const ids = []
    for (let i = 0; i < 10; i++) { const mm = mkMeta(x.now()); ids.push(mm.id); assert.equal((await sibling.propose(mm)).status, 200, `proposal ${i}`) }
    const rl = await sibling.propose(mkMeta(x.now()))
    assert.equal(rl.status, 429)
    const cap = await a.propose(mkMeta(x.now()))
    assert.equal(cap.status, 409, JSON.stringify(cap.body))
    assert.equal(cap.body.error, 'too_many_pending')
    assert.equal((await other.propose(mkMeta(x.now()))).status, 200, 'another node has its own cap')
    x.advance(61_000)
    assert.equal((await sibling.propose(mkMeta(x.now()))).status, 409, 'after the minute the cap still holds (the 10 are pending)')
    assert.equal((await x.phone('GET', '/v1/config/pending')).body.items.filter(i => i.node === 'pc' && i.status === 'pending').length, 10)
    kept = ids[0]
  } finally { await x.stop() }

  // restart on the same data dir: the proposals are still there, the file is private
  const file = path.join(dataDir, 'config-proposals.json')
  assert.ok(fs.existsSync(file))
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const y = await setup({ dataDir, t0: Date.now() + 61_000 })
  try {
    const list = (await y.phone('GET', '/v1/config/pending')).body.items
    assert.ok(list.some(i => i.id === kept && i.status === 'pending'), 'a pending proposal survives')
    assert.ok(list.some(i => i.status === 'rejected'), 'a rejected one survives')
    const g = (await y.phone('GET', `/v1/config/get?id=${kept}`)).body
    assert.equal(g.challenge, challengeFor(g.patch, g.meta))
    // and it can be approved by the new session with a fresh key... only an enrolled key counts
    const ok = await y.approve(kept, g.challenge)
    assert.equal(ok.status, 200, ok.text)
    const a2 = await y.agent('pc', 'worker')
    assert.equal((await a2.status(kept)).body.status, 'approved')
  } finally { await y.stop() }
})

test('a doctored proposals file cannot smuggle in a proposal whose challenge does not match', async () => {
  const dataDir = tmpDir()
  const m = mkMeta(Date.now())
  fs.writeFileSync(path.join(dataDir, 'config-proposals.json'), JSON.stringify({ proposals: [
    { id: m.id, node: 'pc', session: 'w', meta: m, patch: PATCH, challenge: 'AAAA', status: 'approved', created_at: m.created_at, expires_at: m.created_at + 600, assertion: { credential_id: 'a', authenticatorData: 'a', clientDataJSON: 'a', signature: 'a' } },
  ] }))
  const x = await setup({ dataDir })
  try {
    assert.deepEqual((await x.phone('GET', '/v1/config/pending')).body.items, [])
    const a = await x.agent('pc', 'worker')
    assert.equal((await a.status(m.id)).status, 404)
  } finally { await x.stop() }
})

test('phone pages: /chat/config, /chat/config.js, /chat/config.css are served with the strict CSP and no inline script or style', async () => {
  const x = await setup()
  try {
    for (const [p, type] of [['/chat/config', 'text/html; charset=utf-8'], ['/chat/config?id=cfg_abcdef0123', 'text/html; charset=utf-8'], ['/chat/config.js', 'text/javascript; charset=utf-8'], ['/chat/config.css', 'text/css; charset=utf-8']]) {
      const r = await x.phone('GET', p)
      assert.equal(r.status, 200, p)
      assert.equal(r.headers['content-type'], type, p)
      assert.equal(r.headers['content-security-policy'], REMOTE_PAGE_HEADERS['content-security-policy'], p)
      assert.match(r.headers['content-security-policy'], /script-src 'self'/)
      assert.equal(r.headers['x-content-type-options'], 'nosniff', p)
      assert.equal(r.headers['x-frame-options'], 'DENY', p)
      assert.equal(r.headers['cache-control'], 'no-store', p)
      assert.ok(r.text.length > 100, p)
    }
    const html = (await x.phone('GET', '/chat/config')).text
    assert.match(html, /<script src="\/chat\/config\.js"><\/script>/)
    assert.equal(/<script(?![^>]*\ssrc=)/i.test(html), false, 'no inline script')
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'no inline event handler')
    assert.equal(/\sstyle\s*=/i.test(html), false, 'no style attribute')
    assert.equal(/<style/i.test(html), false, 'no style element')
    // the config routes are not on the scoped (DeepSeek) token list and not served by the tailnet listener as phone routes
    assert.equal((await x.h.call('pc', 'GET', '/v1/config/pending')).status, 404)
  } finally { await x.stop() }
})

test('login page script honours ?next= only for a safe /chat/ path', () => {
  assert.ok(LOGIN_JS.includes("new URLSearchParams(location.search).get('next')"))
  assert.ok(LOGIN_JS.includes("n.indexOf('//') < 0"))
  assert.ok(LOGIN_JS.includes(": '/chat';"))
  // run the extracted decision on sample values
  const m = /var n = [^;]+;\s*location\.href = (\(n && [^;]+\? n : '\/chat');/.exec(LOGIN_JS)
  assert.ok(m, 'the next handling is in the verify handler')
  const pick = next => new Function('n', `return ${m[1]}`)(next)
  assert.equal(pick('/chat/config?id=cfg_abc123xyz'), '/chat/config?id=cfg_abc123xyz')
  assert.equal(pick('/chat/config'), '/chat/config')
  for (const bad of [null, '', '/', '/chat', 'https://evil.test/chat/x', '//evil.test/chat/x', '/chat//evil.test', '/other/chat/x', '/chat/x y', '/chat/<x>', '/chat/x\\y']) assert.equal(pick(bad), '/chat', String(bad))
})
