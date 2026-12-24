// GET /v1/chat/search: the sessions, the phone's own messages and the reports that hold every token of q.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { createChatLog } from '../hub/chat.js'
import { createActivityStore } from '../hub/activity.js'
import { createReportStore, parseReport } from '../hub/reports.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }

async function withHub(fn, opts = {}) {
  const h = await startHub({ nodes: NODES, ...opts })
  try { await fn(h) } finally { await h.stop() }
}

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

async function registerSession(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

async function registerPhone(h, session = 'mobile') {
  const r = await h.call('phone', 'POST', '/v1/register', { session, session_id: `web-${session}`, chat: true, poll_wait_s: 0 })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

const search = (h, p, q, extra = '', session = 'mobile') =>
  h.call('phone', 'GET', `/v1/chat/search?session=${session}&q=${encodeURIComponent(q)}${extra}`, undefined, p.headers)
const threads = (h, p, session = 'mobile') => h.call('phone', 'GET', `/v1/chat/threads?session=${session}`, undefined, p.headers)

test('search needs the phone token and a q of 2-100 characters; the query is trimmed', async () => {
  await withHub(async h => {
    const phone = await registerPhone(h)
    assert.equal((await h.call('phone', 'GET', '/v1/chat/search?session=mobile&q=build')).status, 401)
    for (const q of ['', 'a', 'x'.repeat(101)]) {
      const r = await search(h, phone, q)
      assert.equal(r.status, 400, JSON.stringify(q))
      assert.equal(r.body.error, 'bad_query')
      assert.equal(r.body.message, 'q must be 2-100 characters')
    }
    const missing = await h.call('phone', 'GET', '/v1/chat/search?session=mobile', undefined, phone.headers)
    assert.equal(missing.status, 400)
    assert.equal(missing.body.error, 'bad_query')
    // an ordinary session (not a chat session) cannot use it
    const dev = await registerSession(h, 'phone', 'dev')
    assert.equal((await search(h, dev, 'build', '', 'dev')).status, 403)
    // the trimmed q comes back
    assert.equal((await search(h, phone, '  build  ')).body.q, 'build')
  })
})

test('messages: every token in any order and case; snippets hold the match; another phone never sees them', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    const phone = await registerPhone(h)
    const other = await registerPhone(h, 'mobile-2')
    const sent = await h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text: 'Deploy finished on the Alpha cluster', from_session: 'mobile' }, phone.headers)
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    await h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id: sent.body.msg_id, text: 'Alpha cluster is GREEN' }, dev.headers)
    await h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text: 'a private note of the other browser', from_session: 'mobile-2' }, other.headers)

    const r = await search(h, phone, 'CLUSTER alpha')
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.q, 'CLUSTER alpha')
    assert.deepEqual(r.body.messages.map(m => m.dir), ['in', 'out'], 'newest first')
    for (const m of r.body.messages) {
      assert.deepEqual(Object.keys(m).sort(), ['at', 'dir', 'id', 'peer', 'snippet'])
      assert.match(m.snippet, /alpha cluster/i)
    }
    // the peer key is the one /v1/chat/threads uses for that conversation
    const t = (await threads(h, phone)).body.threads
    assert.equal(t.length, 1)
    assert.equal(r.body.messages[0].peer, t[0].peer)
    assert.equal(r.body.messages[0].peer, 'pc/dev')

    // another phone's message is not in this phone's log (and its own search finds it)
    assert.deepEqual((await search(h, phone, 'private note')).body.messages, [])
    assert.deepEqual((await search(h, other, 'private note', '', 'mobile-2')).body.messages.map(m => m.peer), ['pc/dev'])
  })
})

