// Runs the page's inline script against a minimal DOM shim and a real hub: proves the
// list -> thread -> send -> reply flow without a browser (no jsdom in this repo).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { startHub } from './helpers.js'
import { chatPage, chatAppJs } from '../hub/chat.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function until(fn, what = 'condition', ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(15)
  }
}

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() { ev.prevented = true }, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
}

// storage: object with getItem/setItem; fetchHook(path, init) may return a fake Response to override the hub.
function openPage({ url, node, storage, fetchHook, remote = false }) {
  const els = Object.fromEntries(['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send'].map(id => [id, new El(id)]))
  els.composer.hidden = true
  const win = new El('window')
  const timers = []
  const doc = { getElementById: id => els[id], title: 'Mesh chat', hidden: false }
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const ctx = vm.createContext({
    document: doc,
    window: win, location, localStorage: storage, crypto: globalThis.crypto, console,
    innerHeight: 800,
    setInterval: f => { timers.push(f); return timers.length },
    setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      calls.push([init.method ?? 'GET', p])
      const hooked = fetchHook?.(p, init)
      if (hooked) return hooked
      return fetch(url + p, { ...init, headers: { ...init.headers, 'x-test-node': node } })
    },
  })
  ctx.window.innerHeight = 800
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return {
    els, ctx, calls, timers, doc,
    tick: () => vm.runInContext('tick()', ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
  }
}

const memStore = (seed = {}) => {
  const m = { ...seed }
  return { getItem: k => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v) }, m }
}
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function session(h, node, name) {
  const r = await h.call(node, 'POST', '/v1/register', { session: name, session_id: `sid-${node}-${name}` })
  return { ...r.body, headers: hdr(r.body) }
}
const fakeJson = (status, body) => ({ status, json: async () => body })

test('ui: list -> unread badge -> thread -> Enter sends -> reply is threaded', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    const store = memStore()
    const page = openPage({ url: h.phoneUrl, node: 'phone', storage: store })

    // list: the online session, with an online dot, and the phone's own address in the header
    await until(() => page.text().includes('data-peer="pc/dev"'), 'peer list')
    assert.match(page.text(), /class="st on"/)
    assert.match(page.text(), /Online \(1\)/)
    assert.match(page.els.title.innerHTML, /phone\/mobile/)
    assert.equal(page.els.composer.hidden, true)
    assert.ok(JSON.parse(store.m['agentMeshChat.v1']).token, 'token persisted in localStorage')

    // the session writes first: unread badge on its row
    await h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text: 'build is green', from_session: 'dev' }, dev.headers)
    await page.tick()
    assert.match(page.text(), /class="badge">1</)
    assert.match(page.text(), /build is green/)

    // tap the row: thread view, composer visible, badge gone after the thread was fetched
    page.els.view.fire('click', { target: { closest: () => ({ getAttribute: () => 'pc/dev' }) } })
    assert.equal(page.els.composer.hidden, false)
    assert.equal(page.els.back.hidden, false)
    await until(() => page.text().includes('build is green'), 'thread render')
    assert.match(page.text(), /class="bubble md"><div class="md-p">build is green/)

    // Shift+Enter and IME composition do not send; Enter does (multiline, zh-TW, emoji)
    const msg = '你好，部署好了嗎？ 🚀\nsecond line\n\n  indented <b>tag</b>'
    page.els.input.value = msg
    assert.equal(page.els.input.fire('keydown', { key: 'Enter', shiftKey: true }).prevented, undefined)
    assert.equal(page.els.input.fire('keydown', { key: 'Enter', isComposing: true }).prevented, undefined)
    assert.equal(page.els.input.fire('keydown', { key: 'Enter', keyCode: 229 }).prevented, undefined)
    assert.equal(page.calls.filter(c => c[0] === 'POST' && c[1] === '/v1/send').length, 0)
    assert.equal(page.els.input.fire('keydown', { key: 'Enter' }).prevented, true)
    await until(() => page.els.input.value === '', 'input cleared after send')

    const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev', undefined, dev.headers)).body.pointers
    assert.equal(ptr.length, 1)
    const got = await h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: ptr[0].msg_id }, dev.headers)
    assert.equal(got.body.message.text, msg)
    await until(() => page.text().includes('部署好了嗎'), 'own message in thread')
    assert.match(page.text(), /&lt;b&gt;tag&lt;\/b&gt;/)
    assert.doesNotMatch(page.text(), /<b>tag/)
    await until(() => /queued|notified|read/.test(page.text()), 'delivery state of the own message')      // the outbox bubble ("sent") stands in until the thread is fetched

    // the session answers with mesh_reply: shown, quoting the message it answers
    await h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id: ptr[0].msg_id, text: '收到 ✅' }, dev.headers)
    await page.tick()
    await until(() => page.text().includes('收到 ✅'), 'reply in thread')
    assert.match(page.text(), /class="quote">你好/)
    assert.match(page.text(), /class="meta out">[^<]*&middot; <span class="ok">read<\/span>/)

    // back to the list
    page.els.back.fire('click')
    assert.equal(page.els.composer.hidden, true)
    await until(() => page.text().includes('收到 ✅') && !page.text().includes('class="badge"'), 'list with preview')
  } finally { await h.stop() }
})

