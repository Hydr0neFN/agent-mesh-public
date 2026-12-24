// Ask UX on the phone (docs/MOBILE.md "Asks"): the recommended option and its "why", "You decide", the undo delay on every
// answer (option / typed / decide), the receipt line of an answered card and its "Change" (/reanswer), the consumed prompt
// (Notify / Keep) and the header title (about || project basename). The page script runs against a DOM shim and a scripted
// fake hub, like test/mobile-asks-ui.test.js; nothing here talks to a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs, chatAppCss, CHAT_SW } from '../hub/chat.js'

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
const typed = (id, value, attr = 'data-asktext') => ({ target: { getAttribute: a => (a === attr ? id : null), value } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// A manual timer: the undo delay is scheduled by setTimeout, so tests fire it by hand. `fire('askFlush')` runs the newest
// pending timer whose source mentions `askFlush`; the timers the page schedules for other reasons are kept and never run.
function clock() {
  let id = 0
  const timers = []
  return {
    timers,
    set: (fn, ms) => { const t = { id: ++id, fn, src: String(fn), ms, cleared: false, ran: false }; timers.push(t); return t.id },
    clear: n => { const t = timers.find(x => x.id === n); if (t) t.cleared = true },
    pending: () => timers.filter(t => !t.cleared && !t.ran),
    fire: sub => {
      const t = timers.filter(x => x.src.includes(sub) && !x.cleared && !x.ran).pop()
      assert.ok(t, `a pending timer matching ${sub}`)
      t.ran = true; t.fn()
      return t
    },
  }
}

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
// `doc` is the document itself, so a test can flip `hidden` and fire visibilitychange.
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
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  return { els, win, calls, run: c => vm.runInContext(c, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, toast: () => els.toast.textContent }
}
const posts = (page, path) => page.calls.filter(c => c.method === 'POST' && c.path === path)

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

// the fake hub: the ask list, the answer route and the reanswer route of the Inbox
function hubOf(state = {}) {
  const s = { asks: [], reanswerReply: null, ...state }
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
      case '/v1/chat/asks/answer': {
        const body = s.__last
        const a = s.asks.find(x => x.ask_id === body.ask_id)
        if (!a) return json(404, { error: 'not_found' })
        const idx = body.decide ? a.recommended : (body.option ?? null)
        Object.assign(a, { group: 'answered', status: 'answered', answer: body.text != null ? body.text : a.options[idx], answer_index: idx, answer_picked: idx != null, answer_letter: idx != null ? String.fromCharCode(65 + idx) : null, answer_option: idx != null ? a.options[idx] : null, deferred: !!body.decide })
        return json(200, { ok: true, ask: a, counts: s.counts() })
      }
      case '/v1/chat/asks/reanswer': {
        const body = s.__last
        if (s.reanswerReply) return s.reanswerReply(body)
        const a = s.asks.find(x => x.ask_id === body.ask_id)
        if (!a) return json(404, { error: 'not_found' })
        if (a.status === 'consumed' && !body.notify) return json(409, { error: 'consumed', message: 'the agent already used this answer' })
        const idx = body.option ?? null
        Object.assign(a, { group: 'answered', status: a.status === 'consumed' ? 'consumed' : 'answered', answer: body.text != null ? body.text : a.options[idx], answer_index: idx, answer_picked: idx != null, answer_letter: idx != null ? String.fromCharCode(65 + idx) : null, answer_option: idx != null ? a.options[idx] : null, changed_at: Date.now() })
        return json(200, { ok: true, ask: a, counts: s.counts(), notified: !!body.notify })
      }
      default: return undefined
    }
  }
  // `s.__last` is the body of the request currently being answered (the fake hub is single-threaded per request)
  const wrapped = (path, call) => { s.__last = call.body || {}; return routes(path) }
  return { s, routes: wrapped }
}
// the page's fetch parses the POST body once; the routes above read it back through s.__last

