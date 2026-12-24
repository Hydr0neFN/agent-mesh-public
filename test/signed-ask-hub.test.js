// Signed asks on the hub (hub/signedask.js, hub/asks.js, wiring in hub/meshd.js): the Approve option of an ask card needs a passkey
// assertion over the ask's own challenge. Real hub, software passkey (test/software-authenticator.js), the agent talks to the tailnet
// listener, the phone to the passkey origin through the helper's proxy. Fake names only (TEST_MOCK_*).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { startHub } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'
import { createAskStore, parseAsk } from '../hub/asks.js'
import { parseSigned, signedChallenge } from '../hub/signedask.js'

const HOST = 'phone.test', ORIGIN = `https://${HOST}`
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const H = 3600_000
const PROJ = '/TEST_MOCK_proj', SHA = 'abcdef0123456789abcdef0123456789abcdef01', SHA2 = '1234567890abcdef1234567890abcdef12345678'
const PATCH = '--- a/CLAUDE.md\n+++ b/CLAUDE.md\n@@ -1 +1,2 @@\n a\n+TEST_MOCK_line\n'

let seq = 0
const newId = () => `cfg_${Date.now().toString(36)}${(seq++).toString(36).padStart(4, '0')}t`
const mkMeta = (now, over = {}) => ({
  id: newId(), project_root: '/TEST_MOCK_home/.claude', files: ['CLAUDE.md'], base_hashes: { 'CLAUDE.md': 'b'.repeat(64) },
  tier: 1, summary: 'TEST_MOCK adds a line', nonce: '0123456789abcdef0123456789abcdef', created_at: Math.floor(now / 1000), ...over,
})
const DEPLOY = (o = {}) => ({ scope: 'deploy', target: { project: PROJ, sha: SHA }, details: 'TEST_MOCK 2 files changed', approve: 0, reject: 1, ...o })
const MERGE = (o = {}) => ({ scope: 'merge', target: { project: PROJ, sha: SHA, branch: 'TEST_MOCK/feature' }, details: 'TEST_MOCK diffstat', approve: 0, reject: 1, ...o })

async function setup() {
  let clock = Date.now()
  const h = await startHub({ nodes: NODES, now: () => clock })
  const hd = async (node, session) => {
    const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...(node === 'phone' ? { chat: true, poll_wait_s: 0 } : {}) })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return { 'x-mesh-token': r.body.token, 'x-mesh-session-id': `sid-${node}-${session}` }
  }
  const ph = await hd('phone', 'mobile')
  // our own passkey, enrolled over the phone origin (the helper keeps its own hidden)
  const auth = createAuthenticator()
  const code = (await h.call('phone', 'POST', '/v1/remote/enroll-code', {})).body.code
  const post = async (p, body) => { const r = await fetch(h.phoneUrl + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) } }
  const o = await post('/chat/enroll/options', { code })
  assert.equal(o.status, 200, JSON.stringify(o.body))
  const reg = auth.create({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
  assert.equal((await post('/chat/enroll/verify', { code, challenge_id: o.body.challenge_id, name: 'test passkey', response: reg.response })).status, 200)

  async function agent(node, session) {
    const headers = await hd(node, session)
    const call = (method, p, body) => h.call(node, method, p, body, headers)
    return {
      info: (extra = {}) => call('POST', '/v1/asks/info', { session, text: 'TEST_MOCK note', ...extra }),
      ask: (extra = {}) => call('POST', '/v1/asks', { session, question: 'TEST_MOCK approve?', dedupe_key: `k${seq++}`, options: ['Approve', 'Reject'], blocking: true, ...extra }),
      get: id => call('GET', `/v1/asks/get?session=${session}&ask_id=${id}`),
      check: (q = {}) => call('GET', `/v1/standing/check?session=${session}&${new URLSearchParams({ project: PROJ, ...q })}`),
      propose: (meta, patch = PATCH, extra = {}) => call('POST', '/v1/config/propose', { session, meta, patch, ...extra }),
      status: id => call('GET', `/v1/config/status?session=${session}&id=${encodeURIComponent(id)}`),
    }
  }
  const phone = {
    answer: (id, body) => h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id, ...body }, ph),
    reanswer: (id, body) => h.call('phone', 'POST', '/v1/chat/asks/reanswer', { session: 'mobile', ask_id: id, ...body }, ph),
    list: async () => (await h.call('phone', 'GET', '/v1/chat/asks?session=mobile', undefined, ph)).body.asks,
    view: async id => (await phone.list()).find(a => a.ask_id === id),
    cfgApprove: (id, assertion) => post('/v1/config/approve', { id, response: assertion }),
    cfgReject: id => post('/v1/config/reject', { id }),
  }
  // the assertion the phone hands over for a challenge (each call advances the passkey's counter, so sign right before sending)
  const sign = (challenge, opts = {}) => { const g = auth.get({ challenge, origin: ORIGIN, rpId: HOST, ...opts }); return { id: g.id, ...g.response } }
  const audit = () => h.hub.audit.list(500).reverse()
  return { h, agent, phone, sign, audit, advance: ms => { clock += ms }, now: () => clock, stop: () => h.stop() }
}
async function withWorld(fn) { const w = await setup(); try { return await fn(w) } finally { await w.stop() } }

