// The phone Inbox (docs/MOBILE.md "Asks"): the home row with its badge, the #/asks page (sections, cards, answering,
// free text, "already answered", info notes cleared once shown, expired / withdrawn cards greyed from the ask stream) and
// the away switch on top of it. The page script runs against a DOM shim and a scripted fake hub (the hub side is
// test/asks.test.js, the away routes test/control.test.js); nothing here talks to a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs, chatAppCss } from '../hub/chat.js'
import { stripOptionPrefix } from '../hub/asks.js'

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

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
function openPage({ remote = true, hash = '', routes, ctxExtra = {}, docExtra = {} }) {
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
    document: Object.assign(docExtra, { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) }),     // docExtra is the document itself: a test can flip document.hidden
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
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
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  vm.runInContext('ASK_UNDO_MS = 0', ctx)      // these tests answer at once; the undo delay has its own test file
  return { els, win, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, hash: () => location.hash, toast: () => els.toast.textContent, title: () => els.title.textContent }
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
// the four groups in the server's order
const fixture = () => [
  phoneAsk({ ask_id: 'ask_b1', group: 'blocking', blocking: true, priority: 'high', question: 'Deploy to prod?', options: ['yes', 'no'], context: ['build 42 is green', 'rollback ready'], from_agent: 'builder', from_role: 'executor' }),
  phoneAsk({ ask_id: 'ask_o1', group: 'open', question: 'Name for the new module?', allow_free_text: true, from: 'laptop/docs', from_node: 'laptop', from_session: 'docs' }),
  phoneAsk({ ask_id: 'ask_i1', kind: 'info', group: 'info', question: 'Tests finished: 344 passed', options: [], allow_free_text: false }),
  phoneAsk({ ask_id: 'ask_a1', group: 'answered', status: 'answered', question: 'Old question?', options: ['a', 'b'], answer: 'a', answered_by: 'phone:phone' }),
]

// the fake hub of the Inbox; `s` is mutable. `sse: true` serves the ask stream, pushed to with s.push(event, data).
function hubOf(state = {}) {
  const s = {
    asks: fixture(), sse: false, ctrl: null, streams: 0, peers: [], machines: [{ node: 'pc', online: true }, { node: 'sleepy', online: false }],
    away: { pc: { away: false } }, answerReply: null, awayReply: null, ...state,
  }
  const enc = new TextEncoder()
  s.push = (event, data) => s.ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
  s.counts = () => countsOf(s.asks)
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: s.machines })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      case '/v1/chat/asks': return json(200, { asks: s.asks, counts: s.counts() })
      case '/v1/chat/asks/count': return json(200, s.counts())
      case '/v1/chat/asks/stream': {
        if (!s.sse) return json(404, { error: 'not_found' })
        s.streams += 1
        return new Response(new ReadableStream({ start(ctrl) { s.ctrl = ctrl; ctrl.enqueue(enc.encode('retry: 2000\n\n')); s.push('counts', s.counts()) } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      case '/v1/chat/asks/answer': {
        if (s.answerReply) return s.answerReply(c.body)
        const a = s.asks.find(x => x.ask_id === c.body.ask_id)
        if (!a) return json(404, { error: 'not_found' })
        Object.assign(a, { group: 'answered', status: 'answered', answer: c.body.text ?? a.options[c.body.option], answered_by: 'phone:phone' })
        return json(200, { ok: true, ask: a, counts: s.counts() })
      }
      case '/v1/chat/asks/seen': {
        const ids = c.body.ask_ids ?? [c.body.ask_id]
        s.asks = s.asks.filter(a => !ids.includes(a.ask_id))
        return json(200, { ok: true, cleared: ids, counts: s.counts() })
      }
      case '/v1/agentd/away': {
        if (c.method === 'GET') {
          const a = s.away[c.query.get('node')]
          return a ? (a.__status ? json(a.__status, { error: 'away_failed', message: a.__message }) : json(200, { ok: true, ...a })) : json(404, { error: 'not_found' })
        }
        if (s.awayReply) return s.awayReply(c.body)
        s.away[c.body.node] = c.body.on ? { away: true, since: new Date().toISOString() } : { away: false }
        return json(200, { ok: true, ...s.away[c.body.node] })
      }
      default: return undefined
    }
  }
  return { s, routes }
}
const posts = (page, path) => page.calls.filter(c => c.method === 'POST' && c.path === path)

test('home: an Inbox row with the badge (blocking + open) sits next to the New session row; no badge at 0; the tailnet page has no Inbox', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-asks="1"'), 'Inbox row')
  let v = page.text()
  assert.match(v, /<button class="tile" data-asks="1" type="button"[^>]*>.*<span class="tlab">Inbox<\/span>.*<span class="badge">2<\/span><\/button>/s, 'badge = 1 blocking + 1 open (info and answered do not count)')
  assert.ok(v.indexOf('data-asks="1"') < v.indexOf('data-new="1"'), 'the Inbox tile is above New session')
  assert.ok(page.calls.some(c => c.path === '/v1/chat/asks/count'), 'no stream: the count comes from the poll')
  // zero: no badge element
  s.asks = s.asks.filter(a => a.group === 'info')
  await page.run('lastSig = ""; tick()')
  await until(() => !page.text().includes('class="badge"'), 'badge gone')
  assert.match(page.text(), /data-asks="1"/)
  // the tailnet page does not serve the phone routes: no row
  const plain = openPage({ remote: false, routes })
  await until(() => plain.text().includes('Online'), 'plain home')
  assert.doesNotMatch(plain.text(), /data-asks|Inbox/)
  assert.ok(!plain.calls.some(c => c.path.startsWith('/v1/chat/asks')))
})

test('home: the ask stream keeps the badge current (counts frame on connect, one reader, no inline styles)', async () => {
  const { s, routes } = hubOf({ sse: true })
  const page = openPage({ routes })
  await until(() => page.text().includes('<span class="badge">2</span>'), 'badge from the stream')
  assert.equal(s.streams, 1)
  const polls = () => page.calls.filter(c => c.path === '/v1/chat/asks/count').length
  const p0 = polls()
  await page.run('lastSig = ""; tick()')
  assert.equal(polls(), p0, 'the stream is up: the home poll does not ask for the count')
  s.push('ask', { event: 'posted', ask: phoneAsk({ ask_id: 'ask_n', group: 'blocking', blocking: true }), counts: { blocking: 2, open: 1, info: 1, answered: 1, badge: 3 } })
  await until(() => page.text().includes('<span class="badge">3</span>'), 'badge 3')
  assert.doesNotMatch(page.text(), /style=/)
})

test('cold open of #/asks: back button, Inbox title, sections in server order (blocking, open, info), answered collapsed behind a toggle', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('Deploy to prod?'), 'list')
  const v = page.text()
  assert.equal(page.title(), 'Inbox')
  assert.equal(page.els.back.hidden, false)
  assert.equal(page.els.composer.hidden, true)
  const order = ['<h2>Needs an answer (1)</h2>', 'Deploy to prod?', '<h2>Open questions (1)</h2>', 'Name for the new module?', '<h2>Notes (1)</h2>', 'Tests finished: 344 passed', 'data-askans="1"']
  const idx = order.map(x => v.indexOf(x))
  assert.ok(idx.every(i => i >= 0), `all parts present: ${idx}`)
  assert.deepEqual([...idx].sort((a, b) => a - b), idx, 'server order')
  assert.match(v, /Answered \(1\)/)
  assert.doesNotMatch(v, /Old question\?/, 'answered is collapsed')
  assert.doesNotMatch(v, /data-peer=|Online \(/, 'not the home list')
  // the answered card: the answer and who gave it
  page.els.view.fire('click', tap('data-askans', '1'))
  assert.match(page.text(), /Old question\?/)
  assert.match(page.text(), /<span class="recpt">Answered: a<\/span> · <button class="askchg" type="button" data-askchange="ask_a1">Change<\/button> <span class="sub">by phone:phone<\/span>/)
  assert.doesNotMatch(page.text().slice(page.text().indexOf('ask_a1')), /data-askopt/, 'no buttons on an answered card')
  page.els.view.fire('click', tap('data-askans', '1'))
  assert.doesNotMatch(page.text(), /Old question\?/, 'collapsed again')
  // the back button leaves to the home list
  page.els.back.click()
  assert.equal(page.hash(), '')
  await until(() => page.text().includes('data-asks="1"'), 'home again')
})

test('home row opens the Inbox; the push click-through (hash #/asks) works from a loaded page', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-asks="1"'), 'home')
  page.els.view.fire('click', tap('data-asks', '1'))
  assert.equal(page.hash(), '#/asks')
  await until(() => page.text().includes('Deploy to prod?'), 'inbox')
  page.go('')
  await until(() => page.text().includes('data-asks="1"'), 'home')
  page.go('#/asks')
  await until(() => page.text().includes('Deploy to prod?'), 'inbox again')
})

test('card: colour chip by class (no inline style), session name, agent, role tag, priority, question, context lines, option buttons', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('Deploy to prod?'), 'list')
  const v = page.text()
  const hue = page.run("agentHue('pc/dev')")
  const card = v.slice(v.indexOf('data-askcard="ask_b1"'), v.indexOf('data-askcard="ask_o1"'))
  assert.match(card, new RegExp(`<span class="achip k${hue}"><i></i><span>pc/dev</span></span>`))
  assert.match(card, /<span class="dgb dgagent">builder<\/span><span class="dgb asktag">executor<\/span><span class="dgb sev-high">high<\/span>/)
  assert.match(card, /<div class="askq">Deploy to prod\?<\/div><div class="askctx">build 42 is green<\/div><div class="askctx">rollback ready<\/div>/)
  assert.match(card, /data-askopt="ask_b1\|0"[^>]*>yes<\/button><button class="startbtn" type="button" data-askopt="ask_b1\|1"[^>]*>no<\/button>/)
  assert.match(card, /^data-askcard="ask_b1"/, 'class first, blocking border')
  assert.match(v, /<div class="askc blk" data-askcard="ask_b1">/)
  assert.match(card, /data-asktext="ask_b1"[^>]*><\/textarea><div class="askopts"><button class="startbtn" type="button" data-asksend="ask_b1"/, 'options and allow_free_text false: the owner can still type an answer')
  // the second card: another session (another chip), role main, no agent tag
  const c2 = v.slice(v.indexOf('data-askcard="ask_o1"'), v.indexOf('data-askcard="ask_i1"'))
  assert.match(c2, new RegExp(`achip k${page.run("agentHue('laptop/docs')")}"><i></i><span>laptop/docs</span>`))
  assert.match(c2, /<span class="dgb asktag">main<\/span>/)
  assert.doesNotMatch(c2, /dgagent|sev-high/)
  assert.doesNotMatch(v, /style=/, 'CSP: no inline style')
  const css = chatAppCss()
  for (const k of ['.askc', '.askc.off', '.sw', '.sw.on']) assert.ok(css.includes(k), `css has ${k}`)
})

