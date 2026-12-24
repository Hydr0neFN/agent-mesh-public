// The page-side offline cache: the last home list and the last few threads on the phone, an "offline" banner painted from them,
// queued sends that say so, and a cache (and shell) that goes away on sign-out. The page script runs against a DOM shim and a
// scripted fake hub; `fetch` rejects with a TypeError to simulate a phone with no network. Nothing here talks to a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs, chatPage } from '../hub/chat.js'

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
// tick() returns at once while an older tick is in flight: retry until the condition holds
async function tickUntil(page, cond, what, ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    await page.run('tick()')
    await sleep(20)
    if (cond()) return
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
  }
}

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', attrs: {}, style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
  setAttribute(k, v) { this.attrs[k] = String(v) }
  removeAttribute(k) { delete this.attrs[k] }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
// the same clock() the page uses for "last updated HH:MM"
const hhmm = ms => {
  const d = new Date(ms), n = new Date()
  const hm = (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes()
  return d.toDateString() === n.toDateString() ? hm : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm
}
const CACHE_KEY = 'meshchat.cache.v1'

// A page wired to a fake hub; `offline` makes every fetch reject (a phone with no network). `seq` records the order of the
// storage removals and the fetch calls (the sign-out test needs "the cache went before the POST").
function openPage({ hash = '', routes, remote = true, store: seed = {}, offline = false }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = [], timers = [], cleared = new Set(), store = { ...seed }, seq = [], cdel = [], posts = []
  const net = { offline }
  const nav = { userAgent: 'Mozilla/5.0 (Linux; Android 14)', onLine: !offline, serviceWorker: { controller: { postMessage: m => posts.push(m) } } }
  const cachesFake = { keys: async () => ['mesh-shell-1', 'mesh-shell-2', 'mesh-other'], delete: async k => { cdel.push(k); return true } }
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, confirm: () => true,
    navigator: nav, caches: cachesFake,
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v) },
      removeItem: k => { seq.push('rm:' + k); delete store[k] },
    },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, id: timers.length + 1 }); return timers.length },
    clearTimeout: id => { cleared.add(id) },
    fetch: async (p, init = {}) => {
      if (net.offline) throw new TypeError('Failed to fetch')
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      seq.push('fetch:' + call.method + ' ' + pathname)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return {
    els, win, calls, timers, cleared, store, seq, cdel, posts, net, nav, location,
    run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
    toast: () => els.toast.textContent,
    sends: () => calls.filter(c => c.method === 'POST' && c.path === '/v1/send'),
    cache: () => { try { return JSON.parse(store[CACHE_KEY]) } catch { return null } },
  }
}

const PEER_DEV = { address: 'pc/dev', peer: 'pc/dev', node: 'pc', session: 'dev', online: true, last_seen: 1790000000000, session_id: 'sess-secret-1' }
const PEER_LIVE = { address: 'pc/live', peer: 'pc/live', node: 'pc', session: 'live', online: true, last_seen: 1790000000000 }
const T_DEV = { peer: 'pc/dev', last_text: 'hello there', last_at: 1790000000000, unread: 0, last_dir: 'in' }
const T_LIVE = { peer: 'pc/live', last_text: 'live one', last_at: 1790000000000, unread: 0, last_dir: 'in' }
const ENTRIES = [
  { id: 'm1', dir: 'in', at: 1790000000000, text: 'hello there', state: 'read' },
  { id: 'm2', dir: 'out', at: 1790000000100, text: 'hi back', state: 'read' },
]

function hubOf(state = {}) {
  const s = { live: false, peers: [PEER_DEV], threads: [T_DEV], entries: ENTRIES, ...state }
  const routes = (path) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 'tok-secret-1', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.live ? [PEER_LIVE] : s.peers })
      case '/v1/chat/threads': return json(200, { threads: s.live ? [T_LIVE] : s.threads })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/thread': return json(200, { entries: s.entries })
      case '/v1/chat/activity': return json(200, { events: [], status: null })
      case '/v1/chat/agents': return json(200, { agents: [] })
      case '/v1/chat/tasks': return json(200, { peer: 'pc/dev', active: [], own: [], others: [] })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/send': return json(200, { ok: true, msg_id: 'm1' })
      case '/chat/logout': return json(200, { ok: true })
      default: return undefined
    }
  }
  return { s, routes }
}

const seedCache = (at) => JSON.stringify({ v: 1, at, list: { threads: [T_DEV], peers: [PEER_DEV], sess: {}, me: 'phone' }, th: {}, order: [] })

test('a live tick writes the list and the opened thread to meshchat.cache.v1', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await until(() => page.cache(), 'list cache')
  const c = page.cache()
  assert.equal(c.v, 1)
  assert.ok(c.at > 0, 'at is set')
  assert.deepEqual(c.list.peers.map(p => p.peer), ['pc/dev'])
  assert.deepEqual(c.list.threads.map(t => t.peer), ['pc/dev'])

  page.go('#/peer/pc%2Fdev')
  await until(() => page.text().includes('hi back'), 'thread render')
  await until(() => page.cache() && page.cache().th['pc/dev'], 'thread cache')
  const t = page.cache().th['pc/dev']
  assert.ok(t.at > 0)
  assert.deepEqual(t.entries.map(e => e.id), ['m1', 'm2'])
  assert.equal(page.cache().order[0], 'pc/dev', 'the opened thread is the most recent')
})

