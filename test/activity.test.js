// Hub side of the activity feed: POST /v1/activity auth and sanitizing, the ring, GET /v1/chat/activity,
// the SSE stream (delivery, resume, heartbeat), status, persistence, and the stale-session cleanup.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir, stubIdentify, quiet } from './helpers.js'
import { createHub, normalizeConfig } from '../hub/meshd.js'
import { createActivityStore } from '../hub/activity.js'
import { MAX_TEXT } from '../lib/transcript.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}
const phone = h => reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
const push = (h, node, s, session, events, extra = {}) => h.call(node, 'POST', '/v1/activity', { session, events, ...extra }, s.headers)
const get = (h, p, peer, qs = '') => h.call('phone', 'GET', `/v1/chat/activity?session=mobile&peer=${encodeURIComponent(peer)}${qs}`, undefined, p.headers)
const ev = (n, k = 'assistant') => ({ id: `e${n}`, t: Date.now(), k, text: `event ${n}` })

async function withHub(fn, opts = {}) {
  const h = await startHub({ nodes: NODES, ...opts })
  try { await fn(h) } finally { await h.stop() }
}

test('push: needs the session token; another node or another session cannot write someone else\'s feed', async () => {
  await withHub(async h => {
    const dev = await reg(h, 'pc', 'dev')
    const other = await reg(h, 'pc', 'other')
    const macDev = await reg(h, 'mac', 'dev')
    const p = await phone(h)

    assert.equal((await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [ev(1)] })).status, 401, 'no token')
    assert.equal((await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [ev(1)] }, { 'x-mesh-token': 'nope' })).status, 401, 'wrong token')
    // other session of the same node: its token is not dev's
    assert.ok([401, 409].includes((await push(h, 'pc', other, 'dev', [ev(1)])).status), 'another session token on dev')
    // another node claiming pc's session name: the key is always "<caller node>/<session>"
    assert.ok([401, 409].includes((await push(h, 'mac', dev, 'dev', [ev(1)])).status), 'dev token on the mac node')
    assert.equal((await push(h, 'mac', dev, 'nosuch', [ev(1)])).status, 404)
    assert.equal((await h.call('stranger', 'POST', '/v1/activity', { session: 'dev', events: [] }, dev.headers)).status, 403)
    assert.equal((await get(h, p, 'pc/dev')).body.events.length, 0, 'nothing got through')

    assert.equal((await push(h, 'pc', dev, 'dev', [ev(1)])).body.accepted, 1)
    assert.equal((await push(h, 'mac', macDev, 'dev', [ev(2)])).body.accepted, 1)
    assert.deepEqual((await get(h, p, 'pc/dev')).body.events.map(e => e.text), ['event 1'])
    assert.deepEqual((await get(h, p, 'mac/dev')).body.events.map(e => e.text), ['event 2'])
    const plain = await fetch(h.url + '/v1/activity', { method: 'POST', headers: { 'x-test-node': 'pc', ...dev.headers, 'content-type': 'text/plain' }, body: JSON.stringify({ session: 'dev', events: [ev(3)] }) })
    assert.equal(plain.status, 415, 'CSRF rule: JSON content type')
  })
})

test('read: only a chat session (the phone) with its token; bad peers are refused', async () => {
  await withHub(async h => {
    const dev = await reg(h, 'pc', 'dev')
    const p = await phone(h)
    await push(h, 'pc', dev, 'dev', [ev(1)])
    assert.equal((await h.call('phone', 'GET', '/v1/chat/activity?session=mobile&peer=pc%2Fdev')).status, 401)
    const viaPhone = (p2, headers) => fetch(h.phoneUrl + p2, { headers }).then(r => r.status)
    assert.equal(await viaPhone('/v1/chat/activity?session=dev&peer=pc%2Fdev', dev.headers), 404, 'an ordinary session cannot read feeds (it is no session of the phone node)')
    assert.equal((await get(h, p, 'not-an-address')).status, 400)
    assert.equal((await h.call('mac', 'GET', '/v1/chat/activity?session=mobile&peer=pc%2Fdev', undefined, p.headers)).status, 404, 'the tailnet listener has no phone routes (any node)')
    assert.equal(await viaPhone('/v1/chat/sessions?session=dev', dev.headers), 404)
    assert.equal((await get(h, p, 'pc/dev')).status, 200)
  })
})

