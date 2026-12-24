// The per-session mute toggle of the phone session header (hub/notify.js): a "Mute" / "Muted" button in a session's
// thread only, the hub's prefs (muted) on entry, the optimistic tap with its revert on a refusal, and the muted marker
// on the home row. The page script runs against a DOM shim and a scripted fake hub; nothing here talks to a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppCss, chatAppJs, chatPage } from '../hub/chat.js'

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
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
function openPage({ hash = '', routes }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'more', 'mcfgbtn', 'logout', 'ptr', 'filter', 'agentchips', 'namebtn', 'quick']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const header = new El('header')
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}), querySelector: s => (s === 'header' ? header : null) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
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
  vm.runInContext(chatAppJs(), ctx)
  return { els, header, win, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, hash: () => location.hash, toast: () => els.toast.textContent, posts: () => calls.filter(c => c.method === 'POST' && c.path === '/v1/chat/push/mute') }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })

function hubOf(state = {}) {
  const s = { peers: [peer('pc/dev'), peer('pc/other')], sessions: {}, asks: [], muted: [], muteReply: null, ...state }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: s.sessions })
      case '/v1/chat/thread': return json(200, { entries: [] })
      case '/v1/chat/asks': return json(200, { asks: s.asks, counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return c.method === 'GET' ? json(200, { scope: 'all', scopes: ['all', 'mine'], muted: s.muted }) : json(200, { ok: true, scope: c.body.scope })
      case '/v1/chat/push/mute':
        if (s.muteReply) return s.muteReply(c.body)
        s.muted = c.body.on ? [...new Set([...s.muted, c.body.peer])] : s.muted.filter(k => k !== c.body.peer)
        return json(200, { ok: true, muted: s.muted })
      default: return undefined
    }
  }
  return { s, routes }
}

async function thread(page) {
  page.run('nav = { userAgent: "Mozilla/5.0 (Linux; Android 14)" }; pushSub = {}; showMute()')
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev' && page.run('screen') === 'feed', 'thread route')
}

test('header: the mute button is hidden on the home list and the Inbox, visible in a thread with push on', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.run('nav = { userAgent: "Mozilla/5.0 (Linux; Android 14)" }; pushSub = {}; showMute()')
  assert.equal(page.els.mute.hidden, true, 'no mute on the home list')
  page.go('#/asks')
  await until(() => page.run('asksView') === true, 'inbox')
  assert.equal(page.els.mute.hidden, true, 'no mute in the Inbox')
  await thread(page)
  assert.equal(page.els.mute.hidden, false)
  assert.equal(page.els.mute.textContent, 'Mute')
  assert.match(page.els.mute.title, /blocking questions still come through/)
})

test('header: a thread is one row with "...", a muted thread keeps a clear sign there', async () => {
  const { routes } = hubOf({ sessions: { 'pc/dev': { status: 'limited', limit_resets_at: 4102441140000 } } })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.run('nav = { userAgent: "Mozilla/5.0 (Linux; Android 14)" }; pushSub = {}; showMute()')
  assert.equal(page.header.className, '', 'the home header is not a thread header')
  assert.notEqual(page.els.more.hidden, false, 'no "..." on the home list')
  await thread(page)
  assert.equal(page.header.className, 'th')
  assert.equal(page.els.more.hidden, false)
  assert.equal(page.els.more.textContent, '\u22ef')
  await until(() => page.els.title.innerHTML.includes('limit until '), 'short limit words')
  assert.doesNotMatch(page.els.title.innerHTML, /usage limit|resumes/)
  page.els.more.click()
  assert.equal(page.header.className, 'th open')
  page.els.mute.click()
  assert.equal(page.header.className, 'th', 'choosing an action closes the menu')
  assert.equal(page.els.more.textContent, 'Muted')
  assert.equal(page.els.more.className, 'on')
  await until(() => page.toast() === 'Muted dev', 'muted toast')
  page.go('')
  await until(() => page.header.className === '', 'left the thread')
})

test('thread: a tap mutes at once, posts {session, peer, on:true} and keeps the hub\'s muted list; a second tap unmutes', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  page.els.mute.click()
  assert.equal(page.els.mute.textContent, 'Muted', 'optimistic')
  assert.equal(page.els.mute.className, 'on')
  await until(() => page.toast() === 'Muted dev', 'muted toast')
  const p = page.posts()
  assert.equal(p.length, 1)
  assert.deepEqual({ peer: p[0].body.peer, on: p[0].body.on }, { peer: 'pc/dev', on: true })
  assert.deepEqual(s.muted, ['pc/dev'])
  assert.match(page.els.mute.title, /tap to unmute/)

  page.els.mute.click()
  assert.equal(page.els.mute.textContent, 'Mute')
  await until(() => page.toast() === 'Unmuted dev', 'unmuted toast')
  const q = page.posts()
  assert.equal(q.length, 2)
  assert.equal(q[1].body.on, false)
  assert.deepEqual(s.muted, [])
})

