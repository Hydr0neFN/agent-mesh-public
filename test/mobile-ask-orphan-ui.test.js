// Orphan answer picker UI: a waiting orphan shows live targets of the same node + project, or an empty-targets message;
// tapping a target posts /v1/chat/asks/deliver, replaces the card and refreshes counts; after a pick the card shows
// "Sent to <orphan_to>" under the receipt. Same DOM shim and scripted fake hub as test/mobile-ask-terminal-ui.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { CHAT_SW, chatAppJs, chatPage } from '../hub/chat.js'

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
const posts = (page, path) => page.calls.filter(c => c.method === 'POST' && c.path === path)

const phoneAsk = (o = {}) => ({
  ask_id: 'ask_1', kind: 'ask', group: 'answered', status: 'answered', from: 'pc/dev', from_node: 'pc', from_session: 'dev', from_agent: null, from_role: 'main',
  project: '/work/a', question: 'Which branch?', options: ['a', 'b'], allow_free_text: false, blocking: false, priority: 'normal', context: [],
  answer: 'b', answer_index: 1, answer_picked: true, answer_letter: 'b', answer_option: 'b',
  answered_by: 'phone:iphone', answered_at: 1790000001000, created_at: 1790000000000, expires_at: 1790086400000, ...o,
})
const countsOf = asks => {
  const c = { blocking: 0, open: 0, info: 0, answered: 0, orphan: 0 }
  for (const a of asks) { c[a.group] += 1; if (a.orphan_wait) c.orphan += 1 }
  return { ...c, badge: c.blocking + c.open + c.orphan }
}

function hubOf(asks, { deliverReply = null } = {}) {
  const s = { asks, ctrl: null }
  const enc = new TextEncoder()
  s.push = (event, data) => s.ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
  s.counts = () => countsOf(s.asks)
  const routes = async (path, call) => {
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
      case '/v1/chat/asks/deliver': {
        if (deliverReply) return deliverReply(call.body)
        const a = s.asks.find(x => x.ask_id === call.body.ask_id)
        if (!a) return json(404, { error: 'not_found' })
        delete a.orphan_wait
        a.orphan_to = call.body.to
        return json(200, { ok: true, ask: a, counts: s.counts() })
      }
      default: return undefined
    }
  }
  return { s, routes }
}
const openAnswered = async page => { await until(() => page.text().includes('data-askans="1"'), 'the Answered row'); page.els.view.fire('click', tap('data-askans', '1')) }