test('ring: at most 500 events per session (oldest dropped), duplicate ids are ignored, batches over 200 are refused', async () => {
  await withHub(async h => {
    const dev = await reg(h, 'pc', 'dev')
    const p = await phone(h)
    for (let b = 0; b < 3; b++) {
      const r = await push(h, 'pc', dev, 'dev', Array.from({ length: 200 }, (_, i) => ev(b * 200 + i)))
      assert.equal(r.body.accepted, 200)
    }
    assert.equal((await push(h, 'pc', dev, 'dev', Array.from({ length: 201 }, (_, i) => ev(1000 + i)))).status, 400)
    assert.equal((await push(h, 'pc', dev, 'dev', [ev(599), ev(598)])).body.accepted, 0, 'same ids again: deduplicated')
    const all = (await get(h, p, 'pc/dev', '&limit=500')).body
    assert.equal(all.events.length, 500)
    assert.equal(all.events[0].seq, 101)
    assert.equal(all.events[0].text, 'event 100')
    assert.equal(all.head_seq, 600)
    assert.equal(all.last_seq, 600)
  })
})

test('GET filtering: since (exclusive), limit, newest first-page on a cold start, reset when the hub lost the feed', async () => {
  await withHub(async h => {
    const dev = await reg(h, 'pc', 'dev')
    const p = await phone(h)
    await push(h, 'pc', dev, 'dev', Array.from({ length: 30 }, (_, i) => ev(i + 1)))
    const cold = (await get(h, p, 'pc/dev', '&limit=5')).body
    assert.deepEqual(cold.events.map(e => e.seq), [26, 27, 28, 29, 30], 'cold start: the newest events')
    const page = (await get(h, p, 'pc/dev', '&since=10&limit=5')).body
    assert.deepEqual(page.events.map(e => e.seq), [11, 12, 13, 14, 15], 'resuming: the events right after since')
    assert.equal(page.last_seq, 15)
    assert.deepEqual((await get(h, p, 'pc/dev', '&since=30')).body.events, [])
    const reset = (await get(h, p, 'pc/dev', '&since=9999')).body
    assert.equal(reset.reset, true)
    assert.equal(reset.events.length, 30)
    assert.deepEqual((await get(h, p, 'pc/nobody')).body.events, [])
  })
})

test('the hub rebuilds and redacts every event, whatever the client sent', async () => {
  await withHub(async h => {
    const dev = await reg(h, 'pc', 'dev')
    const p = await phone(h)
    const secret = 'ghp_' + 'Z'.repeat(36)
    const r = await push(h, 'pc', dev, 'dev', [
      { k: 'assistant', text: `here is a key ${secret}`, thinking: 'hidden', tool_result: 'body', raw: { a: 1 } },
      { k: 'tool', name: 'Bash', arg: `echo ${secret}`, text: 'ignored for tools' },
      { k: 'nonsense', text: 'dropped' }, { k: 'assistant', text: '' }, 'junk', null,
      { k: 'user', text: 'x'.repeat(MAX_TEXT + 5000) },
    ])
    assert.equal(r.body.accepted, 3)
    const events = (await get(h, p, 'pc/dev')).body.events
    assert.ok(!JSON.stringify(events).includes(secret))
    assert.deepEqual(Object.keys(events[0]).sort(), ['k', 'seq', 't', 'text'])
    assert.equal(events[1].arg, 'echo [redacted]')
    assert.equal(events[1].text, undefined)
    assert.equal(events[2].text.length, MAX_TEXT)
  })
})

