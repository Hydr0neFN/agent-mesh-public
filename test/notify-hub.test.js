// Notify policy on a real hub (hub/meshd.js + hub/notify.js) with the push service mocked at the HTTP layer:
// the scope preference route (/v1/chat/push/prefs: auth, validation, persistence), coalescing end to end,
// and blocking asks still pushing at once. The policy table itself is test/notify.test.js; the triggers are test/push.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { decryptPayload } from '../hub/push.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

function phoneKeys() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
  return { priv: ecdh.getPrivateKey(), p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
}

function pushService() {
  const reqs = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { reqs.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.statusCode = 201; res.end() })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    reqs, url: `http://127.0.0.1:${server.address().port}`,
    async waitFor(n, ms = 3000) { const end = Date.now() + ms; while (reqs.length < n) { if (Date.now() > end) throw new Error(`expected ${n} push request(s), got ${reqs.length}`); await sleep(15) } },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }),
  })))
}

// a hub with a phone (chat session "mobile") and pc/dev; windowMs is the coalescing window
// reuse: { dev, p } = the sessions of an earlier run on the same dataDir (they survive a restart, re-registering is refused)
async function setup({ windowMs = 20, dataDir, env, config = {}, reuse, logger } = {}) {
  const svc = await pushService()
  const h = await startHub({ nodes: NODES, config, ...(dataDir ? { dataDir } : {}), hubOptions: { pushOptions: { allowInsecure: true }, notifyOptions: { windowMs }, ...(env ? { env } : {}), ...(logger ? { logger } : {}) } })
  const dev = reuse?.dev ?? await reg(h, 'pc', 'dev')
  const p = reuse?.p ?? await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const keys = phoneKeys()
  const subscribe = (session = 'mobile', headers = p.headers, id = 'one') => h.call('phone', 'POST', '/v1/chat/push/subscribe', { session, subscription: { endpoint: `${svc.url}/push/${id}`, keys: { p256dh: keys.p256dh, auth: keys.auth } } }, headers)
  const decrypt = r => JSON.parse(decryptPayload(r.body, keys.priv, keys.p256dh, keys.auth).toString())
  const phoneSends = (to, text = 'go') => h.call('phone', 'POST', '/v1/send', { to, text, from_session: 'mobile' }, p.headers)
  const status = (st, s = dev, session = 'dev', extra = {}) => h.call('pc', 'POST', '/v1/activity', { session, events: [], status: st, ...extra }, s.headers)
  const getScope = (session = 'mobile', headers = p.headers) => h.call('phone', 'GET', `/v1/chat/push/prefs?session=${session}`, undefined, headers)
  const setScope = (scope, session = 'mobile', headers = p.headers) => h.call('phone', 'POST', '/v1/chat/push/prefs', { session, scope }, headers)
  const close = async () => { await h.stop(); await svc.close() }
  return { h, svc, dev, p, keys, subscribe, decrypt, phoneSends, status, getScope, setScope, close }
}

// ---- the preference route ----

