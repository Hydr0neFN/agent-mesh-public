// The composer's @ path autocomplete: a token like "@src/a" in an open remote thread lists the session folder through
// the same GET /v1/agentd/fs the Files screen uses, and a tap on a pill completes the path. The page script runs
// against a DOM shim and a scripted fake hub; nothing here talks to a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs, chatPage } from '../hub/chat.js'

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
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', attrs: {}, style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
  setAttribute(k, v) { this.attrs[k] = String(v) }
  removeAttribute(k) { delete this.attrs[k] }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
// a click on a pill: closest('[data-atpath]') answers it with both data attributes the page reads
const atTap = (path, type) => ({
  target: { closest: sel => (sel === '[data-atpath]' ? { getAttribute: k => (k === 'data-atpath' ? path : k === 'data-attype' ? type : null) } : null) },
})

// A page wired to a fake hub: `routes(path-without-query, { method, query, body, url })` -> Response | undefined (404).
// remote:false runs the plain page script (no REMOTE global), as the tailnet origin does.
function openPage({ routes, remote = true }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'atstrip', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'repobtn', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  els.atstrip.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = [], timers = [], cleared = new Set(), store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, id: timers.length + 1, fired: false }); return timers.length },
    clearTimeout: id => { cleared.add(id) },
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, url: p, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return {
    els, win, calls, timers, cleared,
    run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    hash: () => location.hash,
    text: () => els.view.innerHTML,
    fsGets: () => calls.filter(c => c.method === 'GET' && c.path === '/v1/agentd/fs'),
    // the page's setTimeout is recorded, not run: fire the 120 ms autocomplete debounce by hand
    fire: ms => { for (const t of timers.slice()) if (t.ms === ms && !t.fired) { t.fired = true; t.fn() } },
  }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })

function hubOf(state = {}) {
  const s = {
    peers: [peer('pc/dev', { session_id: 'c1', cwd: '/home/me/proj' }), peer('pc/nocwd', { session_id: 'c2' })],
    fs: () => json(200, { ok: true, path: '', entries: [] }),
    ...state,
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/thread': return json(200, { entries: [] })
      case '/v1/chat/activity': return json(200, { events: [], status: 'idle' })
      case '/v1/chat/agents': return json(200, { agents: [] })
      case '/v1/chat/tasks': return json(200, { own: null, others: [] })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/agentd/sessions': return json(200, { sessions: [] })
      case '/v1/agentd/fs': return typeof s.fs === 'function' ? s.fs(c) : s.fs
      default: return undefined
    }
  }
  return { s, routes }
}

async function thread(page, name = 'pc/dev') {
  page.go('#/peer/' + encodeURIComponent(name))
  await until(() => page.run('peer') === name && page.run('screen') === 'feed', 'thread route')
  await until(() => page.run('!!peerRec(' + JSON.stringify(name) + ')'), 'peer record')
  await until(() => page.text().includes('No messages yet'), 'thread render')
}

// set the text and the caret by hand (the shim has no selectionStart), fire the input event, then the debounce
async function typeAt(page, text, caret) {
  page.els.input.value = text
  page.els.input.selectionStart = caret === undefined ? text.length : caret
  page.els.input.fire('input')
  page.fire(120)
  await sleep(20)
}

const strip = page => page.els.atstrip
const items = page => (strip(page).innerHTML.match(/class="atitem"/g) || []).length