// a posted signed ask -> { id, ask (phone view) }
async function postSigned(w, a, signed, extra = {}) {
  const r = await a.ask({ signed, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { id: r.body.ask_id, ask: await w.phone.view(r.body.ask_id), body: r.body }
}
const approveWith = (w, id, challenge, extra = {}) => w.phone.answer(id, { option: 0, assertion: w.sign(challenge), ...extra })

// ---- pure ----

test('signedChallenge: length-prefixed fields in the documented order (independent re-computation)', () => {
  const f = s => { const b = Buffer.from(s, 'utf8'), l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]) }
  const input = { ask_id: 'ask_TESTMOCK', scope: 'merge', target: { project: '/TEST_MOCK_p', sha: 'abcdef1', branch: 'b/1' }, details: 'détails 中', nonce: 'a'.repeat(32) }
  const want = crypto.createHash('sha256').update(Buffer.concat(['MESH-SIGNED-ASK-V1', 'ask_TESTMOCK', 'merge', '/TEST_MOCK_p', 'abcdef1', 'b/1', 'détails 中', 'a'.repeat(32)].map(f))).digest().toString('base64url')
  assert.equal(signedChallenge(input), want)
  assert.match(want, /^[A-Za-z0-9_-]{43}$/)
  const dep = signedChallenge({ ...input, scope: 'deploy', target: { project: '/TEST_MOCK_p', sha: 'abcdef1' }, details: undefined })
  assert.equal(dep, crypto.createHash('sha256').update(Buffer.concat(['MESH-SIGNED-ASK-V1', 'ask_TESTMOCK', 'deploy', '/TEST_MOCK_p', 'abcdef1', '', '', 'a'.repeat(32)].map(f))).digest().toString('base64url'))
  for (const k of ['ask_id', 'scope', 'details', 'nonce']) assert.notEqual(signedChallenge({ ...input, [k]: input[k] + 'x' }), want, k)
  for (const k of ['project', 'sha', 'branch']) assert.notEqual(signedChallenge({ ...input, target: { ...input.target, [k]: input.target[k] + 'x' } }), want, k)
})

test('parseSigned: shape rules', () => {
  const ok = o => parseSigned({ options: ['a', 'b'], signed: o })
  const code = (o, body = {}) => { try { parseSigned({ options: ['a', 'b'], signed: o, ...body }) } catch (e) { return `${e.status} ${e.code}` } return 'no error' }
  assert.deepEqual(ok(DEPLOY()), { scope: 'deploy', target: { project: PROJ, sha: SHA }, details: 'TEST_MOCK 2 files changed', approve: 0, reject: 1 })
  assert.equal(ok(MERGE({ details: 'a\u0007b\nc\u0000' })).details, 'ab\nc', 'control characters go, the newline stays')
  assert.equal(code({ ...DEPLOY(), target: { project: PROJ, sha: SHA, branch: 'x' } }), '400 bad_signed', 'no branch on deploy')
  assert.equal(code(MERGE({ target: { project: PROJ, sha: SHA } })), '400 bad_signed', 'merge needs a branch')
  assert.equal(code(MERGE({ target: { project: PROJ, sha: SHA, branch: 'a b' } })), '400 bad_signed')
  assert.equal(code(DEPLOY({ target: { project: 'rel/path', sha: SHA } })), '400 bad_signed')
  assert.equal(code(DEPLOY({ target: { project: PROJ, sha: 'ABCDEF1' } })), '400 bad_signed')
  assert.equal(code(DEPLOY({ target: { project: PROJ, sha: 'abc' } })), '400 bad_signed')
  assert.equal(code(DEPLOY({ details: 'x'.repeat(4001) })), '400 bad_signed')
  assert.equal(code(DEPLOY({ approve: 2 })), '400 bad_signed')
  assert.equal(code(DEPLOY({ approve: 0, reject: 0 })), '400 bad_signed')
  assert.equal(code({ scope: 'quality', target: 'x' }), '400 bad_signed')
  assert.equal(code(DEPLOY(), { options: [] }), '400 bad_signed')
  assert.equal(code(DEPLOY(), { risk: 'low' }), '400 bad_auto')
  assert.equal(code(DEPLOY(), { auto_after_s: 300 }), '400 bad_auto')
  assert.equal(code(DEPLOY(), { recommended: 0 }), '400 bad_signed')
  assert.equal(code(DEPLOY(), { why: 'x' }), '400 bad_signed')
  assert.equal(code({ scope: 'config', target: 'not-an-id' }), '400 bad_signed')
  assert.equal(code({ scope: 'config', target: 'cfg_abcdef0123' }), '400 bad_signed', 'unknown proposal')
})