test('ui: hostile peer names, addresses and bodies are rendered as text', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    const evil = 'x"><img src=x onerror=alert(1)>'
    const page = openPage({
      url: h.phoneUrl, node: 'phone', storage: memStore(),
      fetchHook: p => p === '/v1/peers' ? fakeJson(200, {
        you: { node: 'phone' },
        peers: [{ address: `pc/${evil}`, node: '<b>n</b>', session: '<script>alert(1)</script>', online: true, last_seen: 1 }, { address: 'pc/dev', node: 'pc', session: 'dev', online: true, last_seen: Date.now() }],
      }) : null,
    })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    assert.doesNotMatch(page.text(), /<img|<script|<b>/)
    assert.match(page.text(), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.match(page.text(), /data-peer="pc\/x&quot;&gt;&lt;img/)

    await h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text: '</div><img src=x onerror=alert(1)><script>alert(2)</script>', from_session: 'dev' }, dev.headers)
    page.go('#/peer/pc%2Fdev')
    await until(() => page.text().includes('&lt;/div&gt;'), 'hostile body')
    assert.doesNotMatch(page.text(), /<img|<script/)
    assert.match(page.els.title.innerHTML, /dev<small>pc/)
  } finally { await h.stop() }
})

test('ui: unreachable hub toasts once, recovers; a stale token re-registers; storage errors are survivable', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    await session(h, 'pc', 'dev')
    let down = false
    const throwing = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    const page = openPage({ url: h.phoneUrl, node: 'phone', storage: throwing, fetchHook: () => (down ? Promise.reject(new Error('net')) : null) })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list without usable localStorage')

    down = true
    await page.tick()
    assert.equal(page.els.conn.className, 'bad')
    assert.equal(page.els.toast.textContent, 'Hub unreachable. Is Tailscale connected? Retrying...')
    page.els.toast.textContent = ''
    await page.tick()
    assert.equal(page.els.toast.textContent, '', 'no toast spam while it stays down')
    down = false
    await page.tick()
    assert.equal(page.els.conn.className, 'ok')
    assert.match(page.els.toast.textContent, /Back online/)

    let rdown = false
    const rpage = openPage({ url: h.phoneUrl, node: 'phone', storage: memStore(), remote: true, fetchHook: () => (rdown ? Promise.reject(new Error('net')) : null) })
    await until(() => rpage.text().includes('data-peer="pc/dev"'), 'remote list')
    rdown = true
    await rpage.tick()
    assert.equal(rpage.els.toast.textContent, 'Hub unreachable. Check the connection. Retrying...')

  } finally { await h.stop() }
})

