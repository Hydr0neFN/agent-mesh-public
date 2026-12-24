// In-chat ask (docs/MOBILE.md "Asks"): the open asks of the session whose chat is on screen show in place at the end of its
// feed, with the Inbox's own card and answer path; and the ask push is never held back because the chat is open (hub side and
// service worker side). The page script runs against a DOM shim and a scripted fake hub, like test/mobile-asks-ui.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import http from 'node:http'
import crypto from 'node:crypto'
import { chatPage, chatAppJs, CHAT_SW } from '../hub/chat.js'
import { decryptPayload } from '../hub/push.js'
import { startHub } from './helpers.js'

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
const typed = (id, value) => ({ target: { getAttribute: a => (a === 'data-asktext' ? id : null), value } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// A manual timer: `fire('askJustExpire')` runs the newest pending timer whose source mentions it (the receipt lifetime of an answered card).
function clock() {
  let id = 0
  const timers = []
  return {
    set: (fn) => { const t = { id: ++id, fn, src: String(fn), cleared: false, ran: false }; timers.push(t); return t.id },
    clear: n => { const t = timers.find(x => x.id === n); if (t) t.cleared = true },
    fire: sub => {
      const t = timers.filter(x => x.src.includes(sub) && !x.cleared && !x.ran).pop()
      assert.ok(t, `a pending timer matching ${sub}`)
      t.ran = true; t.fn()
    },
  }
}

function openPage({ hash = '', routes, ctxExtra = {} }) {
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
  const st = { active: null }      // document.activeElement
  const ctx = vm.createContext({
    document: { get activeElement() { return st.active }, getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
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
  vm.runInContext('ASK_UNDO_MS = 0', ctx)      // these tests answer at once; the undo delay has its own test file
  return { els, calls, st, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML }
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

// the fake hub of one chat with pc/dev (and the ask routes of the Inbox); `s.asks` is mutable
function hubOf(asks) {
  const s = { asks, answerReply: null }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [{ address: 'pc/dev', node: 'pc', session: 'dev', online: true, last_seen: 1 }] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/thread': return json(200, { entries: [{ id: 'm1', dir: 'in', at: 1790000000000, text: 'hello there', state: 'read' }] })
      case '/v1/chat/activity': return json(200, { peer: 'pc/dev', events: [], last_seq: 0, head_seq: 0, status: null })
      case '/v1/chat/agents': return json(200, { peer: 'pc/dev', agents: [], running: 0 })
      case '/v1/chat/asks': return json(200, { asks: s.asks, counts: countsOf(s.asks) })
      case '/v1/chat/asks/count': return json(200, countsOf(s.asks))
      case '/v1/chat/asks/answer': {
        if (s.answerReply) return s.answerReply(c.body)
        const a = s.asks.find(x => x.ask_id === c.body.ask_id)
        if (!a) return json(404, { error: 'not_found' })
        Object.assign(a, { group: 'answered', status: 'answered', answer: c.body.text ?? a.options[c.body.option], answered_by: 'phone:phone' })
        return json(200, { ok: true, ask: a, counts: countsOf(s.asks) })
      }
      default: return undefined
    }
  }
  return { s, routes }
}
const posts = (page, path) => page.calls.filter(c => c.method === 'POST' && c.path === path)

test('in-chat: the open ask of the viewed session shows under the feed with the Inbox card (options, free text, header chip); other sessions asks and notes do not', async () => {
  const { routes } = hubOf([
    phoneAsk({ ask_id: 'ask_mine', question: 'Merge it?', options: ['yes', 'no'], allow_free_text: true, blocking: true, group: 'blocking', context: ['ci green'] }),
    phoneAsk({ ask_id: 'ask_other', question: 'Other session question', from: 'pc/docs', from_session: 'docs' }),
    phoneAsk({ ask_id: 'ask_note', kind: 'info', group: 'info', question: 'A note from dev' }),
    phoneAsk({ ask_id: 'ask_done', group: 'answered', status: 'answered', question: 'Old dev question', answer: 'x', answered_by: 'phone:phone' }),
  ])
  const page = openPage({ routes, hash: '#/peer/pc%2Fdev' })
  await until(() => page.text().includes('Merge it?'), 'the ask in the feed')
  const v = page.text()
  assert.ok(v.indexOf('hello there') < v.indexOf('Merge it?'), 'the ask comes after the messages (end of the feed)')
  assert.match(v, /<div class="askh"><span class="achip k\d"><i><\/i><span>pc\/dev<\/span><\/span>/, 'same header chip as the Inbox')
  assert.match(v, /data-askopt="ask_mine\|0"[^>]*>yes<\/button>/)
  assert.match(v, /data-askopt="ask_mine\|1"[^>]*>no<\/button>/)
  assert.match(v, /data-asktext="ask_mine"/)
  assert.match(v, /data-asksend="ask_mine"/)
  assert.match(v, /ci green/)
  assert.doesNotMatch(v, /Other session question|A note from dev|Old dev question/, 'only the open asks of this session')
  assert.equal(page.els.composer.hidden, false, 'the composer stays')
})

test('in-chat: a tap on an option answers through the Inbox endpoint (POST /v1/chat/asks/answer { ask_id, option }) and the card becomes its receipt line (no options, Change offered)', async () => {
  const tm = clock()
  const { s, routes } = hubOf([phoneAsk({ ask_id: 'ask_mine', question: 'Merge it?', options: ['yes', 'no'] })])
  const page = openPage({ routes, hash: '#/peer/pc%2Fdev', ctxExtra: { setTimeout: tm.set, clearTimeout: tm.clear } })
  await until(() => page.text().includes('Merge it?'), 'the ask')
  page.els.view.fire('click', tap('data-askopt', 'ask_mine|1'))
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'the answer post')
  assert.deepEqual(posts(page, '/v1/chat/asks/answer')[0].body, { session: 'mobile', ask_id: 'ask_mine', option: 1 })
  await until(() => !page.text().includes('data-askopt="ask_mine|1"') && page.text().includes('<span class="recpt">Answered: no</span>'), 'the card is a receipt line')
  assert.match(page.text(), /data-askchange="ask_mine"/)
  assert.equal(s.asks[0].answer, 'no')
  assert.match(page.text(), /hello there/, 'the feed itself is still drawn (not the Inbox)')
  assert.doesNotMatch(page.text(), /Needs an answer|Inbox/)
  tm.fire('askJustExpire')
  assert.doesNotMatch(page.text(), /Merge it\?|recpt/, 'after the receipt lifetime the card is gone from the feed, without a route change')
  assert.match(page.text(), /hello there/)
})

test('in-chat: typed text answers with { ask_id, text }; an empty answer is refused on the card; the draft survives a redraw', async () => {
  const { routes } = hubOf([phoneAsk({ ask_id: 'ask_mine', question: 'Name?', allow_free_text: true })])
  const page = openPage({ routes, hash: '#/peer/pc%2Fdev' })
  await until(() => page.text().includes('Name?'), 'the ask')
  page.els.view.fire('click', tap('data-asksend', 'ask_mine'))
  assert.match(page.text(), /Type an answer first/)
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0)
  page.els.view.fire('input', typed('ask_mine', 'Plan B'))
  page.run('renderPeer()')
  assert.match(page.text(), /<textarea[^>]*data-asktext="ask_mine"[^>]*>Plan B<\/textarea>/, 'the draft is kept when the feed is drawn again')
  page.els.view.fire('click', tap('data-asksend', 'ask_mine'))
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'the answer post')
  assert.deepEqual(posts(page, '/v1/chat/asks/answer')[0].body, { session: 'mobile', ask_id: 'ask_mine', text: 'Plan B' })
  await until(() => !page.text().includes('data-asktext="ask_mine"') && page.text().includes('<span class="recpt">Answered: Plan B</span>'), 'the card is a receipt line')
})

test('in-chat: Send tapped while the answer box still has the keyboard (iOS keeps the focus on a button tap): the answered card still turns into its receipt line', async () => {
  const { routes } = hubOf([phoneAsk({ ask_id: 'ask_mine', question: 'Name?', allow_free_text: true })])
  const page = openPage({ routes, hash: '#/peer/pc%2Fdev' })
  await until(() => page.text().includes('Name?'), 'the ask')
  page.els.view.fire('input', typed('ask_mine', 'Plan B'))
  page.st.active = { getAttribute: a => (a === 'data-asktext' ? 'ask_mine' : null) }
  page.els.view.fire('click', tap('data-asksend', 'ask_mine'))
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'the answer post')
  assert.deepEqual(posts(page, '/v1/chat/asks/answer')[0].body, { session: 'mobile', ask_id: 'ask_mine', text: 'Plan B' })
  await until(() => !page.text().includes('data-asktext="ask_mine"') && page.text().includes('<span class="recpt">Answered: Plan B</span>'), 'the card is a receipt line although the box has the focus')
})

