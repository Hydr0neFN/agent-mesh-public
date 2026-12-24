// Ask UX B on the phone (docs/MOBILE.md "Asks"): the auto-use countdown line, the age badge, Approve-all-recommended with its confirm
// sheet, the return digest card and the info card with its ref + Change. The page script runs against a DOM shim and a scripted fake
// hub like test/mobile-ask-ux-ui.test.js; the clock of these lines is the page's nowMs(), which the tests replace.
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
function openPage({ hash = '', routes, ctxExtra = {}, doc = null, seed = {} }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const store = { ...seed }
  const documentX = Object.assign(doc || {}, { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) })
  const ctx = vm.createContext({
    document: documentX, window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) }, removeItem: k => { delete store[k] } },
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
  return { els, win, calls, store, run: c => vm.runInContext(c, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, toast: () => els.toast.textContent }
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

const NOW = 1790000000000
const MIN = 60000
const clockAt = (page, t) => page.run(`nowMs = function () { return ${t} }`)
// an open low-risk ask with a recommendation
const lowAsk = (id, o = {}) => phoneAsk({ ask_id: id, question: `Question ${id}?`, options: ['yes', 'no'], recommended: 0, risk: 'low', created_at: NOW - MIN, ...o })
const autoDone = (id, o = {}) => phoneAsk({ ask_id: id, group: 'answered', status: 'answered', options: ['yes', 'no'], recommended: 1, risk: 'low', answer: 'no', answer_index: 1, answer_picked: true, answer_letter: 'B', answer_option: 'no', deferred: true, auto: true, answered_by: 'auto', answered_at: NOW, created_at: NOW - 30 * MIN, ...o })
const cardOf = (page, id) => {
  const t = page.text(), i = t.indexOf(`data-askcard="${id}"`)
  assert.ok(i >= 0, `card ${id} is drawn`)
  const j = t.indexOf('data-askcard=', i + 10)
  return j < 0 ? t.slice(i) : t.slice(i, j)
}

test('countdown: an open card with auto_at shows "Auto-uses the recommendation in N min" (rounded up, "less than 1 min" below 60 s); none without auto_at or once answered', async () => {
  const { routes } = hubOf({ asks: [
    lowAsk('ask_a', { auto_at: NOW + 11 * MIN + 30000, auto_after_s: 900 }),
    lowAsk('ask_b', { auto_at: NOW + 59000, auto_after_s: 300 }),
    lowAsk('ask_c', { auto_at: NOW - 5000, auto_after_s: 300 }),
    lowAsk('ask_d', { auto_at: NOW + 60000, auto_after_s: 300 }),
    lowAsk('ask_e'),
    autoDone('ask_f', { auto_at: NOW - MIN }),
  ] })
  const page = openPage({ routes, hash: '#/asks' })
  clockAt(page, NOW)
  await until(() => page.text().includes('data-askcard="ask_a"'), 'list')
  page.run('asks.showAnswered = true; renderAsks()')
  assert.match(cardOf(page, 'ask_a'), /<div class="askauto" data-askauto="ask_a">Auto-uses the recommendation in 12 min<\/div>/)
  assert.match(cardOf(page, 'ask_b'), />Auto-uses the recommendation in less than 1 min</)
  assert.match(cardOf(page, 'ask_c'), />Auto-uses the recommendation in less than 1 min</, 'overdue (the sweeper is about to answer) stays "less than 1 min"')
  assert.match(cardOf(page, 'ask_d'), />Auto-uses the recommendation in 1 min</, 'exactly 60 s is 1 min')
  assert.doesNotMatch(cardOf(page, 'ask_e'), /askauto/, 'no auto_at: no line')
  assert.doesNotMatch(cardOf(page, 'ask_f'), /askauto/, 'an answered card has no countdown')
})

test('countdown + age: the periodic tick redraws the lines when their text changes, and not otherwise', async () => {
  const { routes } = hubOf({ asks: [lowAsk('ask_a', { auto_at: NOW + 12 * MIN, created_at: NOW - 14 * MIN })] })
  const page = openPage({ routes, hash: '#/asks' })
  clockAt(page, NOW)
  await until(() => page.text().includes('data-askcard="ask_a"'), 'list')
  assert.match(page.text(), /in 12 min</)
  assert.doesNotMatch(page.text(), /askage/, 'not 15 min old yet')
  page.run('asksOk = true')      // the stream is up: the tick does not read the list again
  page.els.view.innerHTML = 'MARK'
  await page.run('tickAsks()')
  assert.equal(page.text(), 'MARK', 'same minute: the tick leaves the page alone')
  clockAt(page, NOW + 2 * MIN)
  await page.run('tickAsks()')
  assert.match(page.text(), /in 10 min</, 'the countdown moved')
  assert.match(page.text(), /<span class="dgb askage">Waiting 16 min<\/span>/, 'and the age badge appeared')
})

test('age badge: only an open ask card older than 15 min; minutes below 1 h, hours after; not on answered cards or notes', async () => {
  const { routes } = hubOf({ asks: [
    lowAsk('ask_14', { created_at: NOW - 14 * MIN }),
    lowAsk('ask_15', { created_at: NOW - 15 * MIN }),
    lowAsk('ask_20', { created_at: NOW - 20 * MIN - 1000 }),
    lowAsk('ask_2h', { created_at: NOW - 125 * MIN }),
    autoDone('ask_done', { created_at: NOW - 5 * 60 * MIN }),
    phoneAsk({ ask_id: 'ask_note', kind: 'info', group: 'info', question: 'FYI', created_at: NOW - 5 * 60 * MIN }),
  ] })
  const page = openPage({ routes, hash: '#/asks' })
  clockAt(page, NOW)
  await until(() => page.text().includes('data-askcard="ask_2h"'), 'list')
  page.run('asks.showAnswered = true; renderAsks()')
  assert.doesNotMatch(cardOf(page, 'ask_14'), /askage/)
  assert.doesNotMatch(cardOf(page, 'ask_15'), /askage/, 'exactly 15 min is not older than 15 min')
  assert.match(cardOf(page, 'ask_20'), /<span class="dgb askage">Waiting 20 min<\/span>/)
  assert.match(cardOf(page, 'ask_2h'), /<span class="dgb askage">Waiting 2 h<\/span>/)
  assert.doesNotMatch(cardOf(page, 'ask_done'), /askage/)
  assert.doesNotMatch(cardOf(page, 'ask_note'), /askage/)
})

test('approve all: the top button needs >= 2 open low-risk asks with a recommendation; high risk, no risk, no recommendation, answered and notes never count', async () => {
  const some = [
    lowAsk('ask_1'), lowAsk('ask_2'),
    lowAsk('ask_hi', { risk: 'high' }), lowAsk('ask_norisk', { risk: undefined }),
    lowAsk('ask_norec', { recommended: undefined }),
    autoDone('ask_done'),
    phoneAsk({ ask_id: 'ask_note', kind: 'info', group: 'info', question: 'FYI', risk: 'low', recommended: 0, options: ['x'] }),
  ]
  const a = openPage({ routes: hubOf({ asks: some }).routes, hash: '#/asks' })
  await until(() => a.text().includes('data-askcard="ask_1"'), 'list')
  assert.match(a.text(), /<button class="startbtn apvall" type="button" data-apvall="1">Approve all recommended \(2\)<\/button>/)
  assert.ok(a.text().indexOf('data-apvall') < a.text().indexOf('data-askcard="ask_1"'), 'on top of the list')
  const one = openPage({ routes: hubOf({ asks: [lowAsk('ask_1'), lowAsk('ask_hi', { risk: 'high' })] }).routes, hash: '#/asks' })
  await until(() => one.text().includes('data-askcard="ask_1"'), 'list')
  assert.doesNotMatch(one.text(), /apvall/, 'one eligible ask: no button')
})

test('approve all: the button opens a sheet listing each ask with its recommended option; Cancel posts nothing', async () => {
  const { routes } = hubOf({ asks: [
    lowAsk('ask_1', { about: 'Deploy docs', options: ['ship it', 'wait'], recommended: 0 }),
    lowAsk('ask_2', { options: ['a) one', 'b) two'], recommended: 1, question: 'Pick a number', project: '' }),
    lowAsk('ask_hi', { risk: 'high', about: 'Wipe the disk' }),
  ] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-apvall'), 'button')
  page.els.view.fire('click', tap('data-apvall', '1'))
  const t = page.text()
  const sheet = t.slice(t.indexOf('data-apvsheet'), t.indexOf('data-askcard="ask_1"'))
  assert.match(sheet, /Approve all recommended \(2\)\?/)
  assert.match(sheet, /Deploy docs<\/div><div class="apvopt">A\. ship it<\/div>/)
  assert.match(sheet, /Pick a number<\/div><div class="apvopt">B\. two<\/div>/, 'no about: the question stands in; the agent letter prefix is not doubled')
  assert.doesNotMatch(sheet, /Wipe the disk/, 'a high-risk ask is not listed')
  assert.match(sheet, /data-apvgo="1">Confirm<\/button>/)
  assert.match(sheet, /data-apvno="1">Cancel<\/button>/)
  assert.doesNotMatch(t, /data-apvall/, 'the button gives way to the sheet')
  page.els.view.fire('click', tap('data-apvno', '1'))
  assert.doesNotMatch(page.text(), /data-apvsheet/)
  assert.match(page.text(), /data-apvall/, 'back to the button')
  await sleep(30)
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0, 'Cancel posts nothing')
})

test('approve all: Confirm posts {decide:true} for each eligible ask only (no undo delay), the sheet closes, the cards become receipts', async () => {
  const { routes } = hubOf({ asks: [lowAsk('ask_1'), lowAsk('ask_2'), lowAsk('ask_hi', { risk: 'high' }), lowAsk('ask_norec', { recommended: undefined })] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-apvall'), 'button')
  page.els.view.fire('click', tap('data-apvall', '1'))
  page.els.view.fire('click', tap('data-apvgo', '1'))
  assert.doesNotMatch(page.text(), /data-apvsheet/, 'the sheet closes at once')
  await until(() => posts(page, '/v1/chat/asks/answer').length === 2, 'two POSTs')
  const sent = posts(page, '/v1/chat/asks/answer').map(c => c.body)
  assert.deepEqual(sent, [{ session: 'mobile', ask_id: 'ask_1', decide: true }, { session: 'mobile', ask_id: 'ask_2', decide: true }])
  await until(() => cardOf(page, 'ask_1').includes('Used recommendation A. yes') && cardOf(page, 'ask_2').includes('Used recommendation A. yes'), 'receipts')
  assert.match(page.toast(), /^Approved 2/)
  await sleep(30)
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 2, 'nothing else was answered')
  assert.doesNotMatch(page.text(), /data-apvall|data-apvsheet/, 'fewer than two left: no button')
})

test('approve all: a failed answer shows on its own card (asks.msg), the others still go through, the sheet is closed', async () => {
  const { s, routes } = hubOf({ asks: [lowAsk('ask_1'), lowAsk('ask_2'), lowAsk('ask_3')] })
  const wrapped = (path, call) => (path === '/v1/chat/asks/answer' && call.body.ask_id === 'ask_2' ? json(500, { error: 'boom', message: 'hub exploded' }) : routes(path, call))
  const page = openPage({ routes: wrapped, hash: '#/asks' })
  await until(() => page.text().includes('data-apvall'), 'button')
  page.els.view.fire('click', tap('data-apvall', '1'))
  page.els.view.fire('click', tap('data-apvgo', '1'))
  await until(() => posts(page, '/v1/chat/asks/answer').length === 3, 'three POSTs, in order')
  assert.deepEqual(posts(page, '/v1/chat/asks/answer').map(c => c.body.ask_id), ['ask_1', 'ask_2', 'ask_3'])
  await until(() => cardOf(page, 'ask_2').includes('hub exploded'), 'the error on its card')
  assert.doesNotMatch(cardOf(page, 'ask_1'), /dgmsg/)
  assert.match(cardOf(page, 'ask_2'), /<div class="dgmsg bad">hub exploded<\/div>/)
  assert.ok(cardOf(page, 'ask_2').includes('data-askdecide="ask_2"'), 'that ask is still open')
  assert.doesNotMatch(page.text(), /data-apvsheet/)
  assert.equal(s.asks.filter(a => a.status === 'answered').length, 2)
  await until(() => /^Approved 2/.test(page.toast()), 'the toast counts the good ones')
})

test('approve all: an ask waiting out the undo delay or in flight is left out', async () => {
  const { routes } = hubOf({ asks: [lowAsk('ask_1'), lowAsk('ask_2'), lowAsk('ask_3')] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-apvall'), 'button')
  assert.match(page.text(), /Approve all recommended \(3\)/)
  page.run("asks.pend['ask_1'] = { body: { decide: true } }; renderAsks()")
  assert.match(page.text(), /Approve all recommended \(2\)/)
  page.run("asks.busy['ask_2'] = true; renderAsks()")
  assert.doesNotMatch(page.text(), /data-apvall/, 'one left: no button')
})

// a document with a hidden flag whose visibilitychange listeners the test fires
const visDoc = () => {
  const doc = { hidden: false, listeners: {}, addEventListener(t, f) { (this.listeners[t] ??= []).push(f) } }
  doc.fire = t => { for (const f of doc.listeners[t] ?? []) f() }
  return doc
}

test('return digest: hidden >= 1 h then visible shows one top card "N waiting for you, M decided automatically"; tap dismisses it', async () => {
  const doc = visDoc()
  const T0 = NOW
  const { routes } = hubOf({ asks: [
    lowAsk('ask_o1', { risk: 'high' }), lowAsk('ask_o2'),
    autoDone('ask_auto1', { answered_at: T0 + 10 * MIN }),
    autoDone('ask_auto2', { answered_at: T0 + 20 * MIN }),
    autoDone('ask_old', { answered_at: T0 - 5 * MIN }),
    autoDone('ask_phone', { auto: false, answered_by: 'phone', answered_at: T0 + 20 * MIN }),
  ] })
  const page = openPage({ routes, hash: '#/asks', doc })
  clockAt(page, T0)
  await until(() => page.text().includes('data-askcard="ask_o2"'), 'list')
  assert.doesNotMatch(page.text(), /retcard/, 'no card on a cold start')
  doc.hidden = true; doc.fire('visibilitychange')
  clockAt(page, T0 + 61 * MIN)
  doc.hidden = false; doc.fire('visibilitychange')
  const t = page.text()
  assert.match(t, /<div class="askc retcard" data-retcard="1"[^>]*>2 waiting for you, 2 decided automatically<\/div>/)
  assert.ok(t.indexOf('data-retcard') < t.indexOf('data-askcard='), 'a top card')
  assert.equal((t.match(/data-retcard/g) || []).length, 1)
  page.els.view.fire('click', tap('data-retcard', '1'))
  assert.doesNotMatch(page.text(), /retcard/, 'tap dismisses')
  await sleep(30)
  assert.deepEqual(page.calls.filter(c => c.method === 'POST' && c.path.endsWith('answer')), [], 'in-app only: no answer was sent')
})

test('return digest: away less than 1 h shows nothing; N + M = 0 shows nothing; a second hide keeps the first away start', async () => {
  const doc = visDoc()
  const { routes } = hubOf({ asks: [lowAsk('ask_o1')] })
  const page = openPage({ routes, hash: '#/asks', doc })
  clockAt(page, NOW)
  await until(() => page.text().includes('data-askcard="ask_o1"'), 'list')
  doc.hidden = true; doc.fire('visibilitychange')
  clockAt(page, NOW + 59 * MIN)
  doc.hidden = false; doc.fire('visibilitychange')
  assert.doesNotMatch(page.text(), /retcard/, '59 min away: no digest')
  // two hides in a row (no show between): the hide time is the first
  doc.hidden = true; doc.fire('visibilitychange')
  clockAt(page, NOW + 100 * MIN)
  doc.fire('visibilitychange')
  clockAt(page, NOW + 130 * MIN)
  doc.hidden = false; doc.fire('visibilitychange')
  assert.match(page.text(), /1 waiting for you, 0 decided automatically/, 'away since minute 59: 71 min')
  // nothing waiting and nothing auto-decided: no card
  const none = openPage({ routes: hubOf({ asks: [] }).routes, hash: '#/asks', doc: visDoc() })
  none.run('retS.start = 1')
  await until(() => none.text().includes('Nothing waiting'), 'empty inbox')
  assert.doesNotMatch(none.text(), /retcard/, 'N + M = 0')
})

test('return digest: only the Inbox shows it (away from the Inbox the card waits there)', async () => {
  const doc = visDoc()
  const { routes } = hubOf({ asks: [lowAsk('ask_o1')] })
  const page = openPage({ routes, hash: '', doc })
  clockAt(page, NOW)
  doc.hidden = true; doc.fire('visibilitychange')
  clockAt(page, NOW + 2 * 60 * MIN)
  doc.hidden = false; doc.fire('visibilitychange')
  assert.doesNotMatch(page.text(), /retcard/, 'the home list has no digest card')
  assert.equal(page.run('retS.start'), NOW, 'but the away start is remembered')
  page.go('#/asks')
  await until(() => page.text().includes('data-askcard="ask_o1"'), 'Inbox')
  assert.match(page.text(), /1 waiting for you, 0 decided automatically/)
})

test('info card with ref: shows a Change button; it opens the Change form of the referenced ask (Answered unfolds), which reanswers', async () => {
  const { s, routes } = hubOf({ asks: [
    phoneAsk({ ask_id: 'ask_note', kind: 'info', group: 'info', question: 'Used recommendation B (no) after 15 min: Deploy?', ref: 'ask_auto' }),
    autoDone('ask_auto', { about: 'Deploy' }),
    phoneAsk({ ask_id: 'ask_note2', kind: 'info', group: 'info', question: 'Plain note' }),
  ] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askcard="ask_note"'), 'list')
  assert.match(cardOf(page, 'ask_note'), /<button class="askchg" type="button" data-askrefchange="ask_auto">Change<\/button>/)
  assert.doesNotMatch(cardOf(page, 'ask_note2'), /askrefchange/, 'a note without ref has no Change')
  assert.doesNotMatch(page.text(), /data-askreopt/, 'the Answered row is folded')
  page.els.view.fire('click', tap('data-askrefchange', 'ask_auto'))
  assert.match(page.text(), /data-askreopt="ask_auto\|0"/, 'the Change form of the referenced ask')
  assert.match(page.text(), /data-askresend="ask_auto"/)
  page.els.view.fire('click', tap('data-askreopt', 'ask_auto|0'))
  await until(() => posts(page, '/v1/chat/asks/reanswer').length === 1, 'reanswer POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/reanswer')[0].body, { session: 'mobile', ask_id: 'ask_auto', option: 0 })
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0, 'the A4 change flow, not the answer route')
  await until(() => s.asks.find(a => a.ask_id === 'ask_auto').answer_index === 0, 'changed on the hub')
})

test('info card with ref: a ref that is not on the list says so; a ref that is still open says so; hostile ref text is escaped', async () => {
  const { routes } = hubOf({ asks: [
    phoneAsk({ ask_id: 'ask_note', kind: 'info', group: 'info', question: 'n', ref: 'ask_missing' }),
    phoneAsk({ ask_id: 'ask_note2', kind: 'info', group: 'info', question: 'n2', ref: 'ask_open' }),
    phoneAsk({ ask_id: 'ask_note3', kind: 'info', group: 'info', question: 'n3', ref: '"><img src=x onerror=alert(1)>' }),
    lowAsk('ask_open'),
  ] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askcard="ask_note3"'), 'list')
  assert.doesNotMatch(page.text(), /<img/, 'escaped')
  assert.match(cardOf(page, 'ask_note3'), /data-askrefchange="&quot;&gt;&lt;img/)
  page.els.view.fire('click', tap('data-askrefchange', 'ask_missing'))
  assert.equal(page.toast(), 'That question is gone')
  page.els.view.fire('click', tap('data-askrefchange', 'ask_open'))
  assert.equal(page.toast(), 'That question is still open')
  assert.doesNotMatch(page.text(), /data-askreopt/)
})

test('hostile text: option and about in the Approve-all sheet are escaped', async () => {
  const { routes } = hubOf({ asks: [
    lowAsk('ask_1', { about: '<b>x</b>', options: ['<i>go</i>', 'no'], recommended: 0 }),
    lowAsk('ask_2', { about: '"><script>1</script>', options: ['a', '<u>b</u>'], recommended: 1 }),
  ] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-apvall'), 'button')
  page.els.view.fire('click', tap('data-apvall', '1'))
  const t = page.text()
  const sheet = t.slice(t.indexOf('data-apvsheet'), t.indexOf('data-askcard="ask_1"'))
  assert.doesNotMatch(sheet, /<b>|<i>|<u>|<script/)
  assert.match(sheet, /&lt;b&gt;x&lt;\/b&gt;/)
  assert.match(sheet, /A\. &lt;i&gt;go&lt;\/i&gt;/)
})

test('versions and styles: page and worker carry the same date version; the new classes have CSS', () => {
  const app = /var APP_VERSION = '([^']+)'/.exec(chatPage())
  assert.match(app[1], /^\d{4}-\d{2}-\d{2}-\d+$/)
  assert.equal(/var SW_VERSION = '([^']+)'/.exec(CHAT_SW)[1], app[1])
  for (const c of ['.askauto', '.askage', '.retcard', '.apvall', '.apvsheet']) assert.ok(chatAppCss().includes(c), `${c} styled`)
})

test('approve all: while one run is going the button is gone, so a second run cannot start (no repeated POSTs)', async () => {
  const { s, routes } = hubOf({ asks: [lowAsk('ask_1'), lowAsk('ask_2'), lowAsk('ask_3')] })
  let release
  const gate = new Promise(r => { release = r })
  let first = true
  const gated = async (path, call) => {
    if (path === '/v1/chat/asks/answer' && first) { first = false; await gate }
    return routes(path, call)
  }
  const page = openPage({ routes: gated, hash: '#/asks' })
  await until(() => page.text().includes('data-apvall'), 'button')
  page.els.view.fire('click', tap('data-apvall', '1'))
  page.els.view.fire('click', tap('data-apvgo', '1'))
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'first POST held')
  assert.doesNotMatch(page.text(), /data-apvall/, 'no second Approve-all while the first runs')
  page.els.view.fire('click', tap('data-apvall', '1'))
  page.els.view.fire('click', tap('data-apvgo', '1'))
  release()
  await until(() => s.asks.every(a => a.status === 'answered'), 'all answered')
  await sleep(30)
  assert.deepEqual(posts(page, '/v1/chat/asks/answer').map(c => c.body.ask_id), ['ask_1', 'ask_2', 'ask_3'])
})

test('approve all: a sheet left open while its asks vanish does not reappear for a later ask', async () => {
  const { s, routes } = hubOf({ asks: [lowAsk('ask_1'), lowAsk('ask_2')] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-apvall'), 'button')
  page.els.view.fire('click', tap('data-apvall', '1'))
  assert.match(page.text(), /data-apvsheet/)
  page.run("asks.list = []; renderAsks()")
  assert.doesNotMatch(page.text(), /data-apvsheet/)
  page.run("asks.list = [" + JSON.stringify(lowAsk('ask_9')) + ", " + JSON.stringify(lowAsk('ask_8')) + "]; renderAsks()")
  assert.doesNotMatch(page.text(), /data-apvsheet/, 'no sheet pops up unprompted')
  assert.match(page.text(), /data-apvall/, 'the plain button is back')
  assert.ok(s)
})

test('return digest: the hide time is kept in localStorage; a cold start after >= 1 h away shows the digest, one under 1 h does not', async () => {
  const doc = visDoc()
  const page = openPage({ routes: hubOf({ asks: [lowAsk('ask_o2')] }).routes, hash: '#/asks', doc })
  clockAt(page, NOW)
  doc.hidden = true; doc.fire('visibilitychange')
  assert.equal(page.store.agentMeshAway, String(NOW), 'the hide time is stored')
  doc.hidden = false; doc.fire('visibilitychange')
  assert.equal(page.store.agentMeshAway, undefined, 'and cleared once shown')
  const asks = () => [lowAsk('ask_o2'), autoDone('ask_auto1', { answered_at: Date.now() - 30 * MIN })]
  const cold = openPage({ routes: hubOf({ asks: asks() }).routes, hash: '#/asks', seed: { agentMeshAway: String(Date.now() - 2 * 60 * MIN) } })
  await until(() => cold.text().includes('data-askcard="ask_o2"'), 'list')
  assert.match(cold.text(), /data-retcard="1"[^>]*>1 waiting for you, 1 decided automatically/)
  assert.equal(cold.store.agentMeshAway, undefined, 'the stored time is used once')
  const warm = openPage({ routes: hubOf({ asks: asks() }).routes, hash: '#/asks', seed: { agentMeshAway: String(Date.now() - 10 * MIN) } })
  await until(() => warm.text().includes('data-askcard="ask_o2"'), 'list')
  assert.doesNotMatch(warm.text(), /retcard/)
})