test('prefs route: needs the phone passkey session token; the tailnet listener and ordinary sessions cannot use it; CSRF rules as for the other push routes', async () => {
  const x = await setup()
  try {
    const { h, p, dev } = x
    assert.equal((await h.call('phone', 'GET', '/v1/chat/push/prefs?session=mobile')).status, 401, 'GET without token')
    assert.equal((await h.call('phone', 'POST', '/v1/chat/push/prefs', { session: 'mobile', scope: 'mine' })).status, 401, 'POST without token')
    assert.equal((await x.getScope('mobile', { 'x-mesh-token': 'nope', 'x-mesh-session-id': p.session_id })).status, 401, 'wrong token')
    assert.equal((await x.setScope('mine', 'mobile', { 'x-mesh-token': 'nope', 'x-mesh-session-id': p.session_id })).status, 401, 'wrong token, POST')
    assert.equal((await h.call('mac', 'GET', '/v1/chat/push/prefs?session=mobile', undefined, p.headers)).status, 404, 'the tailnet listener has no phone routes')
    assert.equal((await h.call('mac', 'POST', '/v1/chat/push/prefs', { session: 'mobile', scope: 'mine' }, p.headers)).status, 404, 'tailnet POST')
    assert.equal((await fetch(`${h.phoneUrl}/v1/chat/push/prefs?session=dev`, { headers: dev.headers })).status, 404, 'an ordinary session is no chat session of the phone')
    assert.equal((await fetch(h.phoneUrl + '/v1/chat/push/prefs', { method: 'POST', headers: { ...dev.headers, 'content-type': 'application/json' }, body: JSON.stringify({ session: 'dev', scope: 'mine' }) })).status, 404)

    // an ordinary (non-chat) session registered on the phone node itself: found, refused by the chat check
    const plainReg = await h.call('phone', 'POST', '/v1/register', { session: 'plain', session_id: 'sid-plain' })
    const plainHdr = { 'x-mesh-token': plainReg.body.token, 'x-mesh-session-id': plainReg.body.session_id, 'content-type': 'application/json' }
    const g = await fetch(`${h.phoneUrl}/v1/chat/push/prefs?session=plain`, { headers: plainHdr })
    assert.equal(g.status, 403, 'GET: not a chat session')
    assert.equal((await g.json()).error, 'not_chat')
    const s = await fetch(h.phoneUrl + '/v1/chat/push/prefs', { method: 'POST', headers: plainHdr, body: JSON.stringify({ session: 'plain', scope: 'mine' }) })
    assert.equal(s.status, 403, 'POST: not a chat session')
    assert.equal((await s.json()).error, 'not_chat')

    const body = JSON.stringify({ session: 'mobile', scope: 'mine' })
    assert.equal((await fetch(h.phoneUrl + '/v1/chat/push/prefs', { method: 'POST', headers: { ...p.headers, 'content-type': 'text/plain' }, body })).status, 415, 'JSON content type required')
    assert.equal((await fetch(h.phoneUrl + '/v1/chat/push/prefs', { method: 'POST', headers: { ...p.headers, 'content-type': 'application/json', origin: 'https://evil.example.com' }, body })).status, 403, 'foreign origin')
    assert.equal((await fetch(h.phoneUrl + '/v1/chat/push/prefs', { method: 'POST', headers: { ...p.headers, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body })).status, 403, 'cross-site')
    assert.equal((await x.getScope()).body.scope, 'all', 'none of the refused calls changed anything')
  } finally { await x.close() }
})

test('prefs route: default "all"; "mine" is stored and read back; an unknown scope is a 400 and changes nothing', async () => {
  const x = await setup()
  try {
    const d = await x.getScope()
    assert.equal(d.status, 200)
    assert.deepEqual(d.body, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
    const set = await x.setScope('mine')
    assert.deepEqual([set.status, set.body], [200, { ok: true, scope: 'mine' }])
    assert.equal((await x.getScope()).body.scope, 'mine')
    for (const bad of ['everything', '', 'ALL', 1, null, undefined, ['mine'], { a: 1 }]) {
      const r = await x.setScope(bad)
      assert.deepEqual([r.status, r.body.error], [400, 'bad_scope'], JSON.stringify(bad))
    }
    assert.equal((await x.getScope()).body.scope, 'mine', 'a refused value keeps the old one')
    assert.equal((await x.setScope('all')).body.scope, 'all')
    assert.equal((await x.getScope()).body.scope, 'all')
    assert.equal((await x.h.call('phone', 'POST', '/v1/chat/push/prefs', { session: 'mobile' }, x.p.headers)).status, 400, 'no scope')
  } finally { await x.close() }
})

test('prefs route: the scope persists across a hub restart on the same data dir (push-prefs.json) and still applies', async () => {
  const dataDir = tmpDir('mesh-notifyprefs-')
  let x = await setup({ dataDir })
  assert.equal((await x.setScope('mine')).status, 200)
  const { dev, p } = x
  await x.close()
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'push-prefs.json'), 'utf8')), { prefs: { 'phone/mobile': { scope: 'mine' } } })

  x = await setup({ dataDir, reuse: { dev, p } })
  try {
    assert.equal((await x.getScope()).body.scope, 'mine', 'read back after the restart')
    // and it still applies: a session the phone never messaged is not reported "needs you"
    await x.subscribe()
    await x.status('busy'); await x.status('waiting', x.dev, 'dev', { waiting_for: 'input needed' })
    await sleep(120)
    assert.equal(x.svc.reqs.length, 0, 'scope mine survived the restart')
  } finally { await x.close() }
})

test('prefs route: another session\'s token cannot read or change the phone\'s scope (the hub has one chat session, so the other is an ordinary session of the phone node)', async () => {
  const x = await setup()
  try {
    const { h, p } = x
    const other = await reg(h, 'phone', 'other')                       // not a chat session
    assert.equal((await x.setScope('mine')).status, 200)
    for (const [what, r] of [
      ['GET with the other token', await x.getScope('mobile', other.headers)],
      ['POST with the other token', await x.setScope('all', 'mobile', other.headers)],
      ['GET the other session with the phone token', await x.getScope('other', p.headers)],
      ['POST the other session with the phone token', await x.setScope('all', 'other', p.headers)],
      ['GET a session name that does not exist', await x.getScope('nobody', p.headers)],
    ]) assert.ok([401, 403, 404, 409].includes(r.status), `${what}: refused (${r.status})`)
    assert.equal((await x.getScope()).body.scope, 'mine', 'nothing changed')
  } finally { await x.close() }
})