test('in-chat: an ask that was answered elsewhere, expired or withdrawn leaves the feed; a closed answer reply too', async () => {
  const { s, routes } = hubOf([phoneAsk({ ask_id: 'ask_a', question: 'First?', options: ['x'] }), phoneAsk({ ask_id: 'ask_b', question: 'Second?', options: ['x'], created_at: 1790000000500 })])
  const page = openPage({ routes, hash: '#/peer/pc%2Fdev' })
  await until(() => page.text().includes('Second?'), 'both asks')
  assert.ok(page.text().indexOf('First?') < page.text().indexOf('Second?'), 'newest last')
  // answered on another device: the next list read drops it
  s.asks[0].status = 'answered'; s.asks[0].group = 'answered'; s.asks[0].answer = 'x'
  await page.run('loadAsks(true)')
  assert.doesNotMatch(page.text(), /First\?/)
  assert.match(page.text(), /Second\?/)
  // the ask stream says it is closed
  page.run(`onAskFrame('event: ask\\ndata: ' + JSON.stringify({ event: 'withdrawn', ask: { ask_id: 'ask_b' }, counts: {} }))`)
  assert.doesNotMatch(page.text(), /Second\?/, 'withdrawn: gone from the feed')
  // a closed reply to our own answer
  s.asks.push(phoneAsk({ ask_id: 'ask_c', question: 'Third?', options: ['x'] }))
  await page.run('loadAsks(true)')
  assert.match(page.text(), /Third\?/)
  s.answerReply = () => json(409, { error: 'ask_closed' })
  page.els.view.fire('click', tap('data-askopt', 'ask_c|0'))
  await until(() => !page.text().includes('Third?'), 'closed ask leaves')
})

