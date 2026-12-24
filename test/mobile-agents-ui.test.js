// The phone page, phase 2: the "N agents running" chip on the home list, the agents bar and list in the
// session view, a subagent's own compact feed, and the notification bell (service worker + Web Push
// subscription against a mocked browser API and a real hub). Same approach as mobile-remote-ui.test.js:
// the page's inline script runs in a vm against a DOM shim.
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
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() { ev.prevented = true }, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
}

// a click on an element carrying one data attribute
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })

function openPage({ url, node = 'phone', navigator: nav, Notification, PushManager, secure = true, remote = false, fetchHook }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips', 'dockind', 'ctxmeter', 'ctxtxt', 'ctxfill', 'ctxtick']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.bell.hidden = true
  els.logout.hidden = true
  els.agentchips.hidden = true
  els.ctxmeter.hidden = true
  const win = new El('window')
  win.isSecureContext = secure
  win.matchMedia = () => ({ matches: false })
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, atob: globalThis.atob, confirm: () => true,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    navigator: nav, Notification, PushManager,
    fetch: async (p, init = {}) => {
      calls.push({ method: init.method ?? 'GET', path: p, body: init.body })
      const hooked = fetchHook?.(p, init)
      if (hooked) return hooked
      return fetch(url + p, { ...init, headers: { ...init.headers, 'x-test-node': node } })
    },
  })
  if (Notification === undefined) delete ctx.Notification
  if (PushManager === undefined) delete ctx.PushManager
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return {
    els, ctx, calls, run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
  }
}

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function session(h, node, name) {
  const r = await h.call(node, 'POST', '/v1/register', { session: name, session_id: `sid-${node}-${name}` })
  return { ...r.body, headers: hdr(r.body) }
}
const push = (h, s, name, events, extra = {}) => h.call('pc', 'POST', '/v1/activity', { session: name, events, ...extra }, s.headers)

async function seed(h, dev) {
  const t = Date.now()
  await push(h, dev, 'dev', [
    { id: 'm1', t: t - 9000, k: 'assistant', text: 'spawning helpers' },
    { id: 'a1', t: t - 8000, k: 'agent', aid: 'toolu_A', ph: 'start', status: 'running', name: 'builder-x', atype: 'builder', text: 'Phase 2 <b>work</b>', bg: true },
    { id: 'a2', t: t - 7900, k: 'agent', aid: 'toolu_A', ph: 'link', sub: 'a111' },
    { id: 'a3', t: t - 7000, k: 'agent', aid: 'toolu_B', ph: 'start', status: 'running', atype: 'Bash', text: 'build' },
    { id: 'a4', t: t - 3000, k: 'agent', aid: 'toolu_B', ph: 'end', status: 'failed' },
    { id: 'a5', t: t - 2000, k: 'agent', aid: 'toolu_C', ph: 'start', status: 'running', atype: 'Explore', text: 'find usages' },
    { id: 'a6', t: t - 1900, k: 'agent', aid: 'toolu_C', ph: 'end', status: 'done' },
    { id: 's1', t: t - 6000, k: 'tool', name: 'Read', arg: 'lib/a.js', sub: 'a111' },
    { id: 's2', t: t - 5000, k: 'assistant', text: 'found <i>it</i>', sub: 'a111' },
  ], { status: 'busy' })
}

test('home: "N agents running" chip, none when nothing runs', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    await session(h, 'pc', 'quiet')
    await seed(h, dev)
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    await until(() => /1 agent running/.test(page.text()), 'chip')
    assert.match(page.text(), /data-peer="pc\/dev"[^>]*>.*?class="chip ind ag" role="img" aria-label="1 agent running"><span class="dots" aria-hidden="true"><i><\/i><\/span><span>1<\/span></s)
    const quiet = page.text().slice(page.text().indexOf('data-peer="pc/quiet"'))
    assert.doesNotMatch(quiet.slice(0, quiet.indexOf('</button>')), /agent/)
    // two
    await push(h, dev, 'dev', [{ id: 'a7', t: Date.now(), k: 'agent', aid: 'toolu_D', ph: 'start', status: 'running', atype: 'Explore', text: 'more' }])
    await page.run('lastSig = ""; tick()')
    await until(() => /2 agents running/.test(page.text()), 'plural chip')
  } finally { await h.stop() }
})

test('session view: agents bar -> list (running first) -> one agent\'s compact feed, escaped, with back navigation', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    await seed(h, dev)
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    page.go('#/peer/pc%2Fdev')
    await until(() => page.text().includes('data-agents="1"'), 'agents bar')
    assert.match(page.text(), /<b>1 agent running<\/b> &middot; 3 recent/)
    assert.doesNotMatch(page.text(), /Phase 2 <b>work/, 'the main feed does not show agent rows or sub events')
    assert.doesNotMatch(page.text(), /found/)

    // open the list
    page.els.view.fire('click', tap('data-agents', '1'))
    assert.equal(page.run('location.hash'), '#/peer/pc%2Fdev/agents')
    await until(() => /Running \(1\)/.test(page.text()) && /Recent/.test(page.text()), 'agents list')
    const v = page.text()
    assert.ok(v.indexOf('>builder<') < v.indexOf('>Explore<'), 'running first, labelled by its type')
    assert.match(v, /data-agent="toolu_A"/)
    assert.match(v, /class="chip st-running">running</)
    assert.match(v, /class="chip st-failed">failed</)
    assert.match(v, /class="chip st-done">done</)
    assert.doesNotMatch(v, /Phase 2|find usages|builder-x/, 'one label per agent: no description, no name next to the type')
    assert.match(v, /started \d\d:\d\d &middot; \d+ s/)
    assert.match(v, /class="sub mono">found &lt;i&gt;it&lt;\/i&gt;/, 'last activity line')
    assert.equal(page.els.composer.hidden, true, 'no composer inside the agents screens')
    assert.match(page.els.title.innerHTML, /dev<small>agents/)

    // open one with a transcript
    page.els.view.fire('click', tap('data-agent', 'toolu_A'))
    assert.equal(page.run('location.hash'), '#/peer/pc%2Fdev/agent/toolu_A')
    await until(() => /<b>Read<\/b> lib\/a\.js/.test(page.text()), 'agent feed')
    assert.match(page.text(), /class="act asst md"><div class="md-p">found &lt;i&gt;it&lt;\/i&gt;/)
    assert.doesNotMatch(page.text(), /spawning helpers/, 'only that agent\'s events')
    assert.match(page.text(), /class="working">/, 'running: working indicator')
    assert.match(page.els.title.innerHTML, /dev<small>builder</)

    // one without a transcript says so
    page.go('#/peer/pc%2Fdev/agent/toolu_C')
    await until(() => /No transcript is available/.test(page.text()), 'no transcript note')
    assert.doesNotMatch(page.text(), /class="working"/, 'finished: no indicator')

    // back: agent -> list -> session -> home
    page.els.back.click()
    assert.equal(page.run('location.hash'), '#/peer/pc%2Fdev/agents')
    page.els.back.click()
    assert.equal(page.run('location.hash'), '#/peer/pc%2Fdev')
    await until(() => page.text().includes('data-agents="1"') && page.els.composer.hidden === false, 'session feed again')
    page.els.back.click()
    assert.equal(page.run('location.hash'), '')
  } finally { await h.stop() }
})

