// An answered ask card has a lifetime (docs/MOBILE.md "Asks"): after the answer was accepted its receipt line (with Change) stays
// ASK_RECEIPT_MS, then it is dismissed WITHOUT a route change: it leaves the in-chat feed, and in the Inbox it moves from the top
// into the collapsed Answered group. An ask answered / auto-picked / consumed / withdrawn elsewhere leaves on the stream frame.
// The page script runs against a DOM shim, a scripted fake hub and a manual clock, like test/mobile-ask-ux-ui.test.js.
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

// `fire('askJustExpire')` runs the newest pending receipt-lifetime timer; every other timer the page schedules is kept and never run.
function clock() {
  let id = 0
  const timers = []
  return {
    timers,
    set: (fn, ms) => { const t = { id: ++id, fn, src: String(fn), ms, cleared: false, ran: false }; timers.push(t); return t.id },
    clear: n => { const t = timers.find(x => x.id === n); if (t) t.cleared = true },
    pending: sub => timers.filter(t => t.src.includes(sub) && !t.cleared && !t.ran),
    fire: sub => {
      const t = timers.filter(x => x.src.includes(sub) && !x.cleared && !x.ran).pop()
      assert.ok(t, `a pending timer matching ${sub}`)
      t.ran = true; t.fn()
      return t
    },
  }
}

function openPage({ hash, routes, tm }) {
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
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: tm.set, clearTimeout: tm.clear,
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  vm.runInContext('ASK_UNDO_MS = 0', ctx)      // answer at once; the undo delay has its own test file
  return { els, calls, doc: ctx.document, run: c => vm.runInContext(c, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML }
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
const answerFields = (a, idx, extra = {}) => Object.assign(a, { group: 'answered', status: 'answered', answer: a.options[idx], answer_index: idx, answer_picked: true, answer_letter: String.fromCharCode(65 + idx), answer_option: a.options[idx], ...extra })

// one fake hub for the Inbox and for the chat with pc/dev; `s.asks` is mutable (another device answers by editing it)
function hubOf(asks) {
  const s = { asks }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [{ address: 'pc/dev', node: 'pc', session: 'dev', online: true, last_seen: 1 }] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      case '/v1/chat/thread': return json(200, { entries: [{ id: 'm1', dir: 'in', at: 1790000000000, text: 'hello there', state: 'read' }] })
      case '/v1/chat/activity': return json(200, { peer: 'pc/dev', events: [], last_seq: 0, head_seq: 0, status: null })
      case '/v1/chat/agents': return json(200, { peer: 'pc/dev', agents: [], running: 0 })
      case '/v1/chat/asks': return json(200, { asks: s.asks, counts: countsOf(s.asks) })
      case '/v1/chat/asks/count': return json(200, countsOf(s.asks))
      case '/v1/chat/asks/answer': {
        const a = s.asks.find(x => x.ask_id === c.body.ask_id)
        if (!a) return json(404, { error: 'not_found' })
        const idx = c.body.decide ? a.recommended : (c.body.option ?? null)
        answerFields(a, idx, { answered_by: 'phone:phone', deferred: !!c.body.decide })
        return json(200, { ok: true, ask: a, counts: countsOf(s.asks) })
      }
      case '/v1/chat/asks/reanswer': {
        const a = s.asks.find(x => x.ask_id === c.body.ask_id)
        if (!a) return json(404, { error: 'not_found' })
        answerFields(a, c.body.option)
        return json(200, { ok: true, ask: a, counts: countsOf(s.asks), notified: false })
      }
      default: return undefined
    }
  }
  return { s, routes }
}
const frame = (page, event, id) => page.run(`onAskFrame('event: ask\\ndata: ' + JSON.stringify({ event: '${event}', ask: { ask_id: '${id}' }, counts: {} }))`)
const CHAT = '#/peer/pc%2Fdev'
const mine = (o = {}) => phoneAsk({ ask_id: 'ask_mine', question: 'Merge it?', options: ['yes', 'no'], recommended: 0, ...o })

async function chatWith(asks) {
  const tm = clock()
  const { s, routes } = hubOf(asks)
  const page = openPage({ routes, hash: CHAT, tm })
  await until(() => page.text().includes('Merge it?'), 'the ask in the feed')
  return { tm, s, page }
}
async function inboxWith(asks) {
  const tm = clock()
  const { s, routes } = hubOf(asks)
  const page = openPage({ routes, hash: '#/asks', tm })
  await until(() => page.text().includes('Merge it?'), 'the ask in the Inbox')
  return { tm, s, page }
}

// ---- in-chat ----

