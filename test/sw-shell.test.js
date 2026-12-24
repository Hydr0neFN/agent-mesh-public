// The app-shell fetch handler of the chat service worker (CHAT_SW in hub/chat.js): network-first for the
// page and its static assets, cache fallback only when fetch rejects (offline), and nothing else is touched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { CHAT_SW } from '../hub/chat.js'

const VERSION = /var SW_VERSION = '([^']+)'/.exec(CHAT_SW)[1]
const SHELL = `mesh-shell-${VERSION}`
const ORIGIN = 'https://hub.test'

// a Response-like the worker can clone, read and inspect (Node's Response cannot be constructed redirected)
class FakeResponse {
  constructor(body, init = {}) {
    this.body = body
    this.status = init.status ?? 200
    this.ok = init.ok ?? (this.status >= 200 && this.status < 300)
    this.redirected = !!init.redirected
    this.type = init.type ?? 'default'
    this.ct = init.contentType ?? ''
    this.cc = init.cacheControl ?? ''
  }
  get headers() {
    const ct = this.ct, cc = this.cc
    return {
      get: n => {
        const k = String(n).toLowerCase()
        if (k === 'content-type') return ct
        if (k === 'cache-control') return cc || null
        return null
      },
    }
  }
  clone() { return new FakeResponse(this.body, { status: this.status, ok: this.ok, redirected: this.redirected, type: this.type, contentType: this.ct, cacheControl: this.cc }) }
  async text() { return String(this.body) }
  async json() { return JSON.parse(this.body) }
}

// in-memory Cache API: open/keys/delete plus a per-cache put/match
function makeCaches(initial = []) {
  const stores = new Map()
  for (const name of initial) stores.set(name, new Map())
  return {
    stores,
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map())
      const entries = stores.get(name)
      return {
        async put(key, res) { entries.set(key, res) },
        async match(key) { return entries.get(key) },
        async keys() { return [...entries.keys()] },
        async delete(key) { return entries.delete(key) },
      }
    },
    async keys() { return [...stores.keys()] },
    async delete(name) { return stores.delete(name) },
  }
}

// evaluate CHAT_SW against a fake ServiceWorkerGlobalScope; `fetch` can be swapped between requests
function worker({ caches = makeCaches(), fetch = async () => { throw new Error('offline') }, setTimeout = globalThis.setTimeout, clearTimeout = globalThis.clearTimeout } = {}) {
  const handlers = {}
  let fetchImpl = fetch
  const self = {
    location: { origin: ORIGIN },
    addEventListener(type, fn) { handlers[type] = fn },
    skipWaiting() {},
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => null },
    registration: { showNotification: async () => {} },
  }
  vm.runInNewContext(CHAT_SW, { self, caches, fetch: req => fetchImpl(req), Response: FakeResponse, JSON, Date, Promise, setTimeout, clearTimeout })
  return {
    handlers, caches,
    setFetch(fn) { fetchImpl = fn },
  }
}

const req = (url, method = 'GET') => ({ url, method })

// dispatch a fetch event; respondWith/waitUntil are recorded, never called by the worker when it skips the request
function fire(w, request) {
  const calls = { respondWith: null, waitUntil: [] }
  w.handlers.fetch({
    request,
    respondWith(p) { calls.respondWith = p },
    waitUntil(p) { calls.waitUntil.push(p) },
  })
  return calls
}

const html = body => new FakeResponse(body, { contentType: 'text/html; charset=utf-8' })

test('shell: a cacheable GET /chat is returned and copied; an offline fetch serves the copy', async () => {
  const net = html('<html>shell</html>')
  const w = worker({ fetch: async () => net })
  const first = fire(w, req(`${ORIGIN}/chat`))
  assert.ok(first.respondWith, 'the shell request is answered')
  assert.equal(await first.respondWith, net)
  await Promise.all(first.waitUntil)
  assert.equal(await w.caches.stores.get(SHELL).get('/chat').text(), '<html>shell</html>')

  w.setFetch(async () => { throw new Error('offline') })
  const offline = fire(w, req(`${ORIGIN}/chat`))
  const served = await offline.respondWith
  assert.equal(await served.text(), '<html>shell</html>', 'the stored copy is served')
})