test('in-chat: a new ask for the viewed session appears while the chat is open (stream frame -> list read); one for another session does not', async () => {
  const { s, routes } = hubOf([])
  const page = openPage({ routes, hash: '#/peer/pc%2Fdev' })
  await until(() => page.text().includes('hello there'), 'the feed')
  s.asks.push(phoneAsk({ ask_id: 'ask_new', question: 'Fresh question?', options: ['ok'] }), phoneAsk({ ask_id: 'ask_x', question: 'Elsewhere?', from: 'pc/docs', from_session: 'docs' }))
  page.run(`onAskFrame('event: ask\\ndata: ' + JSON.stringify({ event: 'posted', ask: { ask_id: 'ask_new' }, counts: { blocking: 0, open: 2, info: 0, answered: 0, badge: 2 } }))`)
  await until(() => page.text().includes('Fresh question?'), 'the new ask')
  assert.doesNotMatch(page.text(), /Elsewhere\?/)
})

test('in-chat: not on the agents screen and not on the home list', async () => {
  const { routes } = hubOf([phoneAsk({ ask_id: 'ask_mine', question: 'Merge it?', options: ['yes'] })])
  const page = openPage({ routes, hash: '#/peer/pc%2Fdev' })
  await until(() => page.text().includes('Merge it?'), 'the ask')
  page.go('#/peer/pc%2Fdev/agents')
  await until(() => !page.text().includes('Merge it?'), 'agents screen')
  page.go('')
  await until(() => page.text().includes('data-asks="1"'), 'home')
  assert.doesNotMatch(page.text(), /Merge it\?/)
})