test('(a) in-chat: a tap answers, the receipt shows, and after the lifetime the card is gone without a route change', async () => {
  const { tm, page } = await chatWith([mine()])
  page.els.view.fire('click', tap('data-askopt', 'ask_mine|1'))
  await until(() => page.text().includes('<span class="recpt">Picked B. no</span>'), 'the receipt')
  assert.match(page.text(), /data-askchange="ask_mine"/)
  assert.equal(tm.pending('askJustExpire').length, 1, 'the lifetime timer runs')
  assert.equal(tm.pending('askJustExpire')[0].ms, 8000)
  tm.fire('askJustExpire')
  assert.doesNotMatch(page.text(), /Merge it\?|recpt|data-askchange/, 'the card left the feed')
  assert.match(page.text(), /hello there/, 'the feed itself is still drawn')
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 1)
})

test('(b) in-chat: not dismissed while the Change form is open; dismissed after it closes', async () => {
  const { tm, page } = await chatWith([mine()])
  page.els.view.fire('click', tap('data-askopt', 'ask_mine|1'))
  await until(() => page.text().includes('<span class="recpt">'), 'the receipt')
  page.els.view.fire('click', tap('data-askchange', 'ask_mine'))
  assert.match(page.text(), /data-askreopt="ask_mine\|0"/, 'the Change form is open')
  tm.fire('askJustExpire')
  assert.match(page.text(), /data-askreopt="ask_mine\|0"/, 'still there while the form is open')
  assert.equal(tm.pending('askJustExpire').length, 1, 'looks again later')
  page.els.view.fire('click', tap('data-askchange', 'ask_mine'))      // the same button closes the form
  assert.doesNotMatch(page.text(), /data-askreopt/)
  tm.fire('askJustExpire')
  assert.doesNotMatch(page.text(), /Merge it\?/, 'dismissed once the form is closed')
})

test('(b2) in-chat: a successful Change restarts the lifetime', async () => {
  const { tm, page } = await chatWith([mine()])
  page.els.view.fire('click', tap('data-askopt', 'ask_mine|1'))
  await until(() => page.text().includes('Picked B. no'), 'the receipt')
  page.els.view.fire('click', tap('data-askchange', 'ask_mine'))
  page.els.view.fire('click', tap('data-askreopt', 'ask_mine|0'))
  await until(() => page.text().includes('Picked A. yes'), 'the new receipt')
  assert.equal(tm.pending('askJustExpire').length, 1, 'a fresh lifetime timer')
  assert.match(page.text(), /Merge it\?/)
  tm.fire('askJustExpire')
  assert.doesNotMatch(page.text(), /Merge it\?/)
})

test('(c) in-chat: an ask answered on another device leaves the feed on the stream frame, no route change', async () => {
  const { s, page } = await chatWith([mine()])
  answerFields(s.asks[0], 1, { answered_by: 'phone:other' })
  frame(page, 'answered', 'ask_mine')
  await until(() => !page.text().includes('Merge it?'), 'the card left')
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0)
})

test('(d) in-chat: "You decide" shows "Used recommendation" and is dismissed the same way', async () => {
  const { tm, page } = await chatWith([mine()])
  page.els.view.fire('click', tap('data-askdecide', 'ask_mine'))
  await until(() => page.text().includes('Used recommendation A. yes'), 'the deferred receipt')
  tm.fire('askJustExpire')
  assert.doesNotMatch(page.text(), /Merge it\?|Used recommendation/)
})

test('(e) in-chat: an auto pick, a withdrawn ask and a consumed one leave the feed', async () => {
  const { tm, s, page } = await chatWith([mine(), mine({ ask_id: 'ask_w', question: 'Withdrawn one?', created_at: 1790000000100 }), mine({ ask_id: 'ask_c', question: 'Consumed one?', created_at: 1790000000200 })])
  await until(() => page.text().includes('Consumed one?'), 'all three')
  answerFields(s.asks[0], 0, { answered_by: 'auto', auto: true, deferred: true })
  frame(page, 'answered', 'ask_mine')
  await until(() => !page.text().includes('Merge it?'), 'the auto pick left')
  frame(page, 'withdrawn', 'ask_w')
  assert.doesNotMatch(page.text(), /Withdrawn one\?/, 'withdrawn left')
  answerFields(s.asks[2], 0, { status: 'consumed' })
  frame(page, 'consumed', 'ask_c')
  await until(() => !page.text().includes('Consumed one?'), 'consumed (answered elsewhere) left')
  assert.equal(tm.pending('askJustExpire').length, 0)
})