test('escaping: hostile question, option, context, answer, session, agent and ids never become markup, attribute values included', async () => {
  const bad = '<img src=x onerror=alert(1)>'
  const hostile = [
    phoneAsk({ ask_id: 'ask_x"y\'z', group: 'blocking', blocking: true, from: 'pc/"><svg onload=1>', from_agent: '<i>ag</i>', question: bad, options: ['"><script>alert(2)</script>', 'a" onmouseover="x', "b' autofocus='"], allow_free_text: true, context: ['<b>ctx</b>', '</div><iframe>'] }),
    phoneAsk({ ask_id: 'ask_ans', group: 'answered', status: 'answered', question: 'q', answer: '</b><svg onload=2>', answered_by: '"><u>who</u>', from: '<a href=x>pc</a>/dev' }),
    phoneAsk({ ask_id: 'ask_inf', kind: 'info', group: 'info', question: '<script>alert(3)</script>' }),
  ]
  const { routes } = hubOf({ asks: hostile })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('Notes (1)'), 'list')
  page.els.view.fire('click', tap('data-askans', '1'))
  let v = page.text()
  assert.match(v, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(v, /data-askopt="ask_x&quot;y&#39;z\|0"/)
  assert.match(v, /data-asktext="ask_x&quot;y&#39;z"/)
  assert.match(v, /data-askback="ask_x&quot;y&#39;z"/)
  // every tag parses under a strict grammar with only our own attribute names; whatever is left is text with no angle brackets
  const attrs = new Set()
  const tag = /<\/?[a-z0-9]+((?:\s+[a-z-]+(?:="[^"<>]*")?)*)\s*>/g
  const rest = v.replace(tag, (m, a) => { for (const x of a.matchAll(/\s([a-z-]+)(?:=|\s|$)/g)) attrs.add(x[1]); return '' })
  assert.doesNotMatch(rest, /[<>]/, `leftover markup: ${rest.match(/.{0,30}[<>].{0,30}/)}`)
  const allowed = new Set(['class', 'type', 'role', 'aria-expanded', 'aria-checked', 'rows', 'maxlength', 'placeholder', 'disabled', 'data-asks', 'data-askcard', 'data-askback', 'data-askopt', 'data-asktext', 'data-asksend', 'data-askans', 'data-away', 'aria-selected', 'data-inbtab', 'data-askchange', 'data-askdecide', 'data-askreopt', 'data-askretext', 'data-askresend', 'data-asknotify', 'data-askkeep'])
  for (const a of attrs) assert.ok(allowed.has(a), `unexpected attribute ${a}`)
  assert.doesNotMatch(v, /<(img|svg|script|iframe|u|a)[\s>]/)
  // a hostile string in an error message from the hub
  const e = openPage({ routes: (p, c) => (p === '/v1/chat/asks/answer' ? json(400, { error: 'x', message: bad }) : routes(p, c)), hash: '#/asks' })
  await until(() => e.text().includes('data-askopt'), 'list e')
  e.els.view.fire('click', tap('data-askopt', 'ask_x"y\'z|0'))
  await until(() => e.text().includes('dgmsg bad'), 'error line')
  assert.doesNotMatch(e.text(), /<img/)
  assert.match(e.text(), /&lt;img src=x onerror/)
})

test('option tap: POST /v1/chat/asks/answer {session, ask_id, option: <index>}; the card turns into an answered card and the badge drops; buttons are disabled in flight', async () => {
  const gate = Promise.withResolvers()
  const { s, routes } = hubOf()
  const page = openPage({ routes: async (p, c) => { if (p === '/v1/chat/asks/answer') await gate.promise; return routes(p, c) }, hash: '#/asks' })
  await until(() => page.text().includes('Deploy to prod?'), 'list')
  page.els.view.fire('click', tap('data-askopt', 'ask_b1|1'))
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/answer')[0].body, { session: 'mobile', ask_id: 'ask_b1', option: 1 })
  assert.match(page.text().slice(page.text().indexOf('ask_b1'), page.text().indexOf('ask_o1')), /data-askopt="ask_b1\|0" disabled>yes<\/button><button class="startbtn" type="button" data-askopt="ask_b1\|1" disabled>no/, 'disabled in flight')
  page.els.view.fire('click', tap('data-askopt', 'ask_b1|0'))
  await sleep(30)
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 1, 'a second tap in flight sends nothing')
  gate.resolve()
  await until(() => !page.text().includes('Needs an answer'), 'moved out of blocking')
  assert.equal(s.asks[0].answer, 'no')
  page.els.view.fire('click', tap('data-askans', '1'))
  assert.match(page.text(), /Deploy to prod\?.*<span class="recpt">Answered: no<\/span>/s)
  page.go('')
  await until(() => page.text().includes('<span class="badge">1</span>'), 'badge 1 after the answer')
})

test('free text: the box and Send exist on every open ask (options or not, allow_free_text or not); none on info or answered cards; a draft survives a re-render; empty text sends nothing; Send posts {session, ask_id, text}', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('Name for the new module?'), 'list')
  const v = page.text()
  assert.equal((v.match(/data-asktext=/g) || []).length, 2, 'a text box on ask_b1 (options, no allow_free_text) and ask_o1; not on the note or the answered card')
  assert.equal((v.match(/data-asksend=/g) || []).length, 2)
  assert.match(v, /data-asktext="ask_b1"/)
  assert.match(v, /data-asktext="ask_o1"/)
  assert.ok(v.indexOf('data-asktext="ask_o1"') > v.indexOf('data-askcard="ask_o1"') && v.indexOf('data-asktext="ask_o1"') < v.indexOf('data-askcard="ask_i1"'), 'in the right card')
  page.els.view.fire('click', tap('data-asksend', 'ask_o1'))
  await sleep(30)
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0, 'empty: nothing sent')
  assert.match(page.text(), /Type an answer first/)
  page.els.view.fire('input', typed('ask_o1', '  parser-kit <b>  '))
  page.run('renderAsks()')
  assert.match(page.text(), /data-asktext="ask_o1">  parser-kit &lt;b&gt;  <\/textarea>/, 'the draft is drawn again, escaped')
  page.els.view.fire('click', tap('data-asksend', 'ask_o1'))
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/answer')[0].body, { session: 'mobile', ask_id: 'ask_o1', text: 'parser-kit <b>' })
  await until(() => !page.text().includes('Open questions'), 'answered')
})

test('free text and options together: both are offered (also when the ask says allow_free_text false)', async () => {
  const { routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_m', options: ['x'], allow_free_text: true })] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askopt="ask_m|0"'), 'list')
  assert.match(page.text(), /data-asktext="ask_m"/)
})

test('a worker approval card and a signed card have no text box, only "Tap Approve or Reject"; the change form of an answered one has none either', async () => {
  const worker = phoneAsk({ ask_id: 'ask_w', from_agent: 'worker-gate', options: ['approve', 'reject'], allow_free_text: false })
  const signed = phoneAsk({ ask_id: 'ask_s', options: ['Approve', 'Reject'], signed: { approve: 0, reject: 1, scope: 'deploy', target: { project: '/work/a', sha: 'a'.repeat(40) }, challenge: 'x', rp_id: 'mesh.example' } })
  const done = phoneAsk({ ask_id: 'ask_d', from_agent: 'worker-gate', options: ['approve', 'reject'], status: 'answered', group: 'answered', answer: 'reject', answer_index: 1, answer_picked: true, answered_by: 'phone', answered_at: Date.now() })
  const { routes } = hubOf({ asks: [worker, signed, done] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askopt="ask_w|0"'), 'list')
  const v = page.text()
  assert.doesNotMatch(v, /data-asktext=|data-asksend=/)
  assert.equal(v.split('Tap Approve or Reject').length - 1, 2)
  page.els.view.fire('click', tap('data-askans', '1'))
  page.els.view.fire('click', tap('data-askchange', 'ask_d'))
  assert.match(page.text(), /data-askreopt="ask_d\|0"/, 'the change form is open')
  assert.doesNotMatch(page.text(), /data-askretext=|data-askresend=/)
})

test('Ask back: a second button on an open card posts {session, ask_id, text}; the card stays open and the draft is cleared', async () => {
  const { routes } = hubOf()
  const page = openPage({ hash: '#/asks', routes: (p, c) => (p === '/v1/chat/asks/back' ? json(200, { ok: true, msg_id: 'msg_1' }) : routes(p, c)) })
  await until(() => page.text().includes('Name for the new module?'), 'list')
  assert.match(page.text(), /data-askback="ask_o1"/)
  page.els.view.fire('click', tap('data-askback', 'ask_o1'))
  assert.match(page.text(), /Type a question first/)
  assert.equal(posts(page, '/v1/chat/asks/back').length, 0)
  page.els.view.fire('input', typed('ask_o1', ' how big is it? '))
  page.els.view.fire('click', tap('data-askback', 'ask_o1'))
  await until(() => posts(page, '/v1/chat/asks/back').length === 1, 'POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/back')[0].body, { session: 'mobile', ask_id: 'ask_o1', text: 'how big is it?' })
  await until(() => /data-asktext="ask_o1"><\/textarea>/.test(page.text()), 'draft cleared')
  assert.match(page.text(), /data-asksend="ask_o1"/, 'still open')
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0)
})

