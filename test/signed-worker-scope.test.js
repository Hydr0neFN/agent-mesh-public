// Signed asks with scope `worker` (hub/signedask.js, hub/meshd.js, mcp/mesh-mcp.js refusal).
// Pure helpers (parseSigned, signedChallenge, matchSigned) plus real hub HTTP + passkey flow and MCP tool refusal.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { createAuthenticator } from './software-authenticator.js'
import { SCOPES, parseSigned, signedChallenge, matchSigned } from '../hub/signedask.js'

const HOST = 'phone.test', ORIGIN = `https://${HOST}`
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const PROJ = '/TEST_MOCK_worker_proj'
const SHA64 = 'a'.repeat(64)
const SHA40 = 'b'.repeat(40)
const WORKER = (o = {}) => ({
  scope: 'worker',
  target: { project: PROJ, sha: SHA64 },
  details: 'TEST_MOCK profile: read-write worker\nallow: git status',
  approve: 0,
  reject: 1,
  ...o,
})

let seq = 0

async function setup() {
  const { startHub } = await import('./helpers.js')
  let clock = Date.now()
  const h = await startHub({ nodes: NODES, now: () => clock })
  const hd = async (node, session) => {
    const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...(node === 'phone' ? { chat: true, poll_wait_s: 0 } : {}) })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return { 'x-mesh-token': r.body.token, 'x-mesh-session-id': `sid-${node}-${session}` }
  }
  const ph = await hd('phone', 'mobile')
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
      ask: (extra = {}) => call('POST', '/v1/asks', { session, question: 'TEST_MOCK enable worker?', dedupe_key: `kw${seq++}`, options: ['Approve', 'Reject'], blocking: true, ...extra }),
      get: id => call('GET', `/v1/asks/get?session=${session}&ask_id=${id}`),
      check: (q = {}) => call('GET', `/v1/standing/check?session=${session}&${new URLSearchParams({ project: PROJ, ...q })}`),
    }
  }
  const phone = {
    answer: (id, body) => h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id, ...body }, ph),
    list: async () => (await h.call('phone', 'GET', '/v1/chat/asks?session=mobile', undefined, ph)).body.asks,
    view: async id => (await phone.list()).find(a => a.ask_id === id),
  }
  const sign = (challenge, opts = {}) => { const g = auth.get({ challenge, origin: ORIGIN, rpId: HOST, ...opts }); return { id: g.id, ...g.response } }
  const audit = () => h.hub.audit.list(500).reverse()
  return { h, agent, phone, sign, audit, stop: () => h.stop() }
}
async function withWorld(fn) { const w = await setup(); try { return await fn(w) } finally { await w.stop() } }

// ---- (a) parseSigned ----

test('parseSigned: accepts valid worker and rejects invalid target, sha, project, details, extra keys', () => {
  assert.ok(SCOPES.includes('worker'))
  const ok = o => parseSigned({ options: ['Approve', 'Reject'], signed: o })
  const code = (o, body = {}) => { try { parseSigned({ options: ['Approve', 'Reject'], signed: o, ...body }) } catch (e) { return `${e.status} ${e.code}` } return 'no error' }

  assert.deepEqual(ok(WORKER()), {
    scope: 'worker',
    target: { project: PROJ, sha: SHA64 },
    details: 'TEST_MOCK profile: read-write worker\nallow: git status',
    approve: 0,
    reject: 1,
  })
  assert.equal(ok(WORKER({ details: 'a\u0007b\nc\u0000' })).details, 'ab\nc', 'control chars stripped, newline kept')
  assert.deepEqual(ok(WORKER({ approve: 1, reject: 0 })), {
    scope: 'worker',
    target: { project: PROJ, sha: SHA64 },
    details: 'TEST_MOCK profile: read-write worker\nallow: git status',
    approve: 1,
    reject: 0,
  })

  // rejections
  assert.equal(code(WORKER({ target: { project: PROJ, sha: SHA64, branch: 'main' } })), '400 bad_signed', 'branch key rejected')
  assert.equal(code(WORKER({ target: { project: PROJ, sha: 'abcdef0' } })), '400 bad_signed', 'short sha rejected')
  assert.equal(code(WORKER({ target: { project: PROJ, sha: 'abcdef012345' } })), '400 bad_signed', '12-hex sha rejected')
  assert.equal(code(WORKER({ target: { project: PROJ, sha: 'A'.repeat(64) } })), '400 bad_signed', 'uppercase sha rejected')
  assert.equal(code(WORKER({ target: { project: PROJ, sha: SHA40 } })), '400 bad_signed', '40-hex sha rejected')
  assert.equal(code(WORKER({ target: { project: 'rel/path', sha: SHA64 } })), '400 bad_signed', 'relative project rejected')
  assert.equal(code(WORKER({ target: { project: './proj', sha: SHA64 } })), '400 bad_signed', 'dot-relative project rejected')
  assert.equal(code({ scope: 'worker', target: { project: PROJ, sha: SHA64 }, approve: 0, reject: 1 }), '400 bad_signed', 'missing details rejected')
  assert.equal(code(WORKER({ details: null })), '400 bad_signed', 'null details rejected')
  assert.equal(code(WORKER({ details: '' })), '400 bad_signed', 'empty details rejected')
  assert.equal(code(WORKER({ details: '   \n\t ' })), '400 bad_signed', 'whitespace-only details rejected')
  assert.equal(code(WORKER({ details: '\u0007\u0000' })), '400 bad_signed', 'empty after cleaning rejected')
  assert.equal(code(WORKER({ details: 'x'.repeat(4001) })), '400 bad_signed', 'oversized details rejected')
  assert.equal(code(WORKER({ extra: 1 })), '400 bad_signed', 'extra key on signed rejected')
  assert.equal(code(WORKER({ target: { project: PROJ, sha: SHA64, extra: 1 } })), '400 bad_signed', 'extra key on target rejected')
})