test('session view: an agent that starts while the page is open shows up live (SSE agents event) and a finished one stops being "running"', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    await push(h, dev, 'dev', [{ id: 'x', t: Date.now() - 1000, k: 'assistant', text: 'hello' }], { status: 'idle' })
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    page.go('#/peer/pc%2Fdev')
    await until(() => page.run('streamOk'), 'stream')
    assert.doesNotMatch(page.text(), /data-agents/)
    await push(h, dev, 'dev', [{ id: 'n1', t: Date.now(), k: 'agent', aid: 'toolu_N', ph: 'start', status: 'running', atype: 'builder', text: 'live one' }])
    await until(() => /<b>1 agent running<\/b>/.test(page.text()), 'live agents bar')
    await push(h, dev, 'dev', [{ id: 'n2', t: Date.now(), k: 'agent', aid: 'toolu_N', ph: 'end', status: 'done' }])
    await until(() => !/running<\/b>/.test(page.text()) && /1 recent/.test(page.text()), 'bar after the end')
  } finally { await h.stop() }
})

// ---- notifications ----

function fakeBrowser({ permission = 'default', standalone = false, ios = false, subscription = null } = {}) {
  const state = { permission, registered: [], subscribeCalls: [], unsubscribed: 0, current: subscription }
  const sub = endpoint => ({ endpoint, toJSON: () => ({ endpoint, keys: { p256dh: state.keys.p256dh, auth: state.keys.auth } }), unsubscribe: async () => { state.unsubscribed++; state.current = null; return true } })
  const reg = { pushManager: { getSubscription: async () => state.current, subscribe: async opts => { state.subscribeCalls.push(opts); state.current = sub(state.endpoint); return state.current } } }
  const messageHandlers = []
  const navigator = {
    userAgent: ios ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' : 'Mozilla/5.0 (Linux; Android 14)', standalone,
    serviceWorker: { register: async (u, o) => { state.registered.push([u, o]); return reg }, ready: Promise.resolve(reg), addEventListener: (t, f) => { if (t === 'message') messageHandlers.push(f) } },
  }
  class N { static get permission() { return state.permission } static async requestPermission() { state.requested = (state.requested ?? 0) + 1; if (state.permission === 'default') state.permission = state.grant === false ? 'denied' : 'granted'; return state.permission } }
  state.grant = true
  return { state, navigator, Notification: N, PushManager: class {}, messageHandlers }
}

import crypto from 'node:crypto'
function keys() {
  const e = crypto.createECDH('prime256v1'); e.generateKeys()
  return { p256dh: e.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
}

test('agent label: the type only; else the name; else "agent"; never twice, never the description (card, title; escaped)', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl })
    const base = { aid: 'x1', status: 'running', t0: Date.now(), duration_ms: 1000, text: 'Secret <i>description</i>' }
    const label = a => page.run(`agentTitle(${JSON.stringify({ ...base, ...a })})`)
    const card = a => page.run(`agentCard(${JSON.stringify({ ...base, ...a })})`)
    const names = html => [...html.matchAll(/<div class="name">(.*?)<span class="chip/g)].map(m => m[1])
    const count = (html, s) => html.split(s).length - 1

    // type only: the name and the description stay out
    const t = { atype: 'sub-main', name: 'ha-phoneui' }
    assert.equal(label(t), 'sub-main')
    assert.deepEqual(names(card(t)), ['sub-main'])
    // fallback to the name
    const n = { atype: '', name: 'ha-phoneui' }
    assert.equal(label(n), 'ha-phoneui')
    assert.deepEqual(names(card(n)), ['ha-phoneui'])
    // fallback to the word "agent"
    const e = { atype: '', name: '' }
    assert.equal(label(e), 'agent')
    assert.deepEqual(names(card(e)), ['agent'])
    assert.equal(label({ atype: undefined, name: undefined }), 'agent', 'fields missing altogether')
    // name equal to the type: one copy
    const d = { atype: 'ha-phoneui', name: 'ha-phoneui' }
    assert.equal(count(card(d), 'ha-phoneui'), 1)
    // the description is nowhere, and what is shown stays escaped
    for (const html of [card(t), card(n), card(e)]) assert.doesNotMatch(html, /Secret|description/)
    const x = { atype: '<img onerror=x>', name: '' }
    assert.match(card(x), /&lt;img onerror=x&gt;/)
    assert.doesNotMatch(card(x), /<img/)
  } finally { await h.stop() }
})

