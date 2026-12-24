// agentd send modes (queue / interrupt-and-send) and the queue actions (list / drop / now), with the
// hub routes that expose them. A stand-in `claude` for the -p runs, like test/agentd.test.js, and the fake
// hub / passkey harness of test/control.test.js. No real claude, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { tmpDir, startHub } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'
import { createAgent, MAX_QUEUE } from '../lib/agentd.js'
import { ACTIONS } from '../hub/control.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 8000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = await fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(50)
  }
}

// ---- the agentd side: fake spawn, fake claude --------------------------------------------------------------

function layout() {
  const root = fs.realpathSync.native(tmpDir('send-modes-'))
  const allowed = path.join(root, 'allowed')
  fs.mkdirSync(allowed, { recursive: true })
  return { root, allowed }
}

// A stand-in `claude` for -p runs: logs argv / stdin, answers with the JSON of --output-format json.
// SLOW = lasts 60 s (until killed); LIMIT = an error result naming a usage limit one hour ahead.
function fakeClaude() {
  const root = tmpDir('send-modes-fake-')
  const log = path.join(root, 'claude-calls.jsonl')
  const script = path.join(root, 'fake-claude.cjs')
  fs.writeFileSync(script, `
const fs = require('node:fs')
const args = process.argv.slice(2)
let input = ''
process.stdin.on('data', d => { input += d }).on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input, pid: process.pid }) + '\\n')
  const sid = args[args.indexOf('--session-id') + 1] || args[args.indexOf('--resume') + 1]
  const done = () => {
    if (input.includes('LIMIT')) {
      const until = Math.floor(Date.now() / 1000) + 3600
      console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'usage limit reached|' + until, session_id: sid }))
      return
    }
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo: ' + input.trim(), session_id: sid }))
  }
  if (input.includes('SLOW')) setTimeout(done, 60000); else done()
})
`)
  return { script, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []) }
}

function realAgent(L, { cfg: over = {}, extra = {}, env = {} } = {}) {
  const fc = fakeClaude()
  const meshHome = tmpDir('send-modes-meshhome-')
  const home = path.join(meshHome, 'agentd')
  const cfg = { dirs: [{ path: L.allowed, label: 'a' }], problems: [], max_sessions: 5, claude_bin: fc.script, terminal: 'auto', mode: 'headless', permission_mode: 'bypassPermissions', ...over }
  const registryDir = path.join(meshHome, 'registry')
  fs.mkdirSync(registryDir)
  const agent = createAgent({ home, loadConfigImpl: () => cfg, env: { ...process.env, ...env }, registryDir, stopGraceMs: 3000, ...extra })
  return { agent, fc, home, cfg, registryDir }
}

const statusOf = async (agent, id) => (await agent.handle('list_sessions')).result.sessions.find(s => s.id === id)
const stateOf = (home, id) => JSON.parse(fs.readFileSync(path.join(home, 'sessions', `${id}.state.json`), 'utf8'))

async function slowSession(x, L) {
  const r = (await x.agent.handle('start', { dir: L.allowed, prompt: 'SLOW first' })).result
  await until(() => x.fc.calls().length === 1, 'the first run to read its prompt')
  return r
}

test('send: the default mode still queues one message at a time while a run is going', async () => {
  const L = layout()
  const x = realAgent(L)
  try {
    const r = await slowSession(x, L)
    const q = await x.agent.handle('send', { id: r.id, text: 'second' })
    assert.deepEqual([q.ok, q.result.status, q.result.queued], [true, 'queued', 1])
    assert.equal((await statusOf(x.agent, r.id)).queued, 1)
    await sleep(300)
    assert.equal(x.fc.calls().length, 1, 'the first run is still going')
  } finally { await x.agent.shutdown() }
})