// ---- the push is never held back by the open chat ----

function pushService() {
  const reqs = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { reqs.push({ url: req.url, body: Buffer.concat(chunks) }); res.statusCode = 201; res.end() })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    reqs, url: `http://127.0.0.1:${server.address().port}`,
    async waitFor(n, ms = 3000) { const end = Date.now() + ms; while (reqs.length < n) { if (Date.now() > end) throw new Error(`expected ${n} push request(s), got ${reqs.length}`); await sleep(15) } },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }),
  })))
}

test('hub push: a blocking ask is pushed while the phone has that session chat stream and the asks stream open and keeps reading (no "viewing" suppression)', async () => {
  const svc = await pushService()
  const h = await startHub({ nodes: { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }, hubOptions: { pushOptions: { allowInsecure: true }, notifyOptions: { windowMs: 20 } } })
  const ac = new AbortController()
  try {
    const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
    const reg = async (node, session, extra = {}) => { const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra }); assert.equal(r.status, 200); return { ...r.body, headers: hdr(r.body) } }
    const dev = await reg('pc', 'dev')
    const p = await reg('phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
    const keys = { priv: ecdh.getPrivateKey(), p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
    const sub = await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: { endpoint: `${svc.url}/push/one`, keys: { p256dh: keys.p256dh, auth: keys.auth } } }, p.headers)
    assert.equal(sub.status, 200, JSON.stringify(sub.body))
    // the phone is "in" the chat: its event streams for pc/dev are open and it keeps reading the thread
    const chatStream = await fetch(`${h.phoneUrl}/v1/chat/stream?session=mobile&peer=pc%2Fdev`, { headers: p.headers, signal: ac.signal })
    const asksStream = await fetch(`${h.phoneUrl}/v1/chat/asks/stream?session=mobile`, { headers: p.headers, signal: ac.signal })
    assert.equal(chatStream.status, 200)
    assert.equal(asksStream.status, 200)
    for (const s of [chatStream, asksStream]) (async () => { try { for await (const _ of s.body) { /* drain */ } } catch { /* aborted */ } })()
    assert.equal((await h.call('phone', 'GET', '/v1/chat/thread?session=mobile&peer=pc%2Fdev', undefined, p.headers)).status, 200)
    const ask = await h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Ship it?', dedupe_key: 'k1', options: ['yes', 'no'], blocking: true, project: '/work/a' }, dev.headers)
    assert.equal(ask.status, 200, JSON.stringify(ask.body))
    await svc.waitFor(1)
    const msg = JSON.parse(decryptPayload(svc.reqs[0].body, keys.priv, keys.p256dh, keys.auth).toString())
    assert.equal(msg.title, 'Answer needed')
    assert.equal(msg.body, 'dev')
    assert.equal(msg.tag, `ask:${ask.body.ask_id}`)
  } finally { ac.abort(); await h.stop(); await svc.close() }
})

test('service worker: the push handler shows the notification on every push (no window / visibility / focus check) and never vibrates; the page does not vibrate either', () => {
  const start = CHAT_SW.indexOf("self.addEventListener('push'")
  const end = CHAT_SW.indexOf("self.addEventListener('notificationclick'")
  assert.ok(start >= 0 && end > start, 'the push handler is found')
  const handler = CHAT_SW.slice(start, end)
  assert.match(handler, /ev\.waitUntil\(self\.registration\.showNotification\(/, 'showNotification is awaited unconditionally')
  assert.doesNotMatch(handler.replace(/if \(d\.tag\) \{[^}]*\}/, ''), /\bif\b|\breturn\b|\bclients\b|visibilityState|focused|\bhidden\b|matchAll/, 'nothing before it can skip the notification (only the tag option is conditional)')
  assert.doesNotMatch(CHAT_SW, /vibrate/)
  assert.doesNotMatch(chatAppJs(), /vibrate/)
  assert.doesNotMatch(chatPage(), /vibrate/)
})
