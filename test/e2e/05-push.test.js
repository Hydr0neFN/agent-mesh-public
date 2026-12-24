// E2E-6 / E2E-7: push notifications. A Claude Code session (real MCP server over stdio) and a terminal transcript feed
// (POST /v1/activity) trigger the pushes; the decrypted push at the stand-in push service is what the phone would show
// (short text, mute, terminal presence, coalescing); then a tap on each of those real pushes is replayed in the real /chat page
// (headless browser). docs/MOBILE.md "Push notifications".
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { startE2E, until, closeBrowser } from './harness.js'

after(closeBrowser)

let evSeq = 0
const act = (raw, name, body) => raw.call('POST', '/v1/activity', { session: name, events: [], ...body })
// a terminal session's turn: busy (with the assistant's last text), a second later idle = "finished"
async function finish(x, raw, name, text) {
  const events = text ? [{ id: `ev${++evSeq}`, t: x.clock.t, k: 'assistant', text }] : []
  assert.equal((await act(raw, name, { status: 'busy', events })).status, 200)
  x.advance(1000)
  assert.equal((await act(raw, name, { status: 'idle' })).status, 200)
}
const terminalUser = (x, raw, name, text) => act(raw, name, { events: [{ id: `ev${++evSeq}`, t: x.clock.t, k: 'user', text }] })
const nth = async (x, n) => (await x.push.waitFor(n))[n - 1]
const peerUrl = peer => `/chat#/peer/${encodeURIComponent(peer)}`
// what every lock screen push must satisfy, whatever the kind
const short = p => {
  assert.ok(p.title.length <= 40, `title ${p.title.length} chars: ${p.title}`)
  assert.ok(p.body.length <= 90, `body ${p.body.length} chars: ${p.body}`)
  assert.ok(!/[\r\n]/.test(p.title + p.body), 'one line')
}
const BUSY0 = { clock: true, config: { push_min_busy_s: 0 } }

// ---- E2E-6 push composition (API level) --------------------------------------------------------------------------------

test('E2E-6 short text per kind: "<name>: <action>" title, one-line body, tag and url for finished / needs you / new message / new report / answer needed', async () => {
  const x = await startE2E(BUSY0)
  try {
    const dev = await x.session('dev')
    const wk = await x.rawSession('worker')
    await x.phone.subscribe()

    await finish(x, wk, 'worker', '**Build** finished.\nAll 12 tests passed')
    const fin = await nth(x, 1)
    assert.deepEqual([fin.title, fin.body, fin.tag, fin.url], ['Finished', 'worker', 'pc/worker', peerUrl('pc/worker')])

    // a session that waits for the owner after work
    assert.equal((await act(wk, 'worker', { status: 'busy' })).status, 200)
    assert.equal((await act(wk, 'worker', { status: 'waiting', waiting_for: 'Approve the plan' })).status, 200)
    const needs = await nth(x, 2)
    assert.deepEqual([needs.title, needs.body, needs.tag, needs.url], ['Needs you', 'worker', 'pc/worker', peerUrl('pc/worker')])

    // a message to the phone rings only with notify: true
    await dev.ok('mesh_send', { to: 'phone/mobile', text: 'quiet progress note' })
    await x.push.quiet(2)
    await dev.ok('mesh_send', { to: 'phone/mobile', text: 'Done, please look\nat the diff', notify: true })
    const msg = await nth(x, 3)
    assert.deepEqual([msg.title, msg.body, msg.tag, msg.url], ['New message', 'dev', 'pc/dev', peerUrl('pc/dev')])

    const r = await dev.ok('report_post', { title: 'Nightly result', body: 'All **12** checks passed.' })
    const rep = await nth(x, 4)
    assert.deepEqual([rep.title, rep.body, rep.tag, rep.url], ['New report', 'dev - Nightly result', `report:${r.report_id}`, `/chat#/reports/${encodeURIComponent(r.report_id)}`])

    const a = await dev.ok('ask_post', { question: 'Deploy to production now?', options: ['yes', 'no'], dedupe_key: 'deploy', blocking: true })
    const ask = await nth(x, 5)
    assert.deepEqual([ask.title, ask.body, ask.tag, ask.url], ['Answer needed', 'dev', `ask:${a.ask_id}`, `/chat#/asks/${a.ask_id}`])

    for (const p of x.push.all()) short(p)
    await x.push.quiet(5)
  } finally { await x.stop() }
})