test('prefs route: MESH_PUSH=0 turns it off (404 push_disabled)', async () => {
  const x = await setup({ env: { ...process.env, MESH_PUSH: '0' } })
  try {
    const g = await x.getScope()
    assert.deepEqual([g.status, g.body.error], [404, 'push_disabled'])
    const s = await x.setScope('mine')
    assert.deepEqual([s.status, s.body.error], [404, 'push_disabled'])
    // and messages still work without a notifier
    const sent = await x.phoneSends('pc/dev', 'hi')
    await x.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: sent.body.msg_id }, x.dev.headers)
    assert.equal((await x.h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id: sent.body.msg_id, text: 'y', notify: true }, x.dev.headers)).status, 200)
    await x.status('busy'); assert.equal((await x.status('waiting')).status, 200)
  } finally { await x.close() }
})

// ---- coalescing, end to end ----

test('coalescing: two sessions finishing inside the window -> ONE push "2 sessions: 2 finished" listing both, sent when the window ends', async () => {
  const x = await setup({ windowMs: 300 })
  try {
    const web = await reg(x.h, 'pc', 'web')
    await x.subscribe()
    assert.equal((await x.phoneSends('pc/dev', 'run the tests')).status, 200)
    assert.equal((await x.phoneSends('pc/web', 'run the lint')).status, 200)
    await x.status('busy'); await x.status('busy', web, 'web')
    await x.status('idle')
    await x.status('idle', web, 'web')
    await sleep(100)
    assert.equal(x.svc.reqs.length, 0, 'held for the window')
    await x.svc.waitFor(1)
    await sleep(450)
    assert.equal(x.svc.reqs.length, 1, 'one notification, not two')
    const msg = x.decrypt(x.svc.reqs[0])
    assert.match(msg.title, /2 sessions: 2 finished/)
    assert.equal(msg.body, 'dev, web')
    assert.equal(msg.url, '/chat')
  } finally { await x.close() }
})

test('coalescing: a lone event is sent as itself when the window ends; stopping the hub sends what still waits', async () => {
  const x = await setup({ windowMs: 150 })
  try {
    await x.subscribe()
    await x.status('busy'); await x.status('waiting', x.dev, 'dev', { waiting_for: 'input needed' })
    await sleep(50)
    assert.equal(x.svc.reqs.length, 0)
    await x.svc.waitFor(1)
    assert.deepEqual([x.decrypt(x.svc.reqs[0]).title, x.decrypt(x.svc.reqs[0]).tag], ['Needs you', 'pc/dev'])
  } finally { await x.close() }

  const y = await setup({ windowMs: 600_000 })
  try {
    await y.subscribe()
    await y.status('busy'); await y.status('waiting', y.dev, 'dev', { waiting_for: 'input needed' })
    await sleep(100)
    assert.equal(y.svc.reqs.length, 0, 'the window is far from over')
    await y.h.stop()
    await y.svc.waitFor(1)
    assert.equal(y.decrypt(y.svc.reqs[0]).title, 'Needs you', 'flushed on close')
  } finally { await y.svc.close() }
})

test('fresh session: a first heartbeat that is already "waiting" pushes nothing; after a busy turn, the same waiting pushes "needs you"', async () => {
  const x = await setup({ windowMs: 40 })
  try {
    await x.subscribe()
    await x.status('waiting', x.dev, 'dev', { waiting_for: 'input needed' })      // never busy, no conversation, no mark, no ask
    await sleep(150)
    assert.equal(x.svc.reqs.length, 0, 'a fresh session sitting at a dialog / its prompt is not "needs you"')
    await x.status('busy'); await x.status('waiting', x.dev, 'dev', { waiting_for: 'input needed' })
    await x.svc.waitFor(1)
    assert.deepEqual([x.decrypt(x.svc.reqs[0]).title, x.decrypt(x.svc.reqs[0]).body], ['Needs you', 'dev'])
  } finally { await x.close() }
})

