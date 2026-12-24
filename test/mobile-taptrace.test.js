// Notification-tap diagnostics (docs/MOBILE.md "Notification tap" and "Version line and diagnostics"): the pending target is read before
// the first render and again after every resume event, the page records and reports a step trace, the version line shows app and
// worker, and the worker (CHAT_SW) records its own trace of each click. The page script runs against a DOM shim and a scripted fake
// hub; the hub route itself is test/taptrace-hub.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs, CHAT_SW } from '../hub/chat.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(10)
  }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const ID = 'a1b2c3d4e5f6a7b8c9d0e1f2'      // an ask id is 24 characters
const TARGET = `/chat#/asks/${ID}`
const verTap = { target: { closest: sel => (sel === '[data-ver]' ? { getAttribute: () => '1' } : null) } }

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
}

const ask = { ask_id: ID, kind: 'ask', group: 'blocking', status: 'open', from: 'pc/dev', from_node: 'pc', from_session: 'dev', from_agent: null, from_role: 'main', project: '/work/a', question: 'Deploy to prod?', options: ['yes', 'no'], allow_free_text: false, blocking: true, priority: 'high', context: [], answer: null, answered_by: null, answered_at: null, created_at: 1790000000000, expires_at: 1790086400000 }
const counts = { blocking: 1, open: 0, info: 0, answered: 0, badge: 1 }

// the page, a Cache API double (entries: request path -> JSON text), a service worker double and a fake hub. `trace(call)` answers
// POST /v1/chat/taptrace. Timers are the stubs of the other mobile tests unless `realTimers` (unref'd real ones).
function openApp({ entries = {}, hash = '', hidden = false, controller = null, trace = () => json(200, { ok: true }), realTimers = false, withCaches = true, store = {}, onDelete = null, ctxExtra = {}, standalone = true } = {}) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const renders = []
  let inner = ''
  Object.defineProperty(els.view, 'innerHTML', { get: () => inner, set: v => { inner = v; renders.push(v) } })
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = { get href() { return 'https://pi.example.ts.net/chat' + hash } }
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const docListeners = {}
  const doc = { hidden, getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}), addEventListener: (t, f) => { (docListeners[t] ??= []).push(f) } }
  const swListeners = []
  const navigatorX = { userAgent: 'test', standalone, serviceWorker: { controller, addEventListener: (t, f) => { if (t === 'message') swListeners.push(f) }, getRegistration: async () => ({ update: async () => {} }) } }
  const cache = {
    entries, log: [],
    open: async name => {
      assert.equal(name, 'mesh-pending-open')
      return {
        match: async k => { cache.log.push(['match', k]); if (!(k in entries)) return undefined; const text = entries[k]; return { json: async () => JSON.parse(text) } },
        delete: async k => { cache.log.push(['delete', k]); if (onDelete) onDelete(k); delete entries[k] },
        put: async (k, r) => { entries[k] = await r.text() },
      }
    },
  }
  const real = realTimers ? { setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t }, clearTimeout } : {}
  const ctx = vm.createContext({
    document: doc, window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, navigator: navigatorX,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {}, ...(withCaches ? { caches: cache } : {}), ...real, ...ctxExtra,
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined, raw: init.body, signal: init.signal }
      calls.push(call)
      switch (pathname) {
        case '/v1/register': return json(200, { token: 't', node: 'phone' })
        case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
        case '/v1/chat/threads': return json(200, { threads: [] })
        case '/v1/chat/sessions': return json(200, { sessions: {} })
        case '/v1/agentd/machines': return json(200, { machines: [] })
        case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
        case '/v1/chat/asks': return json(200, { asks: [ask], counts })
        case '/v1/chat/asks/count': return json(200, counts)
        case '/v1/chat/taptrace': return trace(call)
        default: return json(404, { error: 'not_found' })
      }
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  const run = code => vm.runInContext(code, ctx)
  // which view renderers run, in order (installed before the start reaches its first route())
  run('var __r = []; ["renderList", "renderNew", "renderAsks"].forEach(function (n) { var o = globalThis[n]; globalThis[n] = function () { __r.push(n); return o.apply(this, arguments); }; });')
  return {
    page: { els, win, calls, run, hash: () => location.hash, text: () => els.view.innerHTML, toast: () => els.toast.textContent },
    doc, cache, entries, store, renders,
    order: () => run('__r.slice()'),
    posts: () => calls.filter(c => c.method === 'POST' && c.path === '/v1/chat/taptrace'),
    fireDoc: t => { for (const f of docListeners[t] ?? []) f() },
    message: data => swListeners.forEach(f => f({ data })),
    started: () => run('appStarted'),
    steps: () => run('TR.steps.map(function (s) { return s.k + " " + s.d; })'),
  }
}
const pending = (url, age = 0) => JSON.stringify({ url, ts: Date.now() - age })
const APP = /var APP_VERSION = '([^']+)'/.exec(chatAppJs())[1]
const swTapEntry = (o = {}) => ({ id: 'lk3j9x', app: APP, t0: Date.now() - 500, url: TARGET, tag: 'pc/dev', steps: [{ t: Date.now() - 500, w: 'sw', k: 'click', ok: true, d: 'tag=pc/dev' }, { t: Date.now() - 400, w: 'sw', k: 'post', ok: true, d: '/chat' }, { t: Date.now() - 300, w: 'sw', k: 'done', ok: true, d: '' }], ...o })
const swLog = (...taps) => JSON.stringify({ v: 1, taps })
const VER = /app \d{4}-\d{2}-\d{2}-\d+ · worker /

