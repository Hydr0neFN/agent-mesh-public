// Behavior tab clarity: the digest card's buttons say Save / Save + review on PC (with a hint and a status that tell
// what Save does), and a poller peer (one a behavior-digest/v1 card was parsed from, or whose last message in the list is such a card
// or our behavior-select/v1 reply; never the session name alone) shows "polls every 5 min" instead of "offline", while a normal
// offline session, even one called "behavior", still says offline.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs } from '../hub/chat.js'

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
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function openPage({ remote = true, routes }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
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
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return { els, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML }
}


const PEER = 'my-desktop/behavior'
const MIN = 60_000
function hubOf({ thread = [], peers, startReply, threads = [] } = {}) {
  const s = { thread, threads, peers: peers ?? [{ address: PEER, node: 'my-desktop', session: 'behavior', online: true, last_seen: Date.now() }] }
  let n = 0
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: s.threads })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/thread': return json(200, { entries: s.thread })
      case '/v1/chat/activity': return json(200, { events: [], status: null })
      case '/v1/chat/agents': return json(200, { agents: [] })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/send':
        s.thread = [...s.thread, { id: `out${++n}`, dir: 'out', peer: c.body.to, text: c.body.text, at: Date.now(), state: 'queued' }]
        return json(200, { msg_id: `m${n}` })
      case '/v1/agentd/start': return startReply ? startReply(c.body) : json(200, { ok: true, id: '0123456789abcdef', status: 'running' })
      default: return undefined
    }
  }
  return { s, routes }
}
let at = Date.now() - 60_000
const FENCE = '```'
const msgIn = (id, text, peer = PEER) => ({ id, dir: 'in', peer, text, at: at++ })
const block = () => 'Behavior digest\n' + FENCE + 'behavior-digest/v1\n' + JSON.stringify({ digest_id: 'bd-1', night: '2026-10-22', source: 'my-desktop', items: [1, 2, 3].map(i => ({ id: `i0${i}`, title: `t${i}`, type: 'correction', severity: 'high', count: 2, sessions: 1 })) }) + '\n' + FENCE
async function openThread(state, opts = {}, peer = PEER) {
  const hub = hubOf(state)
  const page = openPage({ routes: hub.routes, ...opts })
  page.go('#/peer/' + encodeURIComponent(peer))
  return { ...hub, page }
}
const card = page => { const t = page.text(), i = t.indexOf('<div class="dgcard">'); return i < 0 ? '' : t.slice(i) }
const offline = (address, over = {}) => ({ address, node: address.split('/')[0], session: address.split('/')[1], online: false, last_seen: Date.now() - 3 * MIN, ...over })

