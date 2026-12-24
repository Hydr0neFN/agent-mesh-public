// Scoped (DeepSeek) tokens: issue behind the per-node issuer secret, the deny-by-default route list, the forced
// parent identity, expiry / renew / revoke, the per-node grant cap, and the in-memory-only lifetime.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { sha256 } from '../hub/conversations.js'
import { SCOPED_TOOLS, SCOPED_ROUTES, DENIED_TOOLS } from '../hub/scoped.js'

const NODES = {
  pc: { trust: 'ask-human', ds_issuer_sha256: sha256('issuer-secret') },
  mac: { trust: 'auto', ds_issuer_sha256: sha256('mac-secret') },
  pi: { trust: 'read-only' },
}
const ISSUER = { 'x-mesh-issuer': 'issuer-secret' }
const MAC_ISSUER = { 'x-mesh-issuer': 'mac-secret' }
const scope = token => ({ 'x-mesh-scope-token': token })
const sessionHdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

async function withHub(opts, fn) {
  const h = await startHub({ nodes: NODES, ...opts })
  try { return await fn(h) } finally { await h.stop() }
}

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}

async function issue(h, node, session, body = {}, headers = ISSUER) {
  const r = await h.call(node, 'POST', '/v1/scoped/issue', { job_id: 'job1', session, ...body }, headers)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}

test('scoped: issuing needs the node issuer secret', async () => {
  await withHub({}, async h => {
    await reg(h, 'pc', 'dev')
    const missing = await h.call('pc', 'POST', '/v1/scoped/issue', { job_id: 'job1', session: 'dev' })
    assert.equal(missing.status, 403)
    assert.equal(missing.body.error, 'bad_issuer')
    const wrong = await h.call('pc', 'POST', '/v1/scoped/issue', { job_id: 'job1', session: 'dev' }, { 'x-mesh-issuer': 'nope' })
    assert.equal(wrong.status, 403)
    assert.equal(wrong.body.error, 'bad_issuer')
    assert.ok(h.hub.audit.list(100).some(e => e.action === 'scoped.issuer_refused' && e.who === 'pc'))
    // a node without ds_issuer_sha256 never issues
    await reg(h, 'pi', 'sensor')
    const pi = await h.call('pi', 'POST', '/v1/scoped/issue', { job_id: 'job1', session: 'sensor' }, MAC_ISSUER)
    assert.equal(pi.status, 403)
    assert.equal(pi.body.error, 'issuer_not_configured')
    // an unknown parent session is refused
    const ghost = await h.call('pc', 'POST', '/v1/scoped/issue', { job_id: 'job1', session: 'ghost' }, ISSUER)
    assert.equal(ghost.status, 404)
    assert.equal(ghost.body.error, 'unknown_session')
    // a scoped token cannot manage grants (nor reach any other non-listed route)
    const g = await issue(h, 'pc', 'dev')
    for (const p of ['/v1/scoped/issue', '/v1/scoped/renew', '/v1/scoped/revoke']) {
      const r = await h.call('pc', 'POST', p, { job_id: 'job2', session: 'dev', grant_id: g.grant_id }, scope(g.token))
      assert.equal(r.status, 403, p)
      assert.equal(r.body.error, 'scope_denied', p)
    }
    // issue / deny are audited; a token or the issuer secret is never written there
    const audit = h.hub.audit.list(200)
    assert.ok(audit.some(e => e.action === 'scoped.issue' && e.target === g.grant_id && e.result === 'job=job1'))
    assert.ok(audit.some(e => e.action === 'scoped.denied' && e.target === 'POST /v1/scoped/issue' && e.result === 'job=job1'))
    assert.ok(!audit.some(e => JSON.stringify(e).includes(g.token) || JSON.stringify(e).includes('issuer-secret')))
  })
})