test('APP_VERSION of the page equals SW_VERSION of the worker', () => {
  const app = /var APP_VERSION = '([^']+)'/.exec(chatAppJs())
  const sw = /var SW_VERSION = '([^']+)'/.exec(CHAT_SW)
  assert.ok(app && sw, 'both constants exist')
  assert.equal(app[1], sw[1])
})

// ---- the pending target at startup: the initial route is the target ----

test('startup: a pending target is applied before the first render for hash empty, different and equal; the ask is focused; the entry is deleted', async () => {
  for (const hash of ['', '#/new', `#/asks/${ID}`, '#/asks']) {
    const a = openApp({ hash, entries: { '/chat/pending-open': pending(TARGET) } })
    await until(() => a.page.hash() === `#/asks/${ID}` && a.page.run('asks.focus') === ID && a.page.text().includes('Deploy to prod?'), `hash "${hash}": the ask is shown and focused`)
    await until(() => !('/chat/pending-open' in a.entries), `hash "${hash}": entry deleted`)
    assert.equal(a.order()[0], 'renderAsks', `hash "${hash}": the first render is the Inbox`)
    assert.ok(!a.order().includes('renderList') && !a.order().includes('renderNew'), `hash "${hash}": neither the home list nor the new screen was rendered first`)
    assert.ok(a.started(), 'the app started')
  }
})

test('startup: without a pending target the first route is the current hash, and a target that is not an Inbox link goes where it says', async () => {
  const plain = openApp({ hash: '' })
  await until(() => plain.page.text().includes('data-ver'), 'home')
  assert.equal(plain.order()[0], 'renderList')
  const home = openApp({ hash: `#/asks/${ID}`, entries: { '/chat/pending-open': pending('/chat') } })
  await until(() => home.page.hash() === '' && home.page.text().includes('data-ver'), 'a url without # is home')
})

test('startup: a rejected pending entry (expired, malformed, future > 60 s, unsafe) is ignored and deleted; a ts up to 60 s ahead is accepted', async () => {
  const cases = [
    ['expired', pending(TARGET, 121 * 1000), /expired/],
    ['not JSON', 'not json{', /bad/],
    ['ts is not a number', JSON.stringify({ url: TARGET, ts: 'x' }), /bad/],
    ['no url', JSON.stringify({ ts: Date.now() }), /bad/],
    ['other origin', pending('https://evil.example.com/chat#/asks'), /bad/],
    ['protocol-relative', pending('//evil.example.com/chat'), /bad/],
    ['outside /chat', pending('/admin#/asks'), /bad/],
    ['61 s in the future', pending(TARGET, -61 * 1000), /future/],
  ]
  for (const [what, raw, why] of cases) {
    const a = openApp({ entries: { '/chat/pending-open': raw } })
    await until(() => !('/chat/pending-open' in a.entries) && a.started(), `${what}: deleted`)
    await sleep(20)
    assert.equal(a.page.hash(), '', `${what}: nothing applied`)
    assert.ok(a.steps().some(s => s.startsWith('pending-read') && why.test(s)), `${what}: the trace says why: ${a.steps().join(' | ')}`)
  }
  for (const ahead of [30 * 1000, 59 * 1000]) {
    const a = openApp({ entries: { '/chat/pending-open': pending(TARGET, -ahead) } })
    await until(() => a.page.hash() === `#/asks/${ID}`, `${ahead} ms ahead: accepted`)
  }
})

test('the entry is deleted only after the target was applied', async () => {
  const seen = []
  let a
  a = openApp({ entries: { '/chat/pending-open': pending(TARGET) }, onDelete: () => seen.push(a.page.hash()) })
  await until(() => seen.length > 0, 'deleted')
  assert.deepEqual(seen, [`#/asks/${ID}`], 'the hash was already the target when the entry went')
})

// ---- resume: re-read at ~0/300/1000/2500/5000 ms ----