test('409 already_answered: says so, reloads the list (the other answer shows); other errors are shown on the card and as a toast, the buttons come back', async () => {
  const { s, routes } = hubOf()
  const page = openPage({
    hash: '#/asks',
    routes: (p, c) => {
      if (p === '/v1/chat/asks/answer' && c.body.ask_id === 'ask_b1') {
        Object.assign(s.asks[0], { group: 'answered', status: 'answered', answer: 'yes', answered_by: 'phone:other' })
        return json(409, { error: 'already_answered', message: 'already answered' })
      }
      if (p === '/v1/chat/asks/answer') return json(400, { error: 'bad_answer', message: 'text is too long' })
      return routes(p, c)
    },
  })
  await until(() => page.text().includes('Deploy to prod?'), 'list')
  page.els.view.fire('click', tap('data-askopt', 'ask_b1|0'))
  await until(() => page.text().includes('Already answered'), 'message')
  assert.match(page.toast(), /Already answered/)
  await until(() => !page.text().includes('Needs an answer'), 'reloaded')
  assert.ok(page.calls.filter(c => c.path === '/v1/chat/asks').length >= 2, 'the list was read again')
  assert.match(page.text().slice(page.text().indexOf('data-askcard="ask_b1"')), /^[^]*Already answered/)
  assert.match(page.text(), /<span class="recpt">Answered: yes<\/span> · <button[^>]*data-askchange="ask_b1">Change<\/button> <span class="sub">by phone:other/, 'the Answered group is opened so the other answer is seen')
  // another error
  page.els.view.fire('input', typed('ask_o1', 'x'))
  page.els.view.fire('click', tap('data-asksend', 'ask_o1'))
  await until(() => page.text().includes('text is too long'), 'error line')
  assert.match(page.toast(), /text is too long/)
  assert.match(page.text(), /data-asksend="ask_o1">Send<\/button>/, 'the Send button is enabled again')
  assert.doesNotMatch(page.text(), /data-asksend="ask_o1" disabled/)
  // unreachable hub
  const fresh = hubOf()
  const down = openPage({ hash: '#/asks', routes: (p, c) => (p === '/v1/chat/asks/answer' ? Promise.reject(new Error('net')) : fresh.routes(p, c)) })
  await until(() => down.text().includes('Deploy to prod?'), 'list down')
  down.els.view.fire('click', tap('data-askopt', 'ask_b1|0'))
  await until(() => down.text().includes('Cannot reach the hub'), 'network error shown')
})

test('info notes: one POST /v1/chat/asks/seen {session, ask_ids} once they are drawn; the note stays on screen until the page is left; not sent twice', async () => {
  const { s, routes } = hubOf({ sse: true, asks: [...fixture(), phoneAsk({ ask_id: 'ask_i2', kind: 'info', group: 'info', question: 'second note' })] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => posts(page, '/v1/chat/asks/seen').length === 1, 'seen POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/seen')[0].body, { session: 'mobile', ask_ids: ['ask_i1', 'ask_i2'] })
  assert.match(page.text(), /Tests finished: 344 passed/)
  // the hub's seen event reloads the list: the notes are gone there, still drawn here, no second POST
  s.push('ask', { event: 'seen', ask: phoneAsk({ ask_id: 'ask_i1', kind: 'info', group: 'info', status: 'consumed' }), counts: s.counts() })
  const before = page.calls.filter(c => c.path === '/v1/chat/asks').length
  await until(() => page.calls.filter(c => c.path === '/v1/chat/asks').length > before, 'reloaded')
  await sleep(30)
  assert.match(page.text(), /Tests finished: 344 passed/)
  assert.match(page.text(), /second note/)
  assert.equal(posts(page, '/v1/chat/asks/seen').length, 1)
  // leaving and coming back draws the list the hub has now: no notes
  page.go('')
  await until(() => page.text().includes('data-asks="1"'), 'home')
  page.go('#/asks')
  await until(() => !page.text().includes('Tests finished'), 'notes gone on the next visit')
  assert.doesNotMatch(page.text(), /Notes \(/)
  assert.equal(posts(page, '/v1/chat/asks/seen').length, 1)
})

test('info seen: a failed POST is tried again with the next load', async () => {
  let fail = true
  const { routes } = hubOf({ asks: [phoneAsk({ ask_id: 'ask_i1', kind: 'info', group: 'info', question: 'n' })] })
  const page = openPage({ routes: (p, c) => (p === '/v1/chat/asks/seen' && fail ? json(500, {}) : routes(p, c)), hash: '#/asks' })
  await until(() => posts(page, '/v1/chat/asks/seen').length === 1, 'first try')
  await sleep(20)
  fail = false
  await page.run('loadAsks()')
  await until(() => posts(page, '/v1/chat/asks/seen').length === 2, 'second try')
})

test('ask stream: an expired or withdrawn event greys the card (.off, no buttons, a label), also after the list is read again; posted adds a card; the badge follows; after the lifetime the greyed cards leave', async () => {
  const { s, routes } = hubOf({ sse: true })
  const goneTimers = []
  const page = openPage({ routes, hash: '#/asks', ctxExtra: { setTimeout: fn => goneTimers.push(fn) } })
  await until(() => page.text().includes('data-askopt="ask_b1|0"'), 'list')
  assert.equal((page.text().match(/class="askc( |")/g) || []).length, 3)
  assert.doesNotMatch(page.text(), /askc off/)
  // the hub no longer lists an expired ask
  s.asks = s.asks.filter(a => a.ask_id !== 'ask_b1')
  s.push('ask', { event: 'expired', ask: phoneAsk({ ask_id: 'ask_b1', group: 'blocking', status: 'expired', question: 'Deploy to prod?', options: ['yes', 'no'] }), counts: s.counts() })
  await until(() => page.text().includes('askc off'), 'greyed')
  const card = page.text().slice(page.text().indexOf('data-askcard="ask_b1"'))
  assert.match(page.text(), /<div class="askc off" data-askcard="ask_b1">/)
  assert.match(card.slice(0, card.indexOf('data-askcard="ask_o1"')), /<span class="dgb">expired<\/span>.*Deploy to prod\?/s)
  assert.doesNotMatch(card.slice(0, card.indexOf('data-askcard="ask_o1"')), /data-askopt|data-asksend/)
  // a withdrawn one
  s.asks = s.asks.filter(a => a.ask_id !== 'ask_o1')
  s.push('ask', { event: 'withdrawn', ask: phoneAsk({ ask_id: 'ask_o1', status: 'withdrawn', question: 'Name for the new module?' }), counts: s.counts() })
  await until(() => (page.text().match(/askc off/g) || []).length === 2, 'second greyed')
  assert.match(page.text(), /<span class="dgb">withdrawn<\/span>/)
  assert.doesNotMatch(page.text(), /data-asktext/)
  // a new ask arrives: the list is read again, the greyed cards stay
  s.asks.unshift(phoneAsk({ ask_id: 'ask_new', group: 'blocking', blocking: true, question: 'Fresh question' }))
  s.push('ask', { event: 'posted', ask: s.asks[0], counts: s.counts() })
  await until(() => page.text().includes('Fresh question'), 'posted')
  assert.equal((page.text().match(/askc off/g) || []).length, 2, 'the greyed cards are kept')
  assert.match(page.text(), /Needs an answer \(1\)/, 'the greyed card does not count as blocking: it is in its own place')
  // the lifetime of the greyed cards ends (askGoneExpire): they leave without a route change, the live card stays
  const expire = goneTimers.filter(fn => String(fn).includes('askGoneExpire'))
  assert.match(page.text(), /Tests finished: 344 passed/, 'the seen note (dropped from the hub list) is still there')
  assert.equal(expire.length, 3, 'one lifetime timer per greyed card and one for the note that left the list')
  expire.forEach(fn => fn())
  assert.doesNotMatch(page.text(), /askc off|Deploy to prod\?|Name for the new module\?|Tests finished/)
  assert.match(page.text(), /Fresh question/)
  assert.match(page.text(), /Needs an answer \(1\)/)
})

test('ask stream: reconnect reads the list again (no resume); a stream that failed falls back to the poll', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('Deploy to prod?'), 'list')
  const n = () => page.calls.filter(c => c.path === '/v1/chat/asks').length
  const n0 = n()
  s.asks.push(phoneAsk({ ask_id: 'ask_late', question: 'Came in while away' }))
  await page.run('tick()')
  await until(() => page.text().includes('Came in while away'), 'poll fallback')
  assert.ok(n() > n0)
  assert.equal(page.run('asksOk'), false)
})

// setTimeout is a no-op in the page shim; these tests capture the reconnect timers (the ones scheduled by asksRetry) and fire them by hand
function timerShim() {
  const timers = []
  return {
    timers,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, fired: false }); return timers.length },
    retries: () => timers.filter(t => String(t.fn).includes('asksTimer = null')),
    delays: () => timers.filter(t => String(t.fn).includes('asksTimer = null')).map(t => t.ms),
    fireRetry() { const t = timers.filter(x => String(x.fn).includes('asksTimer = null') && !x.fired).at(-1); assert.ok(t, 'a reconnect is scheduled'); t.fired = true; t.fn() },
  }
}
const streamCalls = page => page.calls.filter(c => c.path === '/v1/chat/asks/stream').length

test('ask stream: reconnect backs off 2 s doubling to 60 s (ticks do not bypass it, no re-register for a 503), and a connect resets it', async () => {
  const { s, routes } = hubOf({ sse: true })
  let status = 503
  const tm = timerShim()
  const page = openPage({ ctxExtra: { setTimeout: tm.setTimeout }, routes: (path, c) => (path === '/v1/chat/asks/stream' && status ? json(status, { error: 'down' }) : routes(path, c)) })
  await until(() => tm.delays().length === 1, 'first failure')
  assert.deepEqual(tm.delays(), [2000])
  await page.run('tick()')
  assert.equal(streamCalls(page), 1, 'a tick does not reconnect while the timer is pending')
  for (let i = 2; i <= 7; i++) {
    tm.fireRetry()
    await until(() => tm.delays().length === i, 'failure ' + i)
  }
  assert.deepEqual(tm.delays(), [2000, 4000, 8000, 16000, 32000, 60000, 60000])
  assert.equal(posts(page, '/v1/register').length, 1, 'a 503 does not register again')
  status = 0                                             // the hub is back
  tm.fireRetry()
  await until(() => page.run('asksOk') === true, 'connected')
  s.ctrl.close()                                         // the stream ends: the next wait starts at 2 s again
  await until(() => tm.delays().length === 8, 'closed')
  assert.equal(tm.delays()[7], 2000)
})