test('bell: enabling registers /chat/sw.js with scope /chat (the app page itself), asks permission, subscribes with the hub VAPID key and tells the hub; turning off unsubscribes', async () => {
  const h = await startHub({ nodes: NODES, hubOptions: { pushOptions: { allowInsecure: true } } })
  try {
    const b = fakeBrowser({ ios: true, standalone: true })
    b.state.keys = keys(); b.state.endpoint = 'https://web.push.apple.com/abc123'
    const page = openPage({ url: h.phoneUrl, navigator: b.navigator, Notification: b.Notification, PushManager: b.PushManager })
    await until(() => page.els.bell.hidden === false, 'bell shown')
    assert.equal(page.els.bell.title, 'Turn on notifications')
    await until(() => page.run('typeof me') === 'string' && page.run('me'), 'registered')

    page.els.bell.click()
    assert.equal(b.state.requested, 1, 'permission asked synchronously inside the tap (iOS drops the user activation after an await)')
    await until(() => b.state.subscribeCalls.length === 1, 'subscribed in the browser')
    assert.deepEqual(JSON.parse(JSON.stringify(b.state.registered[0])), ['/chat/sw.js', { scope: '/chat' }])
    const key = await (await fetch(h.phoneUrl + '/v1/chat/push/key?session=mobile', { headers: { 'x-mesh-token': page.run('creds.token'), 'x-mesh-session-id': page.run('creds.session_id') } })).json()
    assert.deepEqual(Array.from(b.state.subscribeCalls[0].applicationServerKey), Array.from(Buffer.from(key.public_key, 'base64url')), 'the hub\'s VAPID key')
    assert.equal(b.state.subscribeCalls[0].userVisibleOnly, true)
    await until(() => page.calls.some(c => c.path === '/v1/chat/push/subscribe'), 'told the hub')
    const sent = JSON.parse(page.calls.find(c => c.path === '/v1/chat/push/subscribe').body)
    assert.equal(sent.subscription.endpoint, 'https://web.push.apple.com/abc123')
    await until(() => page.els.bell.title.startsWith('Notifications on'), 'bell on')
    const stored = await (await fetch(h.phoneUrl + '/v1/chat/push/key?session=mobile', { headers: { 'x-mesh-token': page.run('creds.token'), 'x-mesh-session-id': page.run('creds.session_id') } })).json()
    assert.equal(stored.subscribed, 1, 'stored on the hub')

    page.els.bell.click()
    await until(() => b.state.unsubscribed === 1, 'unsubscribed in the browser')
    await until(() => page.calls.some(c => c.path === '/v1/chat/push/unsubscribe'), 'told the hub it is off')
    assert.equal(page.els.bell.title, 'Turn on notifications')
  } finally { await h.stop() }
})

test('pull to refresh: a pull past the threshold at the top reloads the current screen; a short pull or one that starts scrolled down does nothing', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.run('typeof me') === 'string' && page.run('me'), 'registered')
    await until(() => page.calls.length > 0 && !page.run('busy'), 'first load done')
    const v = page.els.view, t = y => ({ touches: [{ clientY: y }] })
    const pull = (from, to) => { v.fire('touchstart', t(from)); v.fire('touchmove', t(to)); v.fire('touchend', {}) }
    let n = page.calls.length
    pull(100, 130)
    assert.equal(page.els.ptr.style.height, '0px', 'a short pull springs back')
    await sleep(50)
    assert.equal(page.calls.length, n, 'a short pull loads nothing')
    v.scrollTop = 200
    pull(100, 300)
    await sleep(50)
    assert.equal(page.calls.length, n, 'not at the top: no refresh')
    v.scrollTop = 0
    v.fire('touchstart', t(100)); v.fire('touchmove', t(250))
    assert.equal(page.els.ptr.textContent, 'Release to refresh')
    v.fire('touchend', {})
    assert.equal(page.els.ptr.textContent, 'Refreshing...')
    await until(() => page.calls.length > n, 'reloaded')
    await until(() => page.els.ptr.style.height === '0px', 'indicator hidden again')
  } finally { await h.stop() }
})

test('list: latest message first (a heartbeat does not reorder); a long-pressed row is pinned on top, survives a reload, and the click ending the press does not open it', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const now = Date.now()
    const json = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))
    const peers = [['a', now], ['b', now - 5000], ['c', now - 1000]].map(([s, seen]) => ({ address: 'pc/' + s, node: 'pc', session: s, online: true, last_seen: seen }))
    const hook = p => p === '/v1/peers' ? json({ you: { node: 'phone' }, peers })
      : p.startsWith('/v1/chat/sessions') ? json({ sessions: { 'pc/a': { activity_at: now - 60000 }, 'pc/b': { activity_at: now - 1000 }, 'pc/c': { activity_at: now - 30000 } } }) : null
    const page = openPage({ url: h.phoneUrl, fetchHook: hook })
    await until(() => page.text().includes('data-peer="pc/a"'), 'list')
    const order = () => [...page.text().matchAll(/data-peer="pc\/(\w)"/g)].map(m => m[1]).join('')
    assert.equal(order(), 'bca', 'b answered last, then c, then a, although a was seen most recently')

    page.run("togglePin('pc/a')")
    assert.match(page.text(), /<h2>Pinned<\/h2><div class="grp"><button class="row" data-peer="pc\/a"/)
    assert.equal(order(), 'abc')
    assert.match(page.els.toast.textContent, /Pinned/)
    assert.deepEqual(JSON.parse(page.run('JSON.stringify(creds.pins)')), ['pc/a'])

    page.run('lpFired = true')
    page.els.view.fire('click', tap('data-peer', 'pc/a'))
    assert.equal(page.run('location.hash'), '', 'the click that ends a long press does not open the chat')
    page.els.view.fire('click', tap('data-peer', 'pc/a'))
    assert.equal(page.run('location.hash'), '#/peer/pc%2Fa')

    page.run("togglePin('pc/a')")
    assert.deepEqual(JSON.parse(page.run('JSON.stringify(creds.pins)')), [])
  } finally { await h.stop() }
})

test('list: a pin survives the row key flipping between node/name and node/@cid when a second live session shares the name', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const now = Date.now()
    const json = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))
    const single = { address: 'pc/a', peer: 'pc/a', node: 'pc', session: 'a', conversation_id: 'c1', online: true, last_seen: now }
    const sibling = { address: 'pc/@c2', peer: 'pc/@c2', node: 'pc', session: 'a', conversation_id: 'c2', online: true, last_seen: now - 1000 }
    let rows = [single, { address: 'pc/b', peer: 'pc/b', node: 'pc', session: 'b', conversation_id: 'c3', online: true, last_seen: now - 5000 }]
    const page = openPage({ url: h.phoneUrl, fetchHook: p => p === '/v1/peers' ? json({ you: { node: 'phone' }, peers: rows }) : null })
    const rowOf = key => {
      const html = page.text(), i = html.indexOf('data-peer="' + key + '"')
      if (i < 0) return ''
      return html.slice(html.lastIndexOf('<button', i), html.indexOf('</button>', i))
    }
    await until(() => page.text().includes('data-peer="pc/a"'), 'list')

    page.run("togglePin('pc/a')")
    assert.deepEqual(JSON.parse(page.run('JSON.stringify(creds.pins)')), ['pc/@c1'], 'stored under the stable alias, not the volatile row key')
    assert.match(page.text(), /<h2>Pinned<\/h2><div class="grp"><button class="row" data-peer="pc\/a"/)
    assert.match(rowOf('pc/a'), /&#128204;/, 'the pin glyph')

    // a second live session of the name: every record of the name is keyed node/@cid
    rows = [{ ...single, address: 'pc/@c1', peer: 'pc/@c1' }, sibling]
    await page.run('lastSig = ""; tick()')
    await until(() => page.text().includes('data-peer="pc/@c1"'), 'shared keys')
    assert.match(page.text(), /<h2>Pinned<\/h2><div class="grp"><button class="row" data-peer="pc\/@c1"/)
    assert.match(rowOf('pc/@c1'), /&#128204;/, 'still pinned under the alias key')

    // the sibling goes: the key is node/name again
    rows = [single]
    await page.run('lastSig = ""; tick()')
    await until(() => page.text().includes('data-peer="pc/a"'), 'name key back')
    assert.match(page.text(), /<h2>Pinned<\/h2><div class="grp"><button class="row" data-peer="pc\/a"/)
    assert.match(rowOf('pc/a'), /&#128204;/, 'still pinned under the name key')
  } finally { await h.stop() }
})