test('resume: a target the worker writes 600 ms after visibilitychange is found by the re-poll (one series, stops once applied)', async () => {
  const a = openApp({ realTimers: true })
  await until(() => a.started(), 'started')
  a.doc.hidden = false
  const t0 = Date.now()
  a.fireDoc('visibilitychange')
  await sleep(600)
  assert.equal(a.page.hash(), '', 'nothing yet')
  a.entries['/chat/pending-open'] = pending(TARGET)
  await until(() => a.page.hash() === `#/asks/${ID}`, 're-poll found it', 2500)
  assert.ok(Date.now() - t0 >= 590, 'not before it was written')
  await until(() => !('/chat/pending-open' in a.entries), 'deleted after applying')
  const reads = () => a.cache.log.filter(e => e[0] === 'match').length
  const n = reads()
  await sleep(1500)
  assert.equal(reads(), n, 'the series stopped when the target was applied')
})

// ---- cold start: the worker's entry can land after the page started, with no resume event ----

test('cold start: no entry at start, the worker writes it 600 ms later and no visibility/focus/pageshow event fires -> the start re-poll applies it', async () => {
  const a = openApp({ realTimers: true })
  await until(() => a.started(), 'started')
  assert.equal(a.page.hash(), '', 'nothing to apply at start')
  await sleep(600)
  assert.equal(a.page.hash(), '', 'still nothing')
  a.entries['/chat/pending-open'] = pending(TARGET)
  await until(() => a.page.hash() === `#/asks/${ID}` && a.page.run('asks.focus') === ID, 'the start series found it', 2500)
  await until(() => !('/chat/pending-open' in a.entries), 'deleted after applying')
  const st = a.steps()
  assert.ok(st.some(s => /^pending-read start\+\d+: found/.test(s)), `the read came from the start series: ${st.join(' | ')}`)
  assert.ok(st.some(s => /^apply cache\(start\+\d+\)/.test(s)), 'applied via the start series')
  assert.ok(!st.some(s => s.startsWith('resume:')), 'no resume event was involved')
})

test('cold start: a normal start with no entry and no tap is not a tap: no tapMark, no apply step, nothing POSTed', async () => {
  const a = openApp({ realTimers: true })
  await until(() => a.started(), 'started')
  await sleep(1400)      // past the 0/300/1000 ms reads of the start series
  assert.equal(a.page.run('TR.tap'), 0, 'the trace holds no tap')
  assert.equal(a.page.run('TR.url'), '')
  assert.ok(!a.steps().some(s => s.startsWith('apply ')), 'nothing was applied')
  assert.ok(a.cache.log.filter(e => e[0] === 'match' && e[1] === '/chat/pending-open').length >= 3, 'the series did re-read')
  assert.equal(a.posts().length, 0, 'nothing POSTed')
  assert.equal(a.page.hash(), '')
})

// ---- after applying: what is displayed ----

test('shown: ~900 and ~2500 ms after a target was applied the trace says what is displayed (hash, view, ask focus, list, innerHTML length, visibility)', async () => {
  const a = openApp({ realTimers: true, entries: { '/chat/pending-open': pending(TARGET) } })
  await until(() => a.started(), 'started')
  await until(() => a.steps().filter(s => s.startsWith('shown ')).length === 2, 'two shown steps', 4000)
  const shown = a.page.run('TR.steps.filter(function (s) { return s.k === "shown"; })')
  assert.equal(shown.length, 2)
  for (const s of shown) {
    assert.equal(s.ok, true)
    assert.ok(s.d.length <= 160)
    assert.ok(s.d.startsWith(`want #/asks/${ID} hash #/asks/${ID} view asks`), s.d)
    assert.ok(s.d.includes('view asks'), s.d)
    assert.ok(s.d.includes(`focus ${ID}`), s.d)
    assert.match(s.d, / done [yn] list 1 loaded y/, s.d)      // the shim has no querySelector, so done stays n here
    assert.match(s.d, / len [1-9]\d* vis /, s.d)
  }
  assert.ok(shown[1].t - shown[0].t >= 1200, 'two checks, the second later')
  assert.ok(!a.steps().some(s => s.startsWith('shown-wrong')))
})