test('cold start offline with a cache: the cached rows and the offline banner, then a live tick replaces them', async () => {
  const at = Date.now() - 5 * 60000
  const { s, routes } = hubOf()
  const page = openPage({ routes, store: { [CACHE_KEY]: seedCache(at) }, offline: true })
  await until(() => page.text().includes('data-peer="pc/dev"') && page.text().includes('class="banner offl"'), 'cached home list and offline banner')
  const html = page.text()
  assert.match(html, /class="banner offl"/)
  assert.match(html, /offline &middot; last updated /)
  assert.ok(html.includes(hhmm(at)), 'the banner names when the list was last live')
  assert.doesNotMatch(html, /Cannot reach the hub\./, 'the red banner is replaced by the offline one')

  s.live = true
  page.net.offline = false
  page.nav.onLine = true
  await tickUntil(page, () => !/last updated/.test(page.text()), 'banner gone')
  assert.doesNotMatch(page.text(), /class="banner offl"/)
  assert.match(page.text(), /data-peer="pc\/live"/, 'live data')
})

test('cold start offline with no cache: the normal error and no offline banner', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, offline: true })
  await until(() => page.text().includes('Cannot reach the hub.'), 'network error')
  assert.doesNotMatch(page.text(), /class="banner offl"/)
  assert.doesNotMatch(page.text(), /last updated/)
})

test('thread cold start offline with a cached thread: the cached messages and the banner', async () => {
  const at = Date.now() - 2 * 60000
  const cache = JSON.parse(seedCache(at))
  cache.th['pc/dev'] = { at, entries: ENTRIES }
  cache.order = ['pc/dev']
  const { routes } = hubOf()
  const page = openPage({ routes, hash: '#/peer/pc%2Fdev', store: { [CACHE_KEY]: JSON.stringify(cache) }, offline: true })
  await until(() => page.text().includes('hello there'), 'cached messages')
  assert.match(page.text(), /hi back/)
  const html = page.text()
  assert.match(html, /class="banner offl"/)
  assert.ok(html.includes('offline &middot; last updated ' + hhmm(at)), 'the thread cache at is named')
})

test('thread: the offline banner goes when the hub is back, also when nothing in the thread changed', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, hash: '#/peer/pc%2Fdev' })
  await tickUntil(page, () => page.text().includes('hello there'), 'the thread')
  // one tick at a time: a tick asked for while one runs redraws everything and would hide the case
  const tick = async () => { await sleep(100); await page.run('tick()'); await sleep(100) }
  await tick()
  page.net.offline = true
  page.nav.onLine = false
  await tick()
  assert.match(page.text(), /class="banner offl"/)
  page.net.offline = false
  page.nav.onLine = true
  await tick()
  assert.doesNotMatch(page.text(), /class="banner offl"/)
  assert.match(page.text(), /hello there/)
})

test('size cap: the stored string stays under 300000 chars and at most 5 threads are kept (LRU)', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.cache(), 'first cache')
  // 8 small threads: the oldest three fall out of the LRU order
  for (let n = 1; n <= 8; n++) {
    page.run(`cacheWr.th = 0; cacheWriteThread('pc/t${n}', Array.from({ length: 40 }, function (_, i) { return { id: 't${n}-' + i, dir: 'in', at: ${1790000000000 + n}, text: new Array(101).join('x') } }))`)
  }
  let c = page.cache()
  assert.equal(c.order.length, 5, 'at most 5 threads')
  assert.deepEqual(c.order, ['pc/t8', 'pc/t7', 'pc/t6', 'pc/t5', 'pc/t4'])
  assert.deepEqual(Object.keys(c.th).sort(), ['pc/t4', 'pc/t5', 'pc/t6', 'pc/t7', 'pc/t8'], 'the oldest are gone')

  // oversized threads: the cap drops from the old end of the order
  for (let n = 9; n <= 12; n++) {
    page.run(`cacheWr.th = 0; cacheWriteThread('pc/t${n}', Array.from({ length: 40 }, function (_, i) { return { id: 't${n}-' + i, dir: 'in', at: ${1790000000000 + n}, text: new Array(4001).join('y') } }))`)
  }
  c = page.cache()
  assert.ok(page.store[CACHE_KEY].length <= 300000, 'the stored string is under the cap')
  assert.ok(c.order.length <= 5)
  assert.ok(c.order.every(k => c.th[k]), 'every ordered thread is stored')
  assert.deepEqual(Object.keys(c.th).sort(), c.order.slice().sort(), 'no thread outside the order')
})

