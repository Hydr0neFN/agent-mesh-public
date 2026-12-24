// The home list shows one row per session: an agentd session started from the phone merges into the peer row of the same
// node (peer.session_id === session.claude_session), which carries the Stop button; only unmerged sessions stay under
// "Started from here". The page script runs against a DOM shim and a scripted fake hub.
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

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
// remote:false runs the plain page script (no REMOTE global), as the tailnet origin does.
function openPage({ hash = '', routes, remote = true }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'mcfgbtn', 'mcfgpanel', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  els.mcfgbtn.hidden = true
  els.mcfgpanel.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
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
    setTimeout: (fn, ms) => { timers.push({ fn, ms, id: timers.length + 1 }); return timers.length },
    clearTimeout: id => { cleared.add(id) },
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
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
    text: () => els.view.innerHTML,
    toast: () => els.toast.textContent,
    sessionsGets: () => calls.filter(c => c.method === 'GET' && c.path === '/v1/agentd/sessions'),
  }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })

function hubOf(state = {}) {
  const s = {
    peers: [peer('pc/dev', { session_id: 'c1' }), peer('pc/inter', { session_id: 'c2' })],
    sessions: {},
    threads: [],
    machines: [{ node: 'pc', online: true }],
    agentd: [{ id: '0123456789abcdef', mode: 'headless', status: 'running', claude_session: 'c1', dir: 'C:\\code\\app', title: 'nightly' }],
    ...state,
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: s.threads })
      case '/v1/chat/sessions': return json(200, { sessions: s.sessions })
      case '/v1/chat/thread': return json(200, { entries: [] })
      case '/v1/chat/activity': return json(200, { events: [], status: null })
      case '/v1/send': return json(200, { ok: true, msg_id: 'm1' })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/agentd/machines': return json(200, { machines: s.machines })
      case '/v1/agentd/sessions': return json(200, { sessions: s.agentd })
      case '/v1/agentd/stop': return json(200, { ok: true })
      default: return undefined
    }
  }
  return { s, routes }
}

// the merged row is a div.row holding the avatar, then button.rowmain[data-peer] (the unread badge sits in its pills), then the Stop button
const mergedRow = (v, key) => new RegExp(`<div class="row[^"]*"><span class="av [^"]*">.*?</span><button class="rowmain" data-peer="${key}" type="button">.*?</button><button class="stopbtn`).test(v)
const onlinePart = v => v.slice(v.indexOf('<h2>Online ('))

test('a matched session is ONE row with a Stop control, not in "Started from here"', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.run('ctl.json') !== undefined, 'agentd sessions')
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  const v = page.text()
  assert.equal((v.match(/data-peer="pc\/dev"/g) || []).length, 1, 'exactly one row for the session')
  assert.ok(mergedRow(v, 'pc/dev'), 'the row is a rowmain button between the avatar and the Stop button')
  assert.match(v, /<div class="row mrg"><span class="av [^"]*">D<i class="st on"><\/i><\/span><button class="rowmain" data-peer="pc\/dev" type="button">/, 'the avatar is a sibling before the button')
  assert.match(chatPage(), /button\.rowmain\{border:0;background:none;text-align:left;padding:0;color:inherit\}/, 'the rowmain button is reset')
  assert.match(v, /<button[^>]*data-stop="pc\|0123456789abcdef"/, 'the row carries the Stop button')
  assert.doesNotMatch(v, /data-ctl="pc\|0123456789abcdef"/, 'not in Started from here')
  assert.doesNotMatch(v, /Started from here/, 'no heading when every session merged')
})

