// Export in the phone thread header: the button saves the open thread as redacted Markdown
// (GET /v1/chat/export), as a download or through the share sheet. The page script runs against a DOM shim
// and a scripted fake hub; nothing here talks to a real hub.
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
const markdown = (text, filename) => new Response(text, { status: 200, headers: { 'content-type': 'text/markdown', 'content-disposition': `attachment; filename="${filename}"` } })

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
function openPage({ hash = '', routes, nav }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'repobtn', 'exportbtn', 'mcfgbtn', 'mcfgpanel', 'logout', 'ptr', 'filter', 'agentchips', 'pend', 'smodes']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  els.repobtn.hidden = true
  els.mcfgbtn.hidden = true
  els.mcfgpanel.hidden = true
  els.pend.hidden = true
  els.smodes.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = [], timers = [], cleared = new Set(), store = {}
  const downloaded = [], blobs = [], revoked = []
  const ctx = vm.createContext({
    document: {
      getElementById: id => els[id], title: 'Mesh chat',
      body: { appendChild() {}, removeChild() {} },
      createElement: tag => {
        const el = { tag, click() { if (tag === 'a') downloaded.push(el) } }
        return el
      },
    },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    navigator: nav ?? { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, File, Uint8Array,
    URL: { createObjectURL: b => { blobs.push(b); return 'blob:x' }, revokeObjectURL: () => { revoked.push(1) } },
    setInterval: () => 1,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, id: timers.length + 1 }); return timers.length },
    clearTimeout: id => { cleared.add(id) },
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  return {
    els, win, calls, timers, cleared, downloaded, blobs, revoked,
    run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    toast: () => els.toast.textContent,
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
    exportReply: null,
    ...state,
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/thread': return json(200, { entries: [] })
      case '/v1/chat/activity': return json(200, { events: [], status: null })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/agentd/machines': return json(200, { machines: [{ node: 'pc', online: true }] })
      case '/v1/agentd/sessions': return json(200, { sessions: s.agentd })
      case '/v1/chat/export':
        if (s.exportReply) return s.exportReply(c)
        return markdown('# thread\n', 'thread-pc-dev.md')
      default: return undefined
    }
  }
  return { s, routes }
}

async function thread(page) {
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev' && page.run('screen') === 'feed', 'thread route')
  await until(() => page.els.exportbtn.hidden === false, 'the Export button')
}

test('the Export button is in the header, hidden on home and shown on a remote thread', async () => {
  const html = chatPage()
  assert.match(html, /<button id="exportbtn" type="button" aria-label="Export this thread" hidden><\/button>/)
  assert.match(html, /#repobtn,#exportbtn,#mcfgbtn\{/)

  const page = openPage({ routes: hubOf().routes })
  await until(() => page.els.exportbtn.hidden === true, 'hidden on home')
  assert.equal(page.run('peer'), null)
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev' && page.run('screen') === 'feed', 'thread route')
  await until(() => page.els.exportbtn.hidden === false, 'shown on the thread')
  assert.equal(page.els.exportbtn.textContent, 'Export')
})

test('a tap fetches /v1/chat/export and downloads a Blob named from content-disposition', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  page.els.exportbtn.click()
  await until(() => page.downloaded.length === 1, 'the download')

  const call = page.gets('/v1/chat/export')[0]
  assert.ok(call, 'the export was fetched')
  assert.equal(call.query.get('session'), 'mobile')
  assert.equal(call.query.get('peer'), 'pc/dev')
  assert.equal(call.headers['x-mesh-token'], 't')

  const a = page.downloaded[0]
  assert.equal(a.download, 'thread-pc-dev.md')
  assert.equal(a.href, 'blob:x')
  assert.equal(page.blobs.length, 1)
  assert.equal(page.blobs[0].type, 'text/markdown')
  assert.equal(await page.blobs[0].text(), '# thread\n')
  await until(() => page.toast() === 'Exported', 'toast')
  assert.equal(page.revoked.length, 0, 'the object URL outlives the click')
  const revoke = page.timers.filter(t => t.ms === 60000).at(-1)
  assert.ok(revoke, 'the revoke is scheduled')
  revoke.fn()
  assert.equal(page.revoked.length, 1)
})

test('with a share sheet that takes files the markdown is shared as a text/markdown File', async () => {
  const shareCalls = []
  const page = openPage({ routes: hubOf().routes, nav: { userAgent: 'Mozilla/5.0 (Linux; Android 14)', canShare: () => true, share: async a => { shareCalls.push(a) } } })
  await thread(page)
  page.els.exportbtn.click()
  await until(() => shareCalls.length === 1, 'the share')

  assert.equal(shareCalls[0].title, 'thread-pc-dev.md')
  assert.equal(shareCalls[0].files.length, 1)
  assert.equal(shareCalls[0].files[0].type, 'text/markdown')
  assert.equal(shareCalls[0].files[0].name, 'thread-pc-dev.md')
  assert.equal(page.downloaded.length, 0, 'nothing was downloaded')
})

test('without file support the share sheet gets the markdown as text', async () => {
  const shareCalls = []
  const page = openPage({ routes: hubOf().routes, nav: { userAgent: 'Mozilla/5.0 (Linux; Android 14)', share: async a => { shareCalls.push(a) } } })
  await thread(page)
  page.els.exportbtn.click()
  await until(() => shareCalls.length === 1, 'the share')

  assert.equal(shareCalls[0].title, 'thread-pc-dev.md')
  assert.equal(shareCalls[0].text, '# thread\n')
  assert.equal(shareCalls[0].files, undefined)
  assert.equal(page.downloaded.length, 0, 'nothing was downloaded')
})

test('a 404 JSON error toasts the body message and shares and downloads nothing', async () => {
  const shareCalls = []
  const page = openPage({
    routes: hubOf({ exportReply: () => json(404, { error: 'unknown_peer', message: 'no such session' }) }).routes,
    nav: { userAgent: 'Mozilla/5.0 (Linux; Android 14)', canShare: () => true, share: async a => { shareCalls.push(a) } },
  })
  await thread(page)
  page.els.exportbtn.click()
  await until(() => page.toast() === 'no such session', 'the hub message')
  await sleep(50)
  assert.equal(shareCalls.length, 0)
  assert.equal(page.downloaded.length, 0)
})