test('list: a long press unpins a pinned row whether it is keyed node/name or node/@cid', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const now = Date.now()
    const json = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))
    const single = { address: 'pc/a', peer: 'pc/a', node: 'pc', session: 'a', conversation_id: 'c1', online: true, last_seen: now }
    const sibling = { address: 'pc/@c2', peer: 'pc/@c2', node: 'pc', session: 'a', conversation_id: 'c2', online: true, last_seen: now - 1000 }
    let rows = [single, { address: 'pc/b', peer: 'pc/b', node: 'pc', session: 'b', conversation_id: 'c3', online: true, last_seen: now - 5000 }]
    const page = openPage({ url: h.phoneUrl, fetchHook: p => p === '/v1/peers' ? json({ you: { node: 'phone' }, peers: rows }) : null })
    // the 550 ms timer is stubbed out in this harness: run its callback inside the started press
    const longPress = key => {
      const real = page.ctx.setTimeout
      page.ctx.setTimeout = fn => { fn(); return 0 }
      try {
        page.els.view.fire('touchstart', { target: { closest: sel => sel === '[data-peer]' ? { getAttribute: () => key } : null }, touches: [{ clientX: 4, clientY: 4 }] })
      } finally { page.ctx.setTimeout = real }
    }
    await until(() => page.text().includes('data-peer="pc/a"'), 'list')

    // keyed node/name
    page.run("togglePin('pc/a')")
    assert.match(page.text(), /<h2>Pinned<\/h2><div class="grp"><button class="row" data-peer="pc\/a"/)
    longPress('pc/a')
    assert.deepEqual(JSON.parse(page.run('JSON.stringify(creds.pins)')), [])
    assert.doesNotMatch(page.text(), /<h2>Pinned<\/h2>/)

    // keyed node/@cid after a second live session of the name
    rows = [{ ...single, address: 'pc/@c1', peer: 'pc/@c1' }, sibling]
    await page.run('lastSig = ""; tick()')
    await until(() => page.text().includes('data-peer="pc/@c1"'), 'shared keys')
    page.run("togglePin('pc/@c1')")
    assert.deepEqual(JSON.parse(page.run('JSON.stringify(creds.pins)')), ['pc/@c1'])
    assert.match(page.text(), /<h2>Pinned<\/h2><div class="grp"><button class="row" data-peer="pc\/@c1"/)
    longPress('pc/@c1')
    assert.deepEqual(JSON.parse(page.run('JSON.stringify(creds.pins)')), [])
    assert.doesNotMatch(page.text(), /<h2>Pinned<\/h2>/)

    // pinned while keyed node/name, then unpinned after the key flips to node/@cid
    rows = [single]
    await page.run('lastSig = ""; tick()')
    await until(() => page.text().includes('data-peer="pc/a"'), 'name key back')
    page.run("togglePin('pc/a')")
    rows = [{ ...single, address: 'pc/@c1', peer: 'pc/@c1' }, sibling]
    await page.run('lastSig = ""; tick()')
    await until(() => page.text().includes('data-peer="pc/@c1"'), 'shared keys again')
    assert.match(page.text(), /<h2>Pinned<\/h2><div class="grp"><button class="row" data-peer="pc\/@c1"/)
    longPress('pc/@c1')
    assert.deepEqual(JSON.parse(page.run('JSON.stringify(creds.pins)')), [])
    assert.doesNotMatch(page.text(), /<h2>Pinned<\/h2>/)
  } finally { await h.stop() }
})

test('list: a pin stored in the legacy key form still pins the row', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const now = Date.now()
    const json = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))
    const peers = [
      { address: 'pc/a', peer: 'pc/a', node: 'pc', session: 'a', conversation_id: 'c1', online: true, last_seen: now },
      { address: 'pc/plain', peer: 'pc/plain', node: 'pc', session: 'plain', online: true, last_seen: now - 1000 },
    ]
    const page = openPage({ url: h.phoneUrl, fetchHook: p => p === '/v1/peers' ? json({ you: { node: 'phone' }, peers }) : null })
    const rowOf = key => {
      const html = page.text(), i = html.indexOf('data-peer="' + key + '"')
      if (i < 0) return ''
      return html.slice(html.lastIndexOf('<button', i), html.indexOf('</button>', i))
    }
    await until(() => page.text().includes('data-peer="pc/a"'), 'list')

    page.run("creds.pins = ['pc/a', 'pc/plain']; lastSig = ''; renderList()")
    assert.match(page.text(), /<h2>Pinned<\/h2><div class="grp"><button class="row" data-peer="pc\/a".*data-peer="pc\/plain"|data-peer="pc\/plain".*data-peer="pc\/a"/s)
    assert.match(rowOf('pc/a'), /&#128204;/, 'a legacy pin equal to the key still pins')
    assert.match(rowOf('pc/plain'), /&#128204;/, 'a row without a conversation is pinned by its key')
  } finally { await h.stop() }
})