test('(e2) in-chat: an ask we answered that the agent then consumed is dismissed when its lifetime ends', async () => {
  const { tm, s, page } = await chatWith([mine()])
  page.els.view.fire('click', tap('data-askopt', 'ask_mine|1'))
  await until(() => page.text().includes('Picked B. no'), 'the receipt')
  s.asks[0].status = 'consumed'
  frame(page, 'consumed', 'ask_mine')
  await sleep(50)
  assert.match(page.text(), /Picked B\. no/, 'the receipt stays for its lifetime')
  tm.fire('askJustExpire')
  assert.doesNotMatch(page.text(), /Merge it\?/)
})

test('in-chat: leaving the route collapses the receipt at once and stops the timer', async () => {
  const { tm, page } = await chatWith([mine()])
  page.els.view.fire('click', tap('data-askopt', 'ask_mine|1'))
  await until(() => page.text().includes('Picked B. no'), 'the receipt')
  page.go('')
  await until(() => page.text().includes('data-asks="1"'), 'home')
  assert.equal(tm.pending('askJustExpire').length, 0, 'the lifetime timer is cleared')
  assert.equal(page.run('Object.keys(asks.just).length'), 0)
})

// ---- Inbox ----

test('(f) Inbox: answered from the Inbox -> the receipt at the top, after the lifetime it sits in Answered, no re-entry', async () => {
  const { tm, page } = await inboxWith([mine(), mine({ ask_id: 'ask_other', question: 'Another open one?', created_at: 1790000000100 })])
  page.els.view.fire('click', tap('data-askopt', 'ask_mine|1'))
  await until(() => page.text().includes('<span class="recpt">Picked B. no</span>'), 'the receipt')
  assert.ok(page.text().indexOf('Picked B. no') < page.text().indexOf('Open questions'), 'the receipt is above the open group')
  assert.doesNotMatch(page.text(), /data-askans="1"/)
  tm.fire('askJustExpire')
  assert.match(page.text(), /data-askans="1"[^>]*>[\s\S]*Answered \(1\)/, 'the Answered group now holds it')
  assert.doesNotMatch(page.text(), /recpt|Merge it\?/, 'collapsed: no receipt at the top any more')
  assert.match(page.text(), /Another open one\?/)
  // it is still reachable: open Answered -> receipt + Change
  page.els.view.fire('click', tap('data-askans', '1'))
  assert.match(page.text(), /<span class="recpt">Picked B\. no<\/span>/)
  assert.match(page.text(), /data-askchange="ask_mine"/)
})

test('(f2) Inbox: the Change form keeps the receipt at the top; it moves to Answered once the form is closed', async () => {
  const { tm, page } = await inboxWith([mine()])
  page.els.view.fire('click', tap('data-askopt', 'ask_mine|1'))
  await until(() => page.text().includes('Picked B. no'), 'the receipt')
  page.els.view.fire('click', tap('data-askchange', 'ask_mine'))
  tm.fire('askJustExpire')
  assert.match(page.text(), /data-askreopt="ask_mine\|0"/)
  page.els.view.fire('click', tap('data-askchange', 'ask_mine'))
  tm.fire('askJustExpire')
  assert.match(page.text(), /Answered \(1\)/)
  assert.doesNotMatch(page.text(), /data-askreopt/)
})

test('(c-inbox) Inbox: an ask answered on another device goes to Answered on the frame, not to the top', async () => {
  const { s, page } = await inboxWith([mine()])
  answerFields(s.asks[0], 1, { answered_by: 'phone:other' })
  frame(page, 'answered', 'ask_mine')
  await until(() => page.text().includes('Answered (1)'), 'moved to Answered')
  assert.doesNotMatch(page.text(), /Merge it\?|recpt/, 'not shown at the top')
})