test('autoDue never returns a signed ask, even when its record carries the auto fields', () => {
  const clock = { t: 1_800_000_000_000 }
  const store = createAskStore({ now: () => clock.t })
  const f = parseAsk({ question: 'TEST_MOCK q', dedupe_key: 'k', options: ['a', 'b'], risk: 'low', recommended: 0, auto_after_s: 300 })
  const plain = store.post({ node: 'pc', session: 's', epoch: 'e' }, { ...f, dedupe_key: 'plain' }).ask
  const signed = store.post({ node: 'pc', session: 's', epoch: 'e' }, { ...f, signed: { scope: 'deploy', target: { project: PROJ, sha: SHA }, details: '', approve: 0, reject: null } }).ask
  clock.t += 400_000
  assert.deepEqual(store.autoDue(clock.t).map(a => a.ask_id), [plain.ask_id])
  assert.ok(signed.auto_at <= clock.t, 'the signed record does carry the auto fields')
})

// ---- hub: validation ----

test('POST /v1/asks refuses a bad signed object and low-risk / auto / recommended / why on a signed ask', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const code = async extra => { const r = await a.ask(extra); return `${r.status} ${r.body?.error}` }
    assert.match(await code({ signed: DEPLOY(), risk: 'low' }), /^400 bad_auto/)
    assert.match(await code({ signed: DEPLOY(), risk: 'low', recommended: 0, auto_after_s: 300 }), /^400 bad_auto/)
    assert.match(await code({ signed: DEPLOY(), auto_after_s: 300 }), /^400 bad_auto/)
    assert.match(await code({ signed: DEPLOY(), recommended: 0 }), /^400 bad_/)
    assert.match(await code({ signed: DEPLOY(), recommended: 0, why: 'x' }), /^400 bad_/)
    assert.match(await code({ signed: DEPLOY({ approve: 5 }) }), /^400 bad_signed/)
    assert.match(await code({ signed: { scope: 'config', target: 'cfg_abcdef0123' } }), /^400 bad_signed/, 'no such proposal')
    assert.equal((await a.ask({ signed: DEPLOY(), options: undefined, allow_free_text: true })).status, 400, 'options are required')
    assert.equal((await a.info({ signed: DEPLOY() })).status, 400, 'signed is for asks only')
    assert.equal((await a.ask({ signed: DEPLOY(), risk: 'high' })).status, 200, 'risk high is the default and fine')
  })
})

test('config scope: only the hub creates the card (POST /v1/asks refuses it: the agent would choose the Approve label)', async () => {
  await withWorld(async w => {
    const owner = await w.agent('pc', 'dev'), other = await w.agent('mac', 'dev')
    const m = mkMeta(w.now())
    const p = await owner.propose(m)
    assert.equal(p.status, 200)
    assert.ok(p.body.ask_id, 'the hub made the card')
    for (const a of [owner, other]) {
      const r = await a.ask({ question: 'cancel the change?', options: ['Yes, cancel it', 'No'], signed: { scope: 'config', target: m.id, approve: 0, reject: 1 } })
      assert.equal(r.status, 400, JSON.stringify(r.body))
      assert.equal(r.body.error, 'bad_signed')
    }
  })
})