test('shown-wrong: a hash overwritten right after the apply is recorded and the target is applied exactly once more (no loop)', async () => {
  const a = openApp({ realTimers: true, entries: { '/chat/pending-open': pending(TARGET) } })
  await until(() => a.started() && a.page.hash() === `#/asks/${ID}`, 'applied')
  a.page.run('location.hash = "#/new"')      // something moves the page away before the 900 ms check
  await until(() => a.steps().some(s => s.startsWith('shown-wrong')), 'shown-wrong', 2500)
  const wrong = a.page.run('TR.steps.filter(function (s) { return s.k === "shown-wrong"; })')
  assert.equal(wrong.length, 1)
  assert.equal(wrong[0].ok, false)
  assert.ok(wrong[0].d.includes(`want #/asks/${ID}`) && wrong[0].d.includes('hash #/new') && wrong[0].d.includes('view new'), wrong[0].d)
  await until(() => a.page.hash() === `#/asks/${ID}` && a.page.run('asks.focus') === ID, 're-applied', 1500)
  await sleep(3500)      // the re-apply's own two checks have run; it must not apply again
  const applies = a.steps().filter(s => s.startsWith('apply '))
  assert.equal(applies.filter(s => s.startsWith(`apply reapply: ${TARGET}`)).length, 1, applies.join(' | '))
  assert.equal(applies.length, 2, 'the original apply and one reapply')
  assert.equal(a.page.run('TR.steps.filter(function (s) { return s.k === "shown-wrong"; }).length'), 1)
  assert.equal(a.page.hash(), `#/asks/${ID}`)
})

test('resume: a burst of visibilitychange + focus + pageshow is one non-overlapping series; the series stops when the page is hidden', async () => {
  const a = openApp({ realTimers: true })
  await until(() => a.started(), 'started')
  a.page.run('SERIES_AT = [0, 30, 100, 250, 500]')
  const reads = () => a.cache.log.filter(e => e[0] === 'match').length
  const before = reads()
  a.doc.hidden = false
  a.fireDoc('visibilitychange'); a.page.win.fire('focus'); a.page.win.fire('pageshow')
  await sleep(900)
  const n = reads() - before
  assert.ok(n >= 5 && n <= 6, `5 reads for the burst (one series), got ${n}`)

  const b = openApp({ realTimers: true })
  await until(() => b.started(), 'started')
  b.page.run('SERIES_AT = [0, 30, 100, 250, 500]')
  b.doc.hidden = false
  b.fireDoc('visibilitychange')
  await sleep(50)
  b.doc.hidden = true
  await sleep(80)
  b.entries['/chat/pending-open'] = pending(TARGET)
  await sleep(700)
  assert.ok('/chat/pending-open' in b.entries, 'hidden: left for the next time the page is shown')
  assert.equal(b.page.hash(), '')
  assert.ok(b.steps().some(s => s.startsWith('repoll-stop')), 'the stop is in the trace')
})

test('resume: focus and pageshow find the entry at once; a hidden page does not read on visibilitychange', async () => {
  const a = openApp()
  await until(() => a.started(), 'started')
  a.entries['/chat/pending-open'] = pending(TARGET)
  a.page.win.fire('focus')
  await until(() => a.page.hash() === `#/asks/${ID}`, 'focus applies it')
  a.page.run('location.hash = ""')
  a.entries['/chat/pending-open'] = pending(TARGET)
  a.page.win.fire('pageshow')
  await until(() => a.page.hash() === `#/asks/${ID}`, 'pageshow applies it')
  a.page.run('location.hash = ""')
  a.entries['/chat/pending-open'] = pending(TARGET)
  a.doc.hidden = true
  a.fireDoc('visibilitychange')
  await sleep(50)
  assert.ok('/chat/pending-open' in a.entries)
})

test('the worker message path still applies the target, ignores unsafe urls, and clears the pending entry', async () => {
  const a = openApp({ hash: '#/new' })
  await until(() => a.started(), 'started')
  a.entries['/chat/pending-open'] = pending(TARGET)
  a.message({ type: 'open', url: TARGET })
  assert.equal(a.page.hash(), `#/asks/${ID}`)
  await until(() => !('/chat/pending-open' in a.entries), 'cleared')
  assert.equal(a.page.run('asks.focus'), ID)
  for (const bad of ['//evil.example.com', 'https://evil.example.com/chat', '/other#/asks', 42, undefined]) a.message({ type: 'open', url: bad })
  assert.equal(a.page.hash(), `#/asks/${ID}`)
  assert.ok(a.steps().some(s => s.startsWith('message ') && s.includes(TARGET)))
  assert.ok(a.steps().some(s => s.startsWith('apply message:')))
})

// ---- the trace ----