test('scoped: the token acts as the parent session with the identity forced to ds/<job_id>', async () => {
  await withHub({}, async h => {
    const dev = await reg(h, 'pc', 'dev')
    const g = await issue(h, 'pc', 'dev', { project: '/work/a' })
    assert.match(g.token, /^mst_[A-Za-z0-9_-]{40,}$/)
    assert.deepEqual(g.tools, SCOPED_TOOLS)
    assert.equal(SCOPED_ROUTES.get('GET /v1/status'), 'mesh_status')
    assert.deepEqual(DENIED_TOOLS, ['mesh_send', 'mesh_reply', 'mesh_publish', 'mesh_unpublish'])

    // GET: the query session is ignored (the grant's session and as_agent are set instead)
    const sent = await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'hi' })
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    const st = await h.call('pc', 'GET', `/v1/status?session=someone-else&msg_id=${sent.body.msg_id}`, undefined, scope(g.token))
    assert.equal(st.status, 200, JSON.stringify(st.body))
    assert.equal(st.body.state, 'queued')

    // POST /v1/asks: from_agent / from_role / session / project come from the grant, not the body
    const a = await h.call('pc', 'POST', '/v1/asks', { session: 'someone-else', from_agent: 'main', question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], project: '/elsewhere' }, scope(g.token))
    assert.equal(a.status, 200, JSON.stringify(a.body))
    assert.equal(a.body.ask.from_agent, 'ds/job1')
    assert.equal(a.body.ask.from_role, 'executor')
    assert.equal(a.body.ask.from_session, 'dev')
    assert.equal(a.body.ask.project, '/work/a')
    assert.equal(a.body.ask.mine, true)
    const list = await h.call('pc', 'GET', '/v1/asks?scope=project', undefined, scope(g.token))
    assert.equal(list.status, 200, JSON.stringify(list.body))
    assert.ok(list.body.asks.some(x => x.ask_id === a.body.ask_id))

    // POST /v1/reports: from_agent / from_name / from_session are forced
    const rep = await h.call('pc', 'POST', '/v1/reports', { title: 'job report', body: 'done', from_agent: 'main', session: 'someone-else' }, scope(g.token))
    assert.equal(rep.status, 200, JSON.stringify(rep.body))
    const stored = fs.readFileSync(path.join(h.dataDir, 'reports.jsonl'), 'utf8').trim().split('\n')
      .map(l => JSON.parse(l)).map(e => e.report).find(r => r.report_id === rep.body.report_id)
    assert.equal(stored.from_agent, 'ds/job1')
    assert.equal(stored.from_name, 'ds/job1')
    assert.equal(stored.from_session, 'dev')

    // POST /v1/tasks/add: as_agent is forced too, so the list store sees a sub-agent (which may not add)
    const add = await h.call('pc', 'POST', '/v1/tasks/add', { session: 'someone-else', as_agent: 'main', project: '/work/a', title: 'x' }, scope(g.token))
    assert.equal(add.status, 403, JSON.stringify(add.body))
    assert.match(add.body.message, /sub-agent/)
    // the parent can list work owned by ds/job1, which the scoped token may then close (same forced as_agent)
    const own = await h.call('pc', 'POST', '/v1/tasks/add', { session: 'dev', project: '/work/a', title: 'step', owner: 'ds/job1' }, sessionHdr(dev))
    assert.equal(own.status, 200, JSON.stringify(own.body))
    const done = await h.call('pc', 'POST', '/v1/tasks/done', { session: 'someone-else', id: own.body.item.id }, scope(g.token))
    assert.equal(done.status, 200, JSON.stringify(done.body))
    assert.equal(done.body.list.items.find(i => i.id === own.body.item.id).status, 'done')
  })
})

test('scoped: everything outside SCOPED_ROUTES is denied', async () => {
  await withHub({}, async h => {
    await reg(h, 'pc', 'dev')
    const g = await issue(h, 'pc', 'dev')
    const denied = [
      ['POST', '/v1/send', { to: 'pc/dev', text: 'x' }],
      ['POST', '/v1/reply', { msg_id: 'm', text: 'x' }],
      ['POST', '/v1/pages', { slug: 's', title: 't', body: 'b' }],
      ['DELETE', '/v1/pages/s'],
      ['POST', '/v1/read', { msg_id: 'm' }],
      ['GET', '/v1/blob?blob_id=b1'],
      ['POST', '/v1/upload'],
      ['POST', '/v1/asks/consume', { ask_id: 'ask_aaaaaaaa' }],
      ['POST', '/v1/asks/withdraw', { ask_id: 'ask_aaaaaaaa' }],
      ['POST', '/v1/tasks/handoff', { to: 'pc/dev' }],
      ['POST', '/v1/register', { session: 'x' }],
      ['POST', '/v1/scoped/issue', { job_id: 'job2', session: 'dev' }],
    ]
    for (const [method, p, body] of denied) {
      const r = await h.call('pc', method, p, body, scope(g.token))
      assert.equal(r.status, 403, `${method} ${p}`)
      assert.equal(r.body.error, 'scope_denied', `${method} ${p}`)
    }
    assert.equal(h.hub.audit.list(200).filter(e => e.action === 'scoped.denied').length, denied.length)
  })
})