test('short sha: a deploy approval must name the full commit id; a check needs the full id or a prefix of 12+', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const short = await a.ask({ signed: DEPLOY({ target: { project: PROJ, sha: 'abcdef0' } }) })
    assert.equal(short.status, 400, JSON.stringify(short.body))
    const { id, ask } = await postSigned(w, a, DEPLOY())
    assert.equal((await approveWith(w, id, ask.signed.challenge)).status, 200)
    assert.equal((await a.check({ scope: 'deploy', sha: SHA.slice(0, 7) })).body.signed_approved, false, '7 chars: too short')
    assert.equal((await a.check({ scope: 'deploy', sha: SHA.slice(0, 12) })).body.signed_approved, true)
  })
})

test('dedupe: the same question for another target is another ask', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const x = await a.ask({ dedupe_key: 'same', signed: DEPLOY() }), y = await a.ask({ dedupe_key: 'same', signed: DEPLOY() })
    const z = await a.ask({ dedupe_key: 'same', signed: DEPLOY({ target: { project: PROJ, sha: SHA2 } }) })
    assert.equal(y.body.existing, true)
    assert.equal(y.body.ask_id, x.body.ask_id)
    assert.equal(z.body.existing, false)
    assert.notEqual(z.body.ask_id, x.body.ask_id)
  })
})

// ---- hub: the three scopes accept a valid signed approve ----

test('deploy: a valid signed approve is accepted; views carry signed + signed_verified and never the assertion', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const { id, ask } = await postSigned(w, a, DEPLOY())
    assert.equal(ask.signed.scope, 'deploy')
    assert.deepEqual(ask.signed.target, { project: PROJ, sha: SHA })
    assert.equal(ask.signed.details, 'TEST_MOCK 2 files changed')
    assert.equal(ask.signed.rp_id, HOST)
    assert.match(ask.signed.nonce, /^[0-9a-f]{32}$/)
    assert.equal(ask.signed.challenge, signedChallenge({ ask_id: id, scope: 'deploy', target: ask.signed.target, details: ask.signed.details, nonce: ask.signed.nonce }), 'the phone can recompute the challenge from what it is shown')
    assert.equal(ask.signed_verified, false)
    assert.equal((await a.get(id)).body.ask.signed_verified, false)
    const assertion = w.sign(ask.signed.challenge)
    const r = await w.phone.answer(id, { option: 0, assertion })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.ask.status, 'answered')
    assert.equal(r.body.ask.answer_index, 0)
    assert.equal(r.body.ask.signed_verified, true)
    const sv = (await a.get(id)).body.ask
    assert.equal(sv.signed_verified, true)
    assert.deepEqual(sv.signed, { scope: 'deploy', target: { project: PROJ, sha: SHA }, approve: 0, reject: 1 })
    for (const text of [JSON.stringify(await w.phone.list()), JSON.stringify(sv), JSON.stringify(r.body)]) {
      assert.ok(!text.includes(assertion.signature) && !text.includes(assertion.clientDataJSON) && !text.includes(assertion.authenticatorData), 'the assertion is never shown')
    }
    assert.ok(w.audit().some(e => e.action === 'ask.sign' && e.target === id))
  })
})

test('merge: a valid signed approve is accepted', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const { id, ask } = await postSigned(w, a, MERGE())
    assert.equal(ask.signed.target.branch, 'TEST_MOCK/feature')
    const r = await approveWith(w, id, ask.signed.challenge)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.ask.signed_verified, true)
  })
})

test('config: a valid signed approve is accepted and /v1/config/status keeps returning the assertion exactly as before', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const m = mkMeta(w.now())
    const p = await a.propose(m)
    assert.equal(p.status, 200, JSON.stringify(p.body))
    const view = await w.phone.view(p.body.ask_id)
    assert.equal(view.signed.scope, 'config')
    assert.equal(view.signed.target, m.id)
    assert.equal(view.signed.challenge, p.body.challenge, 'config challenge = the proposal digest, unchanged')
    const assertion = w.sign(p.body.challenge)
    const r = await w.phone.answer(p.body.ask_id, { option: 0, assertion })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.ask.signed_verified, true)
    const st = await a.status(m.id)
    assert.equal(st.body.status, 'approved')
    assert.deepEqual(st.body.assertion, { credential_id: assertion.id, authenticatorData: assertion.authenticatorData, clientDataJSON: assertion.clientDataJSON, signature: assertion.signature })
    assert.deepEqual(Object.keys(st.body.assertion).sort(), ['authenticatorData', 'clientDataJSON', 'credential_id', 'signature'])
  })
})

// ---- hub: refusals ----

