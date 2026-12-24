// The home list filter chips: All / Running / Needs attention / Unread. The page script runs against a DOM shim and a
// scripted fake hub; one store can be shared by two pages to prove the choice is kept in localStorage.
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

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
// `store` is the localStorage of the page; passing the same object to a second openPage keeps the saved choice.
function openPage({ hash = '', routes, remote = true, store = {} }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'mcfgbtn', 'mcfgpanel', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  els.mcfgbtn.hidden = true
  els.mcfgpanel.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = [], timers = [], cleared = new Set()
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, id: timers.length + 1 }); return timers.length },
    clearTimeout: id => { cleared.add(id) },
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return {
    els, win, calls, timers, cleared, store,
    run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
    toast: () => els.toast.textContent,
    posts: p => calls.filter(c => c.method === 'POST' && c.path === p),
  }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const ask = (o = {}) => ({ ask_id: 'ask_1', kind: 'ask', group: 'open', status: 'open', from: 'pc/c', blocking: false, ...o })
const countsOf = asks => {
  const c = { blocking: 0, open: 0, info: 0, answered: 0 }
  for (const a of asks) c[a.group] += 1
  return { ...c, badge: c.blocking + c.open }
}

function hubOf(state = {}) {
  const s = {
    peers: [
      peer('pc/a'),
      peer('pc/b'),
      peer('pc/c'),
      peer('pc/d'),
      peer('pc/off', { online: false, last_seen: 1789990000000 }),
    ],
    threads: [{ peer: 'pc/a', unread: 2, last_text: 'hi', last_dir: 'in', last_at: 1790000005000 }],
    sessions: { 'pc/b': { status: 'busy' } },
    asks: [ask()],
    ...state,
  }
  const routes = path => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: s.threads })
      case '/v1/chat/sessions': return json(200, { sessions: s.sessions })
      case '/v1/chat/asks': return json(200, { asks: s.asks, counts: countsOf(s.asks) })
      case '/v1/chat/asks/count': return json(200, countsOf(s.asks))
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/agentd/sessions': return json(200, { sessions: [] })
      default: return undefined
    }
  }
  return { s, routes }
}

const activeChip = v => (v.match(/<button class="fchip on" data-fchip="([^"]+)"/) || [])[1]
const hasPeer = (v, key) => v.includes('data-peer="' + key + '"')

async function home(page) {
  await until(() => page.text().includes('data-fchip="all"') && hasPeer(page.text(), 'pc/d'), 'home list')
  await until(() => page.text().includes('<h2>Needs attention'), 'attention group')
}

test('all four chips render in order; All is the default active chip', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await home(page)
  const v = page.text()
  const order = ['all', 'run', 'attn', 'unread'].map(k => v.indexOf(`data-fchip="${k}"`))
  assert.ok(order.every(i => i >= 0), `every chip is present: ${order}`)
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'All, Running, Needs attention, Unread')
  assert.match(v, /<button class="fchip on" data-fchip="all" type="button" aria-pressed="true">All<\/button>/)
  assert.match(v, /<button class="fchip" data-fchip="run" type="button" aria-pressed="false">Running 1<\/button>/)
  assert.match(v, /<button class="fchip" data-fchip="attn" type="button" aria-pressed="false">Needs attention 1<\/button>/)
  assert.match(v, /<button class="fchip" data-fchip="unread" type="button" aria-pressed="false">Unread 1<\/button>/)
})

test('All: every peer row is shown and the Older sessions link is there', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await home(page)
  const v = page.text()
  for (const k of ['pc/a', 'pc/b', 'pc/c', 'pc/d']) assert.ok(hasPeer(v, k), `${k} is listed`)
  assert.match(v, /data-older="1"/, 'the Older sessions link is shown under All')
  assert.equal(activeChip(v), 'all')
})

test('Running: only the online busy session is shown, with its count suffix', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await home(page)
  page.els.view.fire('click', tap('data-fchip', 'run'))
  const v = page.text()
  assert.ok(hasPeer(v, 'pc/b'), 'the busy session is shown')
  assert.doesNotMatch(v, /data-peer="pc\/(a|c|d)"/, 'the other rows are filtered out')
  assert.match(v, /Running 1/, 'count suffix')
  assert.match(v, /<h2>Online \(1\)<\/h2>/)
  assert.doesNotMatch(v, /data-older="1"/, 'no Older sessions link while a filter is active')
  assert.equal(activeChip(v), 'run')
})

