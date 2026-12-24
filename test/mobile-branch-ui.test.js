// Branch here: the button beside Copy on an assistant reply opens the branch sheet (a first message for a forked agentd
// session), POST /v1/agentd/fork. The page script runs against a DOM shim and a scripted fake hub; nothing here talks
// to a real hub.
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
  setAttribute(k, v) { this.attrs[k] = String(v) }
  removeAttribute(k) { delete this.attrs[k] }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const ENTRY = { k: 'asst', text: 'hi there', t: 1, seq: 1 }
// two assistant replies, each with a .racts holding Copy and Branch: the page's view lists both, the second one latest
const tree = () => {
  const btns = [{ parentNode: { previousElementSibling: { className: 'act asst md' } } }, { parentNode: { previousElementSibling: { className: 'act asst md' } } }]
  const list = [{ node: btns[0] }, { node: btns[1] }]
  const closestFor = btn => ({ target: { closest: sel => (sel === '[data-branch]' ? btn : null) } })
  return { btns, list, tap: i => closestFor(btns[i]) }
}

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
function openPage({ hash = '', routes, remote = true, omit = [] }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'mcfgbtn', 'mcfgpanel', 'logout', 'ptr', 'filter', 'agentchips', 'pend', 'smodes', 'branchsheet'].filter(id => omit.indexOf(id) < 0)
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  els.mcfgbtn.hidden = true
  els.mcfgpanel.hidden = true
  if (els.pend) els.pend.hidden = true
  if (els.smodes) els.smodes.hidden = true
  if (els.branchsheet) els.branchsheet.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = [], timers = [], cleared = new Set(), store = {}
  const branchtext = new El('branchtext')      // the sheet's input: looked up by id, rendered rather than in #branchsheet
  const ctx = vm.createContext({
    document: { getElementById: id => (id === 'branchtext' ? branchtext : els[id]), title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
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
    els, branchtext, win, calls, timers, cleared, ctx,
    run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    hash: () => hash,
    toast: () => els.toast.textContent,
    posts: p => calls.filter(c => c.method === 'POST' && c.path === p),
    gets: p => calls.filter(c => c.method === 'GET' && c.path === p),
  }
}
const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })
const ID = '0123456789abcdef'
const session = (o = {}) => ({ id: ID, mode: 'headless', status: 'running', claude_session: 'c1', dir: '/x', title: 'dev', ...o })

function hubOf(state = {}) {
  const s = {
    peers: [peer('pc/dev', { session_id: 'c1', online: false })],
    agentd: [session()],
    forkReply: null,
    ...state,
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/thread': return json(200, { entries: [] })
      case '/v1/chat/activity': return json(200, { events: [ENTRY], status: null })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/agentd/machines': return json(200, { machines: [{ node: 'pc', online: true }] })
      case '/v1/agentd/sessions': return json(200, { sessions: s.agentd })
      case '/v1/agentd/fork':
        if (s.forkReply) return s.forkReply(c)
        return json(200, { ok: true, id: 'fedcba9876543210', dir: '/x', name: null, title: 'dev', mode: 'headless', claude_session: 'c2', status: 'running', fork_of: ID })
      default: return undefined
    }
  }
  return { s, routes }
}

// the page's `view` is the shim element: its [data-branch] list is the two reply buttons, the second one latest.
function withBranches(page) {
  const t = tree()
  page.els.view.querySelectorAll = sel => (sel === '[data-branch]' ? t.btns : [])
  return t
}
async function thread(page) {
  const t = withBranches(page)
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev' && page.run('screen') === 'feed', 'thread route')
  await until(() => page.run('stopT.list !== null'), 'sessions list')
  return t
}

test('the Branch button is only in the .racts of assistant replies', () => {
  const html = chatPage()
  assert.match(html, /<div id="branchsheet" class="branchsheet" hidden><\/div>/, 'the sheet is in the page')
  const page = openPage({ routes: hubOf().routes })
  const out = page.run("actHtml({ k: 'user', text: 'hello' })")
  assert.doesNotMatch(out, /data-branch/)
  const a = page.run("actHtml({ k: 'asst', text: 'hi' })")
  assert.match(a, /<div class="racts"><button class="ract" type="button" data-actcopy="1"[^>]*>[\s\S]*<\/button><button class="ract" type="button" data-branch="1" aria-label="Branch here" title="Branch here">/)
  assert.match(a, /data-branch="1"[^>]*><svg width="20" height="20" viewBox="0 0 24 24"/)
  assert.equal((a.match(/data-branch/g) || []).length, 1)
})

test('an older reply says only the latest can be branched and sends nothing', async () => {
  const page = openPage({ routes: hubOf().routes })
  const t = await thread(page)
  page.els.view.fire('click', t.tap(0))
  assert.equal(page.toast(), 'Only the latest reply can be branched')
  assert.equal(page.els.branchsheet.hidden, true)
  await sleep(30)
  assert.equal(page.posts('/v1/agentd/fork').length, 0)
})

