// The "Frequent" directories of the new-session picker (hub/dirusage.js, wired in hub/meshd.js): a started session counts for the
// directory the agentd resolved, per machine; GET /v1/agentd/dirs carries the top 3 as `frequent`; the counts survive a hub restart.
// The audit log was not used: it keeps 2000 entries of every action, so its start history is short (docs/MOBILE.md "Frequent").
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { createDirUsage, MAX_KEYS } from '../hub/dirusage.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'ask-human' } }
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 4000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(20)
  }
}

// ---- the store ----------------------------------------------------------------------------------------------

function store(file = null) {
  let t = 1_000
  return createDirUsage({ file, now: () => t++ })
}

test('store: top 3 per machine by count, equal counts: the more recently used first; nothing recorded = nothing returned', () => {
  const u = store()
  assert.deepEqual(u.top('pc'), [], 'no history, no group')
  for (const d of ['/a', '/b', '/c', '/d']) u.record('pc', d)          // all 1; /d is the most recent
  assert.deepEqual(u.top('pc'), [{ dir: '/d', count: 1 }, { dir: '/c', count: 1 }, { dir: '/b', count: 1 }], 'tie: newest first, at most 3')
  u.record('pc', '/a'); u.record('pc', '/a')                              // /a 3
  u.record('pc', '/b')                                                    // /b 2
  assert.deepEqual(u.top('pc'), [{ dir: '/a', count: 3 }, { dir: '/b', count: 2 }, { dir: '/d', count: 1 }])
  u.record('pc', '/c'); u.record('pc', '/c')                              // /c 3, used after /a
  assert.deepEqual(u.top('pc').map(e => e.dir), ['/c', '/a', '/b'], 'equal counts: the latest use wins')
  u.record('mac', '/m')
  assert.deepEqual(u.top('mac'), [{ dir: '/m', count: 1 }], 'counted per machine')
  assert.deepEqual(u.top('pc').map(e => e.dir), ['/c', '/a', '/b'], 'another machine does not change it')
  assert.deepEqual(u.top('nobody'), [])
})

test('store: unusable node or dir is refused and not counted', () => {
  const u = store()
  for (const [n, d] of [['', '/x'], ['PC', '/x'], ['pc', ''], ['pc', 'a\u0000b'], ['pc', 'x'.repeat(1025)], ['pc', 42], [null, '/x'], ['p\u0000c', '/x']]) assert.equal(u.record(n, d), false, JSON.stringify([n, d]))
  assert.equal(u.size(), 0)
  assert.equal(u.record('pc', 'x'.repeat(1024)), true)
})

test('store: persisted as {v:1, counts:{"node\\u0000dir": n}} (atomic, no tmp left), reloaded with the order, bounded by dropping the lowest counts', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'dir-usage.json')
  const u = store(file)
  u.record('pc', '/a'); u.record('pc', '/a'); u.record('pc', '/b')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(raw.v, 1)
  assert.deepEqual(raw.counts, { 'pc\u0000/a': 2, 'pc\u0000/b': 1 })
  assert.deepEqual(fs.readdirSync(dir), ['dir-usage.json'], 'tmp file renamed away')
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(createDirUsage({ file }).top('pc'), [{ dir: '/a', count: 2 }, { dir: '/b', count: 1 }])

  let t = 0
  const small = createDirUsage({ file: path.join(dir, 'small.json'), now: () => ++t, maxKeys: 3 })
  for (const d of ['/1', '/2', '/3']) small.record('pc', d)
  small.record('pc', '/3')                                                // /3: 2
  small.record('pc', '/4')                                                // over the bound: the lowest and oldest (/1) goes
  assert.equal(small.size(), 3)
  assert.deepEqual(small.top('pc', 9).map(e => e.dir), ['/3', '/4', '/2'])
  assert.equal(createDirUsage({ file: path.join(dir, 'small.json'), maxKeys: 3 }).size(), 3, 'the bound holds on disk too')
  assert.ok(MAX_KEYS >= 100 && MAX_KEYS <= 500)
})

test('store: a corrupt, foreign or hand-edited file loads as empty / drops the bad keys; no file is fine', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'dir-usage.json')
  assert.equal(createDirUsage({ file }).size(), 0)
  fs.writeFileSync(file, '{ not json')
  assert.equal(createDirUsage({ file }).size(), 0)
  fs.writeFileSync(file, JSON.stringify({ v: 2, counts: { 'pc\u0000/a': 5 } }))
  assert.equal(createDirUsage({ file }).size(), 0, 'unknown version')
  fs.writeFileSync(file, JSON.stringify({ v: 1, counts: { 'pc\u0000/ok': 3, 'pc/nosep': 2, 'PC\u0000/x': 2, 'pc\u0000/neg': -1, 'pc\u0000/frac': 1.5, 'pc\u0000/str': '9', '\u0000/nonode': 1 } }))
  assert.deepEqual(createDirUsage({ file }).top('pc'), [{ dir: '/ok', count: 3 }])
})

// ---- the hub ------------------------------------------------------------------------------------------------