test('(1) picker renders visibly without expanding Answered, with heading and targets (escaped)', async () => {
  const now = Date.now()
  const { routes } = hubOf([
    phoneAsk({
      ask_id: 'ask_o1',
      orphan_wait: {
        since: now - 5000,
        project: '/work/a',
        targets: [
          { key: 'pc/alpha', session: 'alpha', conv: 'c1', last_seen: now - 10 * 1000 },
          { key: 'pc/beta<b>', session: 'beta<b>', conv: null, last_seen: now - 3 * 60 * 1000 },
        ],
      },
    }),
    phoneAsk({ ask_id: 'ask_plain', question: 'Plain answered question?' }),
  ])
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askorph="ask_o1"'), 'picker box without openAnswered')
  const v = page.text()
  assert.match(v, /<h2>Pick a session \(1\)<\/h2>[\s\S]*data-askorph="ask_o1"/)
  assert.match(v, /Answered \(1\) &#9656;/, 'Answered row counts only non-orphan answered cards')
  assert.ok(v.indexOf('<h2>Pick a session (1)</h2>') < v.indexOf('data-askans="1"'), 'Pick a session precedes Answered row')
  assert.doesNotMatch(v, /Plain answered question\?/, 'Answered group remains collapsed')
  assert.match(v, /<div class="askorph" data-askorph="ask_o1">/)
  assert.match(v, /The asking session ended before it read this answer\. Send it to:/)
  assert.match(v, /<button class="startbtn" type="button" data-askdeliver="ask_o1\|pc\/alpha">alpha <span class="sub">active just now<\/span><\/button>/)
  assert.match(v, /<button class="startbtn" type="button" data-askdeliver="ask_o1\|pc\/beta&lt;b&gt;">beta&lt;b&gt; <span class="sub">active 3 min ago<\/span><\/button>/)
  assert.doesNotMatch(v, /<b>/)
})

test('(2) empty targets renders the project waiting hint (escaped) without expanding Answered', async () => {
  const { routes } = hubOf([phoneAsk({
    ask_id: 'ask_o2',
    project: '/work/my<proj>',
    orphan_wait: { since: Date.now(), project: '/work/my<proj>', targets: [] },
  })])
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askorph="ask_o2"'), 'empty picker')
  const v = page.text()
  assert.match(v, /<h2>Pick a session \(1\)<\/h2>/)
  assert.doesNotMatch(v, /Answered \(/)
  assert.match(v, /No live session in \/work\/my&lt;proj&gt; right now\. Open one there and it shows up here\./)
  assert.doesNotMatch(v, /data-askdeliver/)
  assert.doesNotMatch(v, /<proj>/)
})

test('(3) tap posts /v1/chat/asks/deliver with { session, ask_id, to }, disables while busy, replaces card and refreshes counts', async () => {
  const gate = Promise.withResolvers()
  const now = Date.now()
  const ask = phoneAsk({
    ask_id: 'ask_o3',
    orphan_wait: {
      since: now - 2000,
      project: '/work/a',
      targets: [
        { key: 'pc/live1', session: 'live1', conv: 'c1', last_seen: now - 5000 },
        { key: 'pc/live2', session: 'live2', conv: 'c2', last_seen: now - 120000 },
      ],
    },
  })
  const { s, routes } = hubOf([ask], {
    deliverReply: async body => {
      await gate.promise
      delete ask.orphan_wait
      ask.orphan_to = body.to
      return json(200, { ok: true, ask, counts: s.counts() })
    },
  })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askdeliver="ask_o3|pc/live1"'), 'target button')
  assert.equal(page.run('asks.counts.badge'), 1)

  page.els.view.fire('click', tap('data-askdeliver', 'ask_o3|pc/live1'))
  // second tap while busy must not post again, and buttons must be disabled
  page.els.view.fire('click', tap('data-askdeliver', 'ask_o3|pc/live2'))
  assert.equal(posts(page, '/v1/chat/asks/deliver').length, 1)
  assert.deepEqual(posts(page, '/v1/chat/asks/deliver')[0].body, { session: 'mobile', ask_id: 'ask_o3', to: 'pc/live1' })
  assert.match(page.text(), /data-askdeliver="ask_o3\|pc\/live1" disabled/)
  assert.match(page.text(), /data-askdeliver="ask_o3\|pc\/live2" disabled/)

  gate.resolve()
  await until(() => !page.text().includes('data-askorph="ask_o3"'), 'picker cleared')
  assert.equal(page.toast(), 'Sent to pc/live1')
  assert.equal(page.run('asks.counts.badge'), 0)
  assert.doesNotMatch(page.text(), /Pick a session/)
  await openAnswered(page)
  await until(() => page.text().includes('Sent to pc/live1'), 'Sent to receipt')
})

test('(4) error from /v1/chat/asks/deliver is shown in asks.msg[id] on the card and refreshes stale card/counts when returned', async () => {
  const now = Date.now()
  const baseAsk = targets => phoneAsk({
    ask_id: 'ask_o4',
    orphan_wait: { since: now, project: '/work/a', targets },
  })
  let reply = () => json(409, { error: 'bad_target', message: 'Target session went offline' })
  const { routes } = hubOf([baseAsk([{ key: 'pc/gone', session: 'gone', conv: null, last_seen: now }])], { deliverReply: body => reply(body) })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askdeliver="ask_o4|pc/gone"'), 'target button')

  page.els.view.fire('click', tap('data-askdeliver', 'ask_o4|pc/gone'))
  await until(() => page.text().includes('Target session went offline'), 'server error shown')
  assert.equal(page.run('asks.msg.ask_o4'), 'Target session went offline')
  assert.match(page.text(), /<div class="dgmsg bad">Target session went offline<\/div>/)
  assert.match(page.text(), /data-askdeliver="ask_o4\|pc\/gone">/, 'button re-enabled after error')

  reply = () => json(409, {
    error: 'bad_target',
    message: 'the chosen session is not online in this project',
    ask: baseAsk([{ key: 'pc/fresh', session: 'fresh', conv: null, last_seen: now }]),
    counts: { blocking: 0, open: 0, info: 0, answered: 1, orphan: 1, badge: 1 },
  })
  page.els.view.fire('click', tap('data-askdeliver', 'ask_o4|pc/gone'))
  await until(() => page.text().includes('data-askdeliver="ask_o4|pc/fresh"'), 'stale picker replaced with fresh target')
  assert.doesNotMatch(page.text(), /data-askdeliver="ask_o4\|pc\/gone"/)
  assert.equal(page.run('asks.msg.ask_o4'), 'the chosen session is not online in this project')
  assert.match(page.text(), /<div class="dgmsg bad">the chosen session is not online in this project<\/div>/)

  reply = () => json(409, {
    error: 'not_waiting',
    ask: phoneAsk({ ask_id: 'ask_o4', orphan_to: 'pc/other' }),
    counts: { blocking: 0, open: 0, info: 0, answered: 1, orphan: 0, badge: 0 },
  })
  page.els.view.fire('click', tap('data-askdeliver', 'ask_o4|pc/fresh'))
  await until(() => !page.text().includes('Pick a session'), 'not_waiting moves card out of Pick a session')
  assert.equal(page.run('asks.msg.ask_o4'), 'Not sent (409)')
  assert.equal(page.run('asks.counts.badge'), 0)
  await openAnswered(page)
  assert.match(page.text(), /Sent to pc\/other/)
  assert.match(page.text(), /<div class="dgmsg bad">Not sent \(409\)<\/div>/)
})

test('(5) card with orphan_to shows "Sent to <orphan_to>" under the receipt (escaped)', async () => {
  const { routes } = hubOf([phoneAsk({ ask_id: 'ask_o5', orphan_to: 'pc/chosen<1>' })])
  const page = openPage({ routes, hash: '#/asks' })
  await openAnswered(page)
  await until(() => page.text().includes('Sent to pc/chosen'), 'receipt')
  assert.match(page.text(), /<div class="askans">[\s\S]*Picked B\. b[\s\S]*<\/div><div class="askauto">Sent to pc\/chosen&lt;1&gt;<\/div>/)
  assert.doesNotMatch(page.text(), /data-askorph/)
})

test('(6) tapped push #/asks/<id> of a waiting orphan opens the picker card with no redirect toast', async () => {
  const now = Date.now()
  const { routes } = hubOf([phoneAsk({
    ask_id: 'ask_o6',
    orphan_wait: { since: now, project: '/work/a', targets: [{ key: 'pc/s1', session: 's1', conv: null, last_seen: now }] },
  })])
  const sw = []
  const navigator = { userAgent: 'test', serviceWorker: { addEventListener: (t, f) => { if (t === 'message') sw.push(f) }, getRegistration: async () => ({ update: async () => {} }) } }
  const page = openPage({ routes, hash: '', ctxExtra: { navigator }, doc: { hidden: false, addEventListener() {} } })
  await until(() => page.text().includes('data-asks="1"'), 'home')
  sw.forEach(f => f({ data: { type: 'open', url: '/chat#/asks/ask_o6' } }))
  await until(() => page.text().includes('data-askorph="ask_o6"'), 'picker open')
  await sleep(50)
  assert.equal(page.toast(), '', 'no toast')
  assert.equal(page.run('location.hash'), '#/asks/ask_o6', 'no redirect')
  assert.match(page.text(), /<div class="askc focus" data-askcard="ask_o6">/)
})

test('(7) versions: APP_VERSION and SW_VERSION are equal date versions', () => {
  const app = /var APP_VERSION = '([^']+)'/.exec(chatAppJs())
  const sw = /var SW_VERSION = '([^']+)'/.exec(CHAT_SW)
  assert.match(app[1], /^\d{4}-\d{2}-\d{2}-\d+$/)
  assert.equal(sw[1], app[1])
})

test('(8) gone/withdrawn card with orphan_wait stays greyed inside Answered, not in Pick a session', async () => {
  const now = Date.now()
  const { routes } = hubOf([
    phoneAsk({
      ask_id: 'ask_gone',
      status: 'expired',
      orphan_wait: { since: now, project: '/work/a', targets: [{ key: 'pc/s1', session: 's1', conv: null, last_seen: now }] },
    }),
  ])
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askans="1"'), 'Answered row')
  assert.doesNotMatch(page.text(), /Pick a session|data-askorph/)
  await openAnswered(page)
  assert.match(page.text(), /<div class="askc off" data-askcard="ask_gone">/)
  assert.match(page.text(), /<span class="dgb">expired<\/span>/)
  assert.doesNotMatch(page.text(), /data-askorph/)
})