test('ask stream: 403 stops the retries for good; 401 / 404 / 409 register once, not on every retry', async () => {
  let status = 403
  const { routes } = hubOf({ sse: true })
  const tm = timerShim()
  const page = openPage({ ctxExtra: { setTimeout: tm.setTimeout }, routes: (path, c) => (path === '/v1/chat/asks/stream' && status ? json(status, { error: 'x' }) : routes(path, c)) })
  await until(() => streamCalls(page) === 1, 'first attempt')
  await sleep(50)
  assert.deepEqual(tm.delays(), [], '403: nothing is scheduled')
  await page.run('tick()'); await page.run('tick()')
  assert.equal(streamCalls(page), 1, 'and ticks do not retry')

  status = 401
  const tm2 = timerShim()
  const p2 = openPage({ ctxExtra: { setTimeout: tm2.setTimeout }, routes: (path, c) => (path === '/v1/chat/asks/stream' && status ? json(status, { error: 'x' }) : routes(path, c)) })
  await until(() => tm2.delays().length === 1, 'first 401')
  for (let i = 2; i <= 4; i++) { tm2.fireRetry(); await until(() => tm2.delays().length === i, 'again ' + i) }
  assert.equal(streamCalls(p2), 4)
  assert.equal(posts(p2, '/v1/register').length, 2, 'the first 401 drops the token (one new register); the next 401s keep the fresh token')
  assert.deepEqual(tm2.delays(), [2000, 4000, 8000, 16000])
})

test('ask stream: a hidden page does not connect; showing it again does', async () => {
  const { s, routes } = hubOf({ sse: true })
  const doc = { hidden: true, listeners: {}, addEventListener(t, f) { (this.listeners[t] ??= []).push(f) } }
  const page = openPage({ docExtra: doc, routes })
  await until(() => page.text().includes('Inbox'), 'home')
  await sleep(50)
  assert.equal(streamCalls(page), 0)
  doc.hidden = false
  for (const f of doc.listeners.visibilitychange) f()
  await until(() => page.run('asksOk') === true, 'connected on show')
  assert.equal(s.streams, 1)
})

test('home: a count poll that was in flight when the stream connected does not overwrite the newer stream counts', async () => {
  const { s, routes } = hubOf({ sse: true })
  let release
  const gate = new Promise(r => { release = r })
  const page = openPage({ routes: async (path, c) => { if (path === '/v1/chat/asks/count') { await gate; return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 }) } return routes(path, c) } })
  await until(() => page.run('asksOk') === true, 'stream up')
  await until(() => page.run('asks.counts.badge') === 2, 'the stream counts')
  release()                                              // the stale poll answers now
  await until(() => page.calls.some(c => c.path === '/v1/chat/threads'), 'home loaded')
  await sleep(100)
  assert.equal(page.run('asks.counts.badge'), 2, 'the stale poll was ignored')
  void s
})

test('away switch: one row per online agentd node with the label and the explanation; state from GET /v1/agentd/away?node=', async () => {
  const { routes } = hubOf({ machines: [{ node: 'pc', online: true }, { node: 'mac', online: true }, { node: 'sleepy', online: false }], away: { pc: { away: false }, mac: { away: true, since: new Date(Date.now() - 2 * 3600 * 1000).toISOString() } } })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('Away mode (mac)'), 'rows')
  const v = page.text()
  assert.deepEqual(page.calls.filter(c => c.path === '/v1/agentd/away').map(c => c.query.get('node')).sort(), ['mac', 'pc'], 'offline machines are not asked')
  assert.doesNotMatch(v, /sleepy/)
  assert.equal((v.match(/While on, AskUserQuestion is blocked on that PC and questions come to this Inbox/g) || []).length, 2)
  assert.match(v, /Away mode \(pc\)<\/div>/)
  assert.match(v, /Away mode \(mac\) &middot; since 2 h ago<\/div>/)
  assert.match(v, /<button class="sw" type="button" role="switch" aria-checked="false" data-away="pc">Off<\/button>/)
  assert.match(v, /<button class="sw on" type="button" role="switch" aria-checked="true" data-away="mac">On<\/button>/)
  assert.ok(v.indexOf('Deploy to prod?') < v.indexOf('Away mode ('), 'the switches are at the end under Controls')
  assert.ok(v.indexOf('<h2>Controls</h2>') < v.indexOf('Away mode ('), 'Controls heads the switches')
  assert.doesNotMatch(v, /style=/)
})

test('away switch: a tap POSTs {node, on} once, the button is disabled meanwhile, the state follows the answer, a toast says it; off again sends on:false', async () => {
  const gate = Promise.withResolvers()
  const { s, routes } = hubOf()
  const page = openPage({ routes: async (p, c) => { if (p === '/v1/agentd/away' && c.method === 'POST') await gate.promise; return routes(p, c) }, hash: '#/asks' })
  await until(() => page.text().includes('data-away="pc">Off'), 'row')
  page.els.view.fire('click', tap('data-away', 'pc'))
  await until(() => posts(page, '/v1/agentd/away').length === 1, 'POST')
  assert.deepEqual(posts(page, '/v1/agentd/away')[0].body, { node: 'pc', on: true })
  assert.match(page.text(), /data-away="pc" disabled>\.\.\.<\/button>/)
  page.els.view.fire('click', tap('data-away', 'pc'))
  await sleep(30)
  assert.equal(posts(page, '/v1/agentd/away').length, 1, 'no second request in flight')
  gate.resolve()
  await until(() => page.text().includes('data-away="pc">On<'), 'On')
  assert.match(page.text(), /<button class="sw on"[^>]*aria-checked="true" data-away="pc">On/)
  assert.match(page.toast(), /Away mode on \(pc\)/)
  assert.equal(s.away.pc.away, true)
  assert.match(page.text(), /Away mode \(pc\) &middot; since just now/)
  page.els.view.fire('click', tap('data-away', 'pc'))
  await until(() => posts(page, '/v1/agentd/away').length === 2, 'second POST')
  assert.deepEqual(posts(page, '/v1/agentd/away')[1].body, { node: 'pc', on: false })
  await until(() => page.text().includes('data-away="pc">Off<'), 'Off again')
  assert.match(page.toast(), /Away mode off \(pc\)/)
  assert.ok(!page.calls.some(c => c.path === '/chat/reauth'), 'no step-up')
})

test('away switch errors: a failed POST shows the message on the row and as a toast and keeps the old state; a failed GET shows the error with a Retry button', async () => {
  const { s, routes } = hubOf({
    machines: [{ node: 'pc', online: true }, { node: 'mac', online: true }],
    away: { pc: { away: false }, mac: { __status: 422, __message: 'away_failed: EACCES' } },
    awayReply: () => json(422, { error: 'away_failed', message: 'cannot write <b>the flag</b>' }),
  })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('away_failed: EACCES'), 'GET error on the row')
  assert.match(page.text(), /data-away="mac">Retry<\/button>/)
  page.els.view.fire('click', tap('data-away', 'pc'))
  await until(() => page.text().includes('cannot write &lt;b&gt;the flag&lt;/b&gt;'), 'POST error on the row')
  assert.match(page.toast(), /cannot write/)
  assert.match(page.text(), /data-away="pc">Off<\/button>/, 'old state kept')
  assert.doesNotMatch(page.text(), /<b>the flag/)
  // a hub that answers nothing useful: the status is named
  s.awayReply = () => json(504, {})
  page.els.view.fire('click', tap('data-away', 'pc'))
  await until(() => page.text().includes('Could not change away mode (504)'), 'status text')
  // Retry reads again; when the node answers now, the row works
  s.away.mac = { away: true }
  const reads = page.calls.filter(c => c.method === 'GET' && c.path === '/v1/agentd/away').length
  page.els.view.fire('click', tap('data-away', 'mac'))
  await until(() => page.text().includes('data-away="mac">On<'), 'row recovered')
  assert.ok(page.calls.filter(c => c.method === 'GET' && c.path === '/v1/agentd/away').length > reads)
  assert.equal(posts(page, '/v1/agentd/away').filter(c => c.body.node === 'mac').length, 0, 'Retry reads, it does not toggle')
})

test('away switch: no online agentd machine says so', async () => {
  const { routes } = hubOf({ machines: [{ node: 'sleepy', online: false }] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('no away switch'), 'banner')
  assert.ok(!page.calls.some(c => c.path === '/v1/agentd/away'))
})

test('Inbox: an empty list and a failing list are said in words; leaving the page lets the home list render again', async () => {
  const { s, routes } = hubOf({ asks: [] })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('Nothing waiting'), 'empty')
  s.asks = fixture()
  const bad = openPage({ routes: (p, c) => (p === '/v1/chat/asks' ? json(500, {}) : routes(p, c)), hash: '#/asks' })
  await until(() => bad.text().includes('Could not load the Inbox (500)'), 'error banner')
  assert.doesNotMatch(bad.text(), /Nothing waiting|Loading/)
  page.go('')
  await until(() => page.text().includes('data-new="1"'), 'home')
  // a late home render never paints over the Inbox
  page.go('#/asks')
  page.run('renderList()')
  assert.doesNotMatch(page.text(), /data-new="1"/)
})

// ---- option letters: a, b, c ... tag the options (hub/chat.js, docs/MOBILE.md "Asks") ----