test('(e-inbox) Inbox: an auto pick and a consumed ask go to Answered on the frame; a withdrawn one is greyed without options', async () => {
  const { s, page } = await inboxWith([mine(), mine({ ask_id: 'ask_w', question: 'Withdrawn one?', created_at: 1790000000100 }), mine({ ask_id: 'ask_c', question: 'Consumed one?', created_at: 1790000000200 })])
  await until(() => page.text().includes('Consumed one?'), 'all three')
  answerFields(s.asks[0], 0, { answered_by: 'auto', auto: true, deferred: true })
  frame(page, 'answered', 'ask_mine')
  await until(() => page.text().includes('Answered (1)'), 'the auto pick moved to Answered')
  assert.doesNotMatch(page.text(), /Merge it\?/)
  answerFields(s.asks[2], 0, { status: 'consumed' })
  frame(page, 'consumed', 'ask_c')
  await until(() => page.text().includes('Answered (2)'), 'consumed moved to Answered')
  assert.doesNotMatch(page.text(), /Consumed one\?/)
  frame(page, 'withdrawn', 'ask_w')
  assert.match(page.text(), /class="askc off"[^>]*data-askcard="ask_w"/)
  assert.doesNotMatch(page.text(), /data-askopt="ask_w\|/, 'a withdrawn card offers no answer')
})

// ---- Inbox: withdrawn / expired / dropped cards leave after their lifetime (askGoneExpire), no route change ----

const goneTimers = tm => tm.pending('askGoneExpire')
const fireAllGone = tm => goneTimers(tm).forEach(t => { t.ran = true; t.fn() })
const greyed = (page, id) => new RegExp(`class="askc off"[^>]*data-askcard="${id}"`).test(page.text())
const other = () => mine({ ask_id: 'ask_other', question: 'Another open one?', created_at: 1790000000100 })

test('(g) Inbox: a withdrawn card is greyed on the frame, then leaves after the lifetime without a route change; the others stay', async () => {
  const { tm, s, page } = await inboxWith([mine(), other()])
  s.asks = s.asks.filter(a => a.ask_id !== 'ask_mine')
  frame(page, 'withdrawn', 'ask_mine')
  assert.ok(greyed(page, 'ask_mine'), 'greyed right after the frame')
  assert.equal(goneTimers(tm).length, 1, 'one lifetime timer')
  assert.equal(goneTimers(tm)[0].ms, page.run('ASK_GONE_MS'))
  fireAllGone(tm)
  assert.doesNotMatch(page.text(), /Merge it\?|askc off/, 'gone')
  assert.match(page.text(), /Another open one\?/)
  assert.match(page.text(), /Open questions \(1\)/)
  // a list read afterwards does not bring it back
  await page.run('loadAsks(true)')
  assert.doesNotMatch(page.text(), /Merge it\?/)
})

test('(g2) Inbox: an expired card likewise; a 409 ask_closed reply greys the card and it leaves the same way', async () => {
  const { tm, s, page } = await inboxWith([mine(), other()])
  s.asks = s.asks.filter(a => a.ask_id !== 'ask_mine')
  frame(page, 'expired', 'ask_mine')
  assert.ok(greyed(page, 'ask_mine'))
  assert.match(page.text(), /<span class="dgb">expired<\/span>/)
  fireAllGone(tm)
  assert.doesNotMatch(page.text(), /Merge it\?/)
})

test('(g2b) Inbox: a 409 ask_closed reply to an answer greys the card and it leaves after the lifetime', async () => {
  const tm = clock()
  const { routes } = hubOf([mine(), other()])
  const page = openPage({ routes: (p, c) => (p === '/v1/chat/asks/answer' ? json(409, { error: 'ask_closed' }) : routes(p, c)), hash: '#/asks', tm })
  await until(() => page.text().includes('Merge it?'), 'the ask in the Inbox')
  page.els.view.fire('click', tap('data-askopt', 'ask_mine|1'))
  await until(() => greyed(page, 'ask_mine'), 'greyed')
  assert.match(page.text(), /This question is closed/)
  fireAllGone(tm)
  assert.doesNotMatch(page.text(), /Merge it\?/)
  assert.match(page.text(), /Another open one\?/)
})

test('(g3) Inbox: a note or an ask that dropped out of the hub list (asks.keep) is greyed/kept, then leaves after the lifetime', async () => {
  const note = phoneAsk({ ask_id: 'ask_note', kind: 'info', group: 'info', question: 'A note', options: [], created_at: 1790000000200 })
  const { tm, s, page } = await inboxWith([mine(), other(), note])
  s.asks = s.asks.filter(a => a.ask_id !== 'ask_note' && a.ask_id !== 'ask_other')
  await page.run('loadAsks(true)')
  assert.match(page.text(), /A note/, 'kept on screen after the list dropped it')
  assert.match(page.text(), /Another open one\?/)
  assert.equal(goneTimers(tm).length, 2, 'a timer per dropped card')
  fireAllGone(tm)
  assert.doesNotMatch(page.text(), /A note|Another open one\?/)
  assert.match(page.text(), /Merge it\?/, 'the live card stays')
})

test('(g4) Inbox: not hidden while the owner types, the Change form is open or an answer is sending; looked at again later', async () => {
  const { tm, s, page } = await inboxWith([mine(), other()])
  s.asks = []
  frame(page, 'withdrawn', 'ask_mine')
  frame(page, 'withdrawn', 'ask_other')
  // typing in an answer box
  page.doc.activeElement = { getAttribute: a => (a === 'data-asktext' ? 'ask_other' : null) }
  fireAllGone(tm)
  assert.ok(greyed(page, 'ask_mine') || greyed(page, 'ask_other'), 'still on screen while typing')
  assert.ok(goneTimers(tm).length >= 1, 'looked at again')
  assert.equal(goneTimers(tm)[0].ms, page.run('ASK_RECEIPT_RECHECK'))
  page.doc.activeElement = null
  // an answer in flight, then the Change form
  page.run(`asks.busy['ask_mine'] = true`)
  fireAllGone(tm)
  assert.ok(greyed(page, 'ask_mine'), 'busy: kept')
  page.run(`delete asks.busy['ask_mine']; asks.change['ask_mine'] = true`)
  fireAllGone(tm)
  assert.ok(greyed(page, 'ask_mine'), 'Change form open: kept')
  page.run(`delete asks.change['ask_mine']`)
  for (let i = 0; i < 4 && goneTimers(tm).length; i++) fireAllGone(tm)
  assert.doesNotMatch(page.text(), /Merge it\?|Another open one\?|askc off/, 'gone once the card is not in use')
})

test('(g5) Inbox: a hidden ask comes back when it is open again (a new frame with status open), and the lifetime timers stop on a route change', async () => {
  const { tm, s, page } = await inboxWith([mine()])
  const was = s.asks[0]
  s.asks = []
  frame(page, 'withdrawn', 'ask_mine')
  fireAllGone(tm)
  assert.doesNotMatch(page.text(), /Merge it\?/)
  s.asks = [was]
  page.run(`onAskFrame('event: ask\\ndata: ' + JSON.stringify({ event: 'posted', ask: { ask_id: 'ask_mine', status: 'open', kind: 'ask' }, counts: {} }))`)
  await until(() => page.text().includes('Merge it?'), 'back')
  assert.doesNotMatch(page.text(), /askc off/, 'a live card, not greyed')
  // a pending lifetime timer is stopped when the route changes
  s.asks = []
  frame(page, 'expired', 'ask_mine')
  assert.equal(goneTimers(tm).length, 1)
  page.go('')
  assert.equal(goneTimers(tm).length, 0, 'cleared by route()')
})

test('(g6) Inbox: moving between the Inbox tab and a tapped ask keeps the lifetime of a greyed card', async () => {
  const { tm, s, page } = await inboxWith([mine(), other()])
  s.asks = s.asks.filter(a => a.ask_id !== 'ask_mine')
  frame(page, 'withdrawn', 'ask_mine')
  page.go('#/asks/ask_other')
  assert.ok(goneTimers(tm).length >= 1, 'timer restarted for the greyed card')
  fireAllGone(tm)
  assert.doesNotMatch(page.text(), /Merge it\?/)
})

test('(h) in-chat: a withdrawn ask leaves the feed at once and starts no Inbox lifetime timer; the Inbox entered later is a fresh list', async () => {
  const { tm, s, page } = await chatWith([mine()])
  s.asks = []
  frame(page, 'withdrawn', 'ask_mine')
  await until(() => !page.text().includes('Merge it?'), 'left the feed')
  assert.equal(goneTimers(tm).length, 0)
  frame(page, 'expired', 'ask_mine')
  assert.equal(goneTimers(tm).length, 0)
  assert.match(page.text(), /hello there/, 'the feed itself is intact')
  page.go('#/asks')
  await until(() => page.text().includes('Nothing waiting'), 'a fresh Inbox: no leftover card')
})

test('(i) Inbox: a consumed ask (answered elsewhere, the agent used it) goes to Answered on the frame; once the list drops it, it leaves after the lifetime', async () => {
  const { tm, s, page } = await inboxWith([mine(), other()])
  answerFields(s.asks[0], 0, { status: 'consumed', answered_by: 'phone:other' })
  frame(page, 'consumed', 'ask_mine')
  await until(() => page.text().includes('Answered (1)'), 'in Answered')
  assert.doesNotMatch(page.text(), /Merge it\?|recpt/, 'not at the top')
  assert.equal(goneTimers(tm).length, 0, 'still in the hub list: no timer')
  s.asks = s.asks.filter(a => a.ask_id !== 'ask_mine')
  await page.run('loadAsks(true)')
  assert.match(page.text(), /Answered \(1\)/, 'kept for the lifetime')
  fireAllGone(tm)
  assert.doesNotMatch(page.text(), /Answered \(/)
  assert.match(page.text(), /Another open one\?/)
})