test('the buttons are Save and Save + review on PC (no Send), with the one-line hint saying what each does', async () => {
  const { page } = await openThread({ thread: [msgIn('a', block())] })
  await until(() => card(page), 'card')
  const c = card(page)
  assert.match(c, /data-dgsend="bd-1" disabled>Save<\/button>/)
  assert.match(c, /data-dgreview="bd-1" disabled>Save \+ review on PC<\/button>/)
  assert.doesNotMatch(c, /Send/)
  assert.match(c, /<div class="dgsub dghint">Save only stores the selection \(the poller collects it on its next poll, every 5 min\)\. Save \+ review on PC starts a review now\.<\/div>/)

  const tail = await openThread({ thread: [msgIn('a', block())] }, { remote: false })
  await until(() => card(tail.page), 'card')
  assert.doesNotMatch(card(tail.page), /data-dgreview/, 'the tailnet page has no review button')
  assert.match(card(tail.page), /dghint">Save only stores the selection/)
  assert.match(card(tail.page), /<div class="dgsub">Save \+ review on PC is on the passkey address of the hub only\.<\/div>/)
})

test('after Save: "Selection saved — the poller collects it within 5 min", nothing is started; our message reads "Selection saved: N items"', async () => {
  const { page } = await openThread({ thread: [msgIn('a', block())] })
  await until(() => card(page), 'card')
  page.els.view.fire('click', tap('data-dgitem', 'bd-1|i01'))
  page.els.view.fire('click', tap('data-dgitem', 'bd-1|i03'))
  page.els.view.fire('click', tap('data-dgsend', 'bd-1'))
  await until(() => page.text().includes('Selection saved: 2 items'), 'own message summarized')
  assert.match(card(page), /<div class="dgmsg">Selection saved — the poller collects it within 5 min \(2 selected\)<\/div>/)
  assert.doesNotMatch(page.text(), /Selection sent|Sent ✓/)
  assert.equal(page.calls.some(c => c.path === '/v1/agentd/start'), false, 'Save starts no review')
  const sent = page.calls.find(c => c.path === '/v1/send').body
  assert.equal(sent.text.split('\n')[1], FENCE + 'behavior-select/v1', 'wire format unchanged')
})

test('Save + review on PC still starts the review and says so', async () => {
  const { page } = await openThread({ thread: [msgIn('a', block())] })
  await until(() => card(page), 'card')
  page.els.view.fire('click', tap('data-dgitem', 'bd-1|i02'))
  page.els.view.fire('click', tap('data-dgreview', 'bd-1'))
  await until(() => card(page).includes('Review started'), 'started')
  assert.deepEqual(page.calls.filter(c => c.path === '/v1/agentd/start').map(c => c.body.prompt), ['/behavior-review bd-1 i02'])
  assert.match(card(page), /Selection saved — the poller collects it within 5 min \(1 selected\)/)
})

test('thread header: an offline poller (a digest card came from it) says "polls every 5 min · seen 3 min ago", not offline; online stays online', async () => {
  const { page } = await openThread({ peers: [offline(PEER)], thread: [msgIn('a', block())] })
  await until(() => card(page), 'card')
  assert.match(page.els.title.innerHTML, /behavior<small>my-desktop &middot; polls every 5 min · seen 3 min ago &middot; delivered on its next poll<\/small>/)
  assert.doesNotMatch(page.els.title.innerHTML, /offline/)
  const on = await openThread({ thread: [msgIn('a', block())] })
  await until(() => card(on.page), 'card')
  assert.match(on.page.els.title.innerHTML, /my-desktop &middot; online/)
  assert.doesNotMatch(on.page.els.title.innerHTML, /polls/)
  const never = await openThread({ peers: [offline(PEER, { last_seen: 0 })], thread: [msgIn('a', block())] })
  await until(() => card(never.page), 'card')
  assert.match(never.page.els.title.innerHTML, /polls every 5 min &middot; delivered on its next poll/)
  assert.doesNotMatch(never.page.els.title.innerHTML, /seen/)
})

test('the session name alone never makes a poller: an offline "behavior" session without a digest says offline, in the thread and in the list', async () => {
  for (const addr of [PEER, 'pc/behavior']) {
    const { page } = await openThread({ peers: [offline(addr)], thread: [msgIn('a', 'hello', addr)] }, {}, addr)
    await until(() => page.text().includes('hello'), 'message')
    assert.match(page.els.title.innerHTML, /behavior<small>[^<]* &middot; offline, queued/, addr)
    assert.doesNotMatch(page.els.title.innerHTML, /polls/, addr)
    page.go('#/older')
    await until(() => page.text().includes(`data-peer="${addr}"`), 'list')
    assert.doesNotMatch(page.text(), /polls every/, addr)
  }
})

test('a normal offline session still says "offline, queued"', async () => {
  const { page } = await openThread({ peers: [offline('pc/dev')] }, {}, 'pc/dev')
  await until(() => page.els.title.innerHTML.includes('dev<small>'), 'title')
  assert.match(page.els.title.innerHTML, /dev<small>pc &middot; offline, queued/)
  assert.doesNotMatch(page.els.title.innerHTML, /polls/)
})

test('a peer that sent a behavior-digest/v1 card is a poller whatever its session name; a peer without one is not', async () => {
  const other = 'nas/nightly'
  const withCard = await openThread({ peers: [offline(other)], thread: [msgIn('a', block(), other)] }, {}, other)
  await until(() => card(withCard.page), 'card')
  assert.match(withCard.page.els.title.innerHTML, /nightly<small>nas &middot; polls every 5 min · seen 3 min ago/)
  const plain = await openThread({ peers: [offline(other)], thread: [msgIn('a', 'hello', other)] }, {}, other)
  await until(() => plain.page.text().includes('hello'), 'message')
  assert.match(plain.page.els.title.innerHTML, /nightly<small>nas &middot; offline, queued/)
})

const rowsOf = page => page.text().split('<button class="row').filter(r => r.includes('data-peer='))
const rowOf = (page, addr) => rowsOf(page).find(r => r.includes(`data-peer="${addr}"`))
const count = (s, sub) => s.split(sub).length - 1

test('session list (#/older): a poller known from a digest preview says "polls every 5 min" once; a normal offline row keeps "seen ... ago"', async () => {
  const threads = [{ peer: PEER, last_text: 'Behavior digest\n' + FENCE + 'behavior-digest/v1\n{"digest_id":"bd-1"', last_dir: 'in', last_at: Date.now() - MIN, unread: 0 }]
  const { page } = await openThread({ peers: [offline(PEER), offline('pc/dev')], threads }, {}, 'pc/dev')
  await until(() => page.els.title.innerHTML.includes('dev<small>'), 'ready')
  page.go('#/older')
  await until(() => (rowOf(page, PEER) ?? '').includes('polls every'), 'list with the threads loaded')
  const poll = rowOf(page, PEER), dev = rowOf(page, 'pc/dev')
  assert.match(poll, /my-desktop &middot; /)
  assert.match(poll, /&middot; polls every 5 min<\/div>/, 'the poller note is on the preview line')
  assert.equal(count(poll, 'polls every 5 min'), 1, 'the label appears once per row')
  assert.doesNotMatch(poll, /offline/)
  assert.match(dev, /<div class="prev sub">seen 3 min ago<\/div>/)
  assert.doesNotMatch(dev, /polls/)
})

test('session list: our own behavior-select/v1 reply as the last message marks a poller; a plain "behavior-digest/v1" mention in a normal session does not', async () => {
  const threads = [
    { peer: PEER, last_text: 'Selection\n' + FENCE + 'behavior-select/v1\n{}', last_dir: 'out', last_at: Date.now() - MIN, unread: 0 },
    { peer: 'pc/dev', last_text: 'we talked about behavior-digest/v1 yesterday', last_dir: 'in', last_at: Date.now() - MIN, unread: 0 },
  ]
  const { page } = await openThread({ peers: [offline(PEER), offline('pc/dev')], threads }, {}, 'pc/dev')
  await until(() => page.els.title.innerHTML.includes('dev<small>'), 'ready')
  page.go('#/older')
  await until(() => (rowOf(page, PEER) ?? '').includes('polls every'), 'list with the threads loaded')
  assert.equal(count(rowOf(page, PEER), 'polls every 5 min'), 1)
  assert.doesNotMatch(rowOf(page, 'pc/dev'), /polls/)
})

test('session list: a poller learned in its thread keeps the label once in the list (the sub line falls back to "seen ... ago")', async () => {
  const { page } = await openThread({ peers: [offline(PEER), offline('pc/dev')], thread: [msgIn('a', block())] })
  await until(() => card(page), 'card')
  page.go('#/older')
  await until(() => rowOf(page, 'pc/dev'), 'list')
  const poll = rowOf(page, PEER)
  assert.equal(count(poll, 'polls every 5 min'), 1)
  assert.match(poll, /<div class="prev sub">seen 3 min ago &middot; polls every 5 min<\/div>/)
})