test('cross-scope: an assertion made for a deploy ask is refused on a merge ask and on a config ask', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const dep = await postSigned(w, a, DEPLOY()), mer = await postSigned(w, a, MERGE())
    const m = mkMeta(w.now()), p = await a.propose(m)
    const forDeploy = () => w.sign(dep.ask.signed.challenge)
    assert.equal((await w.phone.answer(mer.id, { option: 0, assertion: forDeploy() })).status, 401)
    assert.equal((await w.phone.answer(p.body.ask_id, { option: 0, assertion: forDeploy() })).status, 401)
    assert.equal((await a.status(m.id)).body.status, 'pending')
    assert.equal((await w.phone.view(mer.id)).status, 'open')
    assert.ok(w.audit().some(e => e.action === 'ask.sign_refused' && e.target === mer.id))
    // ... and each ask still takes its own signature afterwards
    assert.equal((await approveWith(w, mer.id, mer.ask.signed.challenge)).status, 200)
    assert.equal((await approveWith(w, p.body.ask_id, p.body.challenge)).status, 200)
    assert.equal((await approveWith(w, dep.id, dep.ask.signed.challenge)).status, 200)
  })
})

test('cross-target: same scope, another sha / project / cfg id / ask never verifies', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const d1 = await postSigned(w, a, DEPLOY()), d2 = await postSigned(w, a, DEPLOY({ target: { project: PROJ, sha: SHA2 } }))
    const d3 = await postSigned(w, a, DEPLOY({ target: { project: '/TEST_MOCK_other', sha: SHA } }))
    const d4 = await postSigned(w, a, DEPLOY())     // same target, a second ask (dedupe_key differs): the ask id is part of the challenge
    for (const [victim, donor] of [[d2, d1], [d3, d1], [d1, d2], [d4, d1]]) {
      assert.equal((await w.phone.answer(victim.id, { option: 0, assertion: w.sign(donor.ask.signed.challenge) })).status, 401)
      assert.equal((await w.phone.view(victim.id)).status, 'open')
    }
    const b = await w.agent('pc', 'dev2')      // (a session holds at most 5 open asks)
    const m1 = mkMeta(w.now()), m2 = mkMeta(w.now())
    const p1 = await b.propose(m1), p2 = await b.propose(m2)
    assert.match(p2.body.ask_id, /^ask_/)
    assert.equal((await w.phone.answer(p2.body.ask_id, { option: 0, assertion: w.sign(p1.body.challenge) })).status, 401)
    assert.equal((await b.status(m2.id)).body.status, 'pending')
    assert.equal((await approveWith(w, d2.id, d2.ask.signed.challenge)).status, 200)
  })
})

test('unsigned approve: 403 signature_required by option, typed letter and decide; forged fields do nothing; the ask stays open', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const { id } = await postSigned(w, a, DEPLOY())
    const code = async body => { const r = await w.phone.answer(id, body); return `${r.status} ${r.body?.error ?? ''}` }
    assert.equal(await code({ option: 0 }), '403 signature_required')
    assert.equal(await code({ option: 0, approved: true }), '403 signature_required')
    assert.equal(await code({ option: 0, approved: true, signed_verified: true, signed_approval: { used_at: null } }), '403 signature_required')
    assert.equal(await code({ text: 'a' }), '409 tap_required')
    assert.equal(await code({ text: 'A, go ahead' }), '409 tap_required')
    assert.equal(await code({ decide: true }), '403 signature_required')
    assert.equal(await code({ option: 0, assertion: null }), '403 signature_required')
    assert.equal((await w.phone.answer(id, { option: 0, assertion: { id: 'x' } })).status, 400, 'a malformed assertion')
    assert.equal((await w.phone.answer(id, { option: 0, assertion: { id: 'x', clientDataJSON: 'a', authenticatorData: 'b', signature: 'c' } })).status, 401, 'an assertion no passkey made')
    const v = await w.phone.view(id)
    assert.equal(v.status, 'open')
    assert.equal(v.signed_verified, false)
    assert.ok(w.audit().filter(e => e.action === 'ask.sign_refused' && e.target === id).length >= 6)
    // forged answers also fail through the reanswer route
    assert.notEqual((await w.phone.reanswer(id, { option: 0, approved: true })).status, 200)
  })
})

