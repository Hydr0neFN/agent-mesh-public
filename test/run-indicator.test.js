// The running indicator: the consult-run reader (lib/panel.js), the activity feed's push, and the hub side of
// { panel: { done, total } }. The page side is in mobile-agents-ui.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { readPanel } from '../lib/panel.js'
import { startActivityFeed } from '../lib/transcript.js'

const NOW = 1_800_000_000_000
const engines = (...states) => states.map((state, i) => ({ name: `engine-${i}`, state }))
function runFile(dir, { at = NOW - 60_000, pid = process.pid, ...over } = {}) {
  const file = path.join(dir, `${at}-${pid}.json`)
  fs.writeFileSync(file, JSON.stringify({ v: 1, id: `${at}-${pid}`, pid, session: 'mine', kind: 'all', startedAt: at, endedAt: null, question: 'SECRET', engines: engines('ok', 'failed', 'skipped', 'running', 'queued'), ...over }))
  return file
}
const read = (dir, extra = {}) => readPanel('mine', { env: { CONSULT_RUNS_DIR: dir }, now: NOW, ...extra })

test('reader: done = engines in a final state, and only the two numbers come out', () => {
  const dir = tmpDir()
  runFile(dir)
  assert.deepEqual(read(dir), { done: 3, total: 5 })
})

test('reader: another session, a dead pid, an ended run and a run over 30 minutes old are not ongoing', () => {
  for (const over of [{ session: 'other' }, { endedAt: NOW - 1000 }, { at: NOW - 31 * 60_000 }, { engines: [] }]) {
    const dir = tmpDir()
    runFile(dir, over)
    assert.equal(read(dir), null, JSON.stringify(over))
  }
  const dir = tmpDir()
  runFile(dir)
  assert.equal(read(dir, { alive: () => false }), null, 'dead pid')
})

test('reader: --mode first asks one engine at a time, so only the engines that really started count', () => {
  const dir = tmpDir()
  runFile(dir, { kind: 'first', engines: engines('running', 'queued', 'queued') })
  assert.deepEqual(read(dir), { done: 0, total: 1 })
  runFile(dir, { kind: 'first', engines: engines('skipped', 'failed', 'running', 'queued') })
  assert.deepEqual(read(dir), { done: 1, total: 2 }, 'a locked engine (skipped) never ran')
  runFile(dir, { kind: 'first', engines: engines('queued', 'queued') })
  assert.equal(read(dir), null, 'nothing started yet')
})

test('reader: a missing folder, a half-written file or junk = no panel, no throw; a good older run still counts', () => {
  const dir = tmpDir()
  assert.equal(read(path.join(dir, 'nope')), null)
  fs.writeFileSync(path.join(dir, `${NOW - 1000}-1.json`), '{"v":1,"session":"mi')
  fs.writeFileSync(path.join(dir, `${NOW - 2000}-2.json`), 'null')
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x')
  assert.equal(read(dir), null)
  runFile(dir)
  assert.deepEqual(read(dir), { done: 3, total: 5 })
})