test('trace: a tap is recorded with its steps, persisted, and POSTed ~4 s later (shortened) with the worker log merged; marked reported only on a 200', async () => {
  const log = swLog(swTapEntry())
  const a = openApp({ realTimers: true, entries: { '/chat/pending-open': pending(TARGET), '/chat/taptrace-sw': log }, trace: () => json(500, { error: 'boom' }) })
  a.page.run('AUTO_SEND_MS = 30')
  await until(() => a.posts().length === 1, 'auto-send after the tap target was applied')
  const t = a.posts()[0].body
  assert.equal(t.session, 'mobile')
  const tr = t.trace
  assert.equal(tr.app, APP)
  assert.equal(tr.worker, 'unknown', 'no controller')
  assert.equal(tr.standalone, true)
  assert.equal(tr.vis, 'visible')
  assert.equal(tr.url, TARGET)
  assert.equal(typeof tr.t0, 'number')
  assert.ok(tr.href.startsWith('/chat#') && !tr.href.includes('://'), `href without origin: ${tr.href}`)
  const ks = tr.steps.map(s => `${s.w}:${s.k}`)
  assert.deepEqual(ks.slice(0, 3), ['page:start', 'page:pending-read', 'page:apply'])
  assert.ok(ks.includes('page:send'))
  for (const s of tr.steps) { assert.equal(typeof s.t, 'number'); assert.equal(s.w, 'page'); assert.equal(typeof s.k, 'string'); assert.ok(s.ok === true || s.ok === false || s.ok === null); assert.equal(typeof s.d, 'string') }
  const apply = tr.steps.find(s => s.k === 'apply')
  assert.match(apply.d, /cache\(start\)/)
  assert.match(apply.d, /via hashchange|via route\(\)/)
  assert.deepEqual(Object.keys(tr.sw).sort(), ['app', 'id', 'steps', 't0', 'tag', 'url'])
  assert.equal(tr.sw.id, 'lk3j9x')
  assert.deepEqual(tr.sw.steps.map(s => s.k), ['click', 'post', 'done'])
  assert.ok(tr.sw.steps.every(s => s.w === 'sw'))
  assert.ok(!a.posts()[0].raw.includes('://'), 'no origin anywhere in the payload')
  assert.ok(Buffer.byteLength(a.posts()[0].raw) <= 7000)
  assert.equal(a.page.run('trReported'), '', 'a refused POST does not mark the worker tap as reported')
  assert.equal(a.page.run('TR.sent'), false)
  assert.ok(a.steps().some(s => s.startsWith('send-failed')))
  const saved = JSON.parse(a.store['agentMeshChat.taptrace'])
  assert.ok(saved.cur.steps.some(s => s.k === 'apply'), 'persisted in localStorage')
})

test('trace: a 200 marks the trace sent and the worker tap reported; the next resume does not send it again', async () => {
  const a = openApp({ realTimers: true, entries: { '/chat/pending-open': pending(TARGET), '/chat/taptrace-sw': swLog(swTapEntry()) } })
  a.page.run('AUTO_SEND_MS = 30; SERIES_AT = [0, 20, 40, 60, 80]')
  await until(() => a.posts().length === 1, 'sent')
  await until(() => a.page.run('TR.sent') === true, 'marked sent')
  assert.equal(a.page.run('trReported'), 'lk3j9x')
  a.page.run('autoAt = 0')
  a.doc.hidden = false
  a.fireDoc('visibilitychange')
  await sleep(400)
  assert.equal(a.posts().length, 1, 'already reported: nothing sent again')
})

test('trace: a worker tap the hub was not told about is reported when a resume series finds no target (sw-tap)', async () => {
  const a = openApp({ realTimers: true, entries: { '/chat/taptrace-sw': swLog(swTapEntry()) } })
  await until(() => a.started(), 'started')
  await until(() => a.posts().length === 1, 'the start found the unreported worker tap')
  assert.ok(a.posts()[0].body.trace.steps.some(s => s.k === 'sw-tap'))
  assert.equal(a.posts()[0].body.trace.sw.id, 'lk3j9x')

  const old = openApp({ realTimers: true, entries: { '/chat/taptrace-sw': swLog(swTapEntry({ t0: Date.now() - 10 * 60 * 1000 })) } })
  old.page.run('SERIES_AT = [0, 20, 40, 60, 80]')
  await until(() => old.started(), 'started')
  old.doc.hidden = false
  old.fireDoc('visibilitychange')
  await sleep(300)
  assert.equal(old.posts().length, 0, 'a tap older than 3 minutes is not reported')
})

test('trace: the payload stays within 100 steps and 7000 bytes (texts shortened, middle steps dropped, the first and the newest kept); a manual send POSTs it', async () => {
  const big = swTapEntry({ steps: Array.from({ length: 40 }, (_, i) => ({ t: Date.now(), w: 'sw', k: `s${i}`, ok: true, d: 'd'.repeat(160) })) })
  const a = openApp({ entries: { '/chat/taptrace-sw': swLog(big) } })
  await until(() => a.started(), 'started')
  a.page.run('for (var i = 0; i < 80; i++) trStep("k" + i, i % 2 === 0, "x".repeat(300))')
  a.page.run('trStep("last-one", true, "end")')
  a.page.els.view.fire('click', verTap)
  await until(() => a.posts().length === 1, 'manual send')
  const tr = a.posts()[0].body.trace
  assert.ok(tr.steps.length + tr.sw.steps.length <= 100, `${tr.steps.length + tr.sw.steps.length} steps`)
  assert.ok(Buffer.byteLength(a.posts()[0].raw) <= 7000, `${Buffer.byteLength(a.posts()[0].raw)} bytes`)
  assert.equal(tr.steps[0].k, 'start', 'the first step is kept')
  assert.ok(tr.steps.some(s => s.k === 'send'), 'the send step (the newest) is kept')
  assert.ok(tr.steps.every(s => s.d.length <= 160))
  await until(() => a.page.toast().startsWith('Diagnostics sent'), 'toast')
})