test('typed text on a signed card is refused (409 tap_required): no approval, no rejection, the card stays open', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const { id } = await postSigned(w, a, DEPLOY())
    for (const text of ['looks fine, ship it', 'b', 'no']) {
      const r = await w.phone.answer(id, { text })
      assert.equal(`${r.status} ${r.body?.error}`, '409 tap_required', text)
    }
    assert.equal((await a.get(id)).body.ask.status, 'open')
    assert.equal((await a.check({ scope: 'deploy', sha: SHA })).body.signed_approved, false)
    const m = mkMeta(w.now()), p = await a.propose(m)
    assert.equal((await w.phone.answer(p.body.ask_id, { text: 'b' })).status, 409)
    assert.equal((await a.status(m.id)).body.status, 'pending', 'typed text rejects no config proposal')
    assert.equal((await w.phone.answer(id, { option: 1 })).status, 200)
    assert.equal((await w.phone.reanswer(id, { text: 'go' })).body.error, 'tap_required')
  })
})

test('a non-approve option needs no signature; on a config ask the reject option also rejects the proposal', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const d = await postSigned(w, a, DEPLOY())
    const r = await w.phone.answer(d.id, { option: 1 })
    assert.equal(r.status, 200)
    assert.equal(r.body.ask.signed_verified, false)
    assert.equal((await a.check({ scope: 'deploy', sha: SHA })).body.signed_approved, false)
    const m = mkMeta(w.now()), p = await a.propose(m)
    assert.equal((await w.phone.answer(p.body.ask_id, { option: 1 })).status, 200)
    assert.equal((await a.status(m.id)).body.status, 'rejected')
  })
})

test('replay: the same assertion on the same ask is refused, a stale counter is refused on another ask', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const x = await postSigned(w, a, DEPLOY()), y = await postSigned(w, a, DEPLOY({ target: { project: PROJ, sha: SHA2 } }))
    const forX = w.sign(x.ask.signed.challenge)        // counter n
    const forY = w.sign(y.ask.signed.challenge)        // counter n + 1
    assert.equal((await w.phone.answer(y.id, { option: 0, assertion: forY })).status, 200)
    const late = await w.phone.answer(x.id, { option: 0, assertion: forX })   // valid signature, but the counter did not advance
    assert.equal(late.status, 401)
    assert.equal((await w.phone.view(x.id)).status, 'open')
    // replay on the answered ask
    const again = await w.phone.answer(y.id, { option: 0, assertion: forY })
    assert.equal(again.status, 409)
    assert.equal((await w.phone.view(y.id)).status, 'answered')
    // a fresh signature for x works
    assert.equal((await approveWith(w, x.id, x.ask.signed.challenge)).status, 200)
  })
})

test('reanswer: refused (409 signed_final) after a verified signature; the approve option still needs the signature otherwise', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const x = await postSigned(w, a, DEPLOY())
    assert.equal((await approveWith(w, x.id, x.ask.signed.challenge)).status, 200)
    const fin = await w.phone.reanswer(x.id, { option: 1 })
    assert.equal(fin.status, 409)
    assert.equal(fin.body.error, 'signed_final')
    assert.equal((await w.phone.view(x.id)).answer_index, 0)

    const y = await postSigned(w, a, DEPLOY({ target: { project: PROJ, sha: SHA2 } }))
    assert.equal((await w.phone.answer(y.id, { option: 1 })).status, 200)
    const forged = await w.phone.reanswer(y.id, { option: 0 })
    assert.equal(forged.status, 403)
    assert.equal((await w.phone.view(y.id)).answer_index, 1)
    const signed = await w.phone.reanswer(y.id, { option: 0, assertion: w.sign(y.ask.signed.challenge) })
    assert.equal(signed.status, 200, JSON.stringify(signed.body))
    assert.equal(signed.body.ask.signed_verified, true)
  })
})

test('config: a signed approve for a proposal that is no longer pending is 409 not_pending and the ask is not approved', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const m = mkMeta(w.now()), p = await a.propose(m)
    w.advance(610_000)      // tier 1 lives 600 s; the card lives 60 s longer
    const r = await w.phone.answer(p.body.ask_id, { option: 0, assertion: w.sign(p.body.challenge) })
    assert.equal(r.status, 409, JSON.stringify(r.body))
    assert.equal(r.body.error, 'not_pending')
    const v = await w.phone.view(p.body.ask_id)
    assert.equal(v.status, 'open')
    assert.equal(v.signed_verified, false)
    assert.notEqual((await a.status(m.id)).body.status, 'approved')
  })
})

// ---- hub: config propose creates the card; the old page settles it ----