test('scoped: invalid, foreign and cross-node tokens', async () => {
  await withHub({}, async h => {
    const dev = await reg(h, 'pc', 'dev')
    const bad = await h.call('pc', 'GET', '/v1/peers', undefined, scope('mst_nope'))
    assert.equal(bad.status, 401)
    assert.equal(bad.body.error, 'bad_scope_token')
    const g = await issue(h, 'pc', 'dev')
    // a valid parent session token does not widen a scoped call: the scope gate wins
    const both = await h.call('pc', 'POST', '/v1/send', { to: 'pc/dev', text: 'x' }, { ...scope(g.token), ...sessionHdr(dev) })
    assert.equal(both.status, 403)
    assert.equal(both.body.error, 'scope_denied')
    // the token is bound to the node it was issued to (no hint for another node)
    const foreign = await h.call('mac', 'GET', '/v1/peers', undefined, scope(g.token))
    assert.equal(foreign.status, 401)
    assert.equal(foreign.body.error, 'bad_scope_token')
    assert.equal((await h.call('pc', 'GET', '/v1/peers', undefined, scope(g.token))).status, 200)
  })
})

test('scoped: expiry, renew up to the 6 h absolute max, revoke, and grant ownership', async () => {
  const clock = { t: 5_000_000 }
  await withHub({ now: () => clock.t }, async h => {
    await reg(h, 'pc', 'dev')
    await reg(h, 'mac', 'build')
    const g = await issue(h, 'pc', 'dev', { ttl_s: 60 })
    assert.equal(g.expires_at, clock.t + 60_000)
    assert.equal((await h.call('pc', 'GET', '/v1/peers', undefined, scope(g.token))).status, 200)
    clock.t += 60_000     // past the ttl: expiry is checked on every lookup
    assert.equal((await h.call('pc', 'GET', '/v1/peers', undefined, scope(g.token))).status, 401)
    const renewExpired = await h.call('pc', 'POST', '/v1/scoped/renew', { grant_id: g.grant_id }, ISSUER)
    assert.equal(renewExpired.status, 410)
    assert.equal(renewExpired.body.error, 'grant_expired')

    const g2 = await issue(h, 'pc', 'dev', { ttl_s: 1800 })
    const absMax = clock.t + 6 * 3600_000
    let renewed = null
    for (let i = 0; i < 20; i++) {
      clock.t += 1_799_000       // just before the current expiry
      const r = await h.call('pc', 'POST', '/v1/scoped/renew', { grant_id: g2.grant_id, ttl_s: 1800 }, ISSUER)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      renewed = r.body.expires_at
      if (renewed === absMax) break
    }
    assert.equal(renewed, absMax)     // renew never goes past issue + 6 h
    clock.t = absMax
    assert.equal((await h.call('pc', 'GET', '/v1/peers', undefined, scope(g2.token))).status, 401)

    const g3 = await issue(h, 'pc', 'dev')
    const rv = await h.call('pc', 'POST', '/v1/scoped/revoke', { grant_id: g3.grant_id }, ISSUER)
    assert.equal(rv.status, 200)
    assert.deepEqual(rv.body, { ok: true })
    assert.equal((await h.call('pc', 'GET', '/v1/peers', undefined, scope(g3.token))).status, 401)
    assert.equal((await h.call('pc', 'POST', '/v1/scoped/revoke', { grant_id: g3.grant_id }, ISSUER)).status, 200)   // idempotent
    assert.equal((await h.call('pc', 'POST', '/v1/scoped/renew', { grant_id: g3.grant_id }, ISSUER)).status, 410)
    assert.ok(h.hub.audit.list(200).some(e => e.action === 'scoped.revoke' && e.target === g3.grant_id && e.result === 'job=job1'))

    // another node's grant id is unknown
    const g4 = await issue(h, 'pc', 'dev')
    const otherRenew = await h.call('mac', 'POST', '/v1/scoped/renew', { grant_id: g4.grant_id }, MAC_ISSUER)
    assert.equal(otherRenew.status, 404)
    assert.equal(otherRenew.body.error, 'unknown_grant')
    const otherRevoke = await h.call('mac', 'POST', '/v1/scoped/revoke', { grant_id: g4.grant_id }, MAC_ISSUER)
    assert.equal(otherRevoke.status, 404)
    assert.equal(otherRevoke.body.error, 'unknown_grant')
  })
})