test('trace: a failing manual send says why (no route, unreachable) and the next one can still succeed', async () => {
  let status = 404
  const a = openApp({ trace: () => json(status, { error: 'x' }) })
  await until(() => a.started(), 'started')
  a.page.els.view.fire('click', verTap)
  await until(() => a.page.toast().startsWith('Diagnostics not sent'), 'toast')
  assert.match(a.page.toast(), /no diagnostics route/)
  status = 200
  a.page.els.view.fire('click', verTap)
  await until(() => a.page.toast().startsWith('Diagnostics sent'), 'toast ok')
  assert.equal(a.posts().length, 2)
})

test('trace: an unreported tap survives a restart of the page; a sent one starts a fresh trace', async () => {
  const store = {}
  const a = openApp({ store, entries: { '/chat/pending-open': pending(TARGET) } })
  await until(() => a.page.hash() === `#/asks/${ID}` && a.started(), 'tap applied (the auto-send timer is a stub)')
  const b = openApp({ store })
  await until(() => b.started(), 'restarted')
  assert.equal(b.page.run('!!TR.tap && !TR.sent'), true)
  assert.ok(b.steps().some(s => s.startsWith('apply cache(start)')), 'the earlier steps are still there')
  assert.equal(b.steps().filter(s => s.startsWith('start ')).length, 2)
  const c = openApp({ store: { 'agentMeshChat.taptrace': JSON.stringify({ cur: { t0: Date.now(), url: TARGET, tap: Date.now(), sent: true, steps: [{ t: 1, w: 'page', k: 'apply', ok: true, d: '' }] }, reported: 'zz' }) } })
  await until(() => c.started(), 'started')
  assert.ok(!c.steps().some(s => s.startsWith('apply')))
  assert.equal(c.page.run('trReported'), 'zz')
})

// ---- the version line ----

test('version line: home shows app and worker; "unknown" without a controller', async () => {
  const a = openApp()
  await until(() => a.page.text().includes('data-ver="1"'), 'home')
  assert.ok(a.page.text().includes(`<div class="ver" data-ver="1">app ${APP} · worker unknown</div>`))
})

test('version line: the worker answers over a MessageChannel; the line is updated in place; a worker that never answers is "unknown" after 2 s', async () => {
  const asked = []
  const controller = { postMessage: (m, ports) => { asked.push(m); ports[0].postMessage({ type: 'version', version: 'W-9' }) } }
  const a = openApp({ controller, ctxExtra: { MessageChannel } })
  const line = { textContent: '' }
  a.page.els.view.querySelector = sel => (sel === '[data-ver]' ? line : null)
  await until(() => a.page.text().includes('data-ver="1"'), 'home')
  a.page.run('askWorkerVersion()')
  await until(() => line.textContent === `app ${APP} · worker W-9`, 'updated in place')
  assert.deepEqual(JSON.parse(JSON.stringify(asked[0])), { type: 'version' })
  a.page.run('renderList()')
  assert.ok(a.page.text().includes(`app ${APP} · worker W-9`))

  const delays = []
  const silent = { postMessage: () => {} }
  const b = openApp({ controller: silent, ctxExtra: { MessageChannel, setTimeout: (f, ms) => { delays.push(ms); return setTimeout(f, ms >= 2000 ? 20 : 100000).unref() }, clearTimeout } })
  await until(() => b.page.text().includes('data-ver="1"'), 'home')
  b.page.run('workerVer = "old"')
  b.page.run('askWorkerVersion()')
  await until(() => b.page.run('workerVer') === 'unknown', 'no answer: unknown')
  assert.ok(delays.includes(2000), 'the wait is 2 s')
  const junk = { postMessage: (m, ports) => ports[0].postMessage({ type: 'other', version: 'x' }) }
  const c = openApp({ controller: junk, ctxExtra: { MessageChannel } })
  await until(() => c.started(), 'started')
  await sleep(50)
  assert.equal(c.page.run('workerVer'), 'unknown', 'only a {type: version} answer counts')
})