test('send mode=interrupt: the new message goes to the head, the run is cut short, and it runs before the older queue', async () => {
  const L = layout()
  const x = realAgent(L)
  try {
    const r = await slowSession(x, L)
    const older = await x.agent.handle('send', { id: r.id, text: 'older queued', mode: 'queue' })
    assert.equal(older.result.status, 'queued')
    const i = await x.agent.handle('send', { id: r.id, text: 'NEW first', mode: 'interrupt' })
    assert.deepEqual([i.ok, i.result.status, i.result.queued], [true, 'interrupting', 2])
    await until(async () => (await statusOf(x.agent, r.id)).runs === 3, 'all three runs')
    assert.deepEqual(x.fc.calls().map(c => c.input), ['SLOW first', 'NEW first', 'older queued'])
    await until(async () => (await statusOf(x.agent, r.id)).status === 'idle', 'idle')
  } finally { await x.agent.shutdown() }
})

test('send mode=interrupt: queue_full when MAX_QUEUE messages already wait; an unknown mode is bad_mode', async () => {
  const L = layout()
  const x = realAgent(L)
  try {
    const r = await slowSession(x, L)
    for (let i = 0; i < MAX_QUEUE; i++) {
      assert.equal((await x.agent.handle('send', { id: r.id, text: `m${i}` })).result.status, 'queued')
    }
    const full = await x.agent.handle('send', { id: r.id, text: 'newest', mode: 'interrupt' })
    assert.equal(full.code, 'queue_full')
    const listed = await x.agent.handle('queue_list', { id: r.id })
    assert.deepEqual(listed.result.items.map(e => e.text), ['m0', 'm1', 'm2', 'm3', 'm4'], 'the queue is unchanged')
    const bad = await x.agent.handle('send', { id: r.id, text: 'x', mode: 'now' })
    assert.equal(bad.code, 'bad_mode')
  } finally { await x.agent.shutdown() }
})

test('send mode=interrupt on an idle session is a plain send (a run starts)', async () => {
  const L = layout()
  const x = realAgent(L)
  try {
    const r = (await x.agent.handle('start', { dir: L.allowed, prompt: 'quick' })).result
    await until(async () => (await statusOf(x.agent, r.id)).status === 'idle', 'idle')
    const s = await x.agent.handle('send', { id: r.id, text: 'now', mode: 'interrupt' })
    assert.deepEqual([s.ok, s.result.status], [true, 'running'])
    await until(() => x.fc.calls().length === 2, 'the second run')
    assert.equal(x.fc.calls()[1].input, 'now')
  } finally { await x.agent.shutdown() }
})

test('queue_list: items in order with their index, empty when idle, running/limited flags', async () => {
  const L = layout()
  const x = realAgent(L)
  try {
    const r = (await x.agent.handle('start', { dir: L.allowed, prompt: 'quick' })).result
    await until(async () => (await statusOf(x.agent, r.id)).status === 'idle', 'idle')
    assert.deepEqual((await x.agent.handle('queue_list', { id: r.id })).result, { id: r.id, items: [], running: false, limited: false })

    const slow = await slowSession(x, L)
    await x.agent.handle('send', { id: slow.id, text: 'one' })
    await x.agent.handle('send', { id: slow.id, text: 'two' })
    assert.deepEqual((await x.agent.handle('queue_list', { id: slow.id })).result, {
      id: slow.id, items: [{ index: 0, text: 'one' }, { index: 1, text: 'two' }], running: true, limited: false,
    })
  } finally { await x.agent.shutdown() }
})

test('queue_drop: removes only the item the phone saw; a moved queue is queue_changed', async () => {
  const L = layout()
  const x = realAgent(L)
  try {
    const r = await slowSession(x, L)
    for (const text of ['a', 'b', 'c']) await x.agent.handle('send', { id: r.id, text })
    const changed = await x.agent.handle('queue_drop', { id: r.id, index: 1, text: 'not b' })
    assert.equal(changed.code, 'queue_changed')
    assert.deepEqual((await x.agent.handle('queue_list', { id: r.id })).result.items.map(e => e.text), ['a', 'b', 'c'])
    const dropped = await x.agent.handle('queue_drop', { id: r.id, index: 1, text: 'b' })
    assert.deepEqual(dropped.result, { id: r.id, text: 'b', queued: 2 })
    assert.deepEqual((await x.agent.handle('queue_list', { id: r.id })).result.items.map(e => e.text), ['a', 'c'])
    assert.equal((await x.agent.handle('queue_drop', { id: r.id, index: 3, text: 'c' })).code, 'queue_changed')
    assert.equal(stateOf(x.home, r.id).queued, 2)
  } finally { await x.agent.shutdown() }
})

