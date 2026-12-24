// Send modes (long press on Send: queue / interrupt-and-send) and the waiting strip above the composer
// (GET /v1/agentd/queue, POST queue/now, POST queue/drop). The page script runs against a DOM shim and a
// scripted fake hub; nothing here talks to a real hub.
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
function openPage({ hash = '', routes, remote = true, omit = [] }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'mcfgbtn', 'mcfgpanel', 'logout', 'ptr', 'filter', 'agentchips', 'pend', 'smodes'].filter(id => omit.indexOf(id) < 0)
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  els.mcfgbtn.hidden = true
  els.mcfgpanel.hidden = true
  if (els.pend) els.pend.hidden = true
  if (els.smodes) els.smodes.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = [], timers = [], cleared = new Set(), store = {}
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
    els, win, calls, timers, cleared,
    run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
    toast: () => els.toast.textContent,
    posts: p => calls.filter(c => c.method === 'POST' && c.path === p),
    gets: p => calls.filter(c => c.method === 'GET' && c.path === p),
  }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const ID = '0123456789abcdef'
const session = (o = {}) => ({ id: ID, mode: 'headless', status: 'running', claude_session: 'c1', dir: '/x', title: 'dev', ...o })

function hubOf(state = {}) {
  const s = {
    peers: [peer('pc/dev', { session_id: 'c1', online: false })],
    sessions: {},
    machines: [{ node: 'pc', online: true }],
    agentd: [session()],
    queue: [],
    queueReply: null,
    nowReply: null,
    dropReply: null,
    sendReply: null,
    ...state,
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: s.sessions })
      case '/v1/chat/thread': return json(200, { entries: [] })
      case '/v1/chat/activity': return json(200, { events: [], status: null })
      case '/v1/send': return json(200, { ok: true, msg_id: 'm1' })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/agentd/machines': return json(200, { machines: s.machines })
      case '/v1/agentd/sessions': return json(200, { sessions: s.agentd })
      case '/v1/agentd/queue':
        if (s.queueReply) return s.queueReply(c)
        return json(200, { ok: true, id: c.query.get('id'), items: typeof s.queue === 'function' ? s.queue() : s.queue, running: true, limited: false })
      case '/v1/agentd/queue/now':
        if (s.nowReply) return s.nowReply(c)
        return json(200, { ok: true, id: c.body.id, index: c.body.index, text: c.body.text, status: 'interrupting', queued: 1 })
      case '/v1/agentd/queue/drop':
        if (s.dropReply) return s.dropReply(c)
        return json(200, { ok: true, id: c.body.id, text: c.body.text, queued: 0 })
      case '/v1/agentd/send':
        if (s.sendReply) return s.sendReply(c.body)
        return json(200, { ok: true, id: c.body.id, status: c.body.mode === 'interrupt' ? 'interrupting' : 'queued' })
      case '/v1/agentd/resume': return json(200, { ok: true, id: c.body.id, status: 'idle', resumed: true })
      case '/v1/agentd/stop': return json(200, { ok: true })
      default: return undefined
    }
  }
  return { s, routes }
}

async function thread(page) {
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev' && page.run('screen') === 'feed', 'thread route')
  await until(() => page.text().includes('msgs'), 'thread render')
  await until(() => page.run('stopT.list !== null'), 'sessions list')
}

const lpTimer = page => page.timers.filter(t => t.ms === 450 && !page.cleared.has(t.id)).at(-1)
async function longPress(page) {
  page.els.send.fire('mousedown')
  const t = lpTimer(page)
  assert.ok(t, 'a long-press timer was set')
  t.fn()
  await until(() => page.els.smodes.hidden === false, 'send-mode sheet')
}