test('list: every offline session is on the Older sessions page (one row on home with count and latest time), which has a filter', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const now = Date.now(), H = 3600 * 1000
    const json = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))
    const peers = [['live', now, true], ['recent', now - 1 * H, false], ['stale', now - 10 * H, false], ['ancient', now - 50 * H, false]]
      .map(([s, seen, online]) => ({ address: 'pc/' + s, node: 'pc', session: s, online, last_seen: seen }))
    const page = openPage({ url: h.phoneUrl, fetchHook: p => p === '/v1/peers' ? json({ you: { node: 'phone' }, peers }) : null })
    await until(() => page.text().includes('data-peer="pc/live"'), 'list')
    assert.doesNotMatch(page.text(), /data-peer="pc\/(recent|stale|ancient)"|<h2>Offline/, 'no Offline section on home any more')
    assert.match(page.text(), /data-older="1".*Older sessions \(3\).*latest 1 h ago/, 'one row: count and the latest time')
    assert.match(page.text(), /Online \(1\).*data-older="1"/s, 'the row comes after the live sessions')

    page.els.view.fire('click', tap('data-older', '1'))
    assert.equal(page.run('location.hash'), '#/older')
    await until(() => page.text().includes('data-peer="pc/stale"'), 'older page')
    assert.equal(page.els.filter.hidden, false)
    assert.equal(page.els.back.hidden, false)
    assert.match(page.text(), /pc\/recent".*pc\/stale".*pc\/ancient"/s, 'all offline sessions, newest first')
    assert.doesNotMatch(page.text(), /data-peer="pc\/live"/)

    page.els.filter.value = 'ANC'
    page.els.filter.fire('input')
    assert.match(page.text(), /data-peer="pc\/ancient"/)
    assert.doesNotMatch(page.text(), /data-peer="pc\/stale"/)
    page.els.filter.value = 'zzz'
    page.els.filter.fire('input')
    assert.match(page.text(), /No older session matches/)

    page.els.back.click()
    assert.equal(page.run('location.hash'), '')
    assert.equal(page.els.filter.hidden, true)
    assert.equal(page.els.filter.value, '', 'the filter is cleared on leaving')
  } finally { await h.stop() }
})

test('session feed: a run of tool calls folds into one line that opens on tap and stays open across re-renders; a failure is not folded', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl })
    const evs = JSON.stringify([
      { seq: 1, t: 1, k: 'assistant', text: 'start' },
      { seq: 2, t: 2, k: 'tool', name: 'Bash', arg: 'npm test' },
      { seq: 3, t: 3, k: 'tool', name: 'Read', arg: 'a.js' },
      { seq: 4, t: 4, k: 'tool', name: 'Bash', arg: 'git status' },
      { seq: 5, t: 5, k: 'error', name: 'Edit', text: 'String not found' },
      { seq: 6, t: 6, k: 'tool', name: 'Edit', arg: 'b.js' },
    ].map(ev => ({ ev })))
    let out = page.run('actsHtml(' + evs + ')')
    assert.match(out, /<button class="act fold" data-grp="2" type="button">&#9656; 3 tool calls<\/button>/)
    assert.doesNotMatch(out, /npm test|git status/, 'folded: the commands are hidden')
    assert.match(out, /Edit failed: String not found/, 'the failure stays visible')
    assert.match(out, /<div class="act tool"><b>Edit<\/b> b\.js<\/div>/, 'a single call is not folded')
    page.run("openGroups['2'] = true")
    out = page.run('actsHtml(' + evs + ')')
    assert.match(out, /class="act fold open" data-grp="2"[^>]*>&#9662; 3 tool calls/)
    assert.match(out, /<div class="foldbody">.*npm test.*a\.js.*git status.*<\/div>/)
  } finally { await h.stop() }
})

test('bell: a denied permission or an unsupported browser explains instead of failing silently; iPhone outside the Home Screen app is told to add it', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const denied = fakeBrowser({ permission: 'default' })
    denied.state.grant = false; denied.state.keys = keys(); denied.state.endpoint = 'https://web.push.apple.com/x'
    const p1 = openPage({ url: h.phoneUrl, navigator: denied.navigator, Notification: denied.Notification, PushManager: denied.PushManager })
    await until(() => p1.els.bell.hidden === false, 'bell')
    p1.els.bell.click()
    await until(() => /permission was not granted/.test(p1.els.toast.textContent), 'denied note')
    assert.equal(denied.state.subscribeCalls.length, 0)

    const ios = fakeBrowser({ ios: true, standalone: false })
    const p2 = openPage({ url: h.phoneUrl, navigator: { ...ios.navigator, serviceWorker: undefined }, Notification: undefined, PushManager: undefined })
    await until(() => p2.els.bell.hidden === false, 'bell')
    p2.els.bell.click()
    await until(() => /add this page to the Home Screen/i.test(p2.els.toast.textContent), 'iOS hint')

    const plain = openPage({ url: h.phoneUrl, navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' } })
    await until(() => plain.els.bell.hidden === false, 'bell')
    plain.els.bell.click()
    await until(() => /HTTPS address/.test(plain.els.toast.textContent), 'https hint')

    const none = openPage({ url: h.phoneUrl })
    assert.equal(none.els.bell.hidden, true, 'no navigator at all: no bell')
  } finally { await h.stop() }
})

test('bell: with permission already granted the page re-announces its existing subscription; a notification click message opens the session', async () => {
  const h = await startHub({ nodes: NODES, hubOptions: { pushOptions: { allowInsecure: true } } })
  try {
    const b = fakeBrowser({ permission: 'granted' })
    b.state.keys = keys(); b.state.endpoint = 'http://127.0.0.1:9/p'
    b.state.current = { endpoint: b.state.endpoint, toJSON: () => ({ endpoint: b.state.endpoint, keys: { p256dh: b.state.keys.p256dh, auth: b.state.keys.auth } }), unsubscribe: async () => true }
    const page = openPage({ url: h.phoneUrl, navigator: b.navigator, Notification: b.Notification, PushManager: b.PushManager })
    await until(() => page.calls.some(c => c.path === '/v1/chat/push/subscribe'), 're-announced')
    await until(() => page.els.bell.title.startsWith('Notifications on'), 'bell on')

    const open = b.messageHandlers[0]
    assert.ok(open, 'page listens for worker messages')
    open({ data: { type: 'open', url: '/chat#/peer/pc%2Fdev' } })
    assert.equal(page.run('location.hash'), '#/peer/pc%2Fdev')
    open({ data: { type: 'open', url: 'https://evil.example.com/chat#/peer/x' } })
    assert.equal(page.run('location.hash'), '#/peer/pc%2Fdev', 'only /chat urls are followed')
  } finally { await h.stop() }
})