test('E2E-6 clipping: a very long session name and 500-char texts keep the action in the title and end the body with an ellipsis; multi-line text is one line', async () => {
  const x = await startE2E(BUSY0)
  try {
    const name = 'extraordinarily-long-session-name'
    const big = Array.from({ length: 50 }, (_, i) => `line${i}:xxxx`).join('\n')       // 50 lines, >500 chars
    assert.ok(big.length >= 500)
    const dev = await x.session(name)
    const wk = await x.rawSession('w'.repeat(60))
    await x.phone.subscribe()

    await finish(x, wk, 'w'.repeat(60), big)
    const fin = await nth(x, 1)
    assert.equal(fin.title, 'Finished')
    assert.equal(fin.body, 'w'.repeat(60))

    await dev.ok('mesh_send', { to: 'phone/mobile', text: big, notify: true })
    const msg = await nth(x, 2)
    assert.equal(msg.title, 'New message')
    assert.equal(msg.body, name)

    await dev.ok('report_post', { title: 'Big one', body: big })
    const rep = await nth(x, 3)
    assert.equal(rep.title, 'New report')
    assert.equal(rep.body, `${name} - Big one`)

    await dev.ok('ask_post', { question: big, dedupe_key: 'big', blocking: true })
    const ask = await nth(x, 4)
    assert.equal(ask.title, 'Answer needed')
    assert.equal(ask.body, name)

    const all = x.push.all()
    for (const p of all) short(p)
    for (const p of all) assert.ok(/^(Finished|New message|New report|Answer needed)$/.test(p.title), p.title)
  } finally { await x.stop() }
})

test('E2E-6 mute: a muted session is dropped for finished, new message and report while others still arrive, a blocking ask still pushes, unmute restores', async () => {
  const x = await startE2E(BUSY0)
  try {
    await x.phone.subscribe()
    const mute = on => x.phone.post('/v1/chat/push/mute', { peer: 'pc/dev', on })
    const prefs = async () => (await x.phone.get('/v1/chat/push/prefs')).body
    // a terminal feed and an MCP server cannot hold one name at once: the feed finishes its turns first and signs off (a clean close frees the name)
    const signOff = (raw, name) => x.hub.call('pc', 'POST', '/v1/unregister', { session: name }, raw.headers)

    const on = await mute(true)
    assert.deepEqual([on.status, on.body], [200, { ok: true, muted: ['pc/dev'] }])
    assert.deepEqual((await prefs()).muted, ['pc/dev'])

    // finished: the muted session is dropped, another one arrives
    const devT = await x.rawSession('dev')
    const webT = await x.rawSession('web')
    await finish(x, devT, 'dev', 'dev is done')
    await x.push.quiet(0)
    await finish(x, webT, 'web', 'web is done')
    assert.equal((await nth(x, 1)).title, 'Finished')
    // unmuted: the same session pushes again (a clean gap later)
    assert.equal((await mute(false)).status, 200)
    x.advance(200_000)
    await finish(x, devT, 'dev', 'dev is done again')
    const again = await nth(x, 2)
    assert.deepEqual([again.title, again.body], ['Finished', 'dev'])
    assert.equal((await mute(true)).status, 200)
    await signOff(devT, 'dev'); await signOff(webT, 'web')

    // new message and report: dropped for the muted session, delivered for the other
    const dev = await x.session('dev')
    const web = await x.session('web')
    x.advance(200_000)
    await dev.ok('mesh_send', { to: 'phone/mobile', text: 'dev says hi', notify: true })
    await dev.ok('report_post', { title: 'Muted report', body: 'nobody sees a push' })
    await x.push.quiet(2)
    await web.ok('mesh_send', { to: 'phone/mobile', text: 'web says hi', notify: true })
    assert.equal((await nth(x, 3)).title, 'New message')
    await web.ok('report_post', { title: 'Open report', body: 'visible' })
    assert.equal((await nth(x, 4)).title, 'New report')

    // a blocking ask is never muted
    const a = await dev.ok('ask_post', { question: 'May I continue?', dedupe_key: 'cont', blocking: true })
    const ask = await nth(x, 5)
    assert.deepEqual([ask.title, ask.tag], ['Answer needed', `ask:${a.ask_id}`])

    // muted pushes are gone, not delayed; the phone still has both reports
    await x.push.quiet(5)
    assert.equal((await x.phone.get('/v1/chat/reports')).body.reports.length, 2)
    assert.deepEqual((await prefs()).muted, ['pc/dev'])

    // unmute: the next report of that session pushes again
    const off = await mute(false)
    assert.deepEqual([off.status, off.body], [200, { ok: true, muted: [] }])
    assert.deepEqual((await prefs()).muted, [])
    await dev.ok('report_post', { title: 'Unmuted report', body: 'visible now' })
    assert.equal((await nth(x, 6)).title, 'New report')
  } finally { await x.stop() }
})

