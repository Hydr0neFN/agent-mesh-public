// The home-screen icon badge (docs/MOBILE.md "Presence, mute, badge"): the page keeps navigator.setAppBadge in step with
// counts.badge (3 -> setAppBadge(3), 0 -> clearAppBadge, a refusal never reaches the page, a local page never calls it),
// and the service worker sets it from a push payload without ever delaying the notification. The page runs against a DOM
// shim like test/mobile-reports-ui.test.js; the worker against a fake ServiceWorkerGlobalScope like test/push.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs, CHAT_SW } from '../hub/chat.js'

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

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
// `nav` becomes the page's navigator (omit it for a browser without the Badging API at all).
function openPage({ remote = true, hash = '', routes, nav }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => (els[id] ??= new El(id)), title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    ...(nav ? { navigator: nav } : {}),
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      calls.push({ method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined })
      return (await routes(pathname, calls.at(-1))) ?? json(404, { error: 'not_found' })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return { els, win, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, hash: () => location.hash, toast: () => els.toast.textContent }
}

// a badge recorder: every call, in order
function badgeNav({ set, clear, rejectSet = false } = {}) {
  const n = { calls: [] }
  if (set !== false) n.setAppBadge = v => { n.calls.push(['set', v]); return rejectSet ? Promise.reject(new Error('refused')) : Promise.resolve() }
  if (clear !== false) n.clearAppBadge = () => { n.calls.push(['clear']); return Promise.resolve() }
  return n
}

// the fake hub of the two count sources: the asks answer and the reports answer
function hubOf(state = {}) {
  const s = { badge: 0, reports: [], ...state }
  const routes = path => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, reports: 0, badge: s.badge } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, reports: 0, badge: s.badge })
      case '/v1/chat/reports': {
        const live = s.reports.filter(r => !r.archived_at)
        return json(200, { reports: live, counts: { unread: live.filter(r => !r.read_at).length, total: live.length, archived: s.reports.length - live.length } })
      }
      default: return undefined
    }
  }
  return { s, routes }
}
const rep = (n, o = {}) => ({ report_id: `rep_${n}`, title: `Report ${n}`, read_at: null, archived_at: null, body: 'x', ...o })

test('page: the asks counts set the icon badge; 0 clears it', async () => {
  const { s, routes } = hubOf({ badge: 3 })
  const nav = badgeNav()
  const page = openPage({ routes, nav, hash: '#/asks' })
  await until(() => nav.calls.length, 'setAppBadge')
  assert.deepEqual(nav.calls, [['set', 3]])
  // the count drops to 0 (everything read on another device): the next read clears the badge
  s.badge = 0
  await page.run('loadAsks()')
  assert.deepEqual(nav.calls.at(-1), ['clear'])
})

test('page: 0 with no clearAppBadge falls back to setAppBadge(0); no Badging API is not an error', async () => {
  const { routes } = hubOf({ badge: 0 })
  const nav = badgeNav({ clear: false })
  openPage({ routes, nav, hash: '#/asks' })
  await until(() => nav.calls.length, 'setAppBadge(0)')
  assert.deepEqual(nav.calls, [['set', 0]])
  // a browser without setAppBadge: the counts still land, the Inbox still renders
  const bare = openPage({ routes, nav: {}, hash: '#/asks' })
  await until(() => bare.text().includes('data-inbtab="asks"'), 'Inbox rendered')
  assert.match(bare.text(), /data-inbtab="asks"/)
})

test('page: a rejecting setAppBadge promise is swallowed', async () => {
  const { routes } = hubOf({ badge: 3 })
  const nav = badgeNav({ rejectSet: true })
  const page = openPage({ routes, nav, hash: '#/asks' })
  await until(() => nav.calls.length, 'setAppBadge')
  assert.deepEqual(nav.calls, [['set', 3]])
  await page.run('syncAppBadge()')      // a second call: still no throw anywhere
  assert.equal(page.hash(), '#/asks')
})

test('page: the report counts of a list answer never move the icon badge (the hub decides which reports count)', async () => {
  const { routes } = hubOf({ badge: 1 })
  const nav = badgeNav()
  const page = openPage({ routes, nav, hash: '#/asks' })
  await until(() => nav.calls.length, 'setAppBadge')
  await page.run('setReportCounts({ unread: 2, total: 3, archived: 0 })')
  assert.deepEqual(nav.calls.at(-1), ['set', 1], 'two unread reports, not all of them count: the hub number stays')
  await page.run('setReportCounts({ unread: 0, total: 3, archived: 0 })')
  assert.deepEqual(nav.calls.at(-1), ['set', 1])
})

test('page: a local (desktop) page never touches the icon badge', async () => {
  const { routes } = hubOf({ badge: 3 })
  const nav = badgeNav()
  const page = openPage({ remote: false, routes, nav, hash: '' })
  await until(() => page.calls.some(c => c.path === '/v1/chat/threads'), 'home poll')
  await page.run('setAskCounts({ blocking: 1, open: 2, info: 0, answered: 0, reports: 0, badge: 3 })')
  assert.deepEqual(nav.calls, [])
})

// ---- the service worker: the badge from the push payload, the notification unchanged ----

function swWith(nav) {
  const handlers = {}, shown = []
  const self = {
    addEventListener: (t, f) => { handlers[t] = f },
    skipWaiting() {}, clients: { claim() {}, matchAll: async () => [], openWindow: async () => {} },
    registration: { showNotification: (title, opts) => { shown.push({ title, opts }); return Promise.resolve() } },
  }
  if (nav) self.navigator = nav
  vm.runInNewContext(CHAT_SW, { self })
  const push = data => { let p; handlers.push({ data: { json: () => data }, waitUntil: x => { p = x } }); return p }
  return { shown, push }
}
const PAY = { title: 'dev', body: 'finished', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev' }

test('worker: a push with badge 4 sets the icon badge and still shows the same notification', async () => {
  const nav = badgeNav()
  const { shown, push } = swWith(nav)
  await push({ ...PAY, badge: 4 })
  assert.deepEqual(nav.calls, [['set', 4]])
  assert.deepEqual(JSON.parse(JSON.stringify(shown[0])), { title: 'dev', opts: { body: 'finished', icon: '/chat/icon-192.png', data: { url: '/chat#/peer/pc%2Fdev' }, tag: 'pc/dev', renotify: true } })
})

test('worker: badge 0 clears it; no badge field (or no API) leaves the badge alone and the notification goes out', async () => {
  const nav = badgeNav()
  const { shown, push } = swWith(nav)
  await push({ ...PAY, badge: 0 })
  assert.deepEqual(nav.calls, [['clear']])
  await push({ ...PAY })
  assert.equal(nav.calls.length, 1, 'no badge in the payload: no call')
  assert.equal(shown.length, 2)
  // a browser without setAppBadge still shows the notification
  const bare = swWith({})
  await bare.push({ ...PAY, badge: 5 })
  assert.equal(bare.shown.length, 1)
  assert.equal(bare.shown[0].title, 'dev')
})

test('worker: a setAppBadge that throws or rejects does not stop the notification', async () => {
  const throwing = swWith({ setAppBadge: () => { throw new Error('no badge') }, clearAppBadge: () => {} })
  await throwing.push({ ...PAY, badge: 2 })
  assert.equal(throwing.shown.length, 1)
  const rejecting = swWith({ setAppBadge: () => Promise.reject(new Error('refused')) })
  await rejecting.push({ ...PAY, badge: 2 })
  assert.equal(rejecting.shown.length, 1)
  assert.equal(rejecting.shown[0].title, 'dev')
})