test('POST /v1/config/propose creates the signed card: ask_id in the body, blocking, short question, idempotent', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const m = mkMeta(w.now(), { summary: 'TEST_MOCK ' + 'long summary '.repeat(100) })
    const p = await a.propose(m)
    assert.equal(p.status, 200, JSON.stringify(p.body))
    assert.match(p.body.ask_id, /^ask_/)
    const v = await w.phone.view(p.body.ask_id)
    assert.equal(v.status, 'open')
    assert.equal(v.blocking, true)
    assert.equal(v.priority, 'high')
    assert.equal(v.about, 'config approval')
    assert.deepEqual(v.options, ['Approve with passkey', 'Reject'])
    assert.deepEqual([v.signed.approve, v.signed.reject], [0, 1])
    assert.ok(v.question.length <= 1000 && !v.question.includes('TEST_MOCK_line') && !v.question.includes('@@'), 'no diff in the question')
    assert.match(v.question, /tier 1/)
    assert.ok(Math.abs(v.expires_at - (m.created_at + 600) * 1000 - 60_000) < 5000, 'the card lives as long as the proposal (+60 s)')
    const again = await a.propose(m)
    assert.equal(again.status, 200)
    assert.equal(again.body.ask_id, p.body.ask_id)
    assert.equal((await w.phone.list()).filter(x => x.signed?.target === m.id).length, 1)
  })
})

test('a card that cannot be created (too many open asks) never fails the propose: ask_id null', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const ids = []
    for (let i = 0; i < 7; i++) { const p = await a.propose(mkMeta(w.now())); assert.equal(p.status, 200, JSON.stringify(p.body)); ids.push(p.body.ask_id) }
    assert.equal(ids.filter(Boolean).length, 5, 'the session cap is 5 open asks')
    assert.equal(ids[6], null)
  })
})

test('the old /v1/config/approve page settles the linked card (answered, verified); /v1/config/reject settles it as rejected', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const m1 = mkMeta(w.now()), m2 = mkMeta(w.now())
    const p1 = await a.propose(m1), p2 = await a.propose(m2)
    const ap = await w.phone.cfgApprove(m1.id, w.sign(p1.body.challenge))
    assert.equal(ap.status, 200, JSON.stringify(ap.body))
    const v1 = await w.phone.view(p1.body.ask_id)
    assert.equal(v1.status, 'answered')
    assert.equal(v1.answer_index, 0)
    assert.equal(v1.answered_by, 'phone')
    assert.equal(v1.signed_verified, true)
    assert.equal((await w.phone.cfgReject(m2.id)).status, 200)
    const v2 = await w.phone.view(p2.body.ask_id)
    assert.equal(v2.status, 'answered')
    assert.equal(v2.answer_index, 1)
    assert.equal(v2.signed_verified, false)
  })
})

// ---- hub: approval_check ----

test('deploy approval feeds approval_check for that project + sha + scope only; config approval never does', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev'), other = await w.agent('mac', 'dev')
    const plain = await a.check({ scope: 'deploy' })
    assert.equal(plain.body.approved, false)
    assert.ok(!('signed' in plain.body) && !('signed_approved' in plain.body), 'without sha nothing changes')
    assert.equal((await a.check({ sha: SHA })).status, 400, 'sha needs scope')
    assert.equal((await a.check({ sha: 'zz', scope: 'deploy' })).status, 400)

    const d = await postSigned(w, a, DEPLOY())
    assert.equal((await a.check({ scope: 'deploy', sha: SHA })).body.signed_approved, false, 'not yet')
    assert.equal((await approveWith(w, d.id, d.ask.signed.challenge)).status, 200)

    const hit = (await a.check({ scope: 'deploy', sha: SHA })).body
    assert.equal(hit.approved, true)
    assert.equal(hit.signed_approved, true)
    assert.equal(hit.signed.length, 1)
    assert.equal(hit.signed[0].ask_id, d.id)
    assert.equal(hit.signed[0].id, d.id)
    assert.deepEqual([hit.signed[0].scope, hit.signed[0].project, hit.signed[0].sha, hit.signed[0].branch], ['deploy', PROJ, SHA, null])
    assert.ok(hit.signed[0].approved_at > 0 && hit.signed[0].expires_at - hit.signed[0].approved_at === 12 * H)
    assert.equal((await a.check({ scope: 'deploy', sha: SHA.slice(0, 12) })).body.signed_approved, true, 'a prefix of the approved sha')
    assert.equal((await a.check({ scope: 'deploy', sha: SHA, project: `${PROJ}/wt-TEST_MOCK` })).body.signed_approved, true, 'a worktree below the project')
    for (const q of [{ scope: 'deploy', sha: SHA2 }, { scope: 'merge', sha: SHA }, { scope: 'deploy', sha: SHA, project: '/TEST_MOCK_other' }, { scope: 'deploy', sha: SHA, project: '/TEST_MOCK' }]) {
      const r = (await a.check(q)).body
      assert.equal(r.approved, false, JSON.stringify(q))
      assert.equal(r.signed_approved, false, JSON.stringify(q))
    }
    assert.equal((await other.check({ scope: 'deploy', sha: SHA })).body.signed_approved, false, 'another node never sees it')
    assert.equal((await a.check({ scope: 'deploy' })).body.approved, false, 'no sha: the standing view is unchanged')

    // the reverse: a config approval satisfies neither scope
    const m = mkMeta(w.now()), p = await a.propose(m)
    assert.equal((await approveWith(w, p.body.ask_id, p.body.challenge)).status, 200)
    assert.equal((await a.check({ scope: 'merge', sha: SHA })).body.signed_approved, false)
    assert.equal((await a.check({ scope: 'deploy', sha: SHA2 })).body.signed_approved, false)
    assert.equal((await a.check({ scope: 'merge', sha: SHA2 })).body.signed_approved, false)
  })
})