test('recommended: the right option carries the Recommended tag and "why"; no tag when the ask has none; "You decide" only with a recommendation', async () => {
  const { routes } = hubOf({ asks: [
    phoneAsk({ ask_id: 'ask_rec', question: 'Deploy?', options: ['yes', 'no'], recommended: 1, why: 'the rollback is ready' }),
    phoneAsk({ ask_id: 'ask_plain', question: 'Name?', options: ['x', 'y'] }),
  ] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askopt="ask_rec|1"'), 'list')
  const card = page.text().slice(page.text().indexOf('data-askcard="ask_rec"'), page.text().indexOf('data-askcard="ask_plain"'))
  assert.match(card, /data-askopt="ask_rec\|1"[^>]*>no<span class="rectag">Recommended<\/span><\/button>/, 'the recommended option is tagged')
  assert.doesNotMatch(card, /data-askopt="ask_rec\|0"[^>]*>yes<span class="rectag">/, 'the other option is not')
  assert.match(card, /<div class="askwhy">the rollback is ready<\/div>/, 'the why text under the options')
  assert.match(card, /data-askdecide="ask_rec"[^>]*>You decide<\/button>/, 'the You decide button')
  const other = page.text().slice(page.text().indexOf('data-askcard="ask_plain"'))
  assert.doesNotMatch(other, /rectag|askwhy|askdecide/, 'an ask without a recommendation has none of it')
})

test('You decide: posts {decide:true} only after the undo delay, and the card shows the pending state meanwhile', async () => {
  const tm = clock()
  const { s, routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_rec', question: 'Deploy?', options: ['yes', 'no'], recommended: 1, why: 'ready' })] })
  // the answer route must see the recommend option as the answer
  const page = openPage({ routes, hash: '#/asks', ctxExtra: { setTimeout: tm.set, clearTimeout: tm.clear } })
  await until(() => page.text().includes('data-askdecide="ask_rec"'), 'list')
  page.els.view.fire('click', tap('data-askdecide', 'ask_rec'))
  await until(() => page.text().includes('Sending in 5 s'), 'pending state')
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0, 'nothing posted before the delay')
  assert.doesNotMatch(page.toast(), /Undo/, 'one state only: the card line, no toast')
  tm.fire('askFlush')
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'the decide POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/answer')[0].body, { session: 'mobile', ask_id: 'ask_rec', decide: true })
  await until(() => page.text().includes('<span class="recpt">Used recommendation B. no</span>'), 'the deferred receipt stays on screen')
  assert.doesNotMatch(page.text(), /data-askans="1"/, 'no collapsed Answered row hides it')
  void s
})

test('undo: a tapped option posts only after the delay; the card line offers Undo, which cancels the POST and keeps the draft', async () => {
  const tm = clock()
  const { s, routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_b', question: 'Ship?', options: ['yes', 'no'] })] })
  const page = openPage({ routes, hash: '#/asks', ctxExtra: { setTimeout: tm.set, clearTimeout: tm.clear } })
  await until(() => page.text().includes('data-askopt="ask_b|1"'), 'list')
  page.els.view.fire('input', typed('ask_b', 'maybe later'))
  page.els.view.fire('click', tap('data-askopt', 'ask_b|0'))
  await until(() => page.text().includes('Sending in 5 s'), 'pending')
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0)
  assert.doesNotMatch(page.toast(), /Undo/, 'no toast: the card line is the only Undo')
  page.els.view.fire('click', tap('data-askundo', 'ask_b'))     // Undo
  await sleep(20)
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0, 'undone: nothing posted')
  assert.doesNotMatch(page.text(), /Sending in 5 s/, 'the card is back')
  assert.match(page.text(), /data-asktext="ask_b">maybe later<\/textarea>/, 'the draft is kept')
  assert.equal(page.run('Object.keys(asks.pend).length'), 0)
  void s
})

test('no Undo: the option posts exactly once after the delay, and a later Undo click does nothing', async () => {
  const tm = clock()
  const { routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_b', question: 'Ship?', options: ['yes', 'no'] })] })
  const page = openPage({ routes, hash: '#/asks', ctxExtra: { setTimeout: tm.set, clearTimeout: tm.clear } })
  await until(() => page.text().includes('data-askopt="ask_b|1"'), 'list')
  page.els.view.fire('click', tap('data-askopt', 'ask_b|1'))
  await until(() => page.text().includes('Sending in 5 s'), 'pending')
  tm.fire('askFlush')
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'the POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/answer')[0].body, { session: 'mobile', ask_id: 'ask_b', option: 1 })
  page.els.toast.click()
  await sleep(20)
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 1, 'still exactly one POST')
})