test('feed: the run files are read only while busy or a run is open, and a change is pushed', async () => {
  let status = 'idle', panel = { done: 1, total: 3 }, reads = 0, t = NOW
  const sent = []
  const feed = startActivityFeed({ sessionId: 'no-transcript', cwd: tmpDir(), env: { CLAUDE_CONFIG_DIR: tmpDir() }, timers: false, now: () => t, readStatus: () => ({ status }), readPanel: () => { reads++; return panel }, send: async p => { sent.push(p) } })
  const tick = async () => { t += 1500; await feed.tick() }
  await tick()
  assert.equal(reads, 0, 'idle: nothing is read')
  status = 'busy'
  await tick()
  assert.deepEqual(sent.at(-1).panel, { done: 1, total: 3 })
  const n = sent.length
  await tick()
  assert.equal(sent.length, n, 'unchanged: no push')
  status = 'idle'
  await tick()
  panel = { done: 2, total: 3 }
  await tick()
  assert.deepEqual(sent.at(-1).panel, { done: 2, total: 3 }, 'an open run is followed after the session went idle')
  panel = null
  await tick()
  assert.equal(sent.at(-1).panel, undefined, 'the run ended: the push names none')
  const before = reads
  await tick()
  assert.equal(reads, before, 'no run, idle: nothing is read again')
  feed.stop()
})

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  return { ...r.body, headers: { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id } }
}
const push = (h, s, extra) => h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], ...extra }, s.headers)
const row = async (h, p) => (await h.call('phone', 'GET', '/v1/chat/sessions?session=mobile', undefined, p.headers)).body.sessions['pc/dev']
// the thread stream's status frames
async function stream(h, p) {
  // the timeout ends a wait for a frame that never comes: the test then fails instead of hanging
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 5000).unref()
  const res = await fetch(`${h.phoneUrl}/v1/chat/stream?session=mobile&peer=pc%2Fdev`, { headers: p.headers, signal: ac.signal })
  const reader = res.body.getReader(), dec = new TextDecoder()
  let buf = ''
  return {
    async status() {
      for (;;) {
        const m = /event: status\ndata: (.*)\n\n/.exec(buf)
        if (m) { buf = buf.slice(m.index + m[0].length); return JSON.parse(m[1]) }
        const r = await reader.read()
        if (r.done) throw new Error('stream closed')
        buf += dec.decode(r.value)
      }
    },
    close: () => ac.abort(),
  }
}

test('hub: two checked numbers reach the home list and the thread stream; anything else is no panel', async () => {
  const h = await startHub({ nodes: NODES })
  let s
  try {
    const dev = await reg(h, 'pc', 'dev')
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    await push(h, dev, { status: 'busy' })
    assert.equal('panel' in await row(h, p), false, 'an old client sends none')
    s = await stream(h, p)
    assert.equal('panel' in await s.status(), false)
    await push(h, dev, { status: 'busy', panel: { done: 3, total: 7, question: 'SECRET' } })
    assert.deepEqual((await s.status()).panel, { done: 3, total: 7 }, 'only the panel changed: still told')
    assert.deepEqual((await row(h, p)).panel, { done: 3, total: 7 })
    for (const bad of [{ done: 8, total: 7 }, { done: -1, total: 7 }, { done: 1, total: 21 }, { done: 1.5, total: 7 }, { done: '1', total: 7 }, 'x', null]) {
      await push(h, dev, { status: 'busy', panel: { done: 1, total: 2 } })
      await push(h, dev, { status: 'busy', panel: bad })
      assert.equal('panel' in await row(h, p), false, JSON.stringify(bad))
    }
    await push(h, dev, { status: 'busy', panel: { done: 0, total: 20 } })
    assert.deepEqual((await row(h, p)).panel, { done: 0, total: 20 })
  } finally { s?.close(); await h.stop() }
})

test('hub: the panel goes with the session and after 30 minutes without a push', async () => {
  let t = NOW
  const h = await startHub({ nodes: NODES, now: () => t })
  let s
  try {
    const dev = await reg(h, 'pc', 'dev')
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    s = await stream(h, p)
    await s.status()
    await push(h, dev, { status: 'busy', panel: { done: 1, total: 3 } })
    assert.deepEqual((await s.status()).panel, { done: 1, total: 3 })
    t += 4 * 60_000      // silent: not live
    assert.equal((await row(h, p))?.panel, undefined)
    await push(h, dev, { status: 'busy', panel: { done: 2, total: 3 } })
    assert.deepEqual((await row(h, p)).panel, { done: 2, total: 3 }, 'back again')
    t += 31 * 60_000
    await h.call('pc', 'GET', '/v1/poll?session=dev&wait=0', undefined, dev.headers)      // alive, but no push
    assert.equal((await row(h, p))?.panel, undefined, 'stale')
    await push(h, dev, { status: 'busy', panel: { done: 2, total: 3 } })
    await h.call('pc', 'POST', '/v1/unregister', { session: 'dev' }, dev.headers)
    assert.equal((await row(h, p))?.panel, undefined, 'gone')
  } finally { s?.close(); await h.stop() }
})