test('the latest reply opens the sheet; Branch posts node, id, text and says Branch started', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  const t = await thread(page)
  page.els.view.fire('click', t.tap(1))
  await until(() => page.els.branchsheet.hidden === false, 'branch sheet')
  assert.match(page.els.branchsheet.innerHTML, /placeholder="First message for the branch"/)
  assert.match(page.els.branchsheet.innerHTML, />Branch</)
  assert.match(page.els.branchsheet.innerHTML, />Cancel</)

  page.branchtext.value = 'start here'
  const before = page.gets('/v1/peers').length
  page.els.branchsheet.fire('click', { target: { closest: sel => (sel === '[data-branchgo]' ? { getAttribute: () => '1' } : null) } })
  await until(() => page.posts('/v1/agentd/fork').length === 1, 'fork request')
  assert.deepEqual(page.posts('/v1/agentd/fork')[0].body, { node: 'pc', id: ID, text: 'start here' })
  await until(() => page.toast() === 'Branch started', 'toast')
  assert.equal(page.els.branchsheet.hidden, true, 'the sheet closed')
  await until(() => page.gets('/v1/peers').length > before, 'the peer list reloaded')
})

test('an empty first message toasts and posts nothing', async () => {
  const page = openPage({ routes: hubOf().routes })
  await thread(page)
  page.run('branchOpen()')
  assert.equal(page.els.branchsheet.hidden, false)
  page.branchtext.value = '   '
  page.run('branchGo()')
  assert.equal(page.toast(), 'Type a first message for the branch')
  await sleep(30)
  assert.equal(page.posts('/v1/agentd/fork').length, 0)
})

test('a 422 or 403 with body.message shows that message', async () => {
  for (const [status, message] of [[422, 'the machine could not fork'], [403, 'refused by the machine']]) {
    const page = openPage({ routes: hubOf({ forkReply: () => json(status, { error: 'x', message }) }).routes })
    await thread(page)
    page.run('branchOpen()')
    page.branchtext.value = 'go'
    page.run('branchGo()')
    await until(() => page.posts('/v1/agentd/fork').length === 1, 'fork request')
    await until(() => page.toast() === message, 'the hub message is shown')
  }
})

test('a session not started from this phone toasts and sends no fork', async () => {
  const page = openPage({ routes: hubOf({ agentd: [] }).routes })
  const t = await thread(page)
  page.els.view.fire('click', t.tap(1))
  assert.equal(page.toast(), 'This session was not started from this phone, so it cannot be branched')
  assert.equal(page.els.branchsheet.hidden, true)
  await sleep(30)
  assert.equal(page.posts('/v1/agentd/fork').length, 0)
})

test('a successful fork with a flat body.id navigates home; the old nested shape does not', async () => {
  const flat = openPage({ routes: hubOf().routes })
  await thread(flat)
  flat.run('branchOpen()')
  flat.branchtext.value = 'go'
  flat.run('branchGo()')
  await until(() => flat.posts('/v1/agentd/fork').length === 1, 'fork request')
  await until(() => flat.hash() === '#/', 'navigated home on the flat id')

  const nested = openPage({ routes: hubOf({ forkReply: () => json(200, { ok: true, result: { id: 'fedcba9876543210' } }) }).routes })
  await thread(nested)
  nested.run('branchOpen()')
  nested.branchtext.value = 'go'
  nested.run('branchGo()')
  await until(() => nested.toast() === 'Branch started', 'the fork went through')
  await sleep(50)
  assert.equal(nested.hash(), '#/peer/pc%2Fdev', 'no navigation without a flat body.id')
})

test('Enter in the branch input submits one fork', async () => {
  const page = openPage({ routes: hubOf().routes })
  await thread(page)
  page.run('branchOpen()')
  page.branchtext.value = 'start here'
  page.win.fire('keydown', { key: 'Enter', target: page.branchtext })
  await until(() => page.posts('/v1/agentd/fork').length === 1, 'fork request')
  assert.deepEqual(page.posts('/v1/agentd/fork')[0].body, { node: 'pc', id: ID, text: 'start here' })
  await sleep(30)
  assert.equal(page.posts('/v1/agentd/fork').length, 1, 'only one fork')
})

test('Enter while an IME is composing sends no fork', async () => {
  const page = openPage({ routes: hubOf().routes })
  await thread(page)
  page.run('branchOpen()')
  page.branchtext.value = 'start here'
  page.win.fire('keydown', { key: 'Enter', isComposing: true, target: page.branchtext })
  page.win.fire('keydown', { key: 'Enter', keyCode: 229, target: page.branchtext })
  await sleep(30)
  assert.equal(page.posts('/v1/agentd/fork').length, 0)
})

test('Enter on the Cancel button sends no fork; Escape still closes the sheet', async () => {
  const page = openPage({ routes: hubOf().routes })
  await thread(page)
  page.run('branchOpen()')
  page.branchtext.value = 'start here'
  page.win.fire('keydown', { key: 'Enter', target: { id: '', closest: sel => (sel === '[data-branchcancel]' ? {} : null) } })
  await sleep(30)
  assert.equal(page.posts('/v1/agentd/fork').length, 0)
  page.win.fire('keydown', { key: 'Escape' })
  assert.equal(page.els.branchsheet.hidden, true, 'Escape closes the sheet')
})

test('the tap that opens the sheet does not close it; a tap elsewhere does', async () => {
  const page = openPage({ routes: hubOf().routes })
  const t = await thread(page)
  const tap = t.tap(1)
  page.els.view.fire('click', tap)
  assert.equal(page.els.branchsheet.hidden, false)
  page.win.fire('click', tap)      // the same click reaching the window
  assert.equal(page.els.branchsheet.hidden, false)
  page.win.fire('click', { target: { closest: () => null } })
  assert.equal(page.els.branchsheet.hidden, true)
})
