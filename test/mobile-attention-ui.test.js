// The "Needs attention" group of the phone home list: sessions with an open ask, a question they wait on that is not a
// dialog this phone opened, or blocked tasks. Rows move out of Pinned / Online / Older (never repeated), keep their pin,
// and carry a warning chip. The page script runs against a DOM shim; the data is either set directly or read from a
// scripted fake hub (to prove the home refresh loads the asks).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs } from '../hub/chat.js'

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
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const NO_ASKS = { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 }

// `routes` serves a fake hub (the page boots from it); without it every fetch hangs, so the test drives renderList itself.
function openPage({ routes } = {}) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      if (!routes) return new Promise(() => {})       // the page stays in register(); the test sets the state and draws
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  return { els, win, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })
const ask = (o = {}) => ({ ask_id: 'ask_1', kind: 'ask', group: 'open', status: 'open', from: 'pc/dev', blocking: false, ...o })

function show(page, { peers, sessions = {}, asks = [], gone = {}, pins = [] }) {
  page.run('peers = ' + JSON.stringify(peers) + '; sess = ' + JSON.stringify(sessions) + '; threads = []; asks.list = ' + JSON.stringify(asks) +
    '; asks.gone = ' + JSON.stringify(gone) + '; asks.loaded = true; creds.pins = ' + JSON.stringify(pins) + '; renderList()')
}
const groupOf = html => {
  const a = html.indexOf('<h2>Needs attention')
  const b = html.indexOf('<h2>Online')
  return a < 0 ? '' : html.slice(a, b < 0 ? html.length : b)
}

const PEERS = [
  peer('pc/block', { last_seen: 600 }),
  peer('pc/ask1', { last_seen: 500, session: '<img src=x onerror=alert(1)>' }),
  peer('pc/wait', { last_seen: 400 }),
  peer('pc/blk', { last_seen: 300 }),
  peer('pc/dialog', { last_seen: 200 }),
  peer('pc/plain', { last_seen: 100 }),
]
const SESSIONS = {
  'pc/ask1': { status: 'busy' },
  'pc/wait': { status: 'waiting', waiting_for: 'permission needed' },
  'pc/dialog': { status: 'waiting', waiting_for: 'dialog open: choose an account' },
  'pc/blk': { tasks_blocked: 2 },
  'pc/plain': { status: 'busy' },
}
const ASKS = [
  ask({ ask_id: 'ask_b', group: 'blocking', blocking: true, from: 'pc/block' }),
  ask({ ask_id: 'ask_o', group: 'open', from: 'pc/ask1' }),
  ask({ ask_id: 'ask_ans', group: 'answered', status: 'answered', from: 'pc/plain' }),
  ask({ ask_id: 'ask_gone', group: 'open', from: 'pc/plain' }),
  ask({ ask_id: 'ask_info', kind: 'info', group: 'info', from: 'pc/plain' }),
]