test('thread: prefs with muted:[peer] marks the session Muted on entry', async () => {
  const { s, routes } = hubOf()
  s.muted = ['pc/dev']
  const page = openPage({ routes })
  await thread(page)
  await page.run('loadScope()')
  await until(() => page.run('mutedKeys.indexOf("pc/dev")') >= 0, 'prefs read')
  assert.equal(page.els.mute.textContent, 'Muted')
  assert.equal(page.els.mute.className, 'on')
})

test('thread: a refused mute reverts the button and toasts the hub\'s message; a network failure toasts the fallback', async () => {
  const { s, routes } = hubOf()
  s.muteReply = () => json(400, { error: 'too_many_muted', message: 'this phone cannot mute more sessions' })
  const page = openPage({ routes })
  await thread(page)
  page.els.mute.click()
  assert.equal(page.els.mute.textContent, 'Muted', 'optimistic first')
  await until(() => page.toast() === 'this phone cannot mute more sessions', 'hub message')
  assert.equal(page.els.mute.textContent, 'Mute', 'reverted')
  assert.equal(page.els.mute.className, '')
  assert.equal(page.run('mutedKeys.length'), 0)

  s.muteReply = () => json(500, {})
  page.els.mute.click()
  await until(() => page.toast() === 'Mute setting: failed', 'fallback message')
  assert.equal(page.els.mute.textContent, 'Mute')
})