test('the sheet opens on a long press only for a headless session with a turn running', async () => {
  const running = openPage({ routes: hubOf().routes })
  await thread(running)
  await longPress(running)
  assert.match(running.els.smodes.innerHTML, /Queue - send after this turn/)
  assert.match(running.els.smodes.innerHTML, /Interrupt and send/)
  running.win.fire('click', {})
  assert.equal(running.els.smodes.hidden, true, 'a tap outside the sheet closes it')
  await longPress(running)
  running.win.fire('keydown', { key: 'Escape' })
  assert.equal(running.els.smodes.hidden, true, 'Escape closes the sheet')

  const idle = openPage({ routes: hubOf({ agentd: [session({ status: 'idle' })] }).routes })
  await thread(idle)
  idle.els.send.fire('mousedown')
  assert.equal(lpTimer(idle), undefined, 'no long-press timer for an idle session')
  assert.equal(idle.els.smodes.hidden, true)

  const windowed = openPage({ routes: hubOf({ agentd: [session({ mode: 'window' })] }).routes })
  await thread(windowed)
  windowed.els.send.fire('mousedown')
  assert.equal(lpTimer(windowed), undefined, 'no long-press timer for a window session')
  assert.equal(windowed.els.smodes.hidden, true)
})

test('a normal tap still sends the old way (no mode) and a long press does not also send', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  page.els.input.value = 'hello there'
  page.els.composer.fire('submit')
  await until(() => page.posts('/v1/agentd/send').length === 1, 'normal agentd send')
  assert.deepEqual(page.posts('/v1/agentd/send')[0].body, { node: 'pc', id: ID, text: 'hello there' })
  await until(() => page.els.input.value === '', 'composer cleared')
  assert.equal(page.toast(), 'Sent. Resuming...')

  const suppressed = openPage({ routes })
  await thread(suppressed)
  await longPress(suppressed)
  suppressed.els.send.fire('click')
  await sleep(30)
  assert.equal(suppressed.posts('/v1/agentd/send').length, 0, 'the click after a long press did not send')
  suppressed.els.input.value = 'after the sheet'
  suppressed.els.composer.fire('submit')
  await until(() => suppressed.posts('/v1/agentd/send').length === 1, 'the next normal send')
})

test('Interrupt and send posts mode=interrupt, clears the composer and does not remember an interrupt', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  page.els.input.value = 'newest'
  await longPress(page)
  page.els.smodes.fire('click', tap('data-smode', 'interrupt'))
  await until(() => page.posts('/v1/agentd/send').length === 1, 'interrupt send')
  assert.deepEqual(page.posts('/v1/agentd/send')[0].body, { node: 'pc', id: ID, text: 'newest', mode: 'interrupt' })
  await until(() => page.els.input.value === '', 'composer cleared')
  assert.equal(page.toast(), 'Interrupted. Sending...')
  assert.equal(page.run('intAt["pc/dev"]'), undefined)
})

test('Queue sends the composer text with no mode like the old tap', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  page.els.input.value = 'after this turn'
  await longPress(page)
  page.els.smodes.fire('click', tap('data-smode', 'queue'))
  await until(() => page.posts('/v1/agentd/send').length === 1, 'queue send')
  assert.deepEqual(page.posts('/v1/agentd/send')[0].body, { node: 'pc', id: ID, text: 'after this turn' })
  await until(() => page.els.input.value === '', 'composer cleared')
})

test('the waiting strip renders escaped text and a count', async () => {
  const { s, routes } = hubOf({ queue: [{ index: 0, text: '<b>hello</b> & goodbye' }] })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.pend.hidden === false, 'waiting strip')
  assert.match(page.els.pend.innerHTML, /Waiting \(1\)/)
  assert.match(page.els.pend.innerHTML, /&lt;b&gt;hello&lt;\/b&gt; &amp; goodbye/)
  assert.equal(page.els.pend.innerHTML.includes('<b>hello</b>'), false, 'the item text is escaped')
  assert.ok(s)
})

test('Send now posts queue/now with the index and full text', async () => {
  const { routes } = hubOf({ queue: [{ index: 1, text: 'later message' }] })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.pend.hidden === false, 'waiting strip')
  const before = page.gets('/v1/agentd/queue').length
  page.els.pend.fire('click', tap('data-pnow', '1'))
  await until(() => page.posts('/v1/agentd/queue/now').length === 1, 'queue now')
  assert.deepEqual(page.posts('/v1/agentd/queue/now')[0].body, { node: 'pc', id: ID, index: 1, text: 'later message' })
  await until(() => page.gets('/v1/agentd/queue').length > before, 'the strip reloaded')
})