test('shell: a redirected response is returned as is, never stored, and never replaces the cached shell', async () => {
  const w = worker()
  w.setFetch(async () => html('<html>good shell</html>'))
  await Promise.all(fire(w, req(`${ORIGIN}/chat`)).waitUntil)

  // the signed-out phone online follows a 302 to /chat/login: redirected is set, so it must not be cached
  const redirect = new FakeResponse('<html>login</html>', { status: 200, redirected: true, type: 'basic', contentType: 'text/html' })
  w.setFetch(async () => redirect)
  const online = fire(w, req(`${ORIGIN}/chat`))
  assert.equal(await online.respondWith, redirect, 'the browser gets the login page, not the shell')
  await Promise.all(online.waitUntil)
  assert.equal(await w.caches.stores.get(SHELL).get('/chat').text(), '<html>good shell</html>', 'the good copy is untouched')

  // a 302-style response without ok is returned and not stored either
  const moved = new FakeResponse('', { status: 302, redirected: true, type: 'basic' })
  w.setFetch(async () => moved)
  const second = fire(w, req(`${ORIGIN}/chat`))
  assert.equal(await second.respondWith, moved)
  await Promise.all(second.waitUntil)
  assert.equal(await w.caches.stores.get(SHELL).get('/chat').text(), '<html>good shell</html>')

  // only when the network itself fails does the stored copy come back
  w.setFetch(async () => { throw new Error('offline') })
  assert.match(await (await fire(w, req(`${ORIGIN}/chat`)).respondWith).text(), /good shell/)
})

test('shell: a 401 and a 500 are returned and not stored', async () => {
  for (const status of [401, 500]) {
    const w = worker({ fetch: async () => new FakeResponse('nope', { status }) })
    const calls = fire(w, req(`${ORIGIN}/chat`))
    assert.equal((await calls.respondWith).status, status)
    await Promise.all(calls.waitUntil)
    const entries = w.caches.stores.get(SHELL)
    assert.equal(entries ? entries.size : 0, 0, `${status} is not cached`)
  }
})

test('shell: API, login, logout, the tap trace and every POST are left to the network (no respondWith)', async () => {
  const w = worker({ fetch: async () => html('should not be used') })
  const urls = [
    `${ORIGIN}/v1/chat/threads?session=mobile`,
    `${ORIGIN}/v1/peers`,
    `${ORIGIN}/chat/login`,
    `${ORIGIN}/chat/enroll`,
    `${ORIGIN}/chat/taptrace-sw`,
    `${ORIGIN}/chat/sw.js`,
    `${ORIGIN}/chat/app.js?foo=1`,
    `${ORIGIN}/chat/app.js?v=1&x=2`,
    'https://evil.example.com/chat',
  ]
  for (const url of urls) assert.equal(fire(w, req(url)).respondWith, null, url)
  for (const [url, method] of [[`${ORIGIN}/chat/logout`, 'POST'], [`${ORIGIN}/chat/app.js`, 'POST'], [`${ORIGIN}/chat`, 'POST']]) {
    assert.equal(fire(w, req(url, method)).respondWith, null, `${method} ${url}`)
  }
  assert.equal(w.caches.stores.size, 0, 'nothing was cached')
})