test('flush: hiding the page flushes the pending POST at once and only once; pagehide does too', async () => {
  const tm = clock()
  const doc = { hidden: false, listeners: {}, addEventListener(t, f) { (this.listeners[t] ??= []).push(f) } }
  const fire = t => { for (const f of doc.listeners[t] ?? []) f() }
  const { routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_b', question: 'Ship?', options: ['yes', 'no'] }), phoneAsk({ ask_id: 'ask_c', question: 'Go?', options: ['x'] })] })
  const page = openPage({ routes, hash: '#/asks', doc, ctxExtra: { setTimeout: tm.set, clearTimeout: tm.clear } })
  await until(() => page.text().includes('data-askopt="ask_b|1"'), 'list')
  page.els.view.fire('click', tap('data-askopt', 'ask_b|1'))
  await until(() => page.text().includes('Sending in 5 s'), 'pending')
  doc.hidden = true
  fire('visibilitychange')
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'flushed on hidden')
  fire('visibilitychange')
  page.win.fire('pagehide')
  await sleep(20)
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 1, 'flushed once only')
  // pagehide alone also flushes
  page.els.view.fire('click', tap('data-askopt', 'ask_c|0'))
  await until(() => page.text().includes('Sending in 5 s'), 'pending again')
  page.win.fire('pagehide')
  await until(() => posts(page, '/v1/chat/asks/answer').length === 2, 'flushed on pagehide')
})

test('leaving the Inbox / chat screen flushes the pending POST at once and only once', async () => {
  const tm = clock()
  const { routes } = hubOf({ asks: [phoneAsk({ question: 'Ship?', options: ['yes', 'no'] })] })
  const page = openPage({ routes, hash: '#/asks', ctxExtra: { setTimeout: tm.set, clearTimeout: tm.clear } })
  await until(() => page.text().includes('data-askopt="ask_1|0"'), 'list')
  page.els.view.fire('click', tap('data-askopt', 'ask_1|0'))
  await until(() => page.text().includes('Sending in 5 s'), 'pending')
  page.go('#/')                                       // a route away from the Inbox
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'flushed on leaving the screen')
  page.go('#/asks')
  await sleep(20)
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 1, 'flushed once only')
})

test('receipt: a picked option, typed text and a deferred ("you decide") answer each read their own line, with Change', async () => {
  const answered = o => phoneAsk({ group: 'answered', status: 'answered', question: 'Which?', options: ['main', 'next', 'later'], answered_by: 'phone:phone', ...o })
  const asks = [
    answered({ ask_id: 'ask_p', answer: 'next', answer_index: 1, answer_picked: true, answer_letter: 'B', answer_option: 'next' }),
    answered({ ask_id: 'ask_t', answer: 'maybe later', answer_index: null, answer_picked: false, answer_letter: null, answer_option: null }),
    answered({ ask_id: 'ask_d', answer: 'next', answer_index: 1, answer_picked: true, answer_letter: 'B', answer_option: 'next', deferred: true }),
  ]
  const { routes } = hubOf({ asks })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askans="1"'), 'list')
  page.els.view.fire('click', tap('data-askans', '1'))
  const part = id => page.text().slice(page.text().indexOf(`data-askcard="${id}"`), page.text().indexOf('</div></div>', page.text().indexOf(`data-askcard="${id}"`)))
  assert.match(part('ask_p'), /<span class="recpt">Picked B\. next<\/span> · <button class="askchg" type="button" data-askchange="ask_p">Change<\/button>/)
  assert.match(part('ask_t'), /<span class="recpt">Answered: maybe later<\/span> · <button class="askchg" type="button" data-askchange="ask_t">Change<\/button>/)
  assert.match(part('ask_d'), /<span class="recpt">Used recommendation B\. next<\/span> · <button class="askchg" type="button" data-askchange="ask_d">Change<\/button>/)
})