test('typing @sr asks the session folder root and lists only the names that start with sr', async () => {
  const entries = [
    { name: 'src', type: 'dir' },
    { name: 'SRC2', type: 'dir' },
    { name: 'sr.js', type: 'file', size: 12 },
    { name: 'other.js', type: 'file', size: 3 },
  ]
  const page = openPage({ routes: hubOf({ fs: () => json(200, { ok: true, path: '', entries }) }).routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await typeAt(page, '@sr')

  const gets = page.fsGets()
  assert.equal(gets.length, 1, 'one listing request')
  assert.equal(gets[0].query.get('node'), 'pc')
  assert.equal(gets[0].query.get('dir'), '/home/me/proj')
  assert.equal(gets[0].query.get('path'), null, 'the root carries no path parameter')
  assert.equal(strip(page).hidden, false, 'the strip is shown')
  assert.match(strip(page).innerHTML, /data-atpath="src" data-attype="dir">src\//)
  assert.match(strip(page).innerHTML, /data-atpath="SRC2" data-attype="dir">SRC2\//, 'the prefix match is case-insensitive')
  assert.match(strip(page).innerHTML, /data-atpath="sr\.js" data-attype="file">sr\.js</)
  assert.doesNotMatch(strip(page).innerHTML, /other\.js/, 'a non-matching name is left out')
})

test('@src/ lists that folder with path=src', async () => {
  const page = openPage({
    routes: hubOf({
      fs: c => json(200, { ok: true, path: c.query.get('path') || '', entries: c.query.get('path') === 'src'
        ? [{ name: 'a.js', type: 'file', size: 5 }]
        : [{ name: 'src', type: 'dir' }] }),
    }).routes,
  })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await typeAt(page, '@src/')

  assert.equal(page.fsGets().length, 1)
  assert.equal(page.fsGets()[0].query.get('path'), 'src')
  assert.match(strip(page).innerHTML, /data-atpath="src\/a\.js" data-attype="file">a\.js</)
})

test('an email-like a@b (no whitespace before the @) shows nothing and makes no request', async () => {
  const page = openPage({ routes: hubOf().routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await typeAt(page, 'mail a@b')

  assert.equal(page.fsGets().length, 0, 'no listing request')
  assert.equal(strip(page).hidden, true)
  assert.equal(strip(page).innerHTML, '')
})

test('hidden entries are never suggested', async () => {
  const entries = [
    { name: 'src', type: 'dir' },
    { name: 'secret.txt', type: 'file', size: 9, hidden: true },
    { name: 'scrt', type: 'dir', hidden: true },
  ]
  const page = openPage({ routes: hubOf({ fs: () => json(200, { ok: true, path: '', entries }) }).routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await typeAt(page, '@s')

  assert.match(strip(page).innerHTML, /data-atpath="src"/)
  assert.doesNotMatch(strip(page).innerHTML, /secret\.txt/)
  assert.doesNotMatch(strip(page).innerHTML, /data-atpath="scrt"/)
})

test('a suggested name is HTML-escaped', async () => {
  const page = openPage({ routes: hubOf({ fs: () => json(200, { ok: true, path: '', entries: [{ name: '<b>x</b>', type: 'file', size: 1 }] }) }).routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await typeAt(page, '@<b')

  const html = strip(page).innerHTML
  assert.ok(!html.includes('<b>x</b>'), 'a name is never markup')
  assert.match(html, /data-atpath="&lt;b&gt;x&lt;\/b&gt;"/, 'the path is escaped')
  assert.match(html, />&lt;b&gt;x&lt;\/b&gt;</, 'the label is escaped')
})

test('tapping a folder pill completes to @src/ and lists that folder at once', async () => {
  const page = openPage({
    routes: hubOf({
      fs: c => json(200, { ok: true, path: c.query.get('path') || '', entries: c.query.get('path') === 'src'
        ? [{ name: 'a.js', type: 'file', size: 5 }]
        : [{ name: 'src', type: 'dir' }] }),
    }).routes,
  })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await typeAt(page, '@sr')
  assert.match(strip(page).innerHTML, /data-atpath="src"/)

  strip(page).fire('click', atTap('src', 'dir'))
  assert.equal(page.els.input.value, '@src/')
  assert.equal(page.els.input.selectionStart, 5, 'the caret sits after the completed token')

  page.fire(120)
  await sleep(20)
  await until(() => page.fsGets().length === 2, 'the completion refreshes the listing')
  assert.equal(page.fsGets()[1].query.get('path'), 'src')
  await until(() => strip(page).innerHTML.includes('data-atpath="src/a.js"'), 'the folder suggestions')
})

test('tapping a file pill completes to @src/a.js and hides the strip', async () => {
  const page = openPage({
    routes: hubOf({
      fs: c => json(200, { ok: true, path: c.query.get('path') || '', entries: c.query.get('path') === 'src'
        ? [{ name: 'a.js', type: 'file', size: 5 }]
        : [{ name: 'src', type: 'dir' }] }),
    }).routes,
  })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await typeAt(page, '@src/')
  assert.match(strip(page).innerHTML, /data-atpath="src\/a\.js"/)

  strip(page).fire('click', atTap('src/a.js', 'file'))
  assert.equal(page.els.input.value, '@src/a.js ')
  assert.equal(strip(page).hidden, true, 'a completed file leaves nothing to pick')
  assert.equal(strip(page).innerHTML, '')
})

test('a second listing of the same folder within 30 s comes from the cache', async () => {
  const page = openPage({ routes: hubOf({ fs: () => json(200, { ok: true, path: '', entries: [{ name: 'src', type: 'dir' }] }) }).routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await typeAt(page, '@sr')
  assert.equal(page.fsGets().length, 1)

  await typeAt(page, '@sr')
  assert.equal(page.fsGets().length, 1, 'the cached folder is not requested again')
  assert.match(strip(page).innerHTML, /data-atpath="src"/, 'the strip is rebuilt from the cache')
})

test('a late answer for a token that changed is ignored', async () => {
  const pending = []
  const page = openPage({ routes: hubOf({ fs: () => new Promise(r => pending.push(r)) }).routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)

  await typeAt(page, '@sr')
  await until(() => pending.length === 1 && page.fsGets().length === 1, 'the first request')

  await typeAt(page, '@zz')
  await until(() => pending.length === 2, 'the second request')

  pending[0](json(200, { ok: true, path: '', entries: [{ name: 'sr-old', type: 'dir' }] }))
  await sleep(30)
  assert.doesNotMatch(strip(page).innerHTML, /sr-old/, 'the old token answer never renders')

  pending[1](json(200, { ok: true, path: '', entries: [{ name: 'zz-new', type: 'dir' }] }))
  await until(() => strip(page).innerHTML.includes('zz-new'), 'the current token answer renders')
})

test('the plain origin and a peer without a cwd make no request', async () => {
  const plain = openPage({ routes: hubOf().routes, remote: false })
  await until(() => plain.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(plain)
  await typeAt(plain, '@sr')
  assert.equal(plain.fsGets().length, 0, 'no listing on the tailnet origin')
  assert.equal(strip(plain).hidden, true)

  const nocwd = openPage({ routes: hubOf().routes })
  await until(() => nocwd.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(nocwd, 'pc/nocwd')
  await typeAt(nocwd, '@sr')
  assert.equal(nocwd.fsGets().length, 0, 'no listing without a session folder')
  assert.equal(strip(nocwd).hidden, true)
})

test('an error answer just hides the strip, with no toast', async () => {
  const page = openPage({ routes: hubOf({ fs: () => json(503, { error: 'offline', message: 'machine offline' }) }).routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await typeAt(page, '@sr')

  assert.equal(page.fsGets().length, 1)
  assert.equal(strip(page).hidden, true)
  assert.equal(strip(page).innerHTML, '')
  assert.equal(page.els.toast.textContent, '', 'no toast for a failed listing')
})

test('at most 8 suggestions, directories before files', async () => {
  const entries = []
  for (let i = 0; i < 10; i++) entries.push({ name: 'd' + i, type: 'dir' })
  entries.push({ name: 'dx.js', type: 'file', size: 1 })
  const page = openPage({ routes: hubOf({ fs: () => json(200, { ok: true, path: '', entries }) }).routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await typeAt(page, '@d')

  assert.equal(items(page), 8, 'eight pills at most')
  assert.match(strip(page).innerHTML, /data-atpath="d0"/)
  assert.match(strip(page).innerHTML, /data-atpath="d7"/)
  assert.doesNotMatch(strip(page).innerHTML, /data-atpath="d8"/, 'the ninth directory is cut')
  assert.doesNotMatch(strip(page).innerHTML, /data-atpath="dx\.js"/, 'a file is cut before a folder')
})
