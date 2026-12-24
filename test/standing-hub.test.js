// Standing approvals on the hub (hub/standing.js + the check route in hub/meshd.js), real hub, real passkey session
// (software authenticator): create needs a fresh assertion, revoke and list a passkey session, the agent side only
// reads (GET /v1/standing/check), every check is audited, records survive a restart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const H = 3600_000
const P = '/home/o/repo'
const enc = encodeURIComponent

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
  async function reauth() {
    const r1 = await rq('POST', '/chat/reauth', { body: {}, cookie })
    const g = auth.get({ challenge: r1.body.options.challenge, origin: ORIGIN, rpId: HOST })
    return rq('POST', '/chat/reauth', { body: { challenge_id: r1.body.challenge_id, response: { id: g.id, ...g.response } }, cookie })
  }
  // an agent session of a node (what the MCP server is)
  async function agent(node, session) {
    const reg = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}` })
    assert.equal(reg.status, 200, JSON.stringify(reg.body))
    const hd = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': `sid-${node}-${session}` }
    return {
      headers: hd,
      check: (project, scope) => h.call(node, 'GET', `/v1/standing/check?session=${session}&project=${enc(project)}${scope ? `&scope=${scope}` : ''}`, undefined, hd),
      call: (method, p, body) => h.call(node, method, p, body, hd),
    }
  }
  const audit = () => h.hub.audit.list(500).reverse()     // oldest first
  const create = body => phone('POST', '/v1/standing/create', body)
  return { h, rq, phone, cookie, reauth, agent, audit, create, advance: ms => { clock += ms }, now: () => clock, stop: () => h.stop() }
}

test('create: a stale session gets 403 fresh_assertion_required and nothing is stored; a step-up makes it work; audit row carries the id', async () => {
  const x = await setup()
  try {
    assert.equal((await x.rq('POST', '/v1/standing/create', { body: { project: P, scope: ['merge'] } })).status, 401, 'no passkey session')
    x.advance(6 * 60_000)    // the login is no longer fresh
    const denied = await x.create({ project: P, scope: ['merge'] })
    assert.equal(denied.status, 403)
    assert.equal(denied.body.error, 'fresh_assertion_required')
    assert.deepEqual((await x.phone('GET', '/v1/standing/list')).body.records, [])
    assert.equal(x.audit().some(e => e.action === 'standing.create'), false)

    assert.equal((await x.reauth()).status, 200)
    const ok = await x.create({ project: `${P}/`, scope: ['merge', 'deploy'], hours: 4 })
    assert.equal(ok.status, 200, ok.text)
    assert.equal(ok.body.ok, true)
    const rec = ok.body.record
    assert.match(rec.id, /^sa_[a-z0-9]{6,40}$/)
    assert.equal(rec.project, P)
    assert.deepEqual(rec.scope, ['merge', 'deploy'])
    assert.equal(rec.expires_at, rec.created_at + 4 * H)
    assert.equal(rec.status, 'live')
    assert.equal(rec.created_by, 'phone')
    const row = x.audit().find(e => e.action === 'standing.create')
    assert.equal(row.target, rec.id)
    assert.equal(row.who, 'phone:my-phone')
    assert.equal(row.result, `${P}|merge,deploy|${rec.expires_at}`)

    // default hours
    assert.equal((await x.create({ project: '/p/two', scope: ['deploy'] })).body.record.expires_at - x.now(), 12 * H)
    // cross-site POST is refused like every state-changing phone route
    assert.equal((await x.rq('POST', '/v1/standing/create', { body: { project: P, scope: ['merge'] }, cookie: x.cookie, origin: 'https://evil.test' })).status, 403)
  } finally { await x.stop() }
})

test('create: bad input is 400 with a code; hours above 72 or at 0 are refused; caps are 409', async () => {
  const x = await setup()
  try {
    const bad = [
      [{ scope: ['merge'] }, 'bad_project'], [{ project: '/', scope: ['merge'] }, 'bad_project'], [{ project: 'C:/', scope: ['merge'] }, 'bad_project'],
      [{ project: P }, 'bad_scope'], [{ project: P, scope: [] }, 'bad_scope'], [{ project: P, scope: ['credentials'] }, 'bad_scope'], [{ project: P, scope: ['merge', 'merge'] }, 'bad_scope'],
      [{ project: P, scope: ['merge'], hours: 0 }, 'bad_hours'], [{ project: P, scope: ['merge'], hours: -3 }, 'bad_hours'], [{ project: P, scope: ['merge'], hours: 73 }, 'bad_hours'],
      [{ project: P, scope: ['merge'], hours: '5' }, 'bad_hours'], [{ project: P, scope: ['merge'], hours: null }, null],
    ]
    for (const [body, err] of bad) {
      const r = await x.create(body)
      if (err) { assert.equal(r.status, 400, JSON.stringify(body)); assert.equal(r.body.error, err, JSON.stringify(body)) } else assert.equal(r.status, 200, 'null hours = default')
    }
    assert.equal((await x.create({ project: P, scope: ['merge'], hours: 72 })).status, 200)
    for (let i = 0; i < 8; i++) assert.equal((await x.create({ project: P, scope: ['merge'] })).status, 200)   // 1 (null hours) + 1 + 8 = 10 live
    const full = await x.create({ project: P, scope: ['merge'] })
    assert.equal(full.status, 409)
    assert.equal(full.body.error, 'too_many_standing')
    assert.ok(x.audit().some(e => e.action === 'standing.create' && e.result === 'bad_hours'), 'refusals are audited too')
  } finally { await x.stop() }
})

test('agents cannot create, revoke or list: the agent token on any standing route other than check is 404 on the tailnet listener, 401 on the passkey origin', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'dev')
    const made = (await x.create({ project: P, scope: ['merge'] })).body.record
    for (const [m, p, body] of [
      ['POST', '/v1/standing/create', { session: 'dev', project: P, scope: ['merge', 'deploy'], hours: 72 }],
      ['POST', '/v1/standing/revoke', { session: 'dev', id: made.id }],
      ['GET', '/v1/standing/list', undefined],
      ['POST', '/v1/standing/check', { session: 'dev', project: P }],
      ['POST', '/v1/standing/extend', { session: 'dev', id: made.id, hours: 72 }],
      ['PATCH', `/v1/standing/${made.id}`, { hours: 72 }],
    ]) {
      const r = await a.call(m, p, body)
      assert.ok([404, 405].includes(r.status), `${m} ${p} -> ${r.status}`)
      // the passkey origin with the agent's headers but no cookie
      const q = await x.rq(m, p, { body })
      assert.ok(q.status === 401 || q.status === 404, `${m} ${p} remote -> ${q.status}`)
    }
    // the phone node itself, on the tailnet listener, has no phone routes either (the phone uses the passkey origin only)
    assert.equal((await x.h.call('my-phone', 'POST', '/v1/standing/create', { project: P, scope: ['merge'] })).status, 404)
    assert.equal((await x.h.call('my-phone', 'POST', '/v1/standing/revoke', { id: made.id })).status, 404)
    // and the check route is not on the passkey origin
    assert.equal((await x.phone('GET', `/v1/standing/check?session=dev&project=${enc(P)}`)).status, 404)
    assert.equal((await a.check(P, 'merge')).body.record.id, made.id, 'untouched')
    assert.equal(x.audit().filter(e => e.action === 'standing.create').length, 1)
  } finally { await x.stop() }
})

test('check: approved / wrong scope / wrong project / worktree below / sibling prefix; every answer is audited (use with the record id, check none)', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'dev')
    const none = await a.check(P, 'merge')
    assert.equal(none.status, 200, JSON.stringify(none.body))
    assert.deepEqual([none.body.approved, none.body.record, none.body.records], [false, null, []])

    const rec = (await x.create({ project: P, scope: ['merge'], hours: 2 })).body.record
    const yes = await a.check(P, 'merge')
    assert.equal(yes.body.approved, true)
    assert.equal(yes.body.scope, 'merge')
    assert.equal(yes.body.project, P)
    assert.equal(yes.body.record.id, rec.id)
    assert.equal(yes.body.record.standing, true)
    assert.equal(yes.body.record.remaining_s, 2 * 3600)
    assert.match(yes.body.record.rule, /merge\/deploy of this project only; never credentials, destructive data operations or security settings/)
    assert.deepEqual(yes.body.records.map(r => r.id), [rec.id])

    assert.equal((await a.check(P)).body.approved, true, 'no scope = any live record of the project')
    assert.equal((await a.check(P, 'deploy')).body.approved, false, 'wrong scope')
    assert.equal((await a.check('/home/o/other', 'merge')).body.approved, false, 'wrong project')
    assert.equal((await a.check('/home/o/repo2', 'merge')).body.approved, false, 'sibling with the same prefix')
    assert.equal((await a.check('/home/o', 'merge')).body.approved, false, 'parent')
    assert.equal((await a.check(`${P}/.claude/wt/task13`, 'merge')).body.approved, true, 'a worktree below the repo')
    assert.equal((await a.check(P.replace(/\//g, '\\'), 'merge')).body.approved, true, 'backslashes')
    assert.equal((await a.check(P.toUpperCase(), 'merge')).body.approved, false, 'a POSIX path is case-sensitive')

    const bad = await a.check(P, 'rm')
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error, 'bad_scope')
    assert.equal((await x.h.call('pc', 'GET', '/v1/standing/check?session=dev&scope=merge', undefined, a.headers)).status, 400, 'project required')
    assert.equal((await x.h.call('pc', 'GET', `/v1/standing/check?session=dev&project=${enc(P)}`)).status, 401, 'no token')
    assert.equal((await x.h.call('pc', 'GET', `/v1/standing/check?session=nobody&project=${enc(P)}`, undefined, a.headers)).status >= 400, true, 'not this session')

    const log = x.audit().filter(e => e.action.startsWith('standing.') && e.action !== 'standing.create')
    const use = log.filter(e => e.action === 'standing.use')
    assert.ok(use.length >= 4)
    assert.ok(use.every(e => e.target === rec.id && e.who === 'pc/dev'), 'use rows carry the record id and the caller')
    assert.match(use[0].result, /^merge \/home\/o\/repo by pc\/dev$/)
    const miss = log.filter(e => e.action === 'standing.check')
    assert.ok(miss.length >= 5)
    assert.ok(miss.every(e => e.target === '' && e.result.startsWith('none ')), JSON.stringify(miss[0]))
    // a node only sees its own caller identity in the row
    const b = await x.agent('mac', 'dev')
    await b.check(P, 'merge')
    assert.equal(x.audit().at(-1).who, 'mac/dev')
  } finally { await x.stop() }
})

test('revoke: effective for the next check at once; works without a fresh assertion; idempotent; 404 / 409 / 400; audited', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'dev')
    const rec = (await x.create({ project: P, scope: ['merge'], hours: 1 })).body.record
    const short = (await x.create({ project: '/p/short', scope: ['deploy'], hours: 0.01 })).body.record
    assert.equal((await a.check(P, 'merge')).body.approved, true)
    x.advance(6 * 60_000)       // the session is no longer fresh: revoking only reduces authority
    assert.equal((await x.create({ project: P, scope: ['merge'] })).status, 403)
    const rv = await x.phone('POST', '/v1/standing/revoke', { id: rec.id })
    assert.equal(rv.status, 200, rv.text)
    assert.equal(rv.body.record.status, 'revoked')
    assert.equal((await a.check(P, 'merge')).body.approved, false, 'effective at once')
    const rv2 = await x.phone('POST', '/v1/standing/revoke', { id: rec.id })
    assert.equal(rv2.status, 200, 'idempotent')
    assert.equal(x.audit().filter(e => e.action === 'standing.revoke' && e.target === rec.id).length, 1, 'one audit row for the change')
    assert.equal(x.audit().find(e => e.action === 'standing.revoke').who, 'phone:my-phone')
    assert.equal((await x.phone('POST', '/v1/standing/revoke', { id: 'sa_doesnotexist1' })).status, 404)
    assert.equal((await x.phone('POST', '/v1/standing/revoke', { id: short.id })).status, 409, 'already expired')
    assert.equal((await x.phone('POST', '/v1/standing/revoke', { id: '../x' })).status, 400)
    assert.equal((await x.phone('POST', '/v1/standing/revoke', {})).status, 400)
    assert.equal((await x.rq('POST', '/v1/standing/revoke', { body: { id: rec.id } })).status, 401)
    assert.equal((await x.rq('POST', '/v1/standing/revoke', { body: { id: rec.id }, cookie: x.cookie, origin: 'https://evil.test' })).status, 403)
  } finally { await x.stop() }
})

test('expiry: the hub clock decides; after expires_at the check says no; one standing.expire audit row; the list shows it ended', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'dev')
    const rec = (await x.create({ project: P, scope: ['deploy'], hours: 0.5 })).body.record
    x.advance(29 * 60_000)
    assert.equal((await a.check(P, 'deploy')).body.approved, true)
    x.advance(60_000)
    assert.equal((await a.check(P, 'deploy')).body.approved, false, 'ended at expires_at')
    const list = await x.phone('GET', '/v1/standing/list')
    assert.equal(list.body.records.find(r => r.id === rec.id).status, 'expired')
    await x.phone('GET', '/v1/standing/list')
    await a.check(P, 'deploy')
    const exp = x.audit().filter(e => e.action === 'standing.expire')
    assert.equal(exp.length, 1)
    assert.equal(exp[0].target, rec.id)
    assert.equal(exp[0].who, 'hub')
  } finally { await x.stop() }
})

test('list: live and recently finished records newest first with remaining_s, the known projects (asks and live records), scopes and limits', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'dev')
    const ask = await a.call('POST', '/v1/asks', { session: 'dev', question: 'ok?', dedupe_key: 'k', project: '/work/asked' })
    assert.equal(ask.status, 200, JSON.stringify(ask.body))
    assert.equal((await x.rq('GET', '/v1/standing/list')).status, 401)
    const first = (await x.create({ project: P, scope: ['merge'], hours: 1 })).body.record
    x.advance(1000)
    const second = (await x.create({ project: '/work/new', scope: ['deploy'], hours: 3 })).body.record
    const l = await x.phone('GET', '/v1/standing/list')
    assert.equal(l.status, 200, l.text)
    assert.deepEqual(l.body.records.map(r => r.id), [second.id, first.id])
    assert.equal(l.body.records[1].remaining_s, 3599)
    assert.deepEqual(l.body.projects, [P, '/work/asked', '/work/new'].sort())
    assert.deepEqual(l.body.scopes, ['merge', 'deploy'])
    assert.deepEqual(l.body.limits, { default_hours: 12, max_hours: 72 })
    x.advance(28 * H)
    assert.deepEqual((await x.phone('GET', '/v1/standing/list')).body.records, [], 'ended more than 24 h ago')
  } finally { await x.stop() }
})

test('a record survives a hub restart (same data dir), a revoke too; the file is standing.jsonl', async () => {
  const dataDir = tmpDir()
  const t0 = Date.now()
  const x = await setup({ dataDir, t0 })
  let kept, gone
  try {
    kept = (await x.create({ project: P, scope: ['merge'], hours: 5 })).body.record
    gone = (await x.create({ project: P, scope: ['deploy'], hours: 5 })).body.record
    assert.equal((await x.phone('POST', '/v1/standing/revoke', { id: gone.id })).status, 200)
  } finally { await x.stop() }
  const y = await setup({ dataDir, t0: t0 + 60_000 })
  try {
    const a = await y.agent('pc', 'dev')
    const c = await a.check(P, 'merge')
    assert.equal(c.body.approved, true)
    assert.equal(c.body.record.id, kept.id)
    assert.equal(c.body.record.expires_at, kept.expires_at)
    assert.equal((await a.check(P, 'deploy')).body.approved, false, 'the revoke persisted')
    const l = (await y.phone('GET', '/v1/standing/list')).body.records
    assert.deepEqual(l.map(r => [r.id, r.status]).sort(), [[gone.id, 'revoked'], [kept.id, 'live']].sort())
  } finally { await y.stop() }
})

test('rate limit: 60 checks a minute per session, then 429; another session is not affected; the window moves on', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'dev')
    const b = await x.agent('pc', 'other')
    for (let i = 0; i < 60; i++) assert.equal((await a.check(P, 'merge')).status, 200, `check ${i}`)
    const over = await a.check(P, 'merge')
    assert.equal(over.status, 429)
    assert.equal(over.body.error, 'rate_limited')
    assert.equal((await b.check(P, 'merge')).status, 200)
    assert.equal(x.audit().filter(e => e.action === 'standing.check' && e.who === 'pc/dev').length, 60, 'the refused one is not audited')
    x.advance(61_000)
    assert.equal((await a.check(P, 'merge')).status, 200)
  } finally { await x.stop() }
})

test('create: relative paths and "." / ".." segments are 400 bad_project; absolute ones still work', async () => {
  const x = await setup()
  try {
    for (const project of ['repo', 'a/b', '../repo', '/a/../b', '/a/./b', 'C:/a/../b', 'C:repo']) {
      const r = await x.create({ project, scope: ['merge'] })
      assert.equal(r.status, 400, project)
      assert.equal(r.body.error, 'bad_project', project)
    }
    assert.deepEqual((await x.phone('GET', '/v1/standing/list')).body.records, [], 'nothing stored')
    assert.equal((await x.create({ project: 'C:/Users/o/repo', scope: ['merge'] })).status, 200)
  } finally { await x.stop() }
})

test('check: a project over 300 characters is 400 {ok:false,error:"project too long"} (never truncated); a 300-char record does not approve a longer path', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'dev')
    const p300 = '/' + 'a'.repeat(299)
    assert.equal(p300.length, 300)
    const rec = (await x.create({ project: p300, scope: ['merge'] })).body.record
    assert.equal(rec.project, p300)
    const exact = await a.check(p300, 'merge')
    assert.equal(exact.status, 200)
    assert.equal(exact.body.approved, true, 'the 300-char path itself is covered')
    for (const longer of [p300 + 'x', p300 + '/sub', '/' + 'a'.repeat(300)]) {
      const r = await a.check(longer, 'merge')
      assert.equal(r.status, 400, `${longer.length} chars`)
      assert.deepEqual(r.body, { ok: false, error: 'project too long' })
    }
    assert.equal((await a.check('/' + 'a'.repeat(300))).body.approved, undefined)
    const before = x.audit().filter(e => e.action === 'standing.use').length
    await a.check(p300 + 'x', 'merge')
    assert.equal(x.audit().filter(e => e.action === 'standing.use').length, before, 'a refused check is not a use')
    // a path with a ".." segment is not resolved: it does not ride on the record of its prefix
    await x.create({ project: P, scope: ['merge'] })
    assert.equal((await a.check(`${P}/../x`, 'merge')).body.approved, false)
  } finally { await x.stop() }
})

test('check: case-insensitive only for a record that starts with a drive letter', async () => {
  const x = await setup()
  try {
    const a = await x.agent('pc', 'dev')
    await x.create({ project: 'C:/Work/Repo', scope: ['merge'] })
    await x.create({ project: '/Work/Repo', scope: ['deploy'] })
    assert.equal((await a.check('c:\\work\\REPO\\wt', 'merge')).body.approved, true)
    assert.equal((await a.check('/work/repo', 'deploy')).body.approved, false)
    assert.equal((await a.check('/Work/Repo/wt', 'deploy')).body.approved, true)
  } finally { await x.stop() }
})

test('revoke: a failed store write is 500 {ok:false,error:"store write failed"} and the record is still approved', async () => {
  const dataDir = tmpDir()
  const x = await setup({ dataDir })
  try {
    const a = await x.agent('pc', 'dev')
    const rec = (await x.create({ project: P, scope: ['merge'], hours: 2 })).body.record
    const file = path.join(dataDir, 'standing.jsonl')
    fs.renameSync(file, `${file}.moved`)     // appends now fail: the log path is a directory
    fs.mkdirSync(file)
    const rv = await x.phone('POST', '/v1/standing/revoke', { id: rec.id })
    assert.equal(rv.status, 500, rv.text)
    assert.deepEqual(rv.body, { ok: false, error: 'store write failed' })
    assert.equal((await a.check(P, 'merge')).body.approved, true, 'not revoked in memory either')
    assert.equal((await x.phone('GET', '/v1/standing/list')).body.records.find(r => r.id === rec.id).status, 'live')
    assert.equal(x.audit().some(e => e.action === 'standing.revoke' && e.result  === P), false, 'no revoke audit row for a revoke that did not happen')
    fs.rmdirSync(file)
    fs.renameSync(`${file}.moved`, file)
    assert.equal((await x.phone('POST', '/v1/standing/revoke', { id: rec.id })).status, 200, 'works again once the log is writable')
    assert.equal((await a.check(P, 'merge')).body.approved, false)
  } finally { await x.stop() }
})