test('Change on an answered card posts /reanswer with an option, and with typed text', async () => {
  const base = () => phoneAsk({ group: 'answered', status: 'answered', question: 'Which?', options: ['main', 'next', 'later'], answer: 'next', answer_index: 1, answer_picked: true, answer_letter: 'B', answer_option: 'next', answered_by: 'phone:phone' })
  const { routes } = hubOf({ asks: [base()] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askans="1"'), 'list')
  page.els.view.fire('click', tap('data-askans', '1'))
  page.els.view.fire('click', tap('data-askchange', 'ask_1'))
  assert.match(page.text(), /data-askreopt="ask_1\|2"/, 'the Change form offers the options')
  page.els.view.fire('click', tap('data-askreopt', 'ask_1|2'))
  await until(() => posts(page, '/v1/chat/asks/reanswer').length === 1, 'the reanswer POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/reanswer')[0].body, { session: 'mobile', ask_id: 'ask_1', option: 2 })
  await until(() => page.text().includes('<span class="recpt">Picked C. later</span>'), 'the card follows the new answer')
  // typed text
  page.els.view.fire('click', tap('data-askchange', 'ask_1'))
  page.els.view.fire('input', typed('ask_1', 'something else', 'data-askretext'))
  page.els.view.fire('click', tap('data-askresend', 'ask_1'))
  await until(() => posts(page, '/v1/chat/asks/reanswer').length === 2, 'the typed reanswer POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/reanswer')[1].body, { session: 'mobile', ask_id: 'ask_1', text: 'something else' })
})

test('Change on a consumed card: choosing a new answer first asks; Notify posts notify:true, Keep posts nothing', async () => {
  const consumed = () => phoneAsk({ group: 'answered', status: 'consumed', question: 'Which?', options: ['main', 'next', 'later'], answer: 'next', answer_index: 1, answer_picked: true, answer_letter: 'B', answer_option: 'next', answered_by: 'phone:phone' })
  const { routes } = hubOf({ asks: [consumed()] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askans="1"'), 'list')
  page.els.view.fire('click', tap('data-askans', '1'))
  page.els.view.fire('click', tap('data-askchange', 'ask_1'))
  page.els.view.fire('click', tap('data-askreopt', 'ask_1|0'))
  await until(() => page.text().includes('The agent already used your answer. Tell it to redo?'), 'the prompt')
  assert.equal(posts(page, '/v1/chat/asks/reanswer').length, 0, 'nothing posted yet')
  page.els.view.fire('click', tap('data-asknotify', 'ask_1'))
  await until(() => posts(page, '/v1/chat/asks/reanswer').length === 1, 'the notify POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/reanswer')[0].body, { session: 'mobile', ask_id: 'ask_1', notify: true, option: 0 })
  // Keep posts nothing
  const k = hubOf({ asks: [consumed()] })
  const p2 = openPage({ routes: k.routes, hash: '#/asks' })
  await until(() => p2.text().includes('data-askans="1"'), 'list 2')
  p2.els.view.fire('click', tap('data-askans', '1'))
  p2.els.view.fire('click', tap('data-askchange', 'ask_1'))
  p2.els.view.fire('click', tap('data-askreopt', 'ask_1|0'))
  await until(() => p2.text().includes('Tell it to redo?'), 'prompt 2')
  p2.els.view.fire('click', tap('data-askkeep', 'ask_1'))
  await sleep(20)
  assert.equal(posts(p2, '/v1/chat/asks/reanswer').length, 0, 'Keep old posts nothing')
  assert.doesNotMatch(p2.text(), /Tell it to redo\?/, 'the prompt is gone')
})

test('stale: a 409 consumed from /reanswer shows the same prompt', async () => {
  const a = phoneAsk({ group: 'answered', status: 'answered', question: 'Which?', options: ['main', 'next'], answer: 'next', answer_index: 1, answer_picked: true, answer_letter: 'B', answer_option: 'next', answered_by: 'phone:phone' })
  const { s, routes } = hubOf({ asks: [a] })
  s.reanswerReply = () => json(409, { error: 'consumed', message: 'the agent already used this answer' })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askans="1"'), 'list')
  page.els.view.fire('click', tap('data-askans', '1'))
  page.els.view.fire('click', tap('data-askchange', 'ask_1'))
  page.els.view.fire('click', tap('data-askreopt', 'ask_1|0'))
  await until(() => page.text().includes('The agent already used your answer. Tell it to redo?'), 'the prompt from the stale 409')
  assert.equal(posts(page, '/v1/chat/asks/reanswer').length, 1, 'the first POST was made')
})

test('expired and withdrawn cards have no Change', async () => {
  const asks = [
    phoneAsk({ ask_id: 'ask_x', group: 'blocking', status: 'expired', blocking: true, question: 'Old?', options: ['a', 'b'], answer: 'a', answer_picked: true, answer_letter: 'A', answer_option: 'a' }),
    phoneAsk({ ask_id: 'ask_w', status: 'withdrawn', question: 'Gone?', options: ['a'], answer: 'a', answer_picked: true, answer_letter: 'A', answer_option: 'a' }),
  ]
  const { routes } = hubOf({ asks })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('Old?'), 'list')
  assert.doesNotMatch(page.text(), /data-askchange/, 'no Change on an expired / withdrawn card')
  assert.doesNotMatch(page.text(), /data-askreopt|data-askretext|data-askresend/)
})