test('scope button: hidden while there is no subscription; with an existing one it loads the scope from the hub (All), a tap saves "mine" (Mine), another tap goes back', async () => {
  const h = await startHub({ nodes: NODES, hubOptions: { pushOptions: { allowInsecure: true } } })
  try {
    // (its own hub: a second page of the same hub would need the first one's saved credentials)
    const h0 = await startHub({ nodes: NODES, hubOptions: { pushOptions: { allowInsecure: true } } })
    const off = fakeBrowser({ permission: 'granted' })
    off.state.keys = keys(); off.state.endpoint = 'http://127.0.0.1:9/none'
    const p0 = openPage({ url: h0.phoneUrl, navigator: off.navigator, Notification: off.Notification, PushManager: off.PushManager })
    await until(() => p0.els.bell.hidden === false, 'bell shown')
    await until(() => p0.run('typeof me') === 'string' && p0.run('me'), 'registered')
    await sleep(150)
    assert.equal(p0.els.bell.title, 'Turn on notifications')
    assert.equal(p0.els.scope.hidden, true, 'no subscription: no scope setting')
    await h0.stop()

    const b = fakeBrowser({ permission: 'granted' })
    b.state.keys = keys(); b.state.endpoint = 'http://127.0.0.1:9/p'
    b.state.current = { endpoint: b.state.endpoint, toJSON: () => ({ endpoint: b.state.endpoint, keys: { p256dh: b.state.keys.p256dh, auth: b.state.keys.auth } }), unsubscribe: async () => true }
    const page = openPage({ url: h.phoneUrl, navigator: b.navigator, Notification: b.Notification, PushManager: b.PushManager })
    await until(() => page.els.scope.hidden === false, 'scope shown')
    assert.equal(page.els.scope.textContent, 'All')
    assert.ok(page.calls.some(c => c.method === 'GET' && c.path === '/v1/chat/push/prefs?session=mobile'), 'loaded from the hub')

    page.els.scope.click()
    assert.equal(page.els.scope.textContent, 'Mine', 'optimistic')
    await until(() => page.calls.some(c => c.method === 'POST' && c.path === '/v1/chat/push/prefs'), 'saved')
    assert.deepEqual(JSON.parse(page.calls.find(c => c.method === 'POST' && c.path === '/v1/chat/push/prefs').body), { session: 'mobile', scope: 'mine' })
    const creds = { 'x-mesh-token': page.run('creds.token'), 'x-mesh-session-id': page.run('creds.session_id') }
    await until(() => /Notify for/.test(page.els.toast.textContent), 'confirmed')
    assert.equal((await (await fetch(h.phoneUrl + '/v1/chat/push/prefs?session=mobile', { headers: creds })).json()).scope, 'mine', 'stored on the hub')
    assert.equal(page.els.scope.textContent, 'Mine')

    page.els.scope.click()
    assert.equal(page.els.scope.textContent, 'All')
    await until(() => page.calls.filter(c => c.method === 'POST' && c.path === '/v1/chat/push/prefs').length === 2, 'saved again')
    assert.equal(JSON.parse(page.calls.filter(c => c.method === 'POST' && c.path === '/v1/chat/push/prefs')[1].body).scope, 'all')
  } finally { await h.stop() }
})

test('remote origin: the same page script shows Sign out, goes to the login page when the session is gone, signs out with a POST', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const expired = () => new Response(JSON.stringify({ error: 'login_required', message: 'sign in required' }), { status: 401, headers: { 'content-type': 'application/json' } })
    const page = openPage({ url: h.phoneUrl, remote: true, fetchHook: () => expired() })
    await until(() => page.run('location.href') === '/chat/login', 'redirect to the login')

    const live = openPage({ url: h.phoneUrl, remote: true, fetchHook: (p, init) => (p === '/chat/logout' ? new Response('{"ok":true}', { status: 200 }) : null) })
    await until(() => live.calls.some(c => c.path === '/v1/register'), 'registered')
    await until(() => /data-signout/.test(live.els.view.innerHTML), 'Sign out in the home footer')
    live.els.view.fire('click', { target: { closest: sel => (sel === '[data-signout]' ? {} : null) } })
    await until(() => live.calls.some(c => c.path === '/chat/logout' && c.method === 'POST'), 'sign-out call')
    await until(() => live.run('location.href') === '/chat/login', 'back to the login')

    // a page served without the remote flag defines no REMOTE, so it never redirects or shows the button
    const plain = openPage({ url: h.phoneUrl })
    await until(() => plain.calls.some(c => c.path === '/v1/register'), 'registered')
    assert.equal(plain.run("typeof REMOTE"), 'undefined')
    assert.equal(plain.run('location.href'), undefined)
  } finally { await h.stop() }
})

// ---- the agent tree above the composer and the context meter ----

const T_ROW = /<button class="atr k(\d) d(\d)" type="button" data-agent="([^"]*)" title="([^"]*)">(<span class="abr">└<\/span>)?<i><\/i><b>([^<]*)<\/b>(?:<span class="adesc">([^<]*)<\/span>)?<\/button>/g
const FIX = [
  { aid: 'm', atype: 'main', t0: 100, status: 'running', text: 'orchestrates the run' },
  { aid: 'sm', atype: 'sub-main', name: 'sm-identity-b1-2', parent: 'm', t0: 200, status: 'running', text: 'x'.repeat(150) },
  { aid: 'v', atype: 'verifier', parent: 'sm', t0: 400, status: 'running' },
  { aid: 'b', atype: 'builder', parent: 'sm', t0: 300, status: 'running' },
]
async function treePage(fn) {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl })
    const show = (list, scr = 'feed') => { page.run("peer = 'pc/dev'; screen = " + JSON.stringify(scr) + "; agents = " + JSON.stringify(list) + "; renderTree()"); return [...page.els.agentchips.innerHTML.matchAll(T_ROW)].map(m => ({ hue: +m[1], d: +m[2], aid: m[3], title: m[4], glyph: !!m[5], label: m[6], desc: m[7] })) }
    await fn(page, show)
  } finally { await h.stop() }
}

test('tree: main > sub-main > builder, verifier: one row per running agent, start order, depth first, indent class and branch glyph per depth', async () => {
  await treePage(async (page, show) => {
    const rows = show(FIX)
    assert.deepEqual(rows.map(r => r.aid), ['m', 'sm', 'b', 'v'])
    assert.deepEqual(rows.map(r => r.d), [0, 1, 2, 2])
    assert.deepEqual(rows.map(r => r.glyph), [false, true, true, true], 'no glyph at the top level')
    assert.equal(page.els.agentchips.hidden, false)
    for (const r of rows) assert.equal(r.hue, page.run("agentHue(" + JSON.stringify(r.aid) + ")"), 'dot hue from the own id')
  })
})

