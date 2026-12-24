// The route/latency label on the home page: routeClass() picks LAN / Tailscale / Cloudflare from location.hostname,
// the GET polls feed routeMs, and the home list carries one .routelbl line.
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

function openPage({ hash = '', routes, remote = true, store = {}, hostname = 'chat.example.com' }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'mcfgbtn', 'mcfgpanel', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  els.mcfgbtn.hidden = true
  els.mcfgpanel.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = { hostname }
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = [], timers = [], cleared = new Set()
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array, Date,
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
    els, win, calls, timers, cleared, store, rerender: () => vm.runInContext('renderList()', ctx),
    run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
  }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })
const counts = { blocking: 0, open: 1, info: 0, answered: 0, badge: 1 }

function hub(routes = {}) {
  return path => {
    if (routes[path]) return routes[path]()
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [peer('pc/a'), peer('pc/b')] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/asks': return json(200, { asks: [{ ask_id: 'ask_1', kind: 'ask', group: 'open', status: 'open', from: 'pc/c', blocking: false }], counts })
      case '/v1/chat/asks/count': return json(200, counts)
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/agentd/sessions': return json(200, { sessions: [] })
      default: return undefined
    }
  }
}

test('routeClass: LAN, Tailscale and Cloudflare from the hostname', () => {
  const page = openPage({ routes: hub() })
  const rc = h => page.run(`routeClass(${JSON.stringify(h)})`)
  assert.equal(rc('192.168.1.5'), 'LAN')
  assert.equal(rc('10.0.0.2'), 'LAN')
  assert.equal(rc('172.20.1.1'), 'LAN')
  assert.equal(rc('172.16.0.1'), 'LAN')
  assert.equal(rc('172.31.255.255'), 'LAN')
  assert.equal(rc('172.32.0.1'), 'Cloudflare')
  assert.equal(rc('127.0.0.1'), 'LAN')
  assert.equal(rc('pi.local'), 'LAN')
  assert.equal(rc('localhost'), 'LAN')
  assert.equal(rc('100.101.1.2'), 'Tailscale')
  assert.equal(rc('100.64.0.1'), 'Tailscale')
  assert.equal(rc('100.128.0.1'), 'Cloudflare')
  assert.equal(rc('box.tail1.ts.net'), 'Tailscale')
  assert.equal(rc('chat.example.com'), 'Cloudflare')
})

test('routeClass without an argument uses location.hostname', () => {
  const lan = openPage({ routes: hub(), hostname: '10.1.2.3' })
  assert.equal(lan.run('routeClass()'), 'LAN')
})

test('home page shows the route label and the conn title says Cloudflare', async () => {
  const page = openPage({ routes: hub(), hostname: 'chat.example.com' })
  await until(() => page.text().includes('data-peer="pc/a"') && page.text().includes('class="routelbl"'), 'home render')
  assert.match(page.text(), /<div class="routelbl">Via Cloudflare( - \d+ ms)?<\/div>/)
  await until(() => page.els.conn.title.startsWith('Connected via Cloudflare'), 'conn title')
  assert.match(page.els.conn.title, /^Connected via Cloudflare( - \d+ ms)?$/)
})

test('a failed peers GET does not set routeMs', async () => {
  const fail = ['/v1/peers', '/v1/chat/asks/count']
  const routes = hub(Object.fromEntries(fail.map(p => [p, () => json(500, { error: 'boom' })])))
  const page = openPage({ routes, hostname: '100.101.1.2' })
  await until(() => page.calls.some(c => c.path === '/v1/chat/asks/count'), 'count poll')
  await sleep(20)
  assert.equal(page.run('String(routeMs)'), 'null')
  assert.equal(page.els.conn.title, 'Connected via Tailscale')
})

test('the label only sits on the home view', async () => {
  const page = openPage({ routes: hub(), hostname: 'pi.local' })
  await until(() => page.text().includes('data-peer="pc/a"'), 'home render')
  assert.match(page.text(), /<div class="routelbl">Via LAN( - \d+ ms)?<\/div>/)
  page.go('#/asks')
  await until(() => page.els.composer.hidden, 'asks view')
  await sleep(20)
  page.rerender()
  assert.ok(!page.text().includes('class="routelbl"'))
})