test('shell: app.css and app.js are keyed by ?v=, /chat/ is stored as /chat, and a hash is ignored', async () => {
  const w = worker()
  w.setFetch(async r => new FakeResponse(r.url, { contentType: r.url.indexOf('/chat/app.css') >= 0 ? 'text/css; charset=utf-8' : r.url.indexOf('/chat/app.js') >= 0 ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8', cacheControl: r.url.indexOf('?v=') >= 0 ? 'public, max-age=31536000, immutable' : 'no-store' }))
  const abc = fire(w, req(`${ORIGIN}/chat/app.css?v=abc`))
  const def = fire(w, req(`${ORIGIN}/chat/app.css?v=def`))
  const js = fire(w, req(`${ORIGIN}/chat/app.js?v=123`))
  const hash = fire(w, req(`${ORIGIN}/chat#/asks`))
  const slash = fire(w, req(`${ORIGIN}/chat/`))
  await Promise.all([abc.respondWith, def.respondWith, js.respondWith, slash.respondWith, hash.respondWith])
  await Promise.all([...abc.waitUntil, ...def.waitUntil, ...js.waitUntil, ...slash.waitUntil, ...hash.waitUntil])
  const entries = w.caches.stores.get(SHELL)
  assert.deepEqual([...entries.keys()].sort(), ['/chat', '/chat/app.css?v=abc', '/chat/app.css?v=def', '/chat/app.js?v=123'].sort())
  assert.equal(await entries.get('/chat/app.css?v=abc').text(), `${ORIGIN}/chat/app.css?v=abc`)
  assert.equal(await entries.get('/chat/app.js?v=123').text(), `${ORIGIN}/chat/app.js?v=123`)
  assert.equal(await entries.get('/chat').text(), `${ORIGIN}/chat/`, '/chat/ was stored under key /chat')
})

test('shell: ?v= assets are cache-first and skip storing no-store / no-cache responses', async () => {
  let fetches = 0
  const w = worker({
    fetch: async r => {
      fetches++
      return new FakeResponse('v1:' + r.url, { contentType: 'text/javascript; charset=utf-8', cacheControl: 'private, max-age=31536000, immutable' })
    },
  })
  const first = fire(w, req(`${ORIGIN}/chat/app.js?v=good`))
  assert.equal(await (await first.respondWith).text(), `v1:${ORIGIN}/chat/app.js?v=good`)
  await Promise.all(first.waitUntil)
  assert.equal(fetches, 1)

  const second = fire(w, req(`${ORIGIN}/chat/app.js?v=good`))
  assert.equal(await (await second.respondWith).text(), `v1:${ORIGIN}/chat/app.js?v=good`)
  assert.equal(fetches, 1, 'second fetch served from cache without network')

  w.setFetch(async () => new FakeResponse('bad', { contentType: 'text/javascript; charset=utf-8', cacheControl: 'no-store' }))
  const bad = fire(w, req(`${ORIGIN}/chat/app.js?v=wrong`))
  assert.equal(await (await bad.respondWith).text(), 'bad')
  await Promise.all(bad.waitUntil)
  assert.equal(w.caches.stores.get(SHELL).has('/chat/app.js?v=wrong'), false, 'no-store response is not cached')

  w.setFetch(async () => new FakeResponse('badcss', { contentType: 'text/css; charset=utf-8', cacheControl: 'no-cache' }))
  const badCss = fire(w, req(`${ORIGIN}/chat/app.css?v=wrong`))
  assert.equal(await (await badCss.respondWith).text(), 'badcss')
  await Promise.all(badCss.waitUntil)
  assert.equal(w.caches.stores.get(SHELL).has('/chat/app.css?v=wrong'), false, 'no-cache response is not cached')
})

test('shell: /chat falls back to cache after timeout while the network fetch refreshes the cache', async () => {
  const scheduled = []
  const w = worker({
    fetch: async () => html('<html>v1</html>'),
    setTimeout: (fn, ms) => { scheduled.push({ fn, ms, cleared: false }); return scheduled.length },
    clearTimeout: id => { if (scheduled[id - 1]) scheduled[id - 1].cleared = true },
  })
  const warm = fire(w, req(`${ORIGIN}/chat`))
  await warm.respondWith
  await Promise.all(warm.waitUntil)
  assert.equal(scheduled[0].ms, 2500)
  assert.equal(scheduled[0].cleared, true, 'fast response clears the timeout')

  let resolveNet
  w.setFetch(() => new Promise(res => { resolveNet = res }))
  const slow = fire(w, req(`${ORIGIN}/chat`))
  const timer = scheduled[1]
  assert.equal(timer.ms, 2500)
  timer.fn()
  assert.equal(await (await slow.respondWith).text(), '<html>v1</html>', 'cached shell served when timer fires')

  resolveNet(html('<html>v2</html>'))
  await Promise.all(slow.waitUntil)
  assert.equal(await w.caches.stores.get(SHELL).get('/chat').text(), '<html>v2</html>', 'late network response refreshed the cache')

  // with no cached copy, timeout does not fail early: it waits for the network
  const empty = worker({
    fetch: () => new Promise(res => { resolveNet = res }),
    setTimeout: (fn, ms) => { scheduled.push({ fn, ms, cleared: false }); return scheduled.length },
    clearTimeout: id => { if (scheduled[id - 1]) scheduled[id - 1].cleared = true },
  })
  const cold = fire(empty, req(`${ORIGIN}/chat`))
  scheduled[scheduled.length - 1].fn()
  let settled = false
  cold.respondWith.then(() => { settled = true })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(settled, false, 'empty cache keeps waiting for the network')
  resolveNet(html('<html>fresh</html>'))
  assert.equal(await (await cold.respondWith).text(), '<html>fresh</html>')

  // non-/chat keys do not schedule a timeout
  const before = scheduled.length
  empty.setFetch(async () => new FakeResponse('{}', { contentType: 'application/manifest+json' }))
  const man = fire(empty, req(`${ORIGIN}/chat/manifest.webmanifest`))
  await man.respondWith
  await Promise.all(man.waitUntil)
  assert.equal(scheduled.length, before, 'non-HTML key has no timeout')
})

test('shell: activate keeps the current shell cache and drops older mesh-shell-* only', async () => {
  const caches = makeCaches(['mesh-shell-2020-01-01-1', SHELL, 'mesh-pending-open', 'mesh-tap'])
  const w = worker({ caches })
  const waits = []
  w.handlers.activate({ waitUntil: p => waits.push(p) })
  assert.equal(waits.length, 2, 'clients.claim and the cache cleanup')
  await Promise.all(waits)
  assert.deepEqual([...caches.stores.keys()].sort(), [SHELL, 'mesh-pending-open', 'mesh-tap'].sort())
})

test('shell: message clear-shell deletes every mesh-shell-* cache and answers on the port', async () => {
  const caches = makeCaches(['mesh-shell-2020-01-01-1', SHELL, 'mesh-pending-open'])
  const w = worker({ caches })
  const posted = []
  const waits = []
  const ret = w.handlers.message({
    data: { type: 'clear-shell' },
    ports: [{ postMessage: m => posted.push(m) }],
    waitUntil: p => waits.push(p),
  })
  await Promise.all([ret, ...waits])
  assert.deepEqual([...caches.stores.keys()], ['mesh-pending-open'])
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ type: 'clear-shell', done: true }])
})