test('home row: a muted session carries the slash-bell marker, a plain one does not', async () => {
  const { s, routes } = hubOf()
  s.muted = ['pc/dev']
  const page = openPage({ routes })
  await thread(page)
  await page.run('loadScope()')
  await until(() => page.run('mutedKeys.indexOf("pc/dev")') >= 0, 'prefs read')
  page.els.back.click()
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home again')
  const html = page.text()
  const rows = html.split('<button class="row')
  const dev = rows.find(r => r.indexOf('data-peer="pc/dev"') >= 0)
  const other = rows.find(r => r.indexOf('data-peer="pc/other"') >= 0)
  assert.match(dev, /&#128277;/)
  assert.ok(dev.indexOf('&#128277;') < dev.indexOf('class="prev sub"'), 'before the subtitle')
  assert.doesNotMatch(other, /&#128277;/)
})

test('header: the model button inside the open "..." menu closes it too', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  page.els.more.click()
  assert.equal(page.header.className, 'th open')
  page.els.mcfgbtn.click()
  assert.equal(page.header.className, 'th')
})

// the layout itself was measured in WebKit at 320 and 390 px; this pins the rules it needs
test('header: on a narrow phone "..." stays on the screen and the limit time wraps instead of being cut', async () => {
  const { routes } = hubOf({ sessions: { 'pc/dev': { status: 'limited', limit_resets_at: 4102441140000 } } })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await until(() => page.els.title.innerHTML.includes('limit until '), 'short limit words')
  assert.equal(page.els.title.className, 'lim')
  const css = chatAppCss()
  assert.match(css, /header\.th h1\.lim small\{white-space:normal/)
  assert.match(css, /@media \(max-width:359px\)\{header\.th\{gap:4px;padding-left:8px;padding-right:8px\}header\.th #stopturn,header\.th #more\{padding:0 8px\}\}/)
})

test('header: "Name" gives a session a display name; the grey line keeps the address name', async () => {
  const { s, routes } = hubOf({ peers: [peer('pc/dev', { conversation_id: 'c1' }), peer('pc/other')] })
  const sent = []
  const page = openPage({ routes: (path, c) => {
    if (path !== '/v1/chat/alias') return routes(path, c)
    sent.push([c.body.peer, c.body.name])
    s.peers = s.peers.map(p => (p.peer === c.body.peer ? { ...p, display_name: c.body.name } : p))
    return json(200, { ok: true, name: c.body.name })
  } })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await until(() => page.els.title.innerHTML.startsWith('dev<small>'), 'the thread is loaded')      // no list load still in flight
  assert.equal(page.els.namebtn.hidden, false)
  page.run('var asked = []; prompt = function (m, v) { asked.push([m, v]); return null }')
  page.els.namebtn.click()
  assert.equal(sent.length, 0, 'cancel sends nothing')
  page.run('prompt = function (m, v) { asked.push([m, v]); return "Kitchen <pi>" }')
  page.els.namebtn.click()
  await until(() => page.els.title.innerHTML.includes('Kitchen &lt;pi&gt;'), 'the new name in the header')
  assert.deepEqual(sent, [['pc/dev', 'Kitchen <pi>']])
  assert.match(page.run('asked[0][0]'), /empty = dev/)
  assert.match(page.els.title.innerHTML, /<small>pc\/dev /, 'the grey line shows the address name')
  page.go('#/')
  await until(() => page.run('peer') === null || page.run('peer') === '', 'home route')
  await until(() => /<span class="name">Kitchen &lt;pi&gt;/.test(page.text()), 'the name on the home row')
  assert.match(page.text(), /<div class="prev sub">dev &middot; /, 'the grey line shows the address name')
  assert.equal(page.els.namebtn.hidden, true, 'no "Name" on the home list')
})

test('composer: quick replies send their text, "Perm given" only fills it in; a draft dims them and the row keeps its height', async () => {
  const { routes } = hubOf()
  const sent = []
  const page = openPage({ routes: (path, c) => {
    if (path !== '/v1/send') return routes(path, c)
    sent.push([c.body.to, c.body.text])
    return json(200, { msg_id: 'm' + sent.length, status: 'queued' })
  } })
  const html = chatPage()
  for (const text of ['Proceed', 'Perm given', 'Mesh report when done']) assert.ok(html.includes(`data-quick="${text}">${text}</button>`), text)
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await until(() => page.els.title.innerHTML.startsWith('dev<small>'), 'the thread is loaded')
  const tap = text => page.els.quick.fire('click', { target: { closest: () => ({ getAttribute: () => text }) } })
  assert.ok(!page.els.quick.className)
  page.els.input.value = 'my own words'
  page.els.input.fire('input')
  assert.equal(page.els.quick.className, 'off', 'dimmed while there is a draft')
  assert.ok(!page.els.quick.hidden, 'typing never takes the row away: the composer keeps its height')
  tap('Proceed')
  assert.equal(page.els.input.value, 'my own words', 'a draft is never overwritten')
  page.els.input.value = ''
  page.els.input.fire('input')
  assert.equal(page.els.quick.className, '')
  for (const [i, text] of ['Proceed', 'Mesh report when done'].entries()) {
    tap(text)
    await until(() => sent.length === i + 1 && page.els.input.value === '' && page.els.quick.className === '', text + ' sent at once, the composer free again')
    await sleep(1100)   // a chip tap within a second of a chip send does nothing (the double-tap test below)
  }
  assert.deepEqual(sent, [['pc/dev', 'Proceed'], ['pc/dev', 'Mesh report when done']])
  // "Perm given" grants authority: a tap only fills the composer, the owner taps Send
  tap('Perm given')
  await sleep(100)
  assert.equal(sent.length, 2, 'a tap alone sends nothing')
  assert.equal(page.els.input.value, 'Perm given')
  assert.equal(page.els.quick.className, 'off')
  page.go('#/peer/pc%2Fother')
  await until(() => page.run('peer') === 'pc/other', 'the other thread')
  assert.equal(page.els.input.value, '', 'the filled text does not follow to another session')
  tap('Perm given')
  page.els.composer.requestSubmit()      // the Send button
  await until(() => sent.length === 3, 'the send')
  assert.deepEqual(sent[2], ['pc/other', 'Perm given'])
})

test('composer: a second tap on a quick reply right after a chip send does nothing', async () => {
  const { routes } = hubOf()
  const sent = []
  const page = openPage({ routes: (path, c) => {
    if (path !== '/v1/send') return routes(path, c)
    sent.push(c.body.text)
    return json(200, { msg_id: 'm' + sent.length, status: 'queued' })
  } })
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev', 'the thread')
  const tap = text => page.els.quick.fire('click', { target: { closest: () => ({ getAttribute: () => text }) } })
  tap('Proceed')
  await until(() => sent.length === 1 && page.els.input.value === '' && page.els.quick.className === '', 'the first send')
  await sleep(150)
  tap('Proceed')       // the second tap of a double tap, the send already over
  tap('Perm given')
  await sleep(100)
  assert.deepEqual(sent, ['Proceed'])
  assert.equal(page.els.input.value, '', 'no chip fills the composer either')
  await sleep(900)
  tap('Proceed')
  await until(() => sent.length === 2, 'a tap a second later sends again')
})