test('Undo restores the text into an empty composer and posts queue/drop', async () => {
  const { routes } = hubOf({ queue: [{ index: 0, text: 'restore me' }] })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.pend.hidden === false, 'waiting strip')
  const before = page.gets('/v1/agentd/queue').length
  page.els.pend.fire('click', tap('data-pundo', '0'))
  await until(() => page.posts('/v1/agentd/queue/drop').length === 1, 'queue drop')
  assert.deepEqual(page.posts('/v1/agentd/queue/drop')[0].body, { node: 'pc', id: ID, index: 0, text: 'restore me' })
  await until(() => page.els.input.value === 'restore me', 'text restored')
  await until(() => page.gets('/v1/agentd/queue').length > before, 'the strip reloaded')
})

test('Undo puts the restored text before a non-empty composer with a blank line', async () => {
  const { routes } = hubOf({ queue: [{ index: 0, text: 'restore me' }] })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.pend.hidden === false, 'waiting strip')
  page.els.input.value = 'typed now'
  page.els.pend.fire('click', tap('data-pundo', '0'))
  await until(() => page.posts('/v1/agentd/queue/drop').length === 1, 'queue drop')
  await until(() => page.els.input.value === 'restore me\n\ntyped now', 'text restored before the draft')
})

test('a queue/now refusal shows the server message', async () => {
  const { routes } = hubOf({
    queue: [{ index: 0, text: 'x' }],
    nowReply: () => json(422, { error: 'limited', message: 'the session is limited' }),
  })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.pend.hidden === false, 'waiting strip')
  page.els.pend.fire('click', tap('data-pnow', '0'))
  await until(() => page.toast() === 'the session is limited', 'the hub message is shown')
})

test('a queue_changed drop only reloads the strip', async () => {
  const { routes } = hubOf({
    queue: [{ index: 0, text: 'gone' }],
    dropReply: () => json(422, { error: 'queue_changed', message: 'the waiting list changed' }),
  })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.pend.hidden === false, 'waiting strip')
  const before = page.gets('/v1/agentd/queue').length
  page.els.pend.fire('click', tap('data-pundo', '0'))
  await until(() => page.posts('/v1/agentd/queue/drop').length === 1, 'queue drop')
  await until(() => page.gets('/v1/agentd/queue').length > before, 'the strip reloaded')
  assert.equal(page.els.input.value, '', 'nothing is restored')
})

test('the strip is hidden when the queue is empty and when #pend is missing', async () => {
  const empty = openPage({ routes: hubOf({ queue: [] }).routes })
  await thread(empty)
  await until(() => empty.gets('/v1/agentd/queue').length > 0, 'queue read')
  await sleep(20)
  assert.equal(empty.els.pend.hidden, true)
  assert.equal(empty.els.pend.innerHTML, '')

  const missing = openPage({ routes: hubOf({ queue: [{ index: 0, text: 'x' }] }).routes, omit: ['pend'] })
  await thread(missing)
  missing.run('loadPend(true)')
  assert.equal(missing.els.pend, undefined, 'the shim really has no #pend')
})

test('Undo that ends after a thread switch gives the text to the thread it came from', async () => {
  let answer
  const { s, routes } = hubOf({ queue: [{ index: 0, text: 'queued for dev' }] })
  s.peers = [...s.peers, peer('pc/other')]
  s.dropReply = async c => { await new Promise(r => { answer = r }); return json(200, { ok: true, id: c.body.id, text: c.body.text, queued: 0 }) }
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.pend.hidden === false, 'waiting strip')
  page.els.pend.fire('click', tap('data-pundo', '0'))
  await until(() => answer, 'queue drop')
  page.go('#/peer/pc%2Fother')
  answer()
  await sleep(30)
  assert.equal(page.els.input.value, '', 'the other thread does not get it')
  page.go('#/peer/pc%2Fdev')
  assert.equal(page.els.input.value, 'queued for dev')
})