test('E2E-6 presence: a terminal `user` event holds back "finished" while fresh, a [agent-mesh] one does not count, the push comes after the window, a blocking ask is never held back', async () => {
  const x = await startE2E(BUSY0)
  try {
    const web = await x.session('web')
    const dev = await x.rawSession('dev')
    const term = await x.rawSession('term')
    await x.phone.subscribe()

    // the owner types in a terminal right now: no "finished"
    assert.equal((await terminalUser(x, term, 'term', 'typing at the keyboard')).status, 200)
    await finish(x, dev, 'dev', 'first result')
    await x.push.quiet(0)

    // two minutes later (past the 120 s presence window) an injected '[agent-mesh]' line is not the owner
    x.advance(200_000)
    assert.equal((await terminalUser(x, term, 'term', '[agent-mesh] Message m1 from phone/mobile')).status, 200)
    await finish(x, dev, 'dev', 'second result')
    const p1 = await nth(x, 1)
    assert.deepEqual([p1.title, p1.body], ['Finished', 'dev'])

    // the owner types again; the session finishes later than the window: pushed
    x.advance(10_000)
    assert.equal((await terminalUser(x, term, 'term', 'one more thing')).status, 200)
    assert.equal((await act(dev, 'dev', { status: 'busy' })).status, 200)
    x.advance(130_000)
    assert.equal((await act(dev, 'dev', { status: 'idle' })).status, 200)
    assert.equal((await nth(x, 2)).title, 'Finished')

    // fresh presence again: a blocking ask from a real session still pushes at once
    assert.equal((await terminalUser(x, term, 'term', 'still here')).status, 200)
    const a = await web.ok('ask_post', { question: 'Which branch?', options: ['main'], dedupe_key: 'br', blocking: true })
    const ask = await nth(x, 3)
    assert.deepEqual([ask.title, ask.tag], ['Answer needed', `ask:${a.ask_id}`])
    // and the terminal still holds back a non-blocking report
    await web.ok('report_post', { title: 'Held back', body: 'the owner is at the keyboard' })
    await x.push.quiet(3)
  } finally { await x.stop() }
})