test('group: heading, chips, order (blocking ask, other ask, waiting, blocked tasks) and the sessions moved out of Online', () => {
  const page = openPage()
  show(page, { peers: PEERS, sessions: SESSIONS, asks: ASKS, gone: { ask_gone: 'withdrawn' }, pins: ['pc/blk'] })
  const html = page.text()
  assert.match(html, /<h2>Needs attention <span class="n">4<\/span><\/h2>/)
  const g = groupOf(html)
  assert.ok(g.indexOf('data-peer="pc/block"') < g.indexOf('data-peer="pc/ask1"'), 'blocking ask first')
  assert.ok(g.indexOf('data-peer="pc/ask1"') < g.indexOf('data-peer="pc/wait"'), 'then other asks')
  assert.ok(g.indexOf('data-peer="pc/wait"') < g.indexOf('data-peer="pc/blk"'), 'then waiting, then blocked tasks')
  // chips
  const rowOf = (k, s = g) => { const at = s.indexOf('data-peer="' + k + '"'); return at < 0 ? '' : s.slice(at).split('</button>')[0] }
  assert.match(rowOf('pc/block'), /<span class="chip need">1 ask<\/span>/)
  assert.match(rowOf('pc/ask1'), /<span class="chip need">1 ask<\/span>/)
  assert.match(rowOf('pc/wait'), /<span class="chip need">needs you<\/span>/)
  assert.match(rowOf('pc/blk'), /<span class="chip need">2 blocked<\/span>/)
  // the dialog session and the plain one stay; asks answered / withdrawn / info do not count
  assert.match(html, /<h2>Online \(2\)<\/h2>/)
  assert.ok(html.indexOf('data-peer="pc/dialog"') > html.indexOf('<h2>Online'), 'the dialog session is not a need')
  assert.ok(html.indexOf('data-peer="pc/plain"') > html.indexOf('<h2>Online'))
  assert.ok(html.indexOf('data-peer="pc/blk"') < html.indexOf('<h2>Online'), 'the pinned session is in the group only')
  assert.doesNotMatch(html, /<h2>Pinned<\/h2>/, 'a pinned need is not repeated under Pinned')
  assert.match(rowOf('pc/blk'), /&#128204;/, 'it keeps its pin')
  assert.equal((html.match(/data-peer="pc\/ask1"/g) || []).length, 1, 'no row is repeated below')
})

test('group: no heading (and no chips) when nothing needs the owner; waiting on a dialog alone is not a need', () => {
  const page = openPage()
  show(page, { peers: [peer('pc/a', { last_seen: 2 }), peer('pc/b', { last_seen: 1 })], sessions: { 'pc/b': { status: 'waiting', waiting_for: 'Dialog open' } } })
  const html = page.text()
  assert.doesNotMatch(html, /<h2>Needs attention/)
  assert.doesNotMatch(html, /chip need/)
  assert.match(html, /<h2>Online \(2\)<\/h2>/)
})

test('group: an ended session is not in it, whether it left an open ask or blocked tasks; it is under Older sessions', () => {
  const page = openPage()
  show(page, { peers: [peer('pc/off', { online: false, last_seen: 5 }), peer('pc/off2', { online: false, last_seen: 4 })], sessions: { 'pc/off2': { tasks_blocked: 2 } }, asks: [ask({ ask_id: 'ask_x', blocking: true, group: 'blocking', from: 'pc/off' })] })
  const html = page.text()
  assert.doesNotMatch(html, /<h2>Needs attention/)
  assert.match(html, /Older sessions/)
})

test('group: hostile session names are escaped in the group row', () => {
  const page = openPage()
  show(page, { peers: PEERS, sessions: SESSIONS, asks: ASKS, gone: { ask_gone: 'withdrawn' } })
  const g = groupOf(page.text())
  assert.doesNotMatch(g, /<img|<script/)
  assert.match(g, /&lt;img src=x onerror=alert\(1\)&gt;/)
})

test('home refresh: the asks are read on the home list, so the group appears without a tap', async () => {
  const peers = [peer('pc/dev')]
  const routes = (path) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: { 'pc/dev': { status: 'waiting', waiting_for: 'question' } } })
      case '/v1/chat/asks': return json(200, { asks: [ask({ ask_id: 'ask_1', from: 'pc/dev' })], counts: { ...NO_ASKS, open: 1, badge: 1 } })
      case '/v1/chat/asks/count': return json(200, { ...NO_ASKS, open: 1, badge: 1 })
      default: return undefined
    }
  }
  const page = openPage({ routes })
  await until(() => /Needs attention <span class="n">1<\/span>/.test(page.text()), 'group from the home refresh')
  assert.match(page.text(), /<span class="chip need">1 ask<\/span>/)
})

test('row: the grey line of a live session is its ongoing task, else what it said last, never the owner\'s message; offline keeps the last message', () => {
  const page = openPage()
  const threads = ['pc/task', 'pc/said', 'pc/none', 'pc/gone'].map(p => ({ peer: p, last_text: 'please do it', last_dir: 'out', last_at: 5, unread: 0 }))
  page.run('peers = ' + JSON.stringify([peer('pc/task'), peer('pc/said'), peer('pc/none'), peer('pc/gone', { online: false })]) +
    '; sess = ' + JSON.stringify({ 'pc/task': { status: 'busy', task: 'Fix <b> parser', agent_text: 'reading' }, 'pc/said': { status: 'busy', last_text: 'please do it', agent_text: 'running tests' }, 'pc/none': { status: 'busy', last_text: 'please do it' } }) +
    '; threads = ' + JSON.stringify(threads) + '; asks.list = []; asks.gone = {}; asks.loaded = true; creds.pins = []; renderList()')
  const prev = k => /class="prev sub">([^<]*)</.exec(page.text().slice(page.text().indexOf('data-peer="' + k + '"')))[1]
  assert.equal(prev('pc/task'), 'Fix &lt;b&gt; parser')
  assert.equal(prev('pc/said'), 'running tests')
  assert.equal(prev('pc/none'), 'online')
  page.run("location.hash = '#/older'; route()")
  assert.match(page.text(), /You: please do it/)
})