test('tree: the label is the name, else the type; agentTitle (the agents list) stays type first; the description is one muted truncated line', async () => {
  await treePage(async (page, show) => {
    const rows = show(FIX)
    assert.deepEqual(rows.map(r => r.label), ['main', 'sm-identity-b1-2', 'builder', 'verifier'])
    assert.equal(page.run("agentTitle(" + JSON.stringify(FIX[1]) + ")"), 'sub-main')
    assert.equal(rows[0].desc, 'orchestrates the run')
    assert.equal(rows[1].desc.length, 150)
    assert.equal(rows[2].desc, undefined, 'no description, no span')
    assert.ok(rows[1].title.includes('sm-identity-b1-2'))
    const css = chatPage()
    assert.match(css, /\.atr \.adesc\{[^}]*overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var\(--muted\)/)
    assert.match(css, /\.atr\{[^}]*height:24px/)
    show([{ aid: 'x', atype: '<img onerror=1>', name: '', text: '<b>d</b>', status: 'running', t0: 1 }])
    assert.doesNotMatch(page.els.agentchips.innerHTML, /<img|<b>d/)
  })
})

test('tree: more than 5 rows shows the top-level rows and "+N" (hidden rows); more than 5 top-level rows shows the first 5; 5 rows show all', async () => {
  await treePage(async (page, show) => {
    const mk = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ aid: 'p' + i, atype: 'builder', t0: 10 + i, status: 'running', ...extra(i) }))
    const five = show([...mk(3, () => ({})), { aid: 'c0', parent: 'p0', atype: 'x', t0: 50, status: 'running' }, { aid: 'c1', parent: 'p0', atype: 'x', t0: 51, status: 'running' }])
    assert.equal(five.length, 5, '5 rows: no collapse')
    assert.doesNotMatch(page.els.agentchips.innerHTML, /data-agents/)
    const kids = [...mk(3, () => ({})), ...Array.from({ length: 3 }, (_, i) => ({ aid: 'c' + i, parent: 'p' + i, atype: 'x', t0: 50 + i, status: 'running' }))]
    const six = show(kids)
    assert.deepEqual(six.map(r => r.aid), ['p0', 'p1', 'p2'], '6 rows: the top level only')
    assert.match(page.els.agentchips.innerHTML, /<button class="atr more" type="button" data-agents="1">\+3<\/button>$/)
    const many = show(mk(8, () => ({})))
    assert.deepEqual(many.map(r => r.aid), ['p0', 'p1', 'p2', 'p3', 'p4'])
    assert.match(page.els.agentchips.innerHTML, /data-agents="1">\+3<\/button>$/)
  })
})

test('tree: a tap opens the agent, "+N" opens the agents list; hidden when nothing runs, off the feed screen, or without a peer', async () => {
  await treePage(async (page, show) => {
    show(FIX)
    page.els.agentchips.fire('click', tap('data-agent', 'sm'))
    assert.equal(page.run('location.hash'), '#/peer/pc%2Fdev/agent/sm')
    const many = Array.from({ length: 7 }, (_, i) => ({ aid: 'p' + i, atype: 'b', t0: i, status: 'running' }))
    show(many)
    page.els.agentchips.fire('click', tap('data-agents', '1'))
    assert.equal(page.run('location.hash'), '#/peer/pc%2Fdev/agents')
    show(FIX.map(a => ({ ...a, status: 'done' })))
    assert.equal(page.els.agentchips.hidden, true); assert.equal(page.els.agentchips.innerHTML, '')
    show(FIX, 'agents'); assert.equal(page.els.agentchips.hidden, true)
    show(FIX, 'agent'); assert.equal(page.els.agentchips.hidden, true)
    show(FIX); assert.equal(page.els.agentchips.hidden, false)
    page.run('peer = null; renderTree()'); assert.equal(page.els.agentchips.hidden, true)
  })
})

test('tree: a finished parent puts the child at top level, or under its nearest running ancestor; a parent cycle does not loop', async () => {
  await treePage(async (page, show) => {
    const run = (aid, o = {}) => ({ aid, atype: aid, t0: 1, status: 'running', ...o })
    const a = show([run('P', { t0: 1, status: 'done' }), run('C', { parent: 'P', t0: 2 }), run('Q', { t0: 3 })])
    assert.deepEqual(a.map(r => [r.aid, r.d]), [['C', 0], ['Q', 0]])
    const b = show([run('G', { t0: 1 }), run('P', { parent: 'G', t0: 2, status: 'done' }), run('C', { parent: 'P', t0: 3 })])
    assert.deepEqual(b.map(r => [r.aid, r.d]), [['G', 0], ['C', 1]], 'through the finished parent')
    const c = show([run('U', { parent: 'GONE', t0: 1 })])
    assert.deepEqual(c.map(r => [r.aid, r.d]), [['U', 0]], 'unknown parent')
    const cyc = show([run('X', { parent: 'Y', t0: 1 }), run('Y', { parent: 'X', t0: 2 }), run('Z', { parent: 'Z', t0: 3 })])
    assert.deepEqual(cyc.map(r => r.aid).sort(), ['X', 'Y', 'Z'])
    const dead = show([run('A', { parent: 'B', status: 'done' }), run('B', { parent: 'A', status: 'done' }), run('K', { parent: 'A', t0: 5 })])
    assert.deepEqual(dead.map(r => r.aid), ['K'])
  })
})