test('header: the primary title is "about", else the project basename; the session chip stays (muted); an info card has one too', async () => {
  const { routes } = hubOf({ asks: [
    phoneAsk({ ask_id: 'ask_about', about: 'agent-mesh - step 3 deploy', question: 'Ship?', options: ['yes'] }),
    phoneAsk({ ask_id: 'ask_proj', project: '/work/agent-mesh', question: 'Name?', options: ['x'] }),
    phoneAsk({ ask_id: 'ask_note', kind: 'info', group: 'info', about: 'nightly digest', question: 'Tests passed' }),
  ] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('agent-mesh - step 3 deploy'), 'list')
  const card = id => page.text().slice(page.text().indexOf(`data-askcard="${id}"`), page.text().indexOf('</div>', page.text().indexOf(`data-askcard="${id}"`)))
  assert.match(card('ask_about'), /<span class="asktitle">agent-mesh - step 3 deploy<\/span>/, 'about wins')
  assert.match(card('ask_about'), /<span class="achip k\d"><i><\/i><span>pc\/dev<\/span><\/span>/, 'the session chip stays')
  assert.match(card('ask_proj'), /<span class="asktitle">agent-mesh<\/span>/, 'else the project basename')
  assert.match(card('ask_note'), /<span class="asktitle">nightly digest<\/span>/, 'info cards too')
  assert.match(chatAppCss(), /\.askc \.askh \.achip\{[^}]*opacity/, 'the session chip is muted by css')
})

test('receipt: an ask answered on this page stays visible as its receipt line with Change, and collapses into Answered when its lifetime ends or the route changes', async () => {
  const tm = clock()
  const { routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_b', question: 'Ship?', options: ['yes', 'no'] })] })
  const page = openPage({ routes, hash: '#/asks', ctxExtra: { setTimeout: tm.set, clearTimeout: tm.clear } })
  await until(() => page.text().includes('data-askopt="ask_b|1"'), 'list')
  page.els.view.fire('click', tap('data-askopt', 'ask_b|1'))
  await until(() => page.text().includes('Sending in 5 s'), 'pending')
  tm.fire('askFlush')
  await until(() => page.text().includes('<span class="recpt">Picked B. no</span>'), 'receipt on screen')
  assert.match(page.text(), /data-askchange="ask_b">Change<\/button>/)
  assert.doesNotMatch(page.text(), /data-askans="1"/, 'not hidden in the Answered row')
  tm.fire('askJustExpire')
  assert.match(page.text(), /data-askans="1"/, 'after the receipt lifetime the card sits in the collapsed Answered row, no route change')
  assert.doesNotMatch(page.text(), /<span class="recpt">/, 'the receipt is inside the collapsed row now')
})

test('undo: each card has its own Undo button, so a second toast cannot take the Undo away', async () => {
  const tm = clock()
  const { routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_b', question: 'Ship?', options: ['yes', 'no'] }), phoneAsk({ ask_id: 'ask_c', question: 'Go?', options: ['x', 'z'] })] })
  const page = openPage({ routes, hash: '#/asks', ctxExtra: { setTimeout: tm.set, clearTimeout: tm.clear } })
  await until(() => page.text().includes('data-askopt="ask_b|1"'), 'list')
  page.els.view.fire('click', tap('data-askopt', 'ask_b|1'))
  page.els.view.fire('click', tap('data-askopt', 'ask_c|0'))
  await until(() => page.text().includes('data-askundo="ask_b"') && page.text().includes('data-askundo="ask_c"'), 'two pending cards each with Undo')
  page.run("toast('Hub unreachable')")                           // a later toast replaces the Undo of the toast
  assert.equal(page.toast(), 'Hub unreachable')
  page.els.view.fire('click', tap('data-askundo', 'ask_b'))
  await until(() => !page.text().includes('data-askundo="ask_b"'), 'ask_b back')
  assert.match(page.text(), /data-askundo="ask_c"/, 'ask_c still pending')
  tm.fire('askFlush')
  await sleep(30)
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 1, 'only the not-undone ask is posted')
  assert.equal(posts(page, '/v1/chat/asks/answer')[0].body.ask_id, 'ask_c')
})

test('flush: an early flush (route change) posts at once and leaves no Undo toast', async () => {
  const tm = clock()
  const { routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_b', question: 'Ship?', options: ['yes', 'no'] })] })
  const page = openPage({ routes, hash: '#/asks', ctxExtra: { setTimeout: tm.set, clearTimeout: tm.clear } })
  await until(() => page.text().includes('data-askopt="ask_b|1"'), 'list')
  page.els.view.fire('click', tap('data-askopt', 'ask_b|1'))
  await until(() => page.text().includes('Sending in 5 s'), 'pending')
  assert.doesNotMatch(page.toast(), /Undo/)
  page.go('#/')
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'flushed')
  assert.equal(page.els.toast.className, '', 'the toast is gone')
})

test('hostile text: about / why / question / project are escaped in the card', async () => {
  const evil = '<img src=x onerror=alert(1)>'
  const { routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_x', question: evil, options: ['a', 'b'], recommended: 0, why: evil, about: evil, project: '/w/' + evil })] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askopt="ask_x|0"'), 'list')
  assert.doesNotMatch(page.text(), /<img src=x/, 'no raw tag from any field')
  assert.match(page.text(), /&lt;img src=x onerror=alert\(1\)&gt;/)
})

test('typing in the Change box: it counts as typing (no redraw, focus kept)', async () => {
  const { routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_p', group: 'answered', status: 'answered', options: ['a', 'b'], answer: 'a', answer_index: 0, answer_picked: true, answer_letter: 'A', answer_option: 'a' })] })
  const page = openPage({ routes, hash: '#/asks', ctxExtra: {} })
  await until(() => page.text().includes('data-askans="1"'), 'list')
  const active = { getAttribute: a => (a === 'data-askretext' ? 'ask_p' : null) }
  page.run('document').activeElement = active
  assert.equal(page.run('askTyping()'), true)
  assert.equal(page.run('askTypingId()'), 'ask_p')
})

test('versions: APP_VERSION and SW_VERSION are equal date versions', () => {
  const app = /var APP_VERSION = '([^']+)'/.exec(chatAppJs())
  const sw = /var SW_VERSION = '([^']+)'/.exec(CHAT_SW)
  assert.match(app[1], /^\d{4}-\d{2}-\d{2}-\d+$/)
  assert.equal(sw[1], app[1])
})