test('version line: a tap sends the diagnostics with the worker version asked again first', async () => {
  const controller = { postMessage: (m, ports) => ports[0].postMessage({ type: 'version', version: 'W-7' }) }
  const a = openApp({ controller, ctxExtra: { MessageChannel } })
  await until(() => a.started(), 'started')
  a.page.els.view.fire('click', verTap)
  await until(() => a.posts().length === 1, 'sent')
  assert.equal(a.posts()[0].body.trace.worker, 'W-7')
  assert.equal(a.posts()[0].body.trace.app, APP)
  assert.ok(a.posts()[0].body.trace.steps.some(s => s.k === 'send' && s.d === 'manual'))
  await until(() => a.page.toast() === `Diagnostics sent (app ${APP} · worker W-7)`, 'toast names both versions')
})

test('page without a navigator, caches, MessageChannel or document listeners still starts (all guarded)', async () => {
  const a = openApp({ withCaches: false, standalone: undefined })
  await until(() => a.page.text().includes('data-ver="1"'), 'home')
  a.fireDoc('visibilitychange'); a.page.win.fire('focus'); a.page.win.fire('pageshow')
  a.message({ type: 'open', url: TARGET })
  assert.equal(a.page.hash(), `#/asks/${ID}`)
})

// ---- the worker's own trace (CHAT_SW) ----

// the worker against a fake scope; the Cache API double keeps entries between clicks, a clock makes the tap ids differ
async function swRun({ clicks, windows = [], withCaches = true, openWindow = async () => {}, matchAll = null, put = null, store = {} }) {
  const handlers = {}
  let clock = 1790000000000
  const FakeDate = class extends Date { static now() { return clock } }
  const caches = {
    open: async name => ({
      match: async k => { const v = store[`${name} ${k}`]; return v === undefined ? undefined : { json: async () => JSON.parse(v) } },
      put: async (k, r) => { if (put) await put(k); store[`${name} ${k}`] = await r.text() },
    }),
  }
  const self = {
    addEventListener: (t, f) => { handlers[t] = f },
    skipWaiting() {}, clients: { claim() {}, matchAll: matchAll ?? (async () => windows), openWindow }, registration: { showNotification: async () => {} },
  }
  vm.runInNewContext(CHAT_SW, { self, Response, JSON, Date: FakeDate, Promise, ...(withCaches ? { caches } : {}) })
  for (const c of clicks) {
    clock += 60000
    let p
    handlers.notificationclick({ notification: { close() {}, tag: 'pc/dev', data: { url: c } }, waitUntil: x => { p = x } })
    await p
  }
  return { store, handlers }
}
const swWin = (url, extra = {}) => { const w = { url, visibilityState: 'hidden', focused: false, posted: [], postMessage: m => w.posted.push(m), focus: async () => w, navigate: async () => w, ...extra }; return w }
const tapsOf = store => JSON.parse(store['mesh-pending-open /chat/taptrace-sw']).taps