test('a deploy approval does not approve config, a merge approval does not satisfy deploy', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const m = mkMeta(w.now()), p = await a.propose(m)
    const mer = await postSigned(w, a, MERGE())
    assert.equal((await approveWith(w, mer.id, mer.ask.signed.challenge)).status, 200)
    assert.equal((await a.status(m.id)).body.status, 'pending')
    assert.equal((await a.check({ scope: 'merge', sha: SHA })).body.signed_approved, true)
    assert.equal((await a.check({ scope: 'merge', sha: SHA })).body.signed[0].branch, 'TEST_MOCK/feature')
    assert.equal((await a.check({ scope: 'deploy', sha: SHA })).body.signed_approved, false)
    assert.equal((await w.phone.view(p.body.ask_id)).status, 'open')
  })
})

test('consume=1 is single use', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const d = await postSigned(w, a, DEPLOY())
    assert.equal((await approveWith(w, d.id, d.ask.signed.challenge)).status, 200)
    assert.equal((await a.check({ scope: 'deploy', sha: SHA })).body.signed_approved, true, 'a plain check does not consume')
    assert.equal((await a.check({ scope: 'deploy', sha: SHA })).body.signed_approved, true)
    const used = (await a.check({ scope: 'deploy', sha: SHA, consume: '1' })).body
    assert.equal(used.signed_approved, true)
    assert.equal(used.signed[0].ask_id, d.id)
    assert.equal((await a.check({ scope: 'deploy', sha: SHA })).body.signed_approved, false)
    assert.equal((await a.check({ scope: 'deploy', sha: SHA, consume: '1' })).body.signed_approved, false)
    assert.ok(w.audit().some(e => e.action === 'signed.use' && e.target === d.id))
  })
})

test('a signed approval expires after 12 hours (injected clock)', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const d = await postSigned(w, a, MERGE())
    assert.equal((await approveWith(w, d.id, d.ask.signed.challenge)).status, 200)
    w.advance(11 * H + 59 * 60_000)
    assert.equal((await a.check({ scope: 'merge', sha: SHA })).body.signed_approved, true, 'still inside 12 h')
    w.advance(2 * 60_000)
    const r = (await a.check({ scope: 'merge', sha: SHA })).body
    assert.equal(r.signed_approved, false)
    assert.equal(r.approved, false)
  })
})

test('a signed ask posted with only the approve option gets a Reject from the hub, so the owner can refuse it', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const only = DEPLOY({ reject: undefined })
    const { id, ask, body } = await postSigned(w, a, only, { options: ['Approve'], dedupe_key: 'one' })
    assert.deepEqual(ask.options, ['Approve', 'Reject'])
    assert.equal(ask.signed.reject, 1)
    assert.equal((await a.ask({ signed: only, options: ['Approve'], dedupe_key: 'one' })).body.ask_id, id, 'the same post again is the same ask')
    const r = await w.phone.answer(id, { option: 1 })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal((await a.get(body.ask_id)).body.ask.answer, 'Reject')
    assert.equal((await a.check({ scope: 'deploy', sha: SHA })).body.signed_approved, false)
    const named = await postSigned(w, a, only, { options: ['Reject'], dedupe_key: 'two' })
    assert.deepEqual(named.ask.options, ['Reject', 'Do not approve'], 'an approve option already called Reject')
  })
})