test('reports: found by a body word and by the title; an archived report is still found and flagged', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    const phone = await registerPhone(h)
    const post = o => h.call('pc', 'POST', '/v1/reports', { session: 'dev', ...o }, dev.headers)
    const a = (await post({ title: 'Nightly deploy', body: 'The alpha cluster is green.' })).body
    const b = (await post({ title: 'Weekly notes', body: 'Nothing about the release here.' })).body
    assert.equal(a.ok, true, JSON.stringify(a))
    assert.equal(b.ok, true, JSON.stringify(b))

    let r = await search(h, phone, 'green')
    assert.deepEqual(r.body.reports.map(x => x.report_id), [a.report_id])
    assert.deepEqual(Object.keys(r.body.reports[0]).sort(), ['archived', 'at', 'project', 'report_id', 'snippet', 'title'])
    assert.match(r.body.reports[0].snippet, /green/i)
    assert.deepEqual([r.body.reports[0].title, r.body.reports[0].archived, r.body.reports[0].project], ['Nightly deploy', false, ''])

    r = await search(h, phone, 'nightly')
    assert.deepEqual(r.body.reports.map(x => x.report_id), [a.report_id], 'a title-only match still returns the report')

    const arch = await h.call('phone', 'POST', '/v1/chat/reports/archive', { session: 'mobile', report_id: a.report_id, archived: true }, phone.headers)
    assert.equal(arch.status, 200, JSON.stringify(arch.body))
    r = await search(h, phone, 'green')
    assert.deepEqual(r.body.reports.map(x => [x.report_id, x.archived]), [[a.report_id, true]])
  })
})

test('sessions: found by name and by cwd (the record the phone knows), de-duplicated, the chat session skipped', async () => {
  await withHub(async h => {
    const phone = await registerPhone(h)
    await registerSession(h, 'pc', 'deploybot', { cwd: 'C:\\work\\alpha' })
    await registerSession(h, 'mac', 'buildr', { cwd: 'C:\\work\\alpha\\sub' })

    let r = await search(h, phone, 'deploybot')
    assert.deepEqual(r.body.sessions, [{ peer: 'pc/deploybot', title: 'deploybot', sub: 'pc · C:\\work\\alpha' }])

    r = await search(h, phone, 'alpha')
    assert.deepEqual(r.body.sessions.map(s => s.title).sort(), ['buildr', 'deploybot'])
    assert.equal(new Set(r.body.sessions.map(s => s.peer)).size, r.body.sessions.length, 'one row per phone peer key')
    assert.equal(r.body.sessions.find(s => s.title === 'buildr').sub, 'mac · C:\\work\\alpha\\sub')

    assert.deepEqual((await search(h, phone, 'mobile')).body.sessions, [], 'the phone chat session is not a session hit')
  })
})

test('no match is three empty arrays; limit caps each kind separately', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    await registerSession(h, 'pc', 'deployone', { cwd: '/srv/alpha' })
    await registerSession(h, 'pc', 'deploytwo', { cwd: '/srv/alpha' })
    const phone = await registerPhone(h)
    const post = o => h.call('pc', 'POST', '/v1/reports', { session: 'dev', ...o }, dev.headers)
    for (const i of [1, 2]) {
      await h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text: `alpha message ${i}`, from_session: 'mobile' }, phone.headers)
      await post({ title: `Report ${i}`, body: `alpha body ${i}` })
    }

    const none = (await search(h, phone, 'zzzznothing')).body
    assert.deepEqual([none.sessions, none.messages, none.reports], [[], [], []])

    const all = (await search(h, phone, 'alpha')).body
    assert.deepEqual([all.sessions.length, all.messages.length, all.reports.length], [2, 2, 2])
    const one = (await search(h, phone, 'alpha', '&limit=1')).body
    assert.deepEqual([one.sessions.length, one.messages.length, one.reports.length], [1, 1, 1])
  })
})