test('queue_now: moves the item to the head and runs it now, cutting the current turn short', async () => {
  const L = layout()
  const x = realAgent(L)
  try {
    const r = await slowSession(x, L)
    for (const text of ['a', 'b', 'c']) await x.agent.handle('send', { id: r.id, text })
    const moved = await x.agent.handle('queue_now', { id: r.id, index: 2, text: 'c' })
    assert.deepEqual([moved.ok, moved.result.status, moved.result.text, moved.result.queued], [true, 'interrupting', 'c', 3])
    await until(async () => (await statusOf(x.agent, r.id)).runs === 4, 'all four runs')
    assert.deepEqual(x.fc.calls().map(c => c.input), ['SLOW first', 'c', 'a', 'b'])
  } finally { await x.agent.shutdown() }
})

test('queue actions: not_ours, bad_id, stopped and non-headless sessions are refused; queue_now fails while limited', async () => {
  const L = layout()
  const x = realAgent(L)
  try {
    for (const action of ['queue_list', 'queue_drop', 'queue_now']) {
      for (const id of [undefined, 5, '../x', 'ABCDEFABCDEFABCD']) {
        assert.equal((await x.agent.handle(action, { id, index: 0, text: 'x' })).code, 'bad_id', `${action} ${String(id)}`)
      }
      const nope = await x.agent.handle(action, { id: 'aaaaaaaaaaaaaaaa', index: 0, text: 'x' })
      assert.deepEqual([nope.ok, nope.denied, nope.code], [false, true, 'not_ours'], action)
    }

    const idle = (await x.agent.handle('start', { dir: L.allowed, prompt: 'quick' })).result
    await until(async () => (await statusOf(x.agent, idle.id)).status === 'idle', 'idle')
    await x.agent.handle('stop', { id: idle.id })
    assert.equal((await x.agent.handle('queue_list', { id: idle.id })).code, 'session_stopped')

    const w = 'cccccccccccccccc'
    fs.writeFileSync(path.join(x.home, 'sessions', `${w}.json`), JSON.stringify({ id: w, dir: L.allowed, mode: 'window', created_at: 1 }))
    for (const action of ['queue_list', 'queue_drop', 'queue_now']) {
      assert.equal((await x.agent.handle(action, { id: w, index: 0, text: 'x' })).code, 'queue_unavailable', action)
    }

    // a usage-limited session keeps its queue but cannot run one now
    const lim = (await x.agent.handle('start', { dir: L.allowed, prompt: 'LIMIT please' })).result
    await until(async () => (await statusOf(x.agent, lim.id)).status === 'limited', 'limited')
    const before = (await x.agent.handle('queue_list', { id: lim.id })).result
    assert.equal(before.limited, true)
    assert.deepEqual(before.items.map(e => e.text), ['LIMIT please'])
    const queued = await x.agent.handle('send', { id: lim.id, text: 'later', mode: 'queue' })
    assert.deepEqual([queued.result.status, queued.result.queued, queued.result.limited], ['queued', 2, true])
    const now = await x.agent.handle('queue_now', { id: lim.id, index: 1, text: 'later' })
    assert.deepEqual([now.ok, now.code], [false, 'limited'])
    assert.deepEqual((await x.agent.handle('queue_list', { id: lim.id })).result.items.map(e => e.text), ['LIMIT please', 'later'])
    const dropped = await x.agent.handle('queue_drop', { id: lim.id, index: 1, text: 'later' })
    assert.deepEqual(dropped.result, { id: lim.id, text: 'later', queued: 1 })
    assert.deepEqual(stateOf(x.home, lim.id).pending, ['LIMIT please'], 'the waiting list is saved while limited')
  } finally { await x.agent.shutdown() }
})

