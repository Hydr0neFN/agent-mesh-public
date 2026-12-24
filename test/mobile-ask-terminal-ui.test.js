// An ask the session retracted because the owner answered at the terminal (withdraw_reason 'answered_in_terminal') is a receipt
// on the phone ("Answered at the terminal: <answer>" in Inbox Answered), not a greyed withdrawn card. Same DOM shim and scripted
// fake hub as test/mobile-ask-ux-ui.test.js; nothing here talks to a real hub.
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
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
function openPage({ hash = '', routes, ctxExtra = {}, doc = null }) {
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
  const documentX = Object.assign(doc || {}, { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) })
  const ctx = vm.createContext({
    document: documentX, window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {}, ...ctxExtra,
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined, signal: init.signal }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  return { els, win, calls, run: c => vm.runInContext(c, ctx), text: () => els.view.innerHTML, toast: () => els.toast.textContent }
}

const phoneAsk = (o = {}) => ({
  ask_id: 'ask_1', kind: 'ask', group: 'open', status: 'open', from: 'pc/dev', from_node: 'pc', from_session: 'dev', from_agent: null, from_role: 'main',
  project: '/work/a', question: 'Which branch?', options: [], allow_free_text: false, blocking: false, priority: 'normal', context: [],
  answer: null, answered_by: null, answered_at: null, created_at: 1790000000000, expires_at: 1790086400000, ...o,
})
const countsOf = asks => {
  const c = { blocking: 0, open: 0, info: 0, answered: 0 }
  for (const a of asks) c[a.group] += 1
  return { ...c, badge: c.blocking + c.open }
}
// what the hub lists for a terminal-answered ask
const term = (o = {}) => phoneAsk({ ask_id: 'ask_t', group: 'answered', status: 'withdrawn', withdraw_reason: 'answered_in_terminal', withdraw_answer: 'use option b', question: 'Which branch?', options: ['a', 'b'], ...o })

// the fake hub of the Inbox; `s.push(event, data)` writes to the ask stream
function hubOf(asks) {
  const s = { asks, ctrl: null }
  const enc = new TextEncoder()
  s.push = (event, data) => s.ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
  s.counts = () => countsOf(s.asks)
  const routes = path => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      case '/v1/chat/asks': return json(200, { asks: s.asks, counts: s.counts() })
      case '/v1/chat/asks/count': return json(200, s.counts())
      case '/v1/chat/asks/stream': return new Response(new ReadableStream({ start(ctrl) { s.ctrl = ctrl; ctrl.enqueue(enc.encode('retry: 2000\n\n')); s.push('counts', s.counts()) } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      default: return undefined
    }
  }
  return { s, routes }
}
const openAnswered = async page => { await until(() => page.text().includes('data-askans="1"'), 'the Answered row'); page.els.view.fire('click', tap('data-askans', '1')) }

test('(1) list: a terminal-answered ask sits in Answered with its receipt (answer escaped), no Change, no inputs, not greyed', async () => {
  const { routes } = hubOf([term({ withdraw_answer: 'use option b <b>x</b>' })])
  const page = openPage({ routes, hash: '#/asks' })
  await openAnswered(page)
  await until(() => page.text().includes('Answered at the terminal'), 'receipt')
  assert.match(page.text(), /Answered \(1\)/)
  assert.match(page.text(), /<span class="recpt">Answered at the terminal: use option b &lt;b&gt;x&lt;\/b&gt;<\/span>/)
  assert.doesNotMatch(page.text(), /<b>x<\/b>/, 'the answer is escaped')
  assert.doesNotMatch(page.text(), /data-askchange|data-askopt|data-asktext|data-asksend/)
  assert.match(page.text(), /<div class="askc" data-askcard="ask_t">/, 'no off class')
  assert.doesNotMatch(page.text(), /<span class="dgb">withdrawn<\/span>/)
})

test('(2) list: a null answer shows "Answered at the terminal" alone', async () => {
  const { routes } = hubOf([term({ withdraw_answer: null })])
  const page = openPage({ routes, hash: '#/asks' })
  await openAnswered(page)
  await until(() => page.text().includes('Answered at the terminal'), 'receipt')
  assert.match(page.text(), /<span class="recpt">Answered at the terminal<\/span>/)
  assert.doesNotMatch(page.text(), /Answered at the terminal:/)
})

test('(3) stream: a withdrawn event with answered_in_terminal reloads the list and shows the card, not greyed', async () => {
  const { s, routes } = hubOf([phoneAsk({ ask_id: 'ask_t', question: 'Which branch?', options: ['a', 'b'] })])
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askopt="ask_t|0"'), 'list')
  const n = () => page.calls.filter(c => c.path === '/v1/chat/asks').length
  const n0 = n()
  s.asks = [term()]
  s.push('ask', { event: 'withdrawn', ask: term(), counts: s.counts() })
  await until(() => n() > n0, 'the list is read again')
  await openAnswered(page)
  await until(() => page.text().includes('Answered at the terminal: use option b'), 'receipt')
  assert.doesNotMatch(page.text(), /askc off/)
  assert.doesNotMatch(page.text(), /data-askopt/)
})

test('(4) stream: a plain withdrawn event still greys the card', async () => {
  const { s, routes } = hubOf([phoneAsk({ ask_id: 'ask_w', question: 'Plain?', options: ['a'] })])
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askopt="ask_w|0"'), 'list')
  s.asks = []
  s.push('ask', { event: 'withdrawn', ask: phoneAsk({ ask_id: 'ask_w', status: 'withdrawn', question: 'Plain?', options: ['a'] }), counts: s.counts() })
  await until(() => page.text().includes('askc off'), 'greyed')
  assert.match(page.text(), /<span class="dgb">withdrawn<\/span>/)
  assert.doesNotMatch(page.text(), /Answered at the terminal/)
})

test('(5) tapped push #/asks/<id> of a terminal-answered ask opens the card, no redirect toast', async () => {
  const { routes } = hubOf([term()])
  const sw = []
  const navigator = { userAgent: 'test', serviceWorker: { addEventListener: (t, f) => { if (t === 'message') sw.push(f) }, getRegistration: async () => ({ update: async () => {} }) } }
  const page = openPage({ routes, hash: '', ctxExtra: { navigator }, doc: { hidden: false, addEventListener() {} } })
  await until(() => page.text().includes('data-asks="1"'), 'home')
  sw.forEach(f => f({ data: { type: 'open', url: '/chat#/asks/ask_t' } }))
  await until(() => page.text().includes('Answered at the terminal: use option b'), 'the card is open')
  await sleep(50)
  assert.equal(page.toast(), '', 'no toast')
  assert.equal(page.run('location.hash'), '#/asks/ask_t', 'no redirect')
  assert.match(page.text(), /<div class="askc focus" data-askcard="ask_t">/)
})