test('a redraw while typing keeps the focus and puts the caret and selection back (not at the start)', async () => {
  const { routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_c', options: ['a', 'b'] })] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-asktext="ask_c"'), 'list')
  const calls = []
  const fresh = { value: 'hello world', scrollTop: 0, focus() { calls.push('focus') }, setSelectionRange(s, e, d) { calls.push(['sel', s, e, d]) } }
  const old = { selectionStart: 5, selectionEnd: 8, selectionDirection: 'forward', scrollTop: 7, getAttribute: a => (a === 'data-asktext' ? 'ask_c' : null) }
  page.run('document').activeElement = old
  page.els.view.querySelector = () => fresh
  assert.deepEqual(JSON.parse(JSON.stringify(page.run('askTypingSel()'))), { s: 5, e: 8, d: 'forward', top: 7 })
  page.run('asks.dirty = false; renderAsks()')
  assert.deepEqual(calls, ['focus', ['sel', 5, 8, 'forward']], 'focus, then the old selection')
  assert.equal(fresh.scrollTop, 7)
  // a caret past the end of a shorter value is clamped
  calls.length = 0
  page.run("askRefocus('ask_c', { s: 50, e: 60, d: 'none', top: 0 })")
  assert.deepEqual(calls, ['focus', ['sel', 11, 11, 'none']])
})