test('offlineClear removes the key, deletes only mesh-shell-* caches, posts clear-shell; logout clears before the POST', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.cache(), 'cache written')
  await page.run('offlineClear()')
  assert.equal(page.store[CACHE_KEY], undefined, 'the key is gone')
  assert.deepEqual(page.cdel, ['mesh-shell-1', 'mesh-shell-2'], 'only the shell caches')
  assert.deepEqual(page.posts.filter(m => m.type === 'clear-shell').map(m => m.type), ['clear-shell'])

  // sign out: the cache goes before POST /chat/logout
  page.store[CACHE_KEY] = seedCache(Date.now())
  page.seq.length = 0
  page.els.view.fire('click', { target: { closest: sel => (sel === '[data-signout]' ? {} : null) } })
  await until(() => page.calls.some(c => c.method === 'POST' && c.path === '/chat/logout'), 'logout POST')
  const rm = page.seq.indexOf('rm:' + CACHE_KEY)
  const post = page.seq.indexOf('fetch:POST /chat/logout')
  assert.ok(rm >= 0 && post >= 0 && rm < post, 'the cache was cleared before the POST')
  assert.equal(page.store[CACHE_KEY], undefined)
})

test('a 401 login_required answer clears the cache too', async () => {
  const { routes } = hubOf()
  const page = openPage({
    routes: (p, c) => (p === '/v1/peers' ? json(401, { error: 'login_required' }) : routes(p, c)),
    store: { [CACHE_KEY]: seedCache(Date.now()) },
  })
  await until(() => page.store[CACHE_KEY] === undefined, 'cache cleared by the 401')
  assert.equal(page.location.href, '/chat/login')
})

test('corrupt JSON in the cache key is ignored and removed; the page works', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, store: { [CACHE_KEY]: '{not json' } })
  assert.equal(page.store[CACHE_KEY], undefined, 'a corrupt cache is removed')
  await until(() => page.text().includes('data-peer="pc/dev"'), 'the live list still renders')
})

test('offline: a send is queued in the outbox and says so, then online it is sent once with the same id', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev' && page.text().includes('hi back'), 'thread')

  page.net.offline = true
  page.nav.onLine = false
  page.els.input.value = 'shell message'
  page.els.composer.fire('submit')
  await until(() => page.run('outbox.length') === 1 && page.run('outbox[0].attempts') === 1, 'failed pass')
  assert.match(page.text(), /queued &middot; will send when online/)
  assert.doesNotMatch(page.text(), /sending&hellip;/)
  const id = page.run('outbox[0].id')
  assert.equal(page.run('outbox[0].state'), 'sending', 'never dropped or auto-discarded')
  assert.equal(page.sends().length, 0, 'nothing reached /v1/send while offline')

  page.net.offline = false
  page.nav.onLine = true
  page.win.fire('online')
  await until(() => page.run('outbox.length') === 0, 'confirmed after the online event')
  assert.equal(page.sends().length, 1, 'one POST /v1/send')
  assert.equal(page.sends()[0].body.idempotency_key, id, 'the same id')
  assert.equal(page.sends()[0].body.text, 'shell message')
})

test('the cache never contains the token or session_id', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.go('#/peer/pc%2Fdev')
  await until(() => page.cache() && page.cache().th['pc/dev'], 'thread cache')
  const raw = page.store[CACHE_KEY]
  assert.ok(raw)
  assert.doesNotMatch(raw, /tok-secret-1/, 'no token')
  assert.doesNotMatch(raw, /session_id/, 'no session_id field')
  assert.doesNotMatch(raw, /sess-secret-1/, 'no session id value')
})

test('offline sends stay queued past the retry cap (never flipped to failed while the phone has no network)', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev' && page.text().includes('hi back'), 'thread')
  page.net.offline = true
  page.nav.onLine = false
  page.els.input.value = 'wait for the network'
  page.els.composer.fire('submit')
  await until(() => page.run('outbox.length') === 1 && page.run('outbox[0].attempts') === 1, 'failed pass')
  page.run('outbox[0].attempts = OUT_MAX_ATTEMPTS - 1')
  await page.run('outFail(outbox[0], "No connection")')
  assert.equal(page.run('outbox[0].state'), 'sending', 'still queued offline')
  page.nav.onLine = true
  await page.run('outFail(outbox[0], "No connection")')
  assert.equal(page.run('outbox[0].state'), 'failed', 'a network that is up and still fails does end in failed')
})

test('sign-out: a tick that lands after the wipe does not write the cache again', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.cache(), 'cache written')
  page.els.view.fire('click', { target: { closest: sel => (sel === '[data-signout]' ? {} : null) } })
  await until(() => page.calls.some(c => c.method === 'POST' && c.path === '/chat/logout'), 'logout POST')
  assert.equal(page.store[CACHE_KEY], undefined)
  await page.run('cacheWriteList(); cacheWriteThread("pc/dev", [{ id: "a", dir: "in", text: "x" }])')
  assert.equal(page.store[CACHE_KEY], undefined, 'nothing written after sign-out started')
})