test('letters: the option buttons sit in a lettered row (CSS counter A, B, C), the letters are not part of the button text or the answer', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('Deploy to prod?'), 'list')
  const card = page.text().slice(page.text().indexOf('data-askcard="ask_b1"'), page.text().indexOf('data-askcard="ask_o1"'))
  assert.match(card, /<div class="askopts abc"><button class="startbtn" type="button" data-askopt="ask_b1\|0"[^>]*>yes<\/button><button class="startbtn" type="button" data-askopt="ask_b1\|1"[^>]*>no<\/button><\/div>/)
  assert.doesNotMatch(card.slice(card.indexOf('data-asktext')), /askopts abc/, 'the Send row is not lettered')
  const css = chatAppCss()
  assert.match(css, /\.askopts\.abc\{counter-reset:abc\}/)
  assert.match(css, /\.askopts\.abc \.startbtn\{counter-increment:abc\}/)
  assert.match(css, /\.askopts\.abc \.startbtn::before\{content:counter\(abc,upper-alpha\) "\. "/)
  // a tap still sends the index, not a letter
  page.els.view.fire('click', tap('data-askopt', 'ask_b1|1'))
  await until(() => page.calls.some(c => c.path === '/v1/chat/asks/answer'), 'answer sent')
  assert.deepEqual(page.calls.find(c => c.path === '/v1/chat/asks/answer').body, { session: page.calls.find(c => c.path === '/v1/chat/asks/answer').body.session, ask_id: 'ask_b1', option: 1 })
})

test('letters: an answered card shows the capital letter (picked: "B. text"; typed with a letter: the text plus the option), a card without letter fields is as before', async () => {
  const answered = o => phoneAsk({ group: 'answered', status: 'answered', question: 'Which branch?', options: ['main', 'next', 'later'], answered_by: 'phone:phone', ...o })
  const asks = [
    answered({ ask_id: 'ask_p', answer: 'next', answer_index: 1, answer_picked: true, answer_letter: 'B', answer_option: 'next' }),
    answered({ ask_id: 'ask_t', answer: 'c, <i>and</i> more', answer_index: 2, answer_picked: false, answer_letter: 'C', answer_option: 'later' }),
    answered({ ask_id: 'ask_f', answer: 'something else', answer_index: null, answer_picked: false, answer_letter: null, answer_option: null }),
    answered({ ask_id: 'ask_old', answer: 'main' }),
  ]
  const { routes } = hubOf({ asks })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askans="1"'), 'list')
  page.els.view.fire('click', tap('data-askans', '1'))
  const v = page.text()
  const part = id => v.slice(v.indexOf(`data-askcard="${id}"`), v.indexOf('</div></div>', v.indexOf(`data-askcard="${id}"`)))
  assert.match(part('ask_p'), /<span class="recpt">Picked B\. next<\/span> · <button[^>]*data-askchange="ask_p">Change<\/button> <span class="sub">by phone:phone<\/span>/)
  assert.match(part('ask_t'), /<span class="recpt">Answered: c, &lt;i&gt;and&lt;\/i&gt; more \(C: later\)<\/span> · <button[^>]*data-askchange="ask_t">Change<\/button> <span class="sub">by phone:phone<\/span>/)
  assert.match(part('ask_f'), /<span class="recpt">Answered: something else<\/span> · <button[^>]*data-askchange="ask_f">Change<\/button> <span class="sub">by phone:phone<\/span>/)
  assert.match(part('ask_old'), /<span class="recpt">Answered: main<\/span> · <button[^>]*data-askchange="ask_old">Change<\/button> <span class="sub">by phone:phone<\/span>/)
  assert.doesNotMatch(v, /<i>and<\/i>/)
})

// ---- capital tags and the de-duplicated option text ----

test('dedup: the buttons show the option without a letter prefix of its own, keep another letter\'s prefix, and a tap still sends the index', async () => {
  const asks = [phoneAsk({ ask_id: 'ask_d1', group: 'open', question: 'Merge?', options: ['a) 合併並部署', 'b. 取消', 'a) not my letter', 'plain'] })]
  const { routes } = hubOf({ asks })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('Merge?'), 'list')
  const btns = [...page.text().matchAll(/data-askopt="ask_d1\|(\d)"[^>]*>([^<]*)<\/button>/g)].map(m => [m[1], m[2]])
  assert.deepEqual(btns, [['0', '合併並部署'], ['1', '取消'], ['2', 'a) not my letter'], ['3', 'plain']])
  page.els.view.fire('click', tap('data-askopt', 'ask_d1|0'))
  await until(() => page.calls.some(c => c.path === '/v1/chat/asks/answer'), 'answer sent')
  const body = page.calls.find(c => c.path === '/v1/chat/asks/answer').body
  assert.equal(body.option, 0, 'the server matches the tap to its own options[0] by index')
  assert.equal(body.text, undefined)
})

test('dedup: an answered card shows the capital letter and the de-duplicated text (also for a record with a lowercase letter and no answer_option)', async () => {
  const answered = o => phoneAsk({ group: 'answered', status: 'answered', question: 'Which?', options: ['a) merge', 'b) ship'], answered_by: 'phone:phone', ...o })
  const asks = [
    answered({ ask_id: 'ask_n', answer: 'a) merge', answer_index: 0, answer_picked: true, answer_letter: 'A', answer_option: 'merge' }),
    answered({ ask_id: 'ask_o', answer: 'b) ship', answer_index: 1, answer_picked: true, answer_letter: 'b' }),
    answered({ ask_id: 'ask_x', answer: 'b, and more', answer_index: 1, answer_picked: false, answer_letter: 'b', answer_option: 'ship' }),
  ]
  const { routes } = hubOf({ asks })
  const page = openPage({ routes, hash: '#/asks' })
  await until(() => page.text().includes('data-askans="1"'), 'list')
  page.els.view.fire('click', tap('data-askans', '1'))
  const v = page.text()
  const part = id => v.slice(v.indexOf(`data-askcard="${id}"`), v.indexOf('</div></div>', v.indexOf(`data-askcard="${id}"`)))
  assert.match(part('ask_n'), /<span class="recpt">Picked A\. merge<\/span>/)
  assert.match(part('ask_o'), /<span class="recpt">Picked B\. ship<\/span>/)
  assert.match(part('ask_x'), /<span class="recpt">Answered: b, and more \(B: ship\)<\/span>/)
})

test('dedup: the copy of stripOptionPrefix inside the page gives the same results as hub/asks.js over a case table', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  const table = [
    ['a) x', 0], ['A) x', 0], ['a）x', 0], ['a. x', 0], ['a: x', 0], ['a：x', 0], ['a、x', 0], ['(a) x', 0], ['（a）x', 0], ['[a] x', 0], ['a - x', 0], ['a-x', 0], ['b-tree', 1], ['b2', 1],
    ['be x', 1], ['a.txt', 0], ['C:\\dir', 2], ['a) x', 1], ['Ｂ. x', 1], ['a plan', 0], ['a)', 0], ['(b) - x', 1], ['x', 0], ['', 0],
  ]
  const inPage = JSON.parse(page.run(`JSON.stringify(${JSON.stringify(table)}.map(function (r) { return stripOptionPrefix(r[0], r[1]); }))`))
  assert.deepEqual(inPage, table.map(([t, i]) => stripOptionPrefix(t, i)))
  assert.equal(page.run('stripOptionPrefix.toString()'), stripOptionPrefix.toString())
})

// ---- notification tap with the app already open (docs/MOBILE.md "Notification tap") ----

// a Cache API double holding one entry; `entries` maps request path -> JSON text
function cachesOf(entries = {}) {
  return {
    entries,
    open: async name => {
      assert.equal(name, 'mesh-pending-open')
      return {
        match: async k => { if (!(k in entries)) return undefined; const text = entries[k]; return { json: async () => JSON.parse(text) } },     // the body stays readable after the entry is deleted, as with a Response
        delete: async k => delete entries[k],
        put: async (k, r) => { entries[k] = await r.text() },
      }
    },
  }
}
const pending = (url, age = 0) => JSON.stringify({ url, ts: Date.now() - age })
// the page with a service worker double (message listeners) and a document whose listeners a test can fire
function openApp({ entries, hash = '', withCaches = true, hidden = false } = {}) {
  const sw = { listeners: [], updates: 0 }
  const navigatorX = {
    userAgent: 'test',
    serviceWorker: {
      addEventListener: (t, f) => { if (t === 'message') sw.listeners.push(f) },
      getRegistration: async () => ({ update: async () => { sw.updates += 1 } }),
    },
  }
  const docListeners = {}
  const doc = { hidden, addEventListener: (t, f) => { (docListeners[t] ??= []).push(f) } }
  const store = cachesOf(entries)
  const { routes } = hubOf()
  const page = openPage({ routes, hash, docExtra: doc, ctxExtra: { navigator: navigatorX, ...(withCaches ? { caches: store } : {}) } })
  page.run('var __routes = 0, __route = route; route = function () { __routes += 1; return __route(); };')
  return { page, sw, doc, store, routeCount: () => page.run('__routes'), fireDoc: t => { for (const f of docListeners[t] ?? []) f() }, message: data => sw.listeners.forEach(f => f({ data })) }
}

test('tap: a pending target left by the service worker is applied on load and consumed once', async () => {
  const entries = { '/chat/pending-open': pending('/chat#/asks') }
  const a = openApp({ entries })
  await until(() => a.page.hash() === '#/asks', 'target applied')
  await until(() => !('/chat/pending-open' in entries), 'entry deleted')
  const before = a.routeCount()
  a.page.win.fire('focus')
  await sleep(50)
  assert.equal(a.routeCount(), before, 'nothing pending any more: focus does not route again')
})

test('tap: the entry is read again on visibilitychange (visible), window focus and pageshow; a hidden page does not consume it on visibilitychange', async () => {
  const a = openApp({ entries: {} })
  await sleep(30)
  for (const [how, fire] of [
    ['visibilitychange', () => { a.doc.hidden = false; a.fireDoc('visibilitychange') }],
    ['focus', () => a.page.win.fire('focus')],
    ['pageshow', () => a.page.win.fire('pageshow')],
  ]) {
    a.store.entries['/chat/pending-open'] = pending('/chat#/new')
    fire()
    await until(() => a.page.hash() === '#/new', `${how} applies the target`)
    await until(() => !('/chat/pending-open' in a.store.entries), `${how} consumes it`)
    a.page.go('')
  }
  a.store.entries['/chat/pending-open'] = pending('/chat#/new')
  a.doc.hidden = true
  a.fireDoc('visibilitychange')
  await sleep(50)
  assert.ok('/chat/pending-open' in a.store.entries, 'hidden: left for the next time the page is shown')
})