test('scoped: job_id, the ttl clamp and the per-node grant cap', async () => {
  const clock = { t: 9_000_000 }
  await withHub({ now: () => clock.t }, async h => {
    await reg(h, 'pc', 'dev')
    await reg(h, 'mac', 'build')
    for (const job_id of ['bad job!', '', 'x'.repeat(49)]) {
      const r = await h.call('pc', 'POST', '/v1/scoped/issue', { job_id, session: 'dev' }, ISSUER)
      assert.equal(r.status, 400, JSON.stringify(job_id))
      assert.equal(r.body.error, 'bad_job_id')
    }
    const clamped = await issue(h, 'pc', 'dev', { ttl_s: 99_999 })
    assert.equal(clamped.expires_at, clock.t + 1_800_000)
    for (let i = 0; i < 19; i++) await issue(h, 'pc', 'dev', { job_id: `job${i}` })
    const over = await h.call('pc', 'POST', '/v1/scoped/issue', { job_id: 'job20', session: 'dev' }, ISSUER)
    assert.equal(over.status, 429)
    assert.equal(over.body.error, 'too_many_grants')
    // the cap is per node
    assert.match((await issue(h, 'mac', 'build', {}, MAC_ISSUER)).token, /^mst_/)
    // revoking one frees a slot
    const rv = await h.call('pc', 'POST', '/v1/scoped/revoke', { grant_id: clamped.grant_id }, ISSUER)
    assert.equal(rv.status, 200)
    assert.match((await issue(h, 'pc', 'dev')).token, /^mst_/)
  })
})

test('scoped: a re-registered parent session (new session id) invalidates the grant', async () => {
  await withHub({}, async h => {
    const dev = await reg(h, 'pc', 'dev')
    const g = await issue(h, 'pc', 'dev')
    assert.equal((await h.call('pc', 'GET', '/v1/asks', undefined, scope(g.token))).status, 200)
    const again = await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-pc-dev-2', previous_session_id: dev.session_id, supersede: true })
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.notEqual(again.body.session_id, dev.session_id)
    const r = await h.call('pc', 'GET', '/v1/asks', undefined, scope(g.token))
    assert.equal(r.status, 401)
    assert.equal(r.body.error, 'bad_scope_token')
  })
})

test('scoped: a scoped call is not parent token activity (the stale-session sweep still drops it)', async () => {
  const clock = { t: 1_000_000 }
  await withHub({ now: () => clock.t, config: { session_ttl_hours: 0.001 } }, async h => {     // 3.6 s
    await reg(h, 'pc', 'dev')
    const g = await issue(h, 'pc', 'dev')
    clock.t += 3000
    assert.equal((await h.call('pc', 'GET', '/v1/asks', undefined, scope(g.token))).status, 200)
    clock.t += 1000      // 4 s since the registration: past the session ttl unless the scoped call counted as activity
    h.hub.sweep()
    const r = await h.call('pc', 'GET', '/v1/asks', undefined, scope(g.token))
    assert.equal(r.status, 401)
    assert.equal(r.body.error, 'bad_scope_token')
  })
})

test('scoped: grants live in memory only (a hub restart forgets them)', async () => {
  const dataDir = tmpDir()
  const h1 = await startHub({ nodes: NODES, dataDir })
  let token
  try {
    await reg(h1, 'pc', 'dev')
    token = (await issue(h1, 'pc', 'dev')).token
  } finally { await h1.stop() }
  const h2 = await startHub({ nodes: NODES, dataDir })
  try {
    const r = await h2.call('pc', 'GET', '/v1/peers', undefined, scope(token))
    assert.equal(r.status, 401)
    assert.equal(r.body.error, 'bad_scope_token')
  } finally { await h2.stop() }
})