// ---- (b) signedChallenge ----

test('signedChallenge: worker matches documented length-prefixed field order (branch is empty)', () => {
  const f = s => { const b = Buffer.from(s, 'utf8'), l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]) }
  const input = {
    ask_id: 'ask_TESTMOCKW',
    scope: 'worker',
    target: { project: PROJ, sha: SHA64 },
    details: 'TEST_MOCK profile details 中',
    nonce: 'c'.repeat(32),
  }
  const want = crypto.createHash('sha256').update(Buffer.concat([
    'MESH-SIGNED-ASK-V1', 'ask_TESTMOCKW', 'worker', PROJ, SHA64, '', 'TEST_MOCK profile details 中', 'c'.repeat(32),
  ].map(f))).digest().toString('base64url')
  assert.equal(signedChallenge(input), want)
  assert.match(want, /^[A-Za-z0-9_-]{43}$/)
  for (const k of ['ask_id', 'scope', 'details', 'nonce']) assert.notEqual(signedChallenge({ ...input, [k]: input[k] + 'x' }), want, k)
  for (const k of ['project', 'sha']) assert.notEqual(signedChallenge({ ...input, target: { ...input.target, [k]: input.target[k] + 'x' } }), want, k)
})

// ---- (c) HTTP: worker ask post, sign, wrong signature, session view ----

test('HTTP: worker signed ask verifies passkey signature, rejects wrong signature, records audit', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const r = await a.ask({ signed: WORKER() })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const id = r.body.ask_id
    const pv = await w.phone.view(id)
    assert.equal(pv.signed.scope, 'worker')
    assert.deepEqual(pv.signed.target, { project: PROJ, sha: SHA64 })
    assert.equal(pv.signed.details, WORKER().details)
    assert.equal(pv.signed_verified, false)

    // wrong signature stays unverified
    const badSig = await w.phone.answer(id, { option: 0, assertion: w.sign(pv.signed.challenge, { tamper: true }) })
    assert.equal(badSig.status, 401)
    const afterBad = (await a.get(id)).body.ask
    assert.equal(afterBad.status, 'open')
    assert.equal(afterBad.signed_verified, false)

    // valid signature approves
    const ok = await w.phone.answer(id, { option: 0, assertion: w.sign(pv.signed.challenge) })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.ask.signed_verified, true)
    assert.equal(ok.body.ask.answer_index, 0)

    const sv = (await a.get(id)).body.ask
    assert.equal(sv.signed_verified, true)
    assert.equal(sv.answer_index, sv.signed.approve)
    assert.deepEqual(sv.signed, { scope: 'worker', target: { project: PROJ, sha: SHA64 }, approve: 0, reject: 1 })
    assert.ok(w.audit().some(e => e.action === 'ask.sign' && e.target === id && e.result === `worker ${PROJ}`))
  })
})

// ---- (d) matchSigned / approval_check ----

test('matchSigned: verified worker ask never satisfies deploy, merge, or worker', () => {
  const now = Date.now()
  const verifiedWorker = {
    kind: 'ask',
    ask_id: 'ask_worker_1',
    from_node: 'pc',
    answer_index: 0,
    signed: { scope: 'worker', target: { project: PROJ, sha: SHA64 }, details: 'd', approve: 0, reject: 1 },
    signed_approval: { credential_id: 'cred', approved_at: now - 1000, used_at: null },
  }
  assert.deepEqual(matchSigned([verifiedWorker], { node: 'pc', scope: 'deploy', sha: SHA64, project: PROJ, t: now }), [])
  assert.deepEqual(matchSigned([verifiedWorker], { node: 'pc', scope: 'merge', sha: SHA64, project: PROJ, t: now }), [])
  assert.deepEqual(matchSigned([verifiedWorker], { node: 'pc', scope: 'worker', sha: SHA64, project: PROJ, t: now }), [])
})

test('HTTP approval_check: deploy and merge return nothing for a verified worker ask', async () => {
  await withWorld(async w => {
    const a = await w.agent('pc', 'dev')
    const r = await a.ask({ signed: WORKER() })
    assert.equal(r.status, 200)
    const pv = await w.phone.view(r.body.ask_id)
    assert.equal((await w.phone.answer(r.body.ask_id, { option: 0, assertion: w.sign(pv.signed.challenge) })).status, 200)

    for (const scope of ['deploy', 'merge']) {
      const chk = await a.check({ scope, sha: SHA64 })
      assert.equal(chk.status, 200)
      assert.equal(chk.body.approved, false)
      assert.equal(chk.body.signed_approved, false)
      assert.deepEqual(chk.body.signed, [])
    }
    const wchk = await a.check({ scope: 'worker', sha: SHA64 })
    assert.equal(wchk.status, 400)
    assert.equal(wchk.body.error, 'bad_scope')
  })
})

// ---- (e) MCP ask_post refuses scope worker ----

test('MCP ask_post refuses signed scope worker', async () => {
  const { startMesh, startSession } = await import('./acceptance/helpers.js')
  const m = await startMesh({ nodes: { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }, pages: false, proxyNodes: ['pc'] })
  try {
    const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
    try {
      const r = await s.call('ask_post', {
        question: 'TEST_MOCK enable worker?',
        dedupe_key: 'worker-mcp-refusal',
        options: ['Approve', 'Reject'],
        signed: WORKER(),
      })
      assert.equal(r.isError, true)
      assert.match(r.text, /signed\.scope must be "config", "deploy" or "merge"/)
    } finally {
      await s.close()
    }
  } finally {
    await m.stop()
  }
})