test('E2E-6 coalescing: several events in one window are ONE digest push (n new reports, or n sessions), tag mesh-digest', async () => {
  const x = await startE2E({ ...BUSY0, windowMs: 1500 })
  try {
    const dev = await x.session('dev')
    const wk = await x.rawSession('worker')
    await x.phone.subscribe()

    for (const t of ['Alpha', 'Beta', 'Gamma']) await dev.ok('report_post', { title: `${t} report`, body: `body of ${t}` })
    const reports = await nth(x, 1)
    assert.deepEqual([reports.title, reports.body, reports.tag, reports.url], ['3 new reports', 'Alpha report, Beta report, Gamma report', 'mesh-digest', '/chat#/reports'])
    await x.push.quiet(1)

    // mixed kinds: one digest counting sessions, tag mesh-digest, url the sessions list
    x.advance(200_000)
    await finish(x, wk, 'worker', 'done')
    await dev.ok('report_post', { title: 'Delta report', body: 'body of Delta' })
    const mixed = await nth(x, 2)
    assert.deepEqual([mixed.title, mixed.body, mixed.tag, mixed.url], ['2 sessions: 1 finished, 1 report', 'worker, dev', 'mesh-digest', '/chat'])
    await x.push.quiet(2)
    for (const p of x.push.all()) short(p)
  } finally { await x.stop() }
})

// ---- E2E-7 notification-tap routing (browser) --------------------------------------------------------------------------

const hashOf = url => (url.includes('#') ? '#' + url.split('#')[1] : '')
const decodedHash = page => decodeURIComponent(new URL(page.url()).hash)
// a tap on a notification with the app closed opens `url` (/chat + hash)
const tap = (x, url, opts = {}) => x.openPage({ hash: hashOf(url), serviceWorkers: 'block', ...opts })
// the next tap in the same browser profile (its login stays in localStorage): the app was closed in between, so it starts cold again.
// A second profile would register the chat session "mobile" a second time while the first one is still live, and its views stay on "Loading...".
const retap = async (page, url) => { const origin = new URL(page.url()).origin; await page.goto('about:blank'); await page.goto(origin + url); return page }

test('E2E-7 tap routing: the real pushes of a blocking ask, a report and a peer message open the ask card, the report reader and the thread', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const dev = await x.session('dev')
    await x.phone.subscribe()
    const a = await dev.ok('ask_post', { question: 'Ship it?', options: ['yes', 'no'], dedupe_key: 'ship', blocking: true })
    const ask = await nth(x, 1)
    const r = await dev.ok('report_post', { title: 'Tap report', body: 'The reader body text.' })
    const rep = await nth(x, 2)
    await dev.ok('mesh_send', { to: `phone/${x.phone.session}`, text: 'ping from dev', notify: true })
    const msg = await nth(x, 3)
    assert.deepEqual([ask.url, rep.url, msg.url], [`/chat#/asks/${a.ask_id}`, `/chat#/reports/${r.report_id}`, '/chat#/peer/pc%2Fdev'])

    const p1 = await tap(x, ask.url)
    await p1.waitForSelector(`[data-askcard="${a.ask_id}"]`)
    assert.ok((await p1.textContent(`[data-askcard="${a.ask_id}"]`)).includes('Ship it?'))
    assert.deepEqual(await p1.$$eval(`[data-askcard="${a.ask_id}"] [data-askopt]`, bs => bs.map(b => b.textContent.trim())), ['yes', 'no'])
    assert.equal(decodedHash(p1), `#/asks/${a.ask_id}`)
    assert.deepEqual(p1.errors, [])

    const p2 = await retap(p1, rep.url)
    await p2.waitForSelector('.repbody')
    assert.ok((await p2.textContent('.repbody')).includes('The reader body text.'))
    assert.equal((await p2.textContent('.reptitle')).trim(), 'Tap report')
    assert.equal(decodedHash(p2), `#/reports/${r.report_id}`)
    assert.deepEqual(p2.errors, [])

    const p3 = await retap(p1, msg.url)
    await p3.waitForSelector('#input', { state: 'visible' })
    assert.equal(decodedHash(p3), '#/peer/pc/dev')
    assert.equal(new URL(p3.url()).hash, '#/peer/pc%2Fdev')
    assert.deepEqual(p3.errors, [])
  } finally { await x.stop() }
})