test('tap: a stale entry (older than 2 minutes) and an unsafe url are ignored but still deleted', async () => {
  for (const [what, value] of [['stale', pending('/chat#/asks', 3 * 60 * 1000)], ['no ts', JSON.stringify({ url: '/chat#/asks' })], ['other origin', pending('https://evil.example.com/chat#/asks')], ['protocol-relative', pending('//evil.example.com/chat#/asks')], ['outside /chat', pending('/admin#/asks')], ['junk', '{"url":42,"ts":1}']]) {
    const entries = { '/chat/pending-open': value }
    const a = openApp({ entries })
    await until(() => !('/chat/pending-open' in entries), `${what}: entry deleted`)
    await sleep(20)
    assert.equal(a.page.hash(), '', `${what}: nothing applied`)
  }
})

test('tap: a target equal to the current hash still renders (route() is forced), a url without # goes home, a different hash is set', async () => {
  const same = openApp({ hash: '#/asks', entries: { '/chat/pending-open': pending('/chat#/asks') } })
  await until(() => same.routeCount() >= 1 && same.page.text().includes('Deploy to prod?'), 'the initial route is the target (one route, no extra load route)')
  assert.equal(same.page.hash(), '#/asks')

  const home = openApp({ hash: '#/asks', entries: { '/chat/pending-open': pending('/chat') } })
  await until(() => home.page.hash() === '', 'home')

  const bare = openApp({ hash: '#/asks', entries: { '/chat/pending-open': pending('/chat#') } })
  await until(() => bare.page.hash() === '', 'a bare # is home too')

  const other = openApp({ hash: '', entries: { '/chat/pending-open': pending('/chat#/asks') } })
  await until(() => other.page.hash() === '#/asks', 'hash set, hashchange routes')
  await until(() => other.page.text().includes('Deploy to prod?'), 'the Inbox rendered')
})

test('tap: the service worker message applies the target (also an equal hash and a url without #), ignores unsafe urls, and clears the pending entry', async () => {
  const entries = {}
  const a = openApp({ hash: '#/asks', entries })
  await sleep(30)
  const n = a.routeCount()
  entries['/chat/pending-open'] = pending('/chat#/asks')
  a.message({ type: 'open', url: '/chat#/asks' })
  assert.equal(a.routeCount(), n + 1, 'equal hash: route() directly')
  await until(() => !('/chat/pending-open' in entries), 'pending cleared')
  a.message({ type: 'open', url: '/chat' })
  assert.equal(a.page.hash(), '', 'no #: home')
  a.message({ type: 'open', url: '/chat#/new' })
  assert.equal(a.page.hash(), '#/new')
  for (const bad of ['//evil.example.com', 'https://evil.example.com/chat#/asks', '/other#/asks', 42, undefined]) a.message({ type: 'open', url: bad })
  a.message({ type: 'other', url: '/chat#/asks' })
  assert.equal(a.page.hash(), '#/new')
})

test('tap: without the Cache API (no caches) the page still works and the message path still navigates', async () => {
  const a = openApp({ withCaches: false })
  await sleep(30)
  a.fireDoc('visibilitychange')
  a.page.win.fire('focus')
  a.page.win.fire('pageshow')
  a.message({ type: 'open', url: '/chat#/asks' })
  assert.equal(a.page.hash(), '#/asks')
  const plain = openPage({ routes: hubOf().routes })       // no navigator, no caches, no document listeners at all
  await until(() => plain.text().includes('data-asks="1"'), 'home renders')
})

test('tap: visible again asks the browser to update the service worker (at most once a minute)', async () => {
  const a = openApp({ entries: {} })
  await sleep(30)
  a.doc.hidden = false
  a.fireDoc('visibilitychange')
  await until(() => a.sw.updates === 1, 'update() called')
  a.fireDoc('visibilitychange')
  await sleep(30)
  assert.equal(a.sw.updates, 1, 'throttled')
})

// ---- resume (docs/MOBILE.md "Resume after suspension"): the app comes back, or a notification is tapped ----

// a page whose document and service worker a test can drive; `wrap(path, call, base)` can answer before the fake hub does
function openLive({ hash = '', hub = {}, wrap = null, ctxExtra = {} } = {}) {
  const { s, routes } = hubOf(hub)
  const listeners = {}, sw = []
  const doc = { hidden: false, addEventListener: (t, f) => { (listeners[t] ??= []).push(f) } }
  const navigatorX = { userAgent: 'test', serviceWorker: { addEventListener: (t, f) => { if (t === 'message') sw.push(f) }, getRegistration: async () => ({ update: async () => {} }) } }
  const page = openPage({ hash, docExtra: doc, ctxExtra: { navigator: navigatorX, ...ctxExtra }, routes: (p, c) => (wrap ? wrap(p, c, routes) : routes(p, c)) })
  const events = {
    visibilitychange: () => { doc.hidden = false; for (const f of listeners.visibilitychange ?? []) f() },
    focus: () => page.win.fire('focus'),
    pageshow: () => page.win.fire('pageshow'),
  }
  return { s, page, doc, events, message: data => sw.forEach(f => f({ data })), askCalls: () => page.calls.filter(c => c.path === '/v1/chat/asks') }
}
const noDebounce = page => page.run('resumeAt = 0')

test('resume: visibilitychange, pageshow and focus each read the Inbox again; a burst is one resume; hidden does nothing; the page start is not a resume', async () => {
  const x = openLive({ hash: '#/asks' })
  x.events.pageshow(); x.events.focus()
  await until(() => x.page.text().includes('Deploy to prod?'), 'inbox')
  await sleep(50)
  assert.equal(x.askCalls().length, 1, 'events before the first route do not resume')
  for (const how of ['visibilitychange', 'pageshow', 'focus']) {
    noDebounce(x.page)
    const n = x.askCalls().length
    x.events[how]()
    await until(() => x.askCalls().length === n + 1, `${how} reads the list`)
  }
  noDebounce(x.page)
  const n = x.askCalls().length
  x.events.visibilitychange(); x.events.focus(); x.events.pageshow()
  await sleep(100)
  assert.equal(x.askCalls().length, n + 1, 'one resume for the burst')
  noDebounce(x.page)
  x.doc.hidden = true
  x.events.focus()
  await sleep(50)
  assert.equal(x.askCalls().length, n + 1, 'hidden: no resume')
})

test('resume: a hung list fetch does not block the refetch and its late answer is ignored; after 20 s a load no longer blocks even without a resume', async () => {
  let hang = false, release
  const gate = new Promise(r => { release = r })
  const x = openLive({ hash: '#/asks', wrap: async (p, c, base) => { if (p === '/v1/chat/asks' && hang) { hang = false; await gate; return json(200, { asks: [], counts: countsOf([]) }) } return base(p, c) } })
  await until(() => x.page.text().includes('Deploy to prod?'), 'inbox')
  hang = true
  x.page.run('loadAsks()')
  await until(() => x.page.run('asks.loading') === true && x.askCalls().length === 2, 'in flight')
  x.page.run('loadAsks()')
  assert.equal(x.askCalls().length, 2, 'a normal load only sets "again" while one hangs')
  x.s.asks.push(phoneAsk({ ask_id: 'ask_fresh0001', question: 'Fresh after resume?' }))
  noDebounce(x.page)
  x.events.visibilitychange()
  await until(() => x.page.text().includes('Fresh after resume?') && x.page.run('asks.loading') === false, 'refetched after the resume')
  release()
  await sleep(80)
  assert.match(x.page.text(), /Fresh after resume\?/, 'the old empty answer was ignored')
  assert.doesNotMatch(x.page.text(), /Nothing waiting/)
  hang = true
  x.page.run('loadAsks()')
  await until(() => x.page.run('asks.loading') === true, 'hung again')
  const n = x.askCalls().length
  x.page.run('asks.loadAt = Date.now() - 25000; loadAsks()')
  await until(() => x.askCalls().length === n + 1, 'a new fetch started')
})

test('resume: a dead asks stream (connected, never errors) is aborted and reopened; a pending reconnect backoff is dropped', async () => {
  const x = openLive({ hub: { sse: true } })
  await until(() => x.page.run('asksOk') === true && x.s.streams === 1, 'stream up')
  const streams = () => x.page.calls.filter(c => c.path === '/v1/chat/asks/stream')
  await sleep(30)
  noDebounce(x.page)
  x.events.pageshow()
  await until(() => x.s.streams === 2, 'reopened')
  assert.equal(streams()[0].signal.aborted, true, 'the old stream was aborted')
  assert.equal(streams()[1].signal.aborted, false)
  await until(() => x.page.run('asksOk') === true, 'the new stream is up')
  await sleep(50)
  assert.equal(x.s.streams, 2, 'the dropped stream schedules no reconnect of its own')
  x.s.push('counts', { blocking: 1, open: 2, info: 0, answered: 0, badge: 3 })
  await until(() => x.page.text().includes('<span class="badge">3</span>'), 'the new stream delivers')
  // backoff
  const tm = timerShim()
  let down = true
  const y = openLive({ hub: { sse: true }, ctxExtra: { setTimeout: tm.setTimeout }, wrap: (p, c, base) => (p === '/v1/chat/asks/stream' && down ? json(503, { error: 'down' }) : base(p, c)) })
  await until(() => tm.delays().length === 1, 'first failure')
  tm.fireRetry()
  await until(() => tm.delays().length === 2, 'second failure')
  down = false
  await sleep(30)
  noDebounce(y.page)
  y.events.focus()
  await until(() => y.page.run('asksOk') === true, 'connected at once, not after the backoff')
  assert.equal(y.page.run('asksDelay'), 2000)
})

