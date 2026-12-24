// Resuming a session from an open thread: an offline peer whose agentd session is idle gets its messages through
// POST /v1/agentd/send (auto-resume), a stopped one needs the [Resume] button first, an unknown one keeps the mesh
// outbox. The page script runs against a DOM shim and a scripted fake hub.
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
  get classList() { const o = this; return { toggle(c, on) { const s = new Set(String(o.className || '').split(/\s+/).filter(Boolean)); if (on) s.add(c); else s.delete(c); o.className = [...s].join(' ') } } }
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
    posts: p => calls.filter(c => c.method === 'POST' && c.path === p),
  }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const ID = '0123456789abcdef'
const session = (o = {}) => ({ id: ID, mode: 'headless', status: 'idle', claude_session: 'c1', dir: '/x', title: 'dev', ...o })

function hubOf(state = {}) {
  const s = {
    peers: [peer('pc/dev', { session_id: 'c1', online: false })],
    sessions: {},
    machines: [{ node: 'pc', online: true }],
    agentd: [session()],
    sessionsStatus: 200,
    sessionsThrow: false,
    resumeReply: null,
    sendReply: null,
    ...state,
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: s.sessions })
      case '/v1/chat/thread': return json(200, { entries: [] })
      case '/v1/chat/activity': return json(200, { events: [], status: null })
      case '/v1/send': return json(200, { ok: true, msg_id: 'm1' })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/agentd/machines': return json(200, { machines: s.machines })
      case '/v1/agentd/sessions':
        if (s.sessionsThrow) throw new Error('network down')
        return s.sessionsStatus === 200 ? json(200, { sessions: s.agentd }) : json(s.sessionsStatus, { error: 'agentd_offline' })
      case '/v1/agentd/resume': return s.resumeReply ? s.resumeReply(c.body) : json(200, { ok: true, id: c.body.id, status: 'idle', resumed: true })
      case '/v1/agentd/send':
        if (s.sendReply) return s.sendReply(c.body)
        return json(200, { ok: true, id: c.body.id, status: 'delivered' })
      case '/v1/agentd/stop': return json(200, { ok: true })
      default: return undefined
    }
  }
  return { s, routes }
}

async function thread(page) {
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev' && page.run('screen') === 'feed', 'thread route')
  await until(() => page.text().includes('msgs'), 'thread render')
  await until(() => page.run('stopT.list !== null'), 'sessions list')
}

const agentdPosts = page => page.calls.filter(c => c.method === 'POST' && c.path.indexOf('/v1/agentd/') === 0)

test('offline idle peer: the composer sends through /v1/agentd/send, not the mesh outbox', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  assert.match(page.text(), /Idle session: sending resumes it here \(claude -p --resume\)/)
  page.els.input.value = 'hello there'
  page.els.composer.fire('submit')
  await until(() => page.posts('/v1/agentd/send').length === 1, 'agentd send')
  assert.deepEqual(page.posts('/v1/agentd/send')[0].body, { node: 'pc', id: ID, text: 'hello there' })
  assert.equal(page.posts('/v1/send').length, 0, 'nothing went to the mesh outbox')
  await until(() => page.els.input.value === '', 'composer cleared')
  assert.equal(page.els.toast.textContent, 'Sent. Resuming...')
})

test('stopped session: the thread shows the banner and [Resume] posts /v1/agentd/resume', async () => {
  const { routes } = hubOf({ agentd: [session({ status: 'stopped' })] })
  const page = openPage({ routes })
  await thread(page)
  assert.match(page.text(), /This session was stopped\./)
  await until(() => page.text().includes('data-resume="1"'), 'resume button')
  page.els.view.fire('click', tap('data-resume', '1'))
  await until(() => page.posts('/v1/agentd/resume').length === 1, 'resume call')
  assert.deepEqual(page.posts('/v1/agentd/resume')[0].body, { node: 'pc', id: ID })
})

test('Resume and send: the submit resumes first, then sends the text', async () => {
  const { routes } = hubOf({ agentd: [session({ status: 'stopped' })] })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.text().includes('data-resume="1"'), 'resume button')
  page.els.input.value = 'ping'
  page.els.composer.fire('submit')
  await until(() => page.posts('/v1/agentd/send').length === 1, 'agentd send')
  const order = agentdPosts(page).map(c => c.path)
  assert.deepEqual(order, ['/v1/agentd/resume', '/v1/agentd/send'])
  assert.equal(page.posts('/v1/agentd/send')[0].body.text, 'ping')
})