test('E2E-7 digest taps: "n new reports" opens the reports list, a mixed digest opens the sessions list', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api', clock: true, config: { push_min_busy_s: 0 }, windowMs: 1500 })
  try {
    const dev = await x.session('dev')
    const wk = await x.rawSession('worker')
    await x.phone.subscribe()
    for (const t of ['One', 'Two']) await dev.ok('report_post', { title: `${t} digest report`, body: `body ${t}` })
    const reports = await nth(x, 1)
    x.advance(200_000)
    await finish(x, wk, 'worker', 'done')
    await dev.ok('report_post', { title: 'Three digest report', body: 'body Three' })
    const mixed = await nth(x, 2)
    assert.deepEqual([reports.tag, reports.url, mixed.tag, mixed.url], ['mesh-digest', '/chat#/reports', 'mesh-digest', '/chat'])

    const p1 = await tap(x, reports.url)
    await p1.waitForSelector('.repc')
    assert.deepEqual(await p1.$$eval('.repc .rtitle', els => els.map(e => e.textContent.trim()).sort()), ['One digest report', 'Three digest report', 'Two digest report'])
    assert.equal(decodedHash(p1), '#/reports')
    assert.deepEqual(p1.errors, [])

    const p2 = await retap(p1, mixed.url)
    await p2.waitForSelector('button.row[data-peer]')
    const peers = await p2.$$eval('button.row[data-peer]', els => els.map(e => e.getAttribute('data-peer')))
    assert.ok(peers.includes('pc/dev'), peers.join(','))        // pc/worker (terminal feed only, no MCP server) is not asked for
    assert.equal(new URL(p2.url()).hash, '')
    assert.deepEqual(p2.errors, [])
  } finally { await x.stop() }
})

test('E2E-7 service-worker path: a pending-open entry in the Cache API routes the page on its next start (ask card, report reader, thread, reports list, sessions list)', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const dev = await x.session('dev')
    const a = await dev.ok('ask_post', { question: 'Tap via worker?', options: ['yes'], dedupe_key: 'sw', blocking: true })
    const r = await dev.ok('report_post', { title: 'Worker tap report', body: 'Worker reader body.' })

    // no service worker: with one registered, the second navigation of the same page fails (net::ERR_FAILED) behind the harness proxy
    const page = await x.openPage({ hash: '#/reports', serviceWorkers: 'block' })
    await page.waitForSelector('.repc')
    // the worker leaves the tapped target here and the page reads it on start, whatever its own hash says
    const leave = url => page.evaluate(async u => {
      const c = await caches.open('mesh-pending-open')
      await c.put('/chat/pending-open', new Response(JSON.stringify({ url: u, ts: Date.now() }), { headers: { 'content-type': 'application/json' } }))
    }, url)
    const reload = () => page.goto(new URL('/chat', page.url()).href)

    await leave(`/chat#/asks/${a.ask_id}`); await reload()
    await page.waitForSelector(`[data-askcard="${a.ask_id}"]`)
    assert.ok((await page.textContent(`[data-askcard="${a.ask_id}"]`)).includes('Tap via worker?'))
    assert.equal(decodedHash(page), `#/asks/${a.ask_id}`)

    await leave(`/chat#/reports/${r.report_id}`); await reload()
    await page.waitForSelector('.repbody')
    assert.ok((await page.textContent('.repbody')).includes('Worker reader body.'))

    await leave('/chat#/peer/pc%2Fdev'); await reload()
    await page.waitForSelector('#input', { state: 'visible' })
    assert.equal(decodedHash(page), '#/peer/pc/dev')

    await leave('/chat#/reports'); await reload()
    await page.waitForSelector('.repc')
    assert.equal(decodedHash(page), '#/reports')

    await leave('/chat'); await reload()
    await page.waitForSelector('button.row[data-peer]')
    // the entry is read once: it is gone after it was applied
    await until(() => page.evaluate(async () => !(await (await caches.open('mesh-pending-open')).match('/chat/pending-open'))), 'the pending entry to be consumed', 8000, 100)
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})
