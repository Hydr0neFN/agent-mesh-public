// Push gating on a real hub (hub/meshd.js + hub/notify.js): terminal presence from the activity feed,
// the per-session mute route, blocking asks that ignore both, and tasks_blocked on GET /v1/chat/sessions.
// The push service is mocked at the HTTP layer and decrypted as the phone, like test/notify-hub.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { startHub } from './helpers.js'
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

async function setup({ windowMs = 40, config = {}, clock } = {}) {
  const svc = await pushService()
  const h = await startHub({
    nodes: NODES, config, ...(clock ? { now: () => clock.t } : {}),
    hubOptions: { pushOptions: { allowInsecure: true }, notifyOptions: { windowMs } },
  })
  const dev = await reg(h, 'pc', 'dev')
  const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const keys = phoneKeys()
  const subscribe = (session = 'mobile', headers = p.headers) => h.call('phone', 'POST', '/v1/chat/push/subscribe', { session, subscription: { endpoint: `${svc.url}/push/one`, keys: { p256dh: keys.p256dh, auth: keys.auth } } }, headers)
  const decrypt = r => JSON.parse(decryptPayload(r.body, keys.priv, keys.p256dh, keys.auth).toString())
  const getScope = (session = 'mobile', headers = p.headers) => h.call('phone', 'GET', `/v1/chat/push/prefs?session=${session}`, undefined, headers)
  const mute = (peer, on, session = 'mobile', headers = p.headers) => h.call('phone', 'POST', '/v1/chat/push/mute', { session, peer, on }, headers)
  const activity = (session, events = [], extra = {}, s = dev) => h.call('pc', 'POST', '/v1/activity', { session, events, ...extra }, s.headers)
  const close = async () => { await h.stop(); await svc.close() }
  return { h, svc, dev, p, keys, subscribe, decrypt, getScope, mute, activity, close }
}

// ---- the mute route ----

test('mute route: the prefs body carries muted; on/off round trip; a bad peer or a non-boolean on is a 400', async () => {
  const x = await setup()
  try {
    const g = await x.getScope()
    assert.equal(g.status, 200)
    assert.deepEqual(g.body, { scope: 'all', scopes: ['all', 'mine'], muted: [] })

    const on = await x.mute('pc/dev', true)
    assert.deepEqual([on.status, on.body], [200, { ok: true, muted: ['pc/dev'] }])
    assert.deepEqual((await x.getScope()).body.muted, ['pc/dev'])
    assert.equal((await x.getScope()).body.scope, 'all', 'a mute does not change the scope')
    assert.deepEqual((await x.mute('pc/web', true)).body.muted, ['pc/dev', 'pc/web'])

    const off = await x.mute('pc/dev', false)
    assert.deepEqual([off.status, off.body], [200, { ok: true, muted: ['pc/web'] }])
    assert.equal((await x.mute('pc/web', false)).status, 200)
    assert.deepEqual((await x.getScope()).body.muted, [])

    for (const peer of ['', 'x'.repeat(141), 7, null]) {
      const r = await x.mute(peer, true)
      assert.deepEqual([r.status, r.body.error], [400, 'bad_peer'], JSON.stringify(peer))
    }
    for (const onv of ['yes', 1, null, undefined]) {
      const r = await x.mute('pc/dev', onv)
      assert.deepEqual([r.status, r.body.error], [400, 'bad_on'], JSON.stringify(onv))
    }
    assert.deepEqual((await x.getScope()).body.muted, [], 'none of the refused calls changed anything')
  } finally { await x.close() }
})

// ---- presence ----