test('unknown session: the list loaded without a match, so no banner, and the mesh send is used as before', async () => {
  const { routes } = hubOf({ agentd: [] })
  const page = openPage({ routes })
  await thread(page)
  const v = page.text()
  assert.doesNotMatch(v, /cannot be resumed from this phone/, 'an ordinary offline peer gets no banner')
  assert.doesNotMatch(v, /Idle session/)
  page.els.input.value = 'wait for me'
  page.els.composer.fire('submit')
  await until(() => page.posts('/v1/send').length === 1, 'mesh send')
  assert.equal(agentdPosts(page).length, 0, 'no agentd call')
})

test('a session list that answered an error: the banner says agentd is not reachable, and the mesh send is used', async () => {
  const { routes } = hubOf({ agentd: [], sessionsStatus: 502 })
  const page = openPage({ routes })
  await thread(page)
  const v = page.text()
  assert.match(v, /cannot be resumed from this phone/)
  assert.match(v, /agentd on pc is not reachable/)
  assert.match(v, /waits until it is open at the machine \(\/resume\)/)
  page.els.input.value = 'wait for me'
  page.els.composer.fire('submit')
  await until(() => page.posts('/v1/send').length === 1, 'mesh send')
  assert.equal(agentdPosts(page).length, 0, 'no agentd call')
})

test('a session list that could not be fetched at all: the same banner', async () => {
  const { routes } = hubOf({ agentd: [], sessionsThrow: true })
  const page = openPage({ routes })
  await thread(page)
  assert.match(page.text(), /agentd on pc is not reachable/)
})

test('a running offline session: the busy wording, not the idle one', async () => {
  const { routes } = hubOf({ agentd: [session({ status: 'running' })] })
  const page = openPage({ routes })
  await thread(page)
  assert.match(page.text(), /Session is busy: your message is queued and sent when it is free/)
  assert.doesNotMatch(page.text(), /Idle session/)
})

test('an online peer is untouched: mesh send, no agentd call', async () => {
  const { routes } = hubOf({ peers: [peer('pc/dev', { session_id: 'c1' })] })
  const page = openPage({ routes })
  await thread(page)
  page.els.input.value = 'direct'
  page.els.composer.fire('submit')
  await until(() => page.posts('/v1/send').length === 1, 'mesh send')
  assert.equal(agentdPosts(page).length, 0)
  assert.doesNotMatch(page.text(), /sending resumes it here/)
})

test('attachments cannot go to a session that has to be resumed', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  page.run("staged.push({ cid: 1, name: 'a.txt', size: 3, state: 'ok', blob: '', data: null, err: '' })")
  page.els.input.value = 'with a file'
  page.els.composer.fire('submit')
  await until(() => page.els.toast.textContent.includes('Attachments cannot be sent'), 'attachment toast')
  assert.equal(page.posts('/v1/send').length, 0)
  assert.equal(page.posts('/v1/agentd/send').length, 0)
})

test('a failed resume keeps the text in the composer and shows the server message', async () => {
  const { routes } = hubOf({ agentd: [session({ status: 'stopped' })], resumeReply: () => json(422, { error: 'cannot_resume', message: 'nope from server' }) })
  const page = openPage({ routes })
  await thread(page)
  page.els.input.value = 'keep me'
  page.els.composer.fire('submit')
  await until(() => page.els.toast.textContent === 'nope from server', 'failure toast')
  assert.equal(page.els.input.value, 'keep me')
  assert.equal(page.posts('/v1/agentd/send').length, 0)
})

test('ctl screen: stopped shows [data-ctlresume]; limited is live', async () => {
  const stopped = openPage({ routes: hubOf({ agentd: [session({ status: 'stopped' })] }).routes })
  stopped.go('#/ctl/pc/' + ID)
  await until(() => stopped.text().includes('data-ctlresume="1"'), 'ctl resume button')
  assert.match(stopped.text(), /This session was stopped\./)
  stopped.els.view.fire('click', tap('data-ctlresume', '1'))
  await until(() => stopped.posts('/v1/agentd/resume').length === 1, 'ctl resume call')
  await until(() => stopped.text().includes('data-ctlresume="1" type="button">Resume'), 'the Resume button is enabled again')

  const limited = openPage({ routes: hubOf({ agentd: [session({ status: 'limited' })] }).routes })
  limited.go('#/ctl/pc/' + ID)
  await until(() => limited.text().includes('data-ctlsend="1"'), 'live form')
  assert.doesNotMatch(limited.text(), /data-ctlresume/)
})