test('meter: placed between the tree and the input; fill = tokens / 300K, tick at 200K (66.7%), text in K, over 300K full with the real number, hidden when unknown, never a feed row', async () => {
  const html = chatPage()
  assert.ok(html.indexOf('id="agentchips"') < html.indexOf('id="ctxmeter"') && html.indexOf('id="ctxmeter"') < html.indexOf('<textarea id="input"'))
  assert.match(html, /#ctxtxt\{[^}]*text-align:right/)
  // layout: one row, the line grows and the number sits fixed-width on its right; a little room above the input
  assert.ok(html.indexOf('id="ctxline"') < html.indexOf('id="ctxtxt"'), 'the number comes after the line in the DOM')
  assert.match(html, /#ctxmeter\{[^}]*display:flex/)
  assert.match(html, /#ctxmeter\{[^}]*margin-bottom:4px/)
  assert.match(html, /#ctxline\{[^}]*flex:1 1 0/)
  assert.match(html, /#ctxtxt\{[^}]*flex:none;width:40px/)
  await treePage(async (page, show) => {
    const m = page.els
    page.run("peer = 'pc/dev'; screen = 'feed'; renderCtx()")
    assert.equal(m.ctxmeter.hidden, true, 'unknown')
    assert.equal(m.ctxtick.style.left, '66.7%')
    page.run("addActivity([{ seq: 1, k: 'ctx', tokens: 92000 }]); renderCtx()")
    assert.equal(m.ctxmeter.hidden, false)
    assert.equal(m.ctxfill.style.width, '30.7%')
    assert.equal(m.ctxtxt.textContent, '92K')
    assert.equal(m.ctxmeter.className, '')
    page.run("addActivity([{ seq: 2, k: 'ctx', tokens: 250000 }, { seq: 2, k: 'ctx', tokens: 1 }]); renderCtx()")
    assert.equal(m.ctxfill.style.width, '83.3%'); assert.equal(m.ctxtxt.textContent, '250K'); assert.equal(m.ctxmeter.className, 'warn')
    page.run("addActivity([{ seq: 3, k: 'ctx', tokens: 312000 }]); renderCtx()")
    assert.equal(m.ctxfill.style.width, '100.0%'); assert.equal(m.ctxtxt.textContent, '312K'); assert.equal(m.ctxmeter.className, 'bad')
    assert.equal(page.run('activity.length'), 0, 'not a feed row'); assert.equal(page.run('actSeq'), 3, 'the seq still advances')
    page.run("screen = 'agents'; renderCtx()"); assert.equal(m.ctxmeter.hidden, true)
    page.run("screen = 'feed'; ctxTokens = 0; renderCtx()"); assert.equal(m.ctxmeter.hidden, true, 'cleared')
  })
})

test('running indicator: dots for 0, 1, 2 and 7 agents, a dot per panel engine, an old hub without panel', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    await push(h, dev, 'dev', [{ id: 'm1', t: Date.now(), k: 'assistant', text: 'hello' }], { status: 'busy' })
    const page = openPage({ url: h.phoneUrl })
    const row = () => { const x = page.text().slice(page.text().indexOf('data-peer="pc/dev"')); return x.slice(0, x.indexOf('</button>')) }
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    assert.doesNotMatch(row(), /class="dots"/, 'nothing runs: no dots')

    const start = async n => push(h, dev, 'dev', [{ id: 'g' + n, t: Date.now(), k: 'agent', aid: 'toolu_' + n, ph: 'start', status: 'running', atype: 'Explore', text: 'x' }], { status: 'busy' })
    const redraw = () => page.run('lastSig = ""; tick()')
    await start(1); await redraw()
    await until(() => row().includes('aria-label="1 agent running"'), 'one')
    await start(2); await redraw()
    await until(() => row().includes('aria-label="2 agents running"><span class="dots" aria-hidden="true"><i></i><i></i></span><span>2</span>'), 'two')
    assert.doesNotMatch(row(), /Panel/, 'no panel sent: none shown')

    for (let n = 3; n <= 7; n++) await start(n)
    await push(h, dev, 'dev', [], { status: 'busy', panel: { done: 3, total: 7 } })
    await redraw()
    await until(() => row().includes('aria-label="panel 3 of 7"'), 'panel chip')
    assert.ok(row().includes('aria-label="7 agents running"><span class="dots" aria-hidden="true">' + '<i></i>'.repeat(5) + '</span><span>7</span></span>'), 'at most 5 dots, the total always beside them')
    assert.ok(row().includes('<span>Panel</span><span class="dots" aria-hidden="true">' + '<i class="fin"></i>'.repeat(3) + '<i></i>'.repeat(4) + '</span><span>3/7</span>'))

    page.go('#/peer/pc%2Fdev')
    await until(() => /class="agentsbar" type="button" data-agents="1"><b>7 agents running<\/b> &middot; 7 recent/.test(page.text()), 'thread bar as before')
    await until(() => /aria-label="7 agents running"[^]*aria-label="panel 3 of 7"/.test(page.els.dockind.innerHTML), 'dock line')
  } finally { await h.stop() }
})

test('running indicator: the dots stand still while the hub is unreachable, and jump again after', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    await push(h, dev, 'dev', [{ id: 'm1', t: Date.now(), k: 'assistant', text: 'hello' }], { status: 'busy', panel: { done: 1, total: 3 } })
    let down = false
    const page = openPage({ url: h.phoneUrl, fetchHook: () => (down ? Promise.reject(new TypeError('fetch failed')) : null) })
    const tick = () => page.run('tick()')
    await until(() => page.text().includes('aria-label="panel 1 of 3"'), 'chip')
    assert.equal(page.els.view.className, '')
    down = true
    await until(() => (tick(), page.els.view.className === 'still'), 'home still')
    down = false
    await until(() => (tick(), page.els.view.className === ''), 'home jumps again')

    page.go('#/peer/pc%2Fdev')
    await until(() => (tick(), page.els.dockind.innerHTML.includes('panel 1 of 3')), 'dock line')
    down = true
    await until(() => (tick(), page.els.dockind.className === 'still'), 'dock still')
    down = false
    await until(() => (tick(), page.els.dockind.className === ''), 'dock jumps again')
    assert.ok(chatPage().includes('.still .dots i{animation:none}'))
  } finally { await h.stop() }
})

test('running indicator: a panel alone shows in the dock line, no agents bar; gone with the panel', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    await push(h, dev, 'dev', [{ id: 'm1', t: Date.now(), k: 'assistant', text: 'hello' }], { status: 'busy', panel: { done: 0, total: 2 } })
    const page = openPage({ url: h.phoneUrl, hash: '#/peer/pc%2Fdev' })
    page.go('#/peer/pc%2Fdev')
    await until(() => /^<span class="ind pn" role="img" aria-label="panel 0 of 2">/.test(page.els.dockind.innerHTML), 'panel line')
    assert.doesNotMatch(page.text(), /agentsbar/)
    await push(h, dev, 'dev', [], { status: 'busy' })
    await page.run('lastSig = ""; tick()')
    await until(() => page.els.dockind.innerHTML === '', 'line gone')
    assert.match(page.text(), /hello/)
  } finally { await h.stop() }
})