test('Needs attention: only the session with an open ask is shown', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await home(page)
  page.els.view.fire('click', tap('data-fchip', 'attn'))
  const v = page.text()
  assert.ok(hasPeer(v, 'pc/c'), 'the session with the ask is shown')
  assert.doesNotMatch(v, /data-peer="pc\/(a|b|d)"/, 'the other rows are filtered out')
  assert.match(v, /<h2>Needs attention <span class="n">1<\/span><\/h2>/)
  assert.doesNotMatch(v, /<h2>Online/, 'an empty group heading is omitted')
  assert.doesNotMatch(v, /data-older="1"/)
  assert.equal(activeChip(v), 'attn')
})

test('Unread: only the peer with an unread thread is shown', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await home(page)
  page.els.view.fire('click', tap('data-fchip', 'unread'))
  const v = page.text()
  assert.ok(hasPeer(v, 'pc/a'), 'the unread session is shown')
  assert.doesNotMatch(v, /data-peer="pc\/(b|c|d)"/, 'the other rows are filtered out')
  assert.match(v, /Unread 1/, 'the count is rows with unread > 0')
  assert.match(v, /<h2>Online \(1\)<\/h2>/)
  assert.doesNotMatch(v, /data-older="1"/)
  assert.equal(activeChip(v), 'unread')
})

test('the choice persists: a fresh page on the same store opens on Unread', async () => {
  const { routes } = hubOf()
  const store = {}
  const first = openPage({ routes, store })
  await home(first)
  first.els.view.fire('click', tap('data-fchip', 'unread'))
  await until(() => hasPeer(first.text(), 'pc/a') && !hasPeer(first.text(), 'pc/b'), 'the filtered list')
  assert.equal(store['mesh.homeFilter'], 'unread')

  const second = openPage({ routes, store })
  await until(() => hasPeer(second.text(), 'pc/a'), 'the reopened list')
  const v = second.text()
  assert.equal(activeChip(v), 'unread')
  assert.match(v, /<button class="fchip on" data-fchip="unread" type="button" aria-pressed="true">Unread 1<\/button>/)
  assert.doesNotMatch(v, /data-peer="pc\/(b|c|d)"/)
})

test('an unknown stored value falls back to All', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, store: { 'mesh.homeFilter': 'bogus' } })
  await home(page)
  const v = page.text()
  assert.equal(activeChip(v), 'all')
  assert.match(v, /<button class="fchip on" data-fchip="all" type="button" aria-pressed="true">All<\/button>/)
  for (const k of ['pc/a', 'pc/b', 'pc/c', 'pc/d']) assert.ok(hasPeer(v, k), `${k} is listed`)
})

test('nothing matches: a banner replaces the groups; the chips stay', async () => {
  const { routes } = hubOf({ sessions: {} })
  const page = openPage({ routes })
  await home(page)
  page.els.view.fire('click', tap('data-fchip', 'run'))
  const v = page.text()
  assert.match(v, /<div class="banner">Nothing matches this filter\.<\/div>/)
  assert.equal(hasPeer(v, 'pc/a') || hasPeer(v, 'pc/b') || hasPeer(v, 'pc/c') || hasPeer(v, 'pc/d'), false, 'no row is shown')
  assert.match(v, /data-fchip="all"/, 'the chips row is still there')
  assert.doesNotMatch(v, /data-older="1"/)
})

test('a card preview is plain text: heading, table, bold, code and checkbox signs are removed before the cut', async () => {
  const last_text = '## Result\n\n| a | b |\n|---|:---:|\n| **done** | `npm test` |\n\n- [x] ship #12 when 3 > 2'
  const { routes } = hubOf({ threads: [{ peer: 'pc/a', unread: 1, last_text, last_dir: 'in', last_at: 1790000005000 }] })
  const page = openPage({ routes })
  await home(page)
  await until(() => page.text().includes('Result'), 'the preview')
  assert.match(page.text(), />Result a b done npm test - ship #12 when 3 &gt; 2</)
})