test('MESH_ACTIVITY=0 on the hub: pushes are accepted and dropped', async () => {
  const dataDir = tmpDir()
  const config = normalizeConfig({ nodes: NODES })
  const hub = createHub({ getConfig: () => config, dataDir, identify: stubIdentify, logger: quiet, env: { MESH_ACTIVITY: '0' } })
  const addr = await hub.listen('127.0.0.1', 0)
  const call = async (node, method, p, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${addr.port}${p}`, { method, headers: { 'x-test-node': node, 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  try {
    const dev = (await call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })).body
    const r = await call('pc', 'POST', '/v1/activity', { session: 'dev', events: [ev(1)] }, hdr(dev))
    assert.deepEqual([r.status, r.body.accepted, r.body.disabled], [200, 0, true])
  } finally { await hub.close() }
})

test('status: busy/idle from the push, per session in /v1/chat/sessions, stale after 3 minutes without a heartbeat', async () => {
  let t = 1_800_000_000_000
  await withHub(async h => {
    const dev = await reg(h, 'pc', 'dev')
    const quiet2 = await reg(h, 'pc', 'quiet')
    const p = await phone(h)
    await push(h, 'pc', dev, 'dev', [{ ...ev(1), t }], { status: 'busy' })
    await push(h, 'pc', quiet2, 'quiet', [], { status: 'bad status!' })
    const sessions = () => h.call('phone', 'GET', '/v1/chat/sessions?session=mobile', undefined, p.headers)
    let s = (await sessions()).body.sessions
    assert.equal(s['pc/dev'].status, 'busy')
    assert.equal(s['pc/dev'].activity_at, t)
    assert.equal(s['pc/dev'].last_text, 'event 1')
    assert.equal(s['pc/quiet'], undefined, 'an invalid status is ignored')
    assert.equal(s['phone/mobile'], undefined, 'the chat session itself is not listed')
    await push(h, 'pc', dev, 'dev', [], { status: 'idle' })
    assert.equal((await get(h, p, 'pc/dev')).body.status, 'idle')
    t += 4 * 60_000
    s = (await sessions()).body.sessions
    assert.equal(s['pc/dev'].status, null, 'a status nobody refreshed is not shown')
    assert.equal(s['pc/dev'].activity_count, 1)
  }, { now: () => t })
})

test('agents of an offline session are unknown, not running (home chip, agents list); they count again when the session is back', async () => {
  let t = 1_800_000_000_000
  await withHub(async h => {
    const dev = await reg(h, 'pc', 'dev')
    const p = await phone(h)
    const agents = [{ id: 'g1', t, k: 'agent', aid: 'toolu_A', ph: 'start', status: 'running', atype: 'Bash', text: 'build', bg: true }]
    await push(h, 'pc', dev, 'dev', [{ ...ev(1), t }, ...agents], { status: 'busy' })
    const chip = async () => (await h.call('phone', 'GET', '/v1/chat/sessions?session=mobile', undefined, p.headers)).body.sessions['pc/dev']?.agents_running
    const list = async () => (await h.call('phone', 'GET', '/v1/chat/agents?session=mobile&peer=pc%2Fdev', undefined, p.headers)).body
    assert.equal(await chip(), 1)
    assert.deepEqual([(await list()).running, (await list()).agents[0].status], [1, 'running'])
    t += 4 * 60_000      // no heartbeat, no status refresh for 4 minutes
    assert.equal(await chip(), 0, 'nothing is shown as running for a silent session')
    const off = await list()
    assert.deepEqual([off.running, off.agents[0].status], [0, 'unknown'])
    await push(h, 'pc', dev, 'dev', [], { status: 'idle' })
    assert.equal(await chip(), 1, 'the session reports again')
  }, { now: () => t })
})

test('persistence: the feed and its sequence numbers survive a hub restart; the file stays bounded', async () => {
  const dataDir = tmpDir()
  let h = await startHub({ nodes: NODES, dataDir })
  let dev = await reg(h, 'pc', 'dev')
  await push(h, 'pc', dev, 'dev', [ev(1), ev(2), ev(3)])
  await h.stop()
  h = await startHub({ nodes: NODES, dataDir })
  try {
    const p = await phone(h)    // the session token survived the restart too
    assert.deepEqual((await get(h, p, 'pc/dev')).body.events.map(e => e.seq), [1, 2, 3])
    await push(h, 'pc', dev, 'dev', [ev(4)])
    assert.equal((await get(h, p, 'pc/dev', '&since=3')).body.events[0].seq, 4, 'numbering continues')
  } finally { await h.stop() }

  const file = path.join(tmpDir(), 'activity.jsonl')
  const store = createActivityStore({ file, maxEvents: 20, maxFileBytes: 4000 })
  for (let i = 0; i < 400; i++) store.push('pc/dev', [{ id: `x${i}`, t: Date.now(), k: 'assistant', text: 'z'.repeat(100) }])
  assert.ok(fs.statSync(file).size < 20 * 200 * 2 + 400, `file is ${fs.statSync(file).size} bytes for 20 live events`)
  const again = createActivityStore({ file, maxEvents: 20 })
  assert.equal(again.list('pc/dev', 0, 500).events.at(-1).seq, 400)
  assert.equal(again.list('pc/dev', 0, 500).events.length, 20)
  assert.equal(createActivityStore({ file, now: () => Date.now() + 30 * 86400_000, ttlMs: () => 86400_000 }).list('pc/dev').events.length, 0, 'old events expire with the message TTL')
})

test('meta: text backfilled after a feed restart does not become the preview: the newest t wins, not the last pushed', () => {
  const t = Date.now()
  const store = createActivityStore()
  store.push('pc/dev', [{ id: 'u1', t: t - 120_000, k: 'user', text: 'go' }, { id: 'a1', t: t - 1_000, k: 'assistant', text: 'the newer reply' }])
  store.push('pc/dev', [{ id: 'u0', t: t - 3_600_000, k: 'user', text: 'queued an hour ago' }, { id: 'a0', t: t - 3_500_000, k: 'assistant', text: 'an older reply' }])
  const m = store.meta('pc/dev')
  assert.equal(m.last_text, 'the newer reply')
  assert.equal(m.agent_text, 'the newer reply')
  assert.equal(m.activity_at, t - 1_000)
  // the same time: the one pushed later
  store.push('pc/dev', [{ id: 'a2', t: t - 1_000, k: 'assistant', text: 'same time, pushed later' }])
  assert.equal(store.meta('pc/dev').last_text, 'same time, pushed later')
})

// ---- ctx (context meter) events: never a feed row, never the activity time, at most one per ring ----

const ctx = (id, t, tokens = 10) => ({ id, t, k: 'ctx', tokens })

test('ctx: an event with an older t does not move activity_at backwards; ctx:clear does not bump it', () => {
  const t = Date.now()
  const store = createActivityStore()
  store.push('pc/dev', [{ id: 'a1', t, k: 'assistant', text: 'hi' }])
  store.push('pc/dev', [ctx('ctx:1:10', t - 60_000)])
  assert.equal(store.meta('pc/dev').activity_at, t)
  store.push('pc/dev', [ctx('ctx:clear:0', t + 60_000, 0)])
  assert.equal(store.meta('pc/dev').activity_at, t, 'ctx:clear is not activity')
  assert.equal(store.meta('pc/dev').activity_at, store.list('pc/dev', 0, 10).events[0].t)
})

test('ctx: a ring holds at most one ctx event; the newest wins', () => {
  const t = Date.now()
  const store = createActivityStore()
  for (let i = 1; i <= 3; i++) store.push('pc/dev', [ctx(`ctx:${i}:${i * 10}`, t, i * 10)])
  const evs = store.list('pc/dev', 0, 10).events
  assert.equal(evs.filter(e => e.k === 'ctx').length, 1)
  assert.equal(evs.find(e => e.k === 'ctx').tokens, 30)
  assert.deepEqual(evs.map(e => e.seq), [3])
})

test('ctx: a full ring of real events loses no real event to ctx pushes after the first', () => {
  const t = Date.now()
  const store = createActivityStore({ maxEvents: 4 })
  store.push('pc/dev', [1, 2, 3, 4].map(i => ({ id: `e${i}`, t, k: 'assistant', text: `event ${i}` })))
  store.push('pc/dev', [ctx('ctx:1', t)])
  const afterFirst = store.list('pc/dev', 0, 10).events
  store.push('pc/dev', [ctx('ctx:2', t), ctx('ctx:3', t)])
  const evs = store.list('pc/dev', 0, 10).events
  assert.equal(evs.length, 4)
  assert.equal(evs.filter(e => e.k === 'ctx').length, 1)
  assert.deepEqual(evs.filter(e => e.k !== 'ctx').map(e => e.id), afterFirst.filter(e => e.k !== 'ctx').map(e => e.id))
})

test('ctx: re-pushing the same ctx id is skipped, not re-applied', () => {
  const t = Date.now()
  const store = createActivityStore()
  store.push('pc/dev', [{ id: 'a1', t, k: 'assistant', text: 'hi' }])
  store.push('pc/dev', [ctx('ctx:1:10', t)])
  const before = store.list('pc/dev', 0, 10).events
  assert.equal(store.push('pc/dev', [ctx('ctx:1:10', t + 1, 999)]).length, 0)
  assert.deepEqual(store.list('pc/dev', 0, 10).events, before)
})

test('ctx: a store reloaded from its file keeps exactly one ctx event', () => {
  const t = Date.now()
  const file = path.join(tmpDir(), 'activity.jsonl')
  const store = createActivityStore({ file })
  store.push('pc/dev', [{ id: 'e1', t, k: 'assistant', text: 'hi' }])
  store.push('pc/dev', [ctx('ctx:1:10', t, 10)])
  store.push('pc/dev', [ctx('ctx:2:20', t, 20)])
  const again = createActivityStore({ file })
  const evs = again.list('pc/dev', 0, 10).events
  assert.equal(evs.filter(e => e.k === 'ctx').length, 1)
  assert.equal(evs.find(e => e.k === 'ctx').tokens, 20)
  assert.equal(again.meta('pc/dev').activity_at, t)
})

// ---- SSE ----

async function openStream(h, p, peer, headers = {}) {
  const ac = new AbortController()
  const res = await fetch(`${h.phoneUrl}/v1/chat/stream?session=mobile&peer=${encodeURIComponent(peer)}`, { headers: { ...p.headers, ...headers }, signal: ac.signal })
  const frames = []
  let wake = null
  ;(async () => {
    const dec = new TextDecoder(); let buf = ''
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) { frames.push(buf.slice(0, i)); buf = buf.slice(i + 2); wake?.() }
      }
    } catch { /* aborted */ }
    frames.push('<closed>'); wake?.()
  })()
  const waitFor = async (fn, ms = 3000) => {
    const end = Date.now() + ms
    while (!frames.some(fn)) {
      if (Date.now() > end) throw new Error(`no frame; got ${JSON.stringify(frames)}`)
      await new Promise(r => { wake = r; setTimeout(r, 25) })
    }
    return frames.find(fn)
  }
  const data = f => JSON.parse(/^data: (.*)$/m.exec(f)[1])
  return { res, frames, waitFor, data, close: () => ac.abort() }
}

test('SSE: live delivery, status and msg events, resume from Last-Event-ID, heartbeat comments, token required', async () => {
  const h = await startHub({ nodes: NODES, hubOptions: { sseHeartbeatMs: 60 } })
  const url = h.phoneUrl
  try {
    const dev = (await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })).body
    const p = (await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-1', chat: true, poll_wait_s: 0 })).body
    dev.headers = hdr(dev); p.headers = hdr(p)

    assert.equal((await fetch(`${url}/v1/chat/stream?session=mobile&peer=pc%2Fdev`)).status, 401)
    assert.equal((await fetch(`${url}/v1/chat/stream?session=dev&peer=pc%2Fdev`, { headers: dev.headers })).status, 404, 'an ordinary session cannot read feeds')
    assert.equal((await fetch(`${h.url}/v1/chat/stream?session=mobile&peer=pc%2Fdev`, { headers: { 'x-test-node': 'phone', ...p.headers } })).status, 404, 'the tailnet listener has no phone routes')

    await push(h, 'pc', dev, 'dev', [ev(1), ev(2), ev(3)], { status: 'idle' })
    const s = await openStream(h, p, 'pc/dev')
    assert.match(s.res.headers.get('content-type'), /^text\/event-stream/)
    assert.equal(s.res.headers.get('cache-control'), 'no-store')
    // a cold connect replays the recent events, then the status
    await s.waitFor(f => /^id: 3$/m.test(f))
    assert.deepEqual(s.frames.filter(f => /event: activity/.test(f)).map(f => s.data(f).text), ['event 1', 'event 2', 'event 3'])
    assert.equal(s.data(await s.waitFor(f => /event: status/.test(f))).status, 'idle')

    // live
    const t0 = Date.now()
    await push(h, 'pc', dev, 'dev', [ev(4)], { status: 'busy' })
    const live = await s.waitFor(f => /^id: 4$/m.test(f))
    assert.equal(s.data(live).text, 'event 4')
    assert.ok(Date.now() - t0 < 500)
    await s.waitFor(f => /event: status/.test(f) && s.data(f).status === 'busy')

    // another session's events do not leak into this stream
    const other = (await h.call('pc', 'POST', '/v1/register', { session: 'other', session_id: 'sid-other' })).body
    await push(h, 'pc', { headers: hdr(other) }, 'other', [ev(50)])
    await push(h, 'pc', dev, 'dev', [ev(5)])
    await s.waitFor(f => /^id: 5$/m.test(f))
    assert.ok(!s.frames.some(f => f.includes('event 50')))

    // a chat message to/from this peer: a msg hint so the page refetches the thread
    await h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text: 'hi', from_session: 'mobile' }, p.headers)
    await s.waitFor(f => /event: msg/.test(f))

    // keep-alive comments
    await s.waitFor(f => f === ': hb')
    s.close()

    // resume: only what came after Last-Event-ID
    await push(h, 'pc', dev, 'dev', [ev(6), ev(7)])
    const r = await openStream(h, p, 'pc/dev', { 'last-event-id': '5' })
    await s.waitFor(() => true)
    await r.waitFor(f => /^id: 7$/m.test(f))
    assert.deepEqual(r.frames.filter(f => /event: activity/.test(f)).map(f => r.data(f).seq), [6, 7])
    // ?since works the same
    const q = await fetch(`${url}/v1/chat/stream?session=mobile&peer=pc%2Fdev&since=6`, { headers: p.headers })
    const reader = q.body.getReader()
    const first = new TextDecoder().decode((await reader.read()).value) + new TextDecoder().decode((await reader.read()).value)
    assert.match(first, /id: 7/)
    assert.ok(!/id: 6/.test(first))
    await reader.cancel()
    r.close()
  } finally { await h.stop() }
})

// ---- stale sessions ----

test('stale sessions leave the list after session_ttl_hours (default 24 h); queued messages stay; token activity keeps a session', async () => {
  let t = 1_800_000_000_000
  const H = 3600_000
  await withHub(async h => {
    const gone = await reg(h, 'pc', 'gone')
    const kept = await reg(h, 'pc', 'kept')
    const quiet2 = await reg(h, 'mac', 'recent')
    const names = async () => (await h.call('pc', 'GET', '/v1/peers')).body.peers.map(x => x.address).sort()
    assert.deepEqual(await names(), ['mac/recent', 'pc/gone', 'pc/kept'])
    // a message waits for pc/gone
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/gone', text: 'for later' })).status, 200)

    t += 23 * H
    h.hub.sweep()
    assert.deepEqual(await names(), ['mac/recent', 'pc/gone', 'pc/kept'], 'not yet')
    // kept: a token call (an activity push) at 23 h; recent: a poll
    assert.equal((await push(h, 'pc', kept, 'kept', [])).status, 200)
    assert.equal((await h.call('mac', 'GET', '/v1/pointers?session=recent&wait=0', undefined, quiet2.headers)).status, 200)

    t += 2 * H            // 25 h since gone's registration
    h.hub.sweep()
    assert.deepEqual(await names(), ['mac/recent', 'pc/kept'])
    assert.equal(h.hub.stats().queued, 1, 'its queued message is still there until it expires')
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/gone', text: 'again' })).status, 404, 'but nobody can send to a forgotten session')

    t += 25 * H
    h.hub.sweep()
    assert.deepEqual(await names(), [])
  }, { now: () => t })
})

test('session_ttl_hours: hub.json, then MESH_SESSION_TTL_HOURS, default 24; invalid values are refused', async () => {
  assert.equal(normalizeConfig({}, {}).session_ttl_hours, 24)
  assert.equal(normalizeConfig({}, { MESH_SESSION_TTL_HOURS: '6' }).session_ttl_hours, 6)
  assert.equal(normalizeConfig({ session_ttl_hours: 2 }, { MESH_SESSION_TTL_HOURS: '6' }).session_ttl_hours, 2)
  assert.equal(normalizeConfig({}, { MESH_SESSION_TTL_HOURS: 'junk' }).session_ttl_hours, 24)
  assert.throws(() => normalizeConfig({ session_ttl_hours: 0 }, {}), /session_ttl_hours/)
  assert.throws(() => normalizeConfig({ session_ttl_hours: '5' }, {}), /session_ttl_hours/)

  let t = 1_800_000_000_000
  await withHub(async h => {
    h.setConfig({ nodes: NODES, session_ttl_hours: 1 })
    await reg(h, 'pc', 'dev')
    t += 61 * 60_000
    h.hub.sweep()
    assert.deepEqual((await h.call('pc', 'GET', '/v1/peers')).body.peers, [])
  }, { now: () => t })
})

test('ctx: re-sending an older ctx id after a newer one was stored is still skipped', () => {
  const store = createActivityStore({ now: () => Date.parse('2026-10-23T10:00:00Z') })
  store.push('pc/dev', [ctx('ctx:A:1', 1)])
  store.push('pc/dev', [ctx('ctx:B:2', 2)])
  assert.equal(store.push('pc/dev', [ctx('ctx:A:1', 1)]).length, 0)
  assert.deepEqual(store.list('pc/dev').events.filter(e => e.k === 'ctx').map(e => e.id), ['ctx:B:2'])
})