test('shell: offline with an empty cache rejects instead of faking a response', async () => {
  const w = worker({ caches: makeCaches(), fetch: async () => { throw new Error('offline') } })
  await assert.rejects(fire(w, req(`${ORIGIN}/chat`)).respondWith, /offline/)
})

test('worker: push, notificationclick, message, install, activate and fetch listeners are still registered', () => {
  const w = worker()
  for (const type of ['push', 'notificationclick', 'message', 'install', 'activate', 'fetch']) {
    assert.equal(typeof w.handlers[type], 'function', type)
  }
})

const IMM = 'private, max-age=31536000, immutable'
const page = v => `<link href="/chat/app.css?v=${v}"><script src="/chat/app.js?v=${v}"></script>`
const asset = r => new FakeResponse(String(r.url || r), { contentType: 'text/javascript; charset=utf-8', cacheControl: IMM })

test('shell: a new /chat is stored only after its ?v= assets, and the old assets are dropped', async () => {
  const w = worker()
  let v = 'aaa', assetsUp = true
  w.setFetch(async r => {
    const u = String(r.url || r)
    if (u.indexOf('/chat/app.') < 0) return html(page(v))
    if (!assetsUp) throw new Error('offline')
    return asset(r)
  })
  await Promise.all(fire(w, req(`${ORIGIN}/chat`)).waitUntil)
  const entries = w.caches.stores.get(SHELL)
  assert.deepEqual([...entries.keys()].sort(), ['/chat', '/chat/app.css?v=aaa', '/chat/app.js?v=aaa'])

  v = 'bbb'; assetsUp = false       // the link drops between the page and its script
  await Promise.all(fire(w, req(`${ORIGIN}/chat`)).waitUntil)
  assert.equal(await entries.get('/chat').text(), page('aaa'), 'the old page stays: its script is in the cache')
  assert.ok(entries.has('/chat/app.js?v=aaa'))

  assetsUp = true
  await Promise.all(fire(w, req(`${ORIGIN}/chat`)).waitUntil)
  assert.equal(await entries.get('/chat').text(), page('bbb'))
  assert.deepEqual([...entries.keys()].sort(), ['/chat', '/chat/app.css?v=bbb', '/chat/app.js?v=bbb'])
})

test('shell: a ?v= response without immutable is never stored', async () => {
  const w = worker()
  w.setFetch(async r => new FakeResponse('new css', { contentType: 'text/css', cacheControl: 'max-age=14400' }))
  const e = fire(w, req(`${ORIGIN}/chat/app.css?v=old`))
  assert.equal(await (await e.respondWith).text(), 'new css')
  await Promise.all(e.waitUntil)
  const s = w.caches.stores.get(SHELL)
  assert.ok(!s || !s.has('/chat/app.css?v=old'))
})