test('the unread badge of a merged row is shown in the pills of the rowmain button', async () => {
  const { routes } = hubOf({ threads: [{ peer: 'pc/dev', unread: 2, last_text: 'hi', last_dir: 'in', last_at: 1790000005000 }] })
  const page = openPage({ routes })
  await until(() => page.run('ctl.json') !== undefined, 'agentd sessions')
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  const v = page.text()
  assert.match(v, /<span class="badge">2<\/span><span class="time">[^<]*<\/span><\/div><\/button><button class="stopbtn/, 'the badge is in the row pills, before Stop')
  assert.ok(mergedRow(v, 'pc/dev'), 'the row keeps its shape with the badge')
})

test('an unmatched agentd session still shows in "Started from here"', async () => {
  const { routes } = hubOf({ agentd: [
    { id: '0123456789abcdef', mode: 'headless', status: 'running', claude_session: 'c1', dir: 'C:\\code\\app', title: 'nightly' },
    { id: 'fedcba9876543210', mode: 'headless', status: 'idle', claude_session: 'zz', dir: '/old', title: 'older one' },
  ] })
  const page = openPage({ routes })
  await until(() => page.run('ctl.json') !== undefined, 'agentd sessions')
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  const v = page.text()
  assert.match(v, /Started from here \(1\)/, 'only the unmerged session is counted')
  assert.match(v, /data-ctl="pc\|fedcba9876543210"/, 'the unmerged session keeps its control row')
  assert.doesNotMatch(v, /data-ctl="pc\|0123456789abcdef"/, 'the merged session has no control row')
})

test('an offline matched peer lands in Online, not Older', async () => {
  const { routes } = hubOf({
    peers: [peer('pc/dev', { session_id: 'c1', online: false })],
    agentd: [{ id: '0123456789abcdef', mode: 'headless', status: 'idle', claude_session: 'c1', dir: '/x', title: 'idle one' }],
  })
  const page = openPage({ routes })
  await until(() => page.run('ctl.json') !== undefined, 'agentd sessions')
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  const v = page.text()
  assert.match(v, /Online \(1\)/, 'it is listed online')
  assert.ok(onlinePart(v).includes('data-peer="pc/dev"'), 'the row is in the Online section')
  assert.doesNotMatch(v, /Older sessions/, 'not on the Older page')
  assert.doesNotMatch(v, /<span class="dot on"><\/span>/, 'its offline dot is kept')
})

test('with two matching peers the online one is merged', async () => {
  const { routes } = hubOf({
    peers: [peer('pc/off', { session_id: 'c1', online: false, last_seen: 1790000009999 }), peer('pc/dev', { session_id: 'c1' })],
    agentd: [{ id: '0123456789abcdef', mode: 'headless', status: 'running', claude_session: 'c1', dir: '/x' }],
  })
  const page = openPage({ routes })
  await until(() => page.run('ctl.json') !== undefined, 'agentd sessions')
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  const v = page.text()
  assert.equal((v.match(/data-stop=/g) || []).length, 1, 'only one peer is merged')
  assert.ok(onlinePart(v).includes('data-peer="pc/dev"'), 'the online peer is the merged row')
  assert.match(v, /Online \(1\)/)
  assert.match(v, /Older sessions \(1\)/, 'the other matching peer stays an ordinary offline row')
  assert.ok(!v.includes('data-ctl='), 'merged session is not in Started from here')
})

test('the heading is hidden when all sessions are merged', async () => {
  const { routes } = hubOf({
    peers: [peer('pc/dev', { session_id: 'c1' }), peer('pc/inter', { session_id: 'c2' })],
    agentd: [
      { id: '0123456789abcdef', mode: 'headless', status: 'running', claude_session: 'c1', dir: '/x' },
      { id: 'fedcba9876543210', mode: 'window', status: 'idle', claude_session: 'c2', dir: '/y' },
    ],
  })
  const page = openPage({ routes })
  await until(() => page.run('ctl.json') !== undefined, 'agentd sessions')
  await until(() => page.text().includes('data-stop="pc|fedcba9876543210"'), 'merged rows')
  const v = page.text()
  assert.doesNotMatch(v, /Started from here/, 'no heading when every session merged')
  assert.doesNotMatch(v, /data-ctl/, 'no control row left')
})