// ---- the hub routes: fake hub + passkey session, copied from test/control.test.js ---------------------------

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const ID = '0123456789abcdef'

async function setup() {
  let clock = Date.now()
  const h = await startHub({ nodes: NODES, config: CONFIG, now: () => clock, hubOptions: { pushOptions: { allowInsecure: true } } })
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
    const reg = await h.call(node, 'POST', '/v1/register', { session: 'agentd', session_id: `agentd-${node}`, poll_wait_s: 25 })
    assert.equal(reg.status, 200, JSON.stringify(reg.body))
    const hd = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': `agentd-${node}` }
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
  return { h, rq, phone, agentd, cookie, reauth, audit, advance: ms => { clock += ms }, stop: () => h.stop() }
}

test('control: the queue actions are known actions', () => {
  for (const action of ['queue_list', 'queue_drop', 'queue_now']) assert.ok(ACTIONS.includes(action), action)
})

test('control: send takes mode queue|interrupt, passes it through and audits mode=interrupt without the text', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]
    const SECRET = 'MESSAGE-with-secret-sk-999'

    const badMode = await x.phone('POST', '/v1/agentd/send', { node: 'pc', id: ID, text: 'x', mode: 'now' })
    assert.deepEqual([badMode.status, badMode.body.error], [400, 'bad_mode'])
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing refused was queued')

    for (const mode of ['queue', 'interrupt']) {
      const p = x.phone('POST', '/v1/agentd/send', { node: 'pc', id: ID, text: SECRET, mode })
      const req = await next()
      assert.deepEqual([req.action, req.params], ['send', { id: ID, text: SECRET, mode }])
      await d.answer(req.id, { ok: true, result: { id: ID, status: mode === 'interrupt' ? 'interrupting' : 'queued', queued: 1 } })
      assert.equal((await p).status, 200)
    }
    // no mode stays absent from the params, as before
    const plain = x.phone('POST', '/v1/agentd/send', { node: 'pc', id: ID, text: 'plain' })
    const req = await next()
    assert.deepEqual(req.params, { id: ID, text: 'plain' })
    await d.answer(req.id, { ok: true, result: { id: ID, status: 'running' } })
    await plain

    const log = x.audit()
    assert.deepEqual(log.map(e => [e.action, e.target]), [
      ['agentd.send', `pc:${ID}`],
      ['agentd.send', `pc:${ID} mode=interrupt`],
      ['agentd.send', `pc:${ID}`],
    ])
    assert.equal(JSON.stringify(log).includes(SECRET), false, 'the message text is never logged')
  } finally { await x.stop() }
})