test('resume: the Inbox says Loading, never "Nothing waiting", until the post-resume fetch answers (cards stay); an error answer clears it too', async () => {
  let gate = null, fail = false
  const x = openLive({ hash: '#/asks', hub: { asks: [] }, wrap: async (p, c, base) => { if (p === '/v1/chat/asks' && gate) await gate; if (p === '/v1/chat/asks' && fail) return json(500, {}); return base(p, c) } })
  await until(() => x.page.text().includes('Nothing waiting'), 'empty Inbox')
  let release
  gate = new Promise(r => { release = r })
  x.s.asks = [phoneAsk({ ask_id: 'ask_late00001', question: 'Arrived while asleep?' })]
  noDebounce(x.page)
  x.events.visibilitychange()
  await until(() => x.page.text().includes('Loading...'), 'Loading')
  x.page.run('renderAsks()')
  assert.doesNotMatch(x.page.text(), /Nothing waiting/)
  release()
  await until(() => x.page.text().includes('Arrived while asleep?') && !x.page.text().includes('Loading...'), 'the card')
  assert.equal(x.page.run('asks.stale'), false)
  gate = new Promise(r => { release = r })
  noDebounce(x.page)
  x.events.focus()
  await until(() => x.page.run('asks.stale') === true && x.page.text().includes('Loading...'), 'Loading again')
  assert.match(x.page.text(), /Arrived while asleep\?/, 'cards in memory stay visible')
  fail = true
  release()
  await until(() => x.page.run('asks.stale') === false && /Could not load the Inbox/.test(x.page.text()), 'error shown, not stale')
})

test('resume: the home Inbox badge is fresh after a resume', async () => {
  const x = openLive({})
  await until(() => x.page.text().includes('<span class="badge">2</span>'), 'badge 2')
  x.s.asks.push(phoneAsk({ ask_id: 'ask_more00001', group: 'blocking', blocking: true }))
  await sleep(30)
  noDebounce(x.page)
  x.events.visibilitychange()
  await until(() => x.page.text().includes('<span class="badge">3</span>'), 'badge 3 after resume')
  assert.ok(x.askCalls().length >= 1, 'the list was read')
})