test('ui: a stale token for a session the hub does not know registers again', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    await session(h, 'pc', 'dev')
    const store = memStore({ 'agentMeshChat.v1': JSON.stringify({ session_id: 'web-old', token: 'junk' }) })
    const page2 = openPage({ url: h.phoneUrl, node: 'phone', storage: store })
    await until(() => JSON.parse(store.m['agentMeshChat.v1']).token !== 'junk', 're-registered')
    await until(() => page2.text().includes('data-peer="pc/dev"'), 'list after re-register')
  } finally { await h.stop() }
})

test('ui: a device that is not on the allowlist sees why', async () => {
  const h = await startHub({ nodes: { pc: {} } })
  try {
    const page = openPage({ url: h.url, node: 'phone', storage: memStore() })
    await until(() => /allowlist/.test(page.text()), 'allowlist hint')
  } finally { await h.stop() }
})

test('ui: the home list starts at the top when entered by navigation (back / hash), the periodic refresh keeps the scroll position', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    await session(h, 'pc', 'dev')
    const page = openPage({ url: h.phoneUrl, node: 'phone', storage: memStore() })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'peer list')

    page.els.view.scrollTop = 300                 // the owner scrolled down the list
    await page.tick()
    assert.equal(page.els.view.scrollTop, 300, 'the refresh of the list itself does not move it')

    page.els.view.fire('click', { target: { closest: () => ({ getAttribute: () => 'pc/dev' }) } })
    assert.equal(page.els.composer.hidden, false)
    page.els.view.scrollTop = 900                 // the session view sticks to the bottom of its feed
    page.els.back.fire('click')
    assert.equal(page.els.composer.hidden, true)
    assert.equal(page.els.view.scrollTop, 0, 'back to the home list: top')

    page.els.view.scrollTop = 120
    page.go('#/peer/pc%2Fdev')
    page.els.view.scrollTop = 700
    page.go('')                                   // the browser's back button / a hash change to home
    assert.equal(page.els.view.scrollTop, 0)
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list again')
    page.els.view.scrollTop = 50
    await page.tick()
    assert.equal(page.els.view.scrollTop, 50)
  } finally { await h.stop() }
})

test('ui: cached home list renders immediately while register never resolves', () => {
  const cached = JSON.stringify({
    v: 1,
    at: Date.now() - 60000,
    list: {
      threads: [],
      peers: [{ address: 'pc/dev', peer: 'pc/dev', node: 'pc', session: 'dev', online: true, last_seen: Date.now() }],
      sess: {},
      me: 'phone',
    },
    th: {},
    order: [],
  })
  const page = openPage({
    url: 'http://unused.test',
    node: 'phone',
    storage: memStore({ 'meshchat.cache.v1': cached }),
    fetchHook: p => (p === '/v1/register' ? new Promise(() => {}) : fakeJson(200, {})),
  })
  assert.match(page.text(), /data-peer="pc\/dev"/)
  assert.doesNotMatch(page.text(), /class="banner offl"/, 'no offline banner on first cached paint')
  assert.equal(page.calls.some(c => c[1] === '/v1/register'), true, 'register started')
})

test('ui: poll interval skips fetch while document.hidden is true', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    await session(h, 'pc', 'dev')
    const page = openPage({ url: h.phoneUrl, node: 'phone', storage: memStore() })
    await until(() => page.text().includes('data-peer="pc/dev"') && page.timers.length > 0, 'list and poll timer')
    await sleep(30)
    page.calls.length = 0
    page.doc.hidden = true
    await page.timers[0]()
    assert.equal(page.calls.length, 0, 'no fetch while hidden')
    page.doc.hidden = false
    await page.timers[0]()
    assert.ok(page.calls.length > 0, 'fetches resume when visible')
  } finally { await h.stop() }
})