// an agentd on `node`: registers as <node>/agentd and answers requests like bin/mesh-agentd.js
async function agentd(h, node, token) {
  const reg = await h.call(node, 'POST', '/v1/register', { session: 'agentd', session_id: `agentd-${node}`, poll_wait_s: 25 }, token ? { 'x-mesh-token': token } : {})
  assert.equal(reg.status, 200, JSON.stringify(reg.body))
  const hd = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': `agentd-${node}` }
  const poll = () => h.call(node, 'GET', '/v1/control/poll?session=agentd&wait=0', undefined, hd)
  await poll()                                                             // online
  return {
    token: reg.body.token,
    next: async () => (await until(async () => { const r = (await poll()).body.requests; return r.length ? r : null }, 'a request for the agentd'))[0],
    answer: (id, body) => h.call(node, 'POST', '/v1/control/result', { session: 'agentd', id, ...body }, hd),
  }
}
const phone = (h, method, p, body) => fetch(h.phoneUrl + p, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))

// start a session from the phone and let the agentd answer `reply` ({ ok, result } | { ok:false, ... })
async function start(h, d, node, dir, reply) {
  const p = phone(h, 'POST', '/v1/agentd/start', { node, dir, prompt: 'p' })
  const req = await d.next()
  assert.equal(req.action, 'start')
  await d.answer(req.id, reply)
  return p
}
const ok = dir => ({ ok: true, result: { id: '0123456789abcdef', dir, mode: 'headless', status: 'running' } })
async function dirs(h, d, node, reply = { ok: true, result: { mode: 'headless', permission_mode: 'default', dirs: [] } }) {
  const p = phone(h, 'GET', `/v1/agentd/dirs?node=${node}`)
  const req = await d.next()
  assert.equal(req.action, 'list_dirs')
  await d.answer(req.id, reply)
  return p
}

test('hub: a successful start counts for the directory the agentd resolved; the dirs list carries frequent (top 3), none without history', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const d = await agentd(h, 'pc')
    const first = await dirs(h, d, 'pc')
    assert.equal(first.status, 200)
    assert.equal('frequent' in first.body, false, 'no history: no frequent field')

    // the phone typed a path with a trailing slash; the agentd resolved it: that is what is counted
    assert.equal((await start(h, d, 'pc', '/work/app/', ok('/work/app'))).status, 200)
    assert.equal((await start(h, d, 'pc', '/work/app', ok('/work/app'))).status, 200)
    assert.equal((await start(h, d, 'pc', '/work/lib', ok('/work/lib'))).status, 200)
    assert.equal((await start(h, d, 'pc', '/work/docs', ok('/work/docs'))).status, 200)
    assert.equal((await start(h, d, 'pc', '/work/tmp', ok('/work/tmp'))).status, 200)
    const r = await dirs(h, d, 'pc', { ok: true, result: { mode: 'headless', permission_mode: 'default', dirs: [{ path: '/work/app', label: 'app', exists: true }] } })
    assert.deepEqual(r.body.frequent, [{ dir: '/work/app', count: 2 }, { dir: '/work/tmp', count: 1 }, { dir: '/work/docs', count: 1 }], 'top 3: count, then the most recent use')
    assert.equal(r.body.dirs.length, 1, 'the full list is untouched')

    // another machine has its own history
    const dm = await agentd(h, 'mac')
    assert.equal('frequent' in (await dirs(h, dm, 'mac')).body, false)
  } finally { await h.stop() }
})

test('hub: a start that was denied, failed, expired or is invalid is not counted', async () => {
  const h = await startHub({ nodes: NODES, hubOptions: { controlOptions: { ttlMs: 300 } } })
  try {
    const d = await agentd(h, 'pc')
    assert.equal((await start(h, d, 'pc', '/etc', { ok: false, denied: true, code: 'not_allowed', message: 'no' })).status, 403)
    assert.equal((await start(h, d, 'pc', '/x', { ok: false, code: 'too_many_sessions', message: 'full' })).status, 422)
    assert.equal((await phone(h, 'POST', '/v1/agentd/start', { node: 'pc', dir: '' })).status, 400)
    assert.equal((await phone(h, 'POST', '/v1/agentd/start', { node: 'pc', dir: 'x'.repeat(1025) })).status, 400)
    const expired = phone(h, 'POST', '/v1/agentd/start', { node: 'pc', dir: '/slow' })       // nobody answers
    await d.next()
    assert.equal((await expired).status, 504)
    assert.equal('frequent' in (await dirs(h, d, 'pc')).body, false, 'nothing counted')
    assert.equal((await start(h, d, 'pc', '/good', ok('/good'))).status, 200)
    assert.deepEqual((await dirs(h, d, 'pc')).body.frequent, [{ dir: '/good', count: 1 }])
  } finally { await h.stop() }
})

test('hub: the counts are persisted in <data dir>/dir-usage.json and survive a hub restart', async () => {
  const dataDir = tmpDir()
  let h = await startHub({ nodes: NODES, dataDir })
  let token
  try {
    const d = await agentd(h, 'pc')
    token = d.token
    await start(h, d, 'pc', '/work/app', ok('/work/app'))
    await start(h, d, 'pc', '/work/app', ok('/work/app'))
    await start(h, d, 'pc', '/work/lib', ok('/work/lib'))
  } finally { await h.stop() }
  const file = path.join(dataDir, 'dir-usage.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).counts, { 'pc\u0000/work/app': 2, 'pc\u0000/work/lib': 1 })
  h = await startHub({ nodes: NODES, dataDir })
  try {
    const d = await agentd(h, 'pc', token)      // the machine's agentd re-registers with its token
    assert.deepEqual((await dirs(h, d, 'pc')).body.frequent, [{ dir: '/work/app', count: 2 }, { dir: '/work/lib', count: 1 }])
  } finally { await h.stop() }
})