test('worker: a click records click, safeUrl, pending, matchAll, post, focus, navigate, done (w: sw, origins stripped) in Cache mesh-pending-open /chat/taptrace-sw', async () => {
  const w = swWin('https://pi.example.ts.net/chat#/asks')
  const { store } = await swRun({ clicks: [TARGET], windows: [w] })
  const log = JSON.parse(store['mesh-pending-open /chat/taptrace-sw'])
  assert.equal(log.v, 1)
  assert.equal(log.taps.length, 1)
  const t = log.taps[0]
  assert.equal(t.url, TARGET)
  assert.equal(t.tag, 'pc/dev')
  assert.equal(t.app, APP)
  assert.equal(typeof t.id, 'string')
  assert.equal(typeof t.t0, 'number')
  assert.deepEqual(t.steps.map(s => s.k), ['click', 'safeUrl', 'pending', 'matchAll', 'post', 'focus', 'navigate', 'done'])
  for (const s of t.steps) { assert.equal(s.w, 'sw'); assert.equal(typeof s.t, 'number'); assert.equal(s.ok, true); assert.equal(typeof s.d, 'string') }
  const m = t.steps.find(s => s.k === 'matchAll').d
  assert.match(m, /n=1 \/chat#\/asks vis=hidden focused=no/)
  assert.ok(!JSON.stringify(t).includes('pi.example.ts.net'), 'no origin in the trace')
  assert.match(t.steps.find(s => s.k === 'navigate').d, new RegExp(`^to ${TARGET} from /chat#/asks`))
  assert.deepEqual(JSON.parse(JSON.stringify(w.posted)), [{ type: 'open', url: TARGET }])
})

test('worker: failures are recorded as steps and none stops the next (rejected matchAll falls through to openWindow; no Cache API; throwing postMessage)', async () => {
  const opened = []
  const a = await swRun({ clicks: [TARGET], matchAll: async () => { throw new Error('no clients') }, openWindow: async u => { opened.push(u); return {} } })
  const t = tapsOf(a.store)[0]
  const m = t.steps.find(s => s.k === 'matchAll')
  assert.equal(m.ok, false)
  assert.match(m.d, /no clients/)
  assert.deepEqual(t.steps.slice(-2).map(s => s.k), ['openWindow', 'done'])
  assert.deepEqual(opened, [TARGET])

  const bare = []
  const b = await swRun({ clicks: [TARGET], withCaches: false, openWindow: async u => { bare.push(u); return null } })
  assert.deepEqual(bare, [TARGET], 'without the Cache API the window still opens')
  assert.deepEqual(b.store, {})

  const bad = swWin('https://pi.example.ts.net/chat', { postMessage: () => { throw new Error('gone') }, navigate: async () => { throw new Error('not controlled') } })
  const c = await swRun({ clicks: [TARGET], windows: [bad] })
  const steps = tapsOf(c.store)[0].steps
  assert.equal(steps.find(s => s.k === 'post').ok, false)
  assert.equal(steps.find(s => s.k === 'navigate').ok, false)
  assert.equal(steps.at(-1).k, 'done', 'the click still finished')

  const none = swWin('https://pi.example.ts.net/chat#/asks/' + ID, { navigate: undefined, focus: undefined })
  const d = await swRun({ clicks: [TARGET], windows: [none] })
  const ds = tapsOf(d.store)[0].steps
  assert.equal(ds.find(s => s.k === 'focus').ok, false)
  assert.equal(ds.find(s => s.k === 'navigate').ok, false)
})

test('worker: the trace is written early (before the windows are asked) and finished at the end; a failing pending write is a step, not the end', async () => {
  const writes = []
  let stepsAtMatchAll = null
  const store = {}
  const a = await swRun({
    clicks: [TARGET], store, windows: [swWin('https://pi.example.ts.net/chat')],
    matchAll: async () => { stepsAtMatchAll = store['mesh-pending-open /chat/taptrace-sw'] ? JSON.parse(store['mesh-pending-open /chat/taptrace-sw']).taps[0].steps.map(s => s.k) : null; return [] },
    put: async k => { writes.push(k) },
  })
  assert.deepEqual(stepsAtMatchAll, ['click', 'safeUrl', 'pending'], 'the early copy holds the steps up to the pending write')
  assert.deepEqual(writes.slice(0, 2), ['/chat/pending-open', '/chat/taptrace-sw'])
  assert.equal(tapsOf(a.store)[0].steps.at(-1).k, 'done')

  const f = await swRun({ clicks: [TARGET], put: async k => { if (k === '/chat/pending-open') throw new Error('quota') }, windows: [swWin('https://pi.example.ts.net/chat')] })
  const steps = tapsOf(f.store)[0].steps
  const p = steps.find(s => s.k === 'pending')
  assert.equal(p.ok, false)
  assert.match(p.d, /quota/)
  assert.ok(steps.some(s => s.k === 'post'), 'the message still goes out')
})

test('worker: the log keeps the last 5 taps, oldest first-out; an unsafe url is recorded as replaced', async () => {
  const urls = ['/chat#/a1', '/chat#/a2', '/chat#/a3', '/chat#/a4', '/chat#/a5', '/chat#/a6', '//evil.example.com/x']
  const a = await swRun({ clicks: urls, windows: [swWin('https://pi.example.ts.net/chat')] })
  const taps = tapsOf(a.store)
  assert.equal(taps.length, 5)
  assert.deepEqual(taps.map(t => t.url), ['/chat#/a3', '/chat#/a4', '/chat#/a5', '/chat#/a6', '/chat'])
  assert.equal(new Set(taps.map(t => t.id)).size, 5)
  assert.match(taps.at(-1).steps.find(s => s.k === 'safeUrl').d, /replaced/)
})

test('worker: a {type: version} message is answered on the MessageChannel port (else on the source); other messages are ignored', async () => {
  const { handlers } = await swRun({ clicks: [] })
  const got = []
  handlers.message({ data: { type: 'version' }, ports: [{ postMessage: m => got.push(m) }] })
  assert.deepEqual(JSON.parse(JSON.stringify(got)), [{ type: 'version', version: APP }])
  const viaSource = []
  handlers.message({ data: { type: 'version' }, ports: [], source: { postMessage: m => viaSource.push(m) } })
  assert.equal(viaSource.length, 1)
  handlers.message({ data: { type: 'other' }, ports: [{ postMessage: m => got.push(m) }] })
  handlers.message({ data: null, ports: [{ postMessage: m => got.push(m) }] })
  assert.equal(got.length, 1)
})