test('presence: a `user` event in the terminal drops a finished push; a `[agent-mesh]` user event does not set presence', async () => {
  const clock = { t: Date.now() }
  const x = await setup({ clock, config: { push_min_busy_s: 0 } })
  try {
    await x.subscribe()
    // the owner typed in that terminal just now
    assert.equal((await x.activity('dev', [{ id: 'u1', t: clock.t, k: 'user', text: 'hello' }])).status, 200)
    assert.equal((await x.activity('dev', [], { status: 'busy' })).status, 200)
    clock.t += 5_000
    assert.equal((await x.activity('dev', [], { status: 'idle' })).status, 200)
    await sleep(250)
    assert.equal(x.svc.reqs.length, 0, 'the owner is at the keyboard: no "finished" push')

    // far enough that the presence window has passed; a mesh/agent injection is not the owner
    clock.t += 200_000
    assert.equal((await x.activity('dev', [{ id: 'u2', t: clock.t, k: 'user', text: '[agent-mesh] run the job' }], { status: 'busy' })).status, 200)
    clock.t += 5_000
    assert.equal((await x.activity('dev', [], { status: 'idle' })).status, 200)
    await x.svc.waitFor(1, 1500)
    assert.equal(x.decrypt(x.svc.reqs[0]).title, 'Finished')
  } finally { await x.close() }
})

test('presence does not gate a blocking ask (and its payload carries the badge)', async () => {
  const clock = { t: Date.now() }
  const x = await setup({ clock })
  try {
    await x.subscribe()
    assert.equal((await x.activity('dev', [{ id: 'u1', t: clock.t, k: 'user', text: 'hello' }])).status, 200)
    const r = await x.h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Which branch?', dedupe_key: 'k-block', options: ['main', 'next'], project: '/work/a', blocking: true }, x.dev.headers)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await x.svc.waitFor(1, 1500)
    const msg = x.decrypt(x.svc.reqs[0])
    assert.deepEqual([msg.title, msg.body], ['Answer needed', 'dev'])
    assert.equal(msg.badge, 1, 'one open blocking ask')
  } finally { await x.close() }
})

// ---- tasks_blocked on the session list ----

test('sessions: tasks_blocked counts blocked items and is absent when there are none', async () => {
  const x = await setup()
  try {
    const web = await reg(x.h, 'pc', 'web')
    const set = (session, items, headers) => x.h.call('pc', 'POST', '/v1/tasks/set', { session, items, base_revision: 0 }, headers)
    assert.equal((await set('dev', [{ title: 'setup', status: 'blocked' }, { title: 'other', status: 'todo' }], x.dev.headers)).status, 200)
    assert.equal((await set('web', [{ title: 'next', status: 'todo' }], web.headers)).status, 200)
    assert.equal((await x.activity('web', [], { status: 'busy' }, web)).status, 200, 'an entry for a session with no blocked task')

    const s = await x.h.call('phone', 'GET', '/v1/chat/sessions?session=mobile', undefined, x.p.headers)
    assert.equal(s.status, 200)
    assert.equal(s.body.sessions['pc/dev'].tasks_blocked, 1)
    assert.equal(s.body.sessions['pc/dev'].status, null, 'the rest of the entry is unchanged')
    assert.equal('tasks_blocked' in s.body.sessions['pc/web'], false)
    assert.equal('task' in s.body.sessions['pc/web'], false, 'a todo item is not ongoing')
  } finally { await x.close() }
})

test('sessions: task is the doing item, agent_text what the session said last (not its prompt)', async () => {
  const x = await setup()
  try {
    const items = [{ title: 'old', status: 'done' }, { title: 'fix the parser', status: 'doing' }, { title: 'later', status: 'todo' }]
    assert.equal((await x.h.call('pc', 'POST', '/v1/tasks/set', { session: 'dev', items, base_revision: 0 }, x.dev.headers)).status, 200)
    const t = Date.now()
    assert.equal((await x.activity('dev', [{ id: 'a1', t, k: 'assistant', text: 'reading files' }, { id: 'u1', t: t + 1, k: 'user', text: 'and the docs' }], { status: 'busy' })).status, 200)
    const e = (await x.h.call('phone', 'GET', '/v1/chat/sessions?session=mobile', undefined, x.p.headers)).body.sessions['pc/dev']
    assert.deepEqual([e.task, e.agent_text, e.last_text], ['fix the parser', 'reading files', 'and the docs'])
  } finally { await x.close() }
})