test('fresh session: one the phone messaged, one with a conversation, or one with an open ask still gets "needs you"', async () => {
  const x = await setup({ windowMs: 40 })
  try {
    await x.subscribe()
    // phone-marked
    assert.equal((await x.phoneSends('pc/dev')).status, 200)
    await x.status('waiting', x.dev, 'dev', { waiting_for: 'input needed' })
    await x.svc.waitFor(1)
    assert.equal(x.decrypt(x.svc.reqs[0]).title, 'Needs you', 'phone-marked')
    // conversation already in the feed (a hub restart loses the busy history, the transcript backlog arrives with the heartbeat)
    const web = await reg(x.h, 'pc', 'web')
    const ev = { events: [{ id: 'u1', t: Date.now() - 600_000, k: 'user', text: 'do the thing' }], status: 'waiting', waiting_for: 'input needed' }
    assert.equal((await x.h.call('pc', 'POST', '/v1/activity', { session: 'web', ...ev }, web.headers)).status, 200)
    await x.svc.waitFor(2)
    assert.equal(x.decrypt(x.svc.reqs[1]).title, 'Needs you', 'has a conversation')
    // open ask
    const api = await reg(x.h, 'pc', 'api')
    assert.equal((await x.h.call('pc', 'POST', '/v1/asks', { session: 'api', question: 'Which?', dedupe_key: 'k-fresh', project: '/work/a' }, api.headers)).status, 200)
    const before = x.svc.reqs.length
    await x.status('waiting', api, 'api', { waiting_for: 'input needed' })
    await x.svc.waitFor(before + 1)
    assert.equal(x.decrypt(x.svc.reqs[before]).title, 'Needs you', 'open ask')
  } finally { await x.close() }
})

test('fresh session: the hub log says why a "needs you" was skipped or queued (push-needs-skipped / push-needs-sent)', async () => {
  const lines = []
  const x = await setup({ windowMs: 40, logger: (_who, m) => lines.push(m) })
  try {
    await x.subscribe()
    await x.status('waiting', x.dev, 'dev', { waiting_for: 'input needed' })
    assert.ok(lines.some(l => l === 'push-needs-skipped fresh pc/dev label=input needed prev=null'), lines.join(' | '))
    await x.status('busy'); await x.status('waiting', x.dev, 'dev', { waiting_for: 'input needed' })
    assert.ok(lines.some(l => l === 'push-needs-sent pc/dev label=input needed prev=busy'), lines.join(' | '))
  } finally { await x.close() }
})

test('fixes-9: a worked session that opens a local dialog (waiting_for "dialog open") pushes nothing and logs push-needs-skipped reason=dialog-open; a real prompt after it still pushes', async () => {
  const lines = []
  const x = await setup({ windowMs: 40, logger: (_who, m) => lines.push(m) })
  try {
    await x.subscribe()
    await x.status('busy')
    await x.status('waiting', x.dev, 'dev', { waiting_for: 'dialog open' })
    await sleep(150)
    assert.equal(x.svc.reqs.length, 0, 'the owner opened /mcp or /model himself')
    assert.ok(lines.some(l => l === 'push-needs-skipped reason=dialog-open pc/dev label=dialog open prev=busy'), lines.join(' | '))
    await x.status('busy'); await x.status('waiting', x.dev, 'dev', { waiting_for: 'input needed' })
    await x.svc.waitFor(1)
    assert.deepEqual([x.decrypt(x.svc.reqs[0]).title, x.decrypt(x.svc.reqs[0]).body], ['Needs you', 'dev'])
  } finally { await x.close() }
})

test('blocking asks still push at once, whatever the window', async () => {
  const x = await setup({ windowMs: 600_000 })
  try {
    await x.subscribe()
    const post = body => x.h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], project: '/work/a', ...body }, x.dev.headers)
    assert.equal((await post({ dedupe_key: 'nb', blocking: false })).status, 200)
    await sleep(100)
    assert.equal(x.svc.reqs.length, 0, 'a non-blocking ask does not push')
    const r = await post({ dedupe_key: 'blk', blocking: true })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await x.svc.waitFor(1, 1500)
    const msg = x.decrypt(x.svc.reqs[0])
    assert.equal(msg.title, 'Answer needed')
    assert.equal(msg.body, 'dev')
    assert.equal(msg.tag, `ask:${r.body.ask_id}`)
    assert.equal(msg.url, `/chat#/asks/${r.body.ask_id}`)
  } finally { await x.close() }
})

test('housekeeping: status with housekeeping: true suppresses "finished" on the hub; a post without it pushes again', async () => {
  const x = await setup({ windowMs: 40 })
  try {
    await x.subscribe()
    assert.equal((await x.phoneSends('pc/dev', 'checkpoint')).status, 200)
    await x.status('busy', x.dev, 'dev', { housekeeping: true })
    await x.status('idle', x.dev, 'dev', { housekeeping: true })
    await sleep(120)
    assert.equal(x.svc.reqs.length, 0, 'housekeeping idle pushes nothing')
    assert.equal((await x.phoneSends('pc/dev', 'real work')).status, 200)
    await x.status('busy', x.dev, 'dev')
    await x.status('idle', x.dev, 'dev')
    await x.svc.waitFor(1)
    assert.equal(x.decrypt(x.svc.reqs[0]).title, 'Finished')
  } finally { await x.close() }
})