test('control: GET queue is a read, drop needs no fresh assertion, now needs one like send; targets are node:id:index', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]
    const DROP = 'DROP-secret-sk-111', NOW = 'NOW-secret-sk-222'

    x.advance(6 * 60_000)                       // the passkey session is no longer fresh
    await d.poll(0)

    const g = x.phone('GET', `/v1/agentd/queue?node=pc&id=${ID}`)
    let req = await next()
    assert.deepEqual([req.action, req.params], ['queue_list', { id: ID }])
    await d.answer(req.id, { ok: true, result: { id: ID, items: [{ index: 0, text: DROP }], running: false, limited: false } })
    const gr = await g
    assert.equal(gr.status, 200, gr.text)
    assert.deepEqual(gr.body.items, [{ index: 0, text: DROP }])

    const drop = x.phone('POST', '/v1/agentd/queue/drop', { node: 'pc', id: ID, index: 0, text: DROP })
    req = await next()
    assert.deepEqual([req.action, req.params], ['queue_drop', { id: ID, index: 0, text: DROP }])
    await d.answer(req.id, { ok: true, result: { id: ID, text: DROP, queued: 0 } })
    assert.equal((await drop).status, 200)

    // both of these need a fresh assertion: no request is queued
    for (const [p, body] of [['/v1/agentd/queue/now', { node: 'pc', id: ID, index: 0, text: NOW }], ['/v1/agentd/send', { node: 'pc', id: ID, text: NOW }]]) {
      const r = await x.phone('POST', p, body)
      assert.deepEqual([r.status, r.body.error], [403, 'fresh_assertion_required'], p)
    }
    assert.deepEqual((await d.poll(0)).body.requests, [])

    assert.equal((await x.reauth()).status, 200)
    const now = x.phone('POST', '/v1/agentd/queue/now', { node: 'pc', id: ID, index: 1, text: NOW })
    req = await next()
    assert.deepEqual([req.action, req.params], ['queue_now', { id: ID, index: 1, text: NOW }])
    await d.answer(req.id, { ok: true, result: { id: ID, text: NOW, status: 'interrupting', queued: 1 } })
    const nr = await now
    assert.equal(nr.status, 200, nr.text)
    assert.equal(nr.body.status, 'interrupting')

    const log = x.audit()
    assert.deepEqual(log.map(e => [e.action, e.target]), [
      ['agentd.queue_list', `pc:${ID}`],
      ['agentd.queue_drop', `pc:${ID}:0`],
      ['agentd.queue_now', `pc:${ID}:1`],
    ])
    const auditText = JSON.stringify(log)
    for (const secret of [DROP, NOW]) assert.equal(auditText.includes(secret), false, 'the message text is never logged')
  } finally { await x.stop() }
})

test('control: queue routes validate node, id, index and text and queue nothing when refused', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    for (const [p, code] of [
      ['/v1/agentd/queue', 'bad_node'],
      ['/v1/agentd/queue?node=pc', 'bad_id'],
      ['/v1/agentd/queue?node=pc&id=../x', 'bad_id'],
      ['/v1/agentd/queue?node=pc&id=ABCDEFABCDEFABCD', 'bad_id'],
      ['/v1/agentd/queue?node=A%20B&id=' + ID, 'bad_node'],
    ]) {
      const r = await x.phone('GET', p)
      assert.deepEqual([r.status, r.body.error], [400, code], p)
    }

    for (const [p, body, code] of [
      ['/v1/agentd/queue/drop', {}, 'bad_node'],
      ['/v1/agentd/queue/drop', { node: 'pc' }, 'bad_id'],
      ['/v1/agentd/queue/drop', { node: 'pc', id: '../x', index: 0, text: 'x' }, 'bad_id'],
      ['/v1/agentd/queue/drop', { node: 'pc', id: ID, index: -1, text: 'x' }, 'bad_index'],
      ['/v1/agentd/queue/drop', { node: 'pc', id: ID, index: 5, text: 'x' }, 'bad_index'],
      ['/v1/agentd/queue/drop', { node: 'pc', id: ID, index: 1.5, text: 'x' }, 'bad_index'],
      ['/v1/agentd/queue/drop', { node: 'pc', id: ID, index: '0', text: 'x' }, 'bad_index'],
      ['/v1/agentd/queue/drop', { node: 'pc', id: ID, index: 0, text: 5 }, 'bad_prompt'],
      ['/v1/agentd/queue/drop', { node: 'pc', id: ID, index: 0, text: 'x'.repeat(8001) }, 'bad_prompt'],
      ['/v1/agentd/queue/now', { node: 'pc', id: ID, index: 5, text: 'x' }, 'bad_index'],
      ['/v1/agentd/queue/now', { node: 'pc', id: ID, index: 0, text: '' }, 'bad_prompt'],
      ['/v1/agentd/queue/now', { node: 'A B', id: ID, index: 0, text: 'x' }, 'bad_node'],
    ]) {
      const r = await x.phone('POST', p, body)
      assert.deepEqual([r.status, r.body.error], [400, code], `${p} ${JSON.stringify(body)}`)
    }
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing refused was queued')
  } finally { await x.stop() }
})