test('unit: createChatLog.search and the reports store search', () => {
  const dir = tmpDir()
  const clock = { t: 1_000_000 }
  const chat = createChatLog({ file: path.join(dir, 'chat.jsonl'), now: () => clock.t, ttlMs: () => 3600_000 })
  chat.add({ id: 'm1', phone: 'phone/mobile', peer: 'pc/dev', dir: 'in', text: 'hello there', at: clock.t })
  chat.add({ id: 'm2', phone: 'phone/mobile', peer: 'pc/ops', dir: 'out', text: 'the alpha BUILD is green', at: clock.t + 1 })
  chat.add({ id: 'm3', phone: 'phone/mobile', peer: 'pc/dev', dir: 'in', text: 'x'.repeat(300) + ' alpha ' + 'y'.repeat(300), at: clock.t + 2 })
  chat.add({ id: 'm4', phone: 'phone/other', peer: 'pc/dev', dir: 'in', text: 'alpha build for another phone', at: clock.t + 3 })

  const hits = chat.search('phone/mobile', ['alpha', 'build'], 10)
  assert.deepEqual(hits.map(e => e.id), ['m2'])
  assert.deepEqual(Object.keys(hits[0]).sort(), ['at', 'conv', 'dir', 'id', 'peer', 'snippet'])
  assert.equal(hits[0].conv, null)
  assert.deepEqual(chat.search('phone/mobile', ['alpha'], 2).map(e => e.id), ['m3', 'm2'], 'newest first, capped')
  const snip = chat.search('phone/mobile', ['alpha'], 10)[0].snippet
  assert.ok(snip.includes('alpha') && snip.length <= 122, snip)
  assert.ok(snip.startsWith('…') || snip.endsWith('…'), 'a cut snippet is marked')
  assert.deepEqual(chat.search('phone/other', ['alpha'], 10).map(e => e.id), ['m4'], 'per phone')

  const rclock = { t: Date.UTC(2026, 9, 24, 8, 0, 0) }
  const store = createReportStore({ now: () => rclock.t })
  const add = (title, body) => { const r = store.post({ node: 'pc', session: 'dev', label: 'dev' }, parseReport({ title, body })); rclock.t += 1000; return r.report }
  const a = add('Morning report', 'All green today.')
  const b = add('Evening report', 'All green again.')
  assert.deepEqual(store.search(['green'], 10).map(r => r.report_id), [b.report_id, a.report_id], 'newest first')
  assert.deepEqual(store.search(['morning'], 10).map(r => r.report_id), [a.report_id])
  assert.equal(store.search(['green'], 1).length, 1, 'the limit caps it')
  store.archive(b.report_id, true)
  assert.deepEqual(store.search(['green'], 10).map(r => r.report_id), [b.report_id, a.report_id], 'archived reports are searched too')
  assert.deepEqual(store.search(['green', 'purple'], 10), [], 'every token must match')
  assert.equal(fs.existsSync(path.join(dir, 'chat.jsonl')), true)
})

test('session text: the user and assistant text of the feeds that holds every token, newest first, at most 20', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    const ops = await registerSession(h, 'mac', 'ops')
    const phone = await registerPhone(h)
    const t0 = Date.now()
    const push = async (node, s, session, events) => {
      const r = await h.call(node, 'POST', '/v1/activity', { session, events }, hdr(s))
      assert.equal(r.status, 200, JSON.stringify(r.body))
    }
    await push('pc', dev, 'dev', Array.from({ length: 30 }, (_, i) => ({ k: 'assistant', t: t0 - 100_000 + i * 1000, text: `zebra report number ${i}` })))
    await push('mac', ops, 'ops', [
      { k: 'user', t: t0 - 500, text: 'please count the ZEBRA herd report' },
      { k: 'tool', t: t0 - 400, name: 'Bash', text: 'zebra report in a tool call' },
      { k: 'assistant', t: t0 - 300, sub: 'agent1', text: 'zebra report of a subagent' },
    ])

    const r = await search(h, phone, 'report zebra')
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const a = r.body.activity
    assert.equal(a.length, 20)
    assert.deepEqual(Object.keys(a[0]).sort(), ['at', 'peer', 'role', 'seq', 'snippet'])
    assert.deepEqual([a[0].peer, a[0].role, a[0].at], ['mac/ops', 'user', t0 - 500])
    assert.match(a[0].snippet, /ZEBRA herd/)
    assert.deepEqual([a[1].peer, a[1].role], ['pc/dev', 'assistant'])
    assert.match(a[1].snippet, /number 29/)
    assert.deepEqual(a.map(x => x.at), a.map(x => x.at).sort((x, y) => y - x), 'newest first')
    assert.ok(a.every(x => !/tool call|subagent/.test(x.snippet)))
    assert.equal(r.body.activity_partial, undefined)
  })
})

test('session text search stops at its time limit and says so', () => {
  const store = createActivityStore({ now: () => 5000, ttlMs: () => 1e9 })
  store.push('pc/dev', Array.from({ length: 1500 }, (_, i) => ({ k: 'assistant', t: i, text: `word ${i}` })))
  const all = store.search(['word'], 20, 60_000)
  assert.deepEqual([all.hits.length, all.partial, all.hits[0].at], [20, false, 1499])
  const cut = store.search(['nothing-here'], 20, 0)
  assert.deepEqual([cut.hits.length, cut.partial], [0, true])
})