test('push url: #/asks/<ask_id> opens the Inbox with that ask highlighted and scrolled to once; bad ids are not the Inbox; leaving clears the focus', async () => {
  const x = openLive({ hash: '' })
  const scrolled = []
  x.page.els.view.querySelector = sel => { const id = /"(.*)"/.exec(sel)[1]; return x.page.text().includes(`data-askcard="${id}"`) ? { scrollIntoView: () => scrolled.push(id) } : null }
  await until(() => x.page.text().includes('data-asks="1"'), 'home')
  x.page.go('#/asks/ask_o1')
  await until(() => x.page.text().includes('Name for the new module?'), 'inbox')
  assert.equal(x.page.run('asks.focus'), 'ask_o1')
  assert.match(x.page.text(), /<div class="askc focus" data-askcard="ask_o1">/)
  assert.doesNotMatch(x.page.text(), /askc[^"]*focus[^"]*" data-askcard="ask_b1"/)
  x.page.run('renderAsks()')
  assert.deepEqual(scrolled, ['ask_o1'], 'scrolled once, not on every redraw')
  x.page.go('')
  await until(() => x.page.run('asks.focus') === '' && x.page.text().includes('data-asks="1"'), 'focus cleared')
  x.page.go('#/asks')
  await until(() => x.page.run('asksView') === true && x.page.text().includes('Deploy to prod?'), 'plain #/asks')
  assert.doesNotMatch(x.page.text(), /askc[^"]*focus/)
  for (const bad of ['#/asks/', '#/asks/a b', '#/asks/' + 'x'.repeat(65), '#/asks/a/b', '#/asks/x?y', '#/askss']) {
    x.page.go('')
    await until(() => x.page.run('asksView') === false, 'home')
    x.page.go(bad)
    await sleep(20)
    assert.equal(x.page.run('asksView'), false, `${bad} is not the Inbox`)
  }
  x.page.go('')
  x.page.go('#/asks/ask_a1')
  await until(() => /askc focus" data-askcard="ask_a1"/.test(x.page.text()), 'an answered target is opened under its fold')
})

test('push url: the list call names the tapped ask (?ask=); a tapped ask the first list lacks is read again at 1 s, 3 s, 8 s, then it stops; found or left stops it', async () => {
  const id = 'ask_tapabc123'
  const x = openLive({ hash: '#/asks/' + id, wrap: (p, c, base) => (p === '/v1/chat/asks' && c.query.get('ask') === id ? json(200, { asks: [...x.s.asks, phoneAsk({ ask_id: id, question: 'Tapped one?', group: 'blocking', blocking: true })], counts: x.s.counts() }) : base(p, c)) })
  await until(() => x.page.text().includes('Tapped one?'), 'the tapped ask from the ?ask= response')
  assert.match(x.page.text(), new RegExp(`askc[^"]*focus[^"]*" data-askcard="${id}"`))
  const plain = openLive({ hash: '#/asks' }), odd = openLive({ hash: '#/asks/Not_An_Ask-id' })
  await until(() => plain.page.text().includes('Deploy to prod?') && odd.page.text().includes('Deploy to prod?'), 'inboxes')
  assert.equal(plain.askCalls()[0].query.get('ask'), null)
  assert.equal(odd.askCalls()[0].query.get('ask'), null, 'only ask_ ids go to the hub')

  const timers = (tm) => tm.timers.filter(t => String(t.fn).includes('asks.focusTimer = null'))
  const tm = timerShim(), y = openLive({ hash: '#/asks/' + id, ctxExtra: { setTimeout: tm.setTimeout } })
  await until(() => timers(tm).length === 1, 'first retry scheduled')
  assert.doesNotMatch(y.page.text(), /Tapped one/)
  y.s.asks.push(phoneAsk({ ask_id: id, question: 'Tapped one?' }))
  timers(tm)[0].fn()
  await until(() => y.page.text().includes('Tapped one?'), 'found by the retry')
  await sleep(50)
  assert.equal(timers(tm).length, 1, 'found: no more retries')

  const tm2 = timerShim(), z = openLive({ hash: '#/asks/ask_nothere01', ctxExtra: { setTimeout: tm2.setTimeout } })
  for (let i = 1; i <= 3; i++) {
    await until(() => timers(tm2).length === i, `retry ${i} scheduled`)
    timers(tm2)[i - 1].fn()
    await until(() => z.askCalls().length === i + 1 && z.page.run('asks.loading') === false, `retry ${i} read the list`)
  }
  await sleep(60)
  assert.deepEqual(timers(tm2).map(t => t.ms), [1000, 2000, 5000], 'three tries, no fourth')

  const tm3 = timerShim(), w = openLive({ hash: '#/asks/ask_nothere02', ctxExtra: { setTimeout: tm3.setTimeout } })
  await until(() => timers(tm3).length === 1, 'scheduled')
  const before = w.askCalls().length
  w.page.go('')
  await sleep(30)
  timers(tm3)[0].fn()
  await sleep(50)
  assert.equal(w.askCalls().length, before, 'left the Inbox: no read')
})

test('push url: a notification tap (SW message) applies #/asks/<id>, even with an equal hash, and reads everything again; two taps both run', async () => {
  const x = openLive({ hash: '#/asks/ask_o1' })
  await until(() => x.page.text().includes('Name for the new module?'), 'inbox')
  await sleep(30)
  x.s.asks.push(phoneAsk({ ask_id: 'ask_new000001', question: 'Posted while asleep?' }))
  x.message({ type: 'open', url: '/chat#/asks/ask_o1' })
  await until(() => x.page.text().includes('Posted while asleep?'), 'refetched by the tap')
  x.message({ type: 'open', url: '/chat#/asks/ask_b1' })
  assert.equal(x.page.hash(), '#/asks/ask_b1')
  await until(() => /askc[^"]*focus[^"]*" data-askcard="ask_b1"/.test(x.page.text()), 'highlight moves')
  await sleep(30)
  const m = x.askCalls().length
  x.message({ type: 'open', url: '/chat#/asks/ask_b1' }); x.message({ type: 'open', url: '/chat#/asks/ask_b1' })
  await until(() => x.askCalls().length >= m + 2, 'both taps read the list')
})

// a chat thread open (#/peer/<addr>)
function peerHub() {
  const st = { entries: [], threadCalls: 0, agentCalls: 0, actCalls: 0 }
  const wrap = (p, c, base) => {
    switch (p) {
      case '/v1/chat/thread': st.threadCalls += 1; return json(200, { entries: st.entries })
      case '/v1/chat/activity': st.actCalls += 1; return json(200, { events: [], status: null, limit_resets_at: 0 })
      case '/v1/chat/agents': st.agentCalls += 1; return json(200, { agents: [] })
      case '/v1/chat/stream': return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'content-type': 'text/event-stream' } })      // connected, silent, never ends
      default: return base(p, c)
    }
  }
  return { st, wrap }
}
const entry = (id, text) => ({ id, dir: 'in', text, at: Date.now(), state: 'read' })
const peers = [{ address: 'pc/dev', node: 'pc', session: 'dev', online: true }]

test('resume: an open chat thread reads thread, activity and agents again, replaces the silent peer stream, shows Loading while pending, and ignores a hung tick', async () => {
  const { st, wrap } = peerHub()
  let gate = null, hang = false, releaseOld
  const old = new Promise(r => { releaseOld = r })
  const x = openLive({ hash: '#/peer/pc%2Fdev', hub: { peers }, wrap: async (p, c, base) => {
    if (p === '/v1/chat/thread' && hang) { hang = false; await old; return json(200, { entries: [entry('old', 'old answer')] }) }
    if (p === '/v1/chat/thread' && gate) await gate
    return wrap(p, c, base)
  } })
  await until(() => x.page.text().includes('No messages yet'), 'empty thread')
  const peerStreams = () => x.page.calls.filter(c => c.path === '/v1/chat/stream')
  await until(() => peerStreams().length === 1, 'peer stream open')
  await sleep(30)
  hang = true
  x.page.run('lastSig = ""; tick()')
  await until(() => x.page.run('busy') === true && !hang, 'a hung tick')
  const th = () => x.page.calls.filter(c => c.path === '/v1/chat/thread').length, t0 = th()
  x.page.run('tick()')
  assert.equal(th(), t0, 'the hung tick blocks a normal one')
  let release
  gate = new Promise(r => { release = r })
  st.entries = [entry('m1', 'hello after the nap')]
  noDebounce(x.page)
  x.events.visibilitychange()
  await until(() => peerStreams().length === 2, 'peer stream reopened')
  assert.equal(peerStreams()[0].signal.aborted, true)
  assert.equal(peerStreams()[1].signal.aborted, false)
  await until(() => th() === t0 + 1, 'thread read again')
  x.page.run('renderPeer()')
  assert.doesNotMatch(x.page.text(), /No messages yet/, 'pending: Loading, not the empty text')
  assert.match(x.page.text(), /Loading\.\.\./)
  release()
  await until(() => x.page.text().includes('hello after the nap'), 'the message')
  releaseOld()
  await sleep(80)
  assert.doesNotMatch(x.page.text(), /old answer/, 'the hung tick answer was ignored')
  assert.equal(x.page.run('busy'), false)
  assert.ok(st.actCalls >= 2 && st.agentCalls >= 2, 'activity and agents were read again too')
})

test('resume: the agents screen and the home list say Loading, not their empty text, while the post-resume fetch is pending', async () => {
  const { wrap } = peerHub()
  let gate = null
  const x = openLive({ hash: '#/peer/pc%2Fdev/agents', hub: { peers }, wrap: async (p, c, base) => { if (p === '/v1/chat/agents' && gate) await gate; return wrap(p, c, base) } })
  await until(() => x.page.text().includes('No subagents or background tasks'), 'empty agents')
  let release
  gate = new Promise(r => { release = r })
  noDebounce(x.page)
  x.events.pageshow()
  await until(() => x.page.run('viewStale') === true, 'stale')
  x.page.run('renderPeer()')
  assert.match(x.page.text(), /Loading\.\.\./)
  assert.doesNotMatch(x.page.text(), /No subagents/)
  release()
  await until(() => x.page.run('viewStale') === false, 'answered')
  const h = openLive({})
  await until(() => h.page.text().includes('No Claude Code session is online'), 'empty home')
  h.page.run('viewStale = true; renderList()')
  assert.doesNotMatch(h.page.text(), /No Claude Code session is online/)
  assert.match(h.page.text(), /Loading\.\.\./)
})

// ---- round 2: each test fails when its guard in hub/chat.js is removed ----

test('resume guard: the late answer of a superseded asks load (a distinct OLD card) never reaches the page, asks.list or asks.keep', async () => {
  let hang = false, release
  const gate = new Promise(r => { release = r })
  const x = openLive({ hash: '#/asks', wrap: async (p, c, base) => {
    if (p === '/v1/chat/asks' && hang) { hang = false; await gate; const old = phoneAsk({ ask_id: 'ask_oldcard01', question: 'OLD card' }); return json(200, { asks: [old], counts: countsOf([old]) }) }
    return base(p, c)
  } })
  await until(() => x.page.text().includes('Deploy to prod?'), 'inbox')
  hang = true
  x.page.run('loadAsks()')
  await until(() => x.page.run('asks.loading') === true && !hang, 'hung')
  noDebounce(x.page)
  x.events.visibilitychange()
  await until(() => x.page.run('asks.stale') === false && x.page.text().includes('Deploy to prod?'), 'refetched')
  release()
  await sleep(80)
  assert.doesNotMatch(x.page.text(), /OLD card/)
  assert.doesNotMatch(x.page.run('JSON.stringify([asks.list, asks.keep])'), /OLD card/)
  assert.match(x.page.text(), /Deploy to prod\?/)
})

// a chat thread whose thread calls can be held: `holds.push({ gate, entries })`, the next thread call waits for the gate and answers `entries`
function heldThreads(extraPeers = []) {
  const holds = [], st = { threadCalls: 0 }
  const wrap = async (p, c, base) => {
    switch (p) {
      case '/v1/chat/thread': {
        st.threadCalls += 1
        const h = holds.shift()
        if (h) { await h.gate; return json(200, { entries: h.entries }) }
        return json(200, { entries: c.query.get('peer') === 'pc/dev2' ? [entry('d2', 'message of dev2')] : [] })
      }
      case '/v1/chat/activity': return json(200, { events: [], status: null, limit_resets_at: 0 })
      case '/v1/chat/agents': return json(200, { agents: [] })
      case '/v1/chat/stream': return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      default: return base(p, c)
    }
  }
  const hub = { peers: [{ address: 'pc/dev', node: 'pc', session: 'dev', online: true }, { address: 'pc/dev2', node: 'pc', session: 'dev2', online: true }, ...extraPeers] }
  const hold = entries => { let release; const gate = new Promise(r => { release = r }); holds.push({ gate, entries }); return release }
  return { st, wrap, hub, hold }
}

test('resume guard: a hung tick on one view does not keep the next view (hash change) from loading', async () => {
  const t = heldThreads()
  const x = openLive({ hash: '#/peer/pc%2Fdev', hub: t.hub, wrap: t.wrap })
  await until(() => x.page.text().includes('No messages yet'), 'empty thread')
  t.hold([entry('o', 'never delivered')])
  x.page.run('lastSig = ""; tick()')
  await until(() => x.page.run('busy') === true && t.st.threadCalls === 2, 'hung tick')
  x.page.go('#/peer/pc%2Fdev2')
  await until(() => x.page.text().includes('message of dev2'), 'the new view loaded although the old tick hangs')
})

test('resume guard: a tick running over 30 s (TICK_MAX) no longer blocks the next one, and the old answer is ignored', async () => {
  const t = heldThreads()
  const x = openLive({ hash: '#/peer/pc%2Fdev', hub: t.hub, wrap: t.wrap })
  await until(() => x.page.text().includes('No messages yet'), 'empty thread')
  const releaseOld = t.hold([entry('o', 'OLD thread line')])
  x.page.run('lastSig = ""; tick()')
  await until(() => x.page.run('busy') === true, 'hung tick')
  const n = t.st.threadCalls
  x.page.run('lastSig = ""; tick()')
  assert.equal(t.st.threadCalls, n, 'under 30 s: blocked')
  x.page.run('busyAt = Date.now() - 31000; lastSig = ""; tick()')
  await until(() => t.st.threadCalls === n + 1, 'over 30 s: a new tick started')
  releaseOld()
  await sleep(80)
  assert.doesNotMatch(x.page.text(), /OLD thread line/)
})

test('resume guard: a superseded tick answering late neither clears busy nor fires the "again" re-tick while the newer tick still runs', async () => {
  const t = heldThreads()
  const x = openLive({ hash: '#/peer/pc%2Fdev', hub: t.hub, wrap: t.wrap })
  await until(() => x.page.text().includes('No messages yet'), 'empty thread')
  const releaseA = t.hold([entry('a', 'line of A')])
  x.page.run('lastSig = ""; tick()')
  await until(() => x.page.run('busy') === true && t.st.threadCalls === 2, 'tick A hung')
  const releaseB = t.hold([entry('b', 'line of B')])
  x.page.run('busyAt = Date.now() - 31000; lastSig = ""; tick()')
  await until(() => t.st.threadCalls === 3, 'tick B running')
  x.page.run('again = true')
  releaseA()
  await sleep(80)
  assert.equal(x.page.run('busy'), true, 'A landing late does not clear busy of B')
  assert.equal(x.page.run('again'), true, 'A landing late does not consume "again"')
  assert.equal(t.st.threadCalls, 3, 'and starts no re-tick')
  assert.doesNotMatch(x.page.text(), /line of A/)
  releaseB()
  await until(() => t.st.threadCalls === 4, 'B lands, then the pending "again" re-tick runs')
  assert.equal(x.page.run('again'), false)
})

test('resume guard: a forced resume while hidden does not swallow the visibilitychange that follows within 300 ms', async () => {
  const x = openLive({ hub: { sse: true } })
  await until(() => x.page.run('asksOk') === true && x.s.streams === 1, 'stream up')
  await sleep(30)
  x.doc.hidden = true
  const n = x.askCalls().length
  x.message({ type: 'open', url: '/chat' })                       // forced resume while hidden: reads, drops the stream, cannot reopen it
  await until(() => x.askCalls().length === n + 1 && x.page.run('asksAc') === null, 'forced resume ran while hidden')
  assert.equal(x.s.streams, 1)
  x.events.visibilitychange()                                     // visible again, well inside 300 ms
  await until(() => x.s.streams === 2, 'the stream is reopened by the visibilitychange resume')
  await until(() => x.askCalls().length === n + 2, 'and the list is read again')
})

test('the passkey page reports its own JS errors: engine messages only, at most 5 per page load', () => {
  const t = openPage(hubOf())
  const sent = () => t.calls.filter(c => c.path === '/v1/chat/pageerror').map(c => c.body)
  t.win.fire('error', { error: new TypeError('x is undefined'), message: 'Uncaught TypeError: x is undefined', filename: 'https://phone.test/chat/app.js?v=abc', lineno: 12, colno: 3 })
  t.win.fire('unhandledrejection', { reason: Object.assign(new Error('owner words'), { stack: 'Error: owner words\n    at f (https://phone.test/chat/app.js?v=abc:40:7)' }) })
  t.win.fire('unhandledrejection', { reason: 'owner words' })
  for (let i = 0; i < 6; i++) t.win.fire('error', { error: null, message: 'ResizeObserver loop limit', filename: '', lineno: 0, colno: 0 })
  assert.equal(sent().length, 5)
  assert.equal(sent()[0].message, 'TypeError: x is undefined')
  assert.equal(sent()[0].at, 'app.js:12:3')
  assert.equal(sent()[0].version, t.run('APP_VERSION'))
  assert.deepEqual([sent()[1].message, sent()[1].at], ['Error', 'app.js:40:7'])
  assert.equal(sent()[2].message, 'rejected string')
  assert.equal(sent()[3].message, 'ResizeObserver loop limit')
  assert.ok(!JSON.stringify(sent()).includes('owner words'))
})
