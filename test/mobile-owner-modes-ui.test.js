// The phone Inbox "Controls" group (hub/chat.js): under each machine's away switch, the "Night mode" and "Perm given"
// switches (hub GET /v1/agentd/mode, POST /v1/agentd/mode). The page script runs against a DOM shim and a scripted fake
// hub; nothing here talks to a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs, CHAT_SW } from '../hub/chat.js'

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
// a tap on the switch: it carries both data-mode (the mode) and data-modenode (the node)
const tap = (mode, node) => ({ target: { closest: sel => (sel === '[data-mode]' ? { getAttribute: a => (a === 'data-mode' ? mode : a === 'data-modenode' ? node : null) } : null) } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function openPage({ routes, hash = '#/asks' }) {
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
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined, signal: init.signal }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  return { els, calls, run: code => vm.runInContext(code, ctx), text: () => els.view.innerHTML, toast: () => els.toast.textContent }
}

// The fake hub: one online machine "pc" with away off and both modes off.
function hubOf(state = {}) {
  const s = { mode: { night: false, perm: false }, modeGet: null, modePost: null, ...state }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: [{ node: 'pc', online: true }] })
      case '/v1/agentd/away': return json(200, { ok: true, away: false })
      case '/v1/agentd/mode': {
        if (c.method === 'GET') return s.modeGet ? s.modeGet(c) : json(200, { ok: true, ...s.mode })
        if (s.modePost) return s.modePost(c)
        if (c.body.mode === 'night') s.mode = c.body.on ? { night: true, perm: true, night_since: new Date().toISOString(), perm_since: new Date().toISOString() } : { night: false, perm: false }
        else s.mode = { ...s.mode, perm: c.body.on }
        return json(200, { ok: true, ...s.mode })
      }
      default: return undefined
    }
  }
  return { s, routes }
}
const posts = (page, path) => page.calls.filter(c => c.method === 'POST' && c.path === path)

test('rows: Night mode (pc) and Perm given (pc), both Off, right under the Away row', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('Perm given (pc)'), 'mode rows')
  const v = page.text()
  const away = v.indexOf('data-away="pc"'), night = v.indexOf('data-mode="night"'), perm = v.indexOf('data-mode="perm"')
  assert.ok(away >= 0 && away < night && night < perm, 'Away, then Night mode, then Perm given')
  assert.match(v, /<div class="name">Night mode \(pc\)<\/div><div class="sub awayex">Agents finish the work in flight overnight and decide for you\. Also turns Perm given on\.<\/div>/)
  assert.match(v, /<div class="name">Perm given \(pc\)<\/div><div class="sub awayex">Agents take their recommended option and ask only when they really need you\.<\/div>/)
  assert.equal((v.match(/<button class="sw" type="button" role="switch" aria-checked="false" data-mode="(night|perm)" data-modenode="pc">Off<\/button>/g) || []).length, 2)
  assert.match(v, /<div class="row awayrow"><span class="rowmain"><div class="name">Night mode/)
})

test('night on: POST {node, mode, on:true}; the hub answers night + perm on; both rows show On and the toast says so', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-mode="perm"'), 'rows')
  page.els.view.fire('click', tap('night', 'pc'))
  await until(() => posts(page, '/v1/agentd/mode').length === 1, 'POST')
  assert.deepEqual(posts(page, '/v1/agentd/mode')[0].body, { node: 'pc', mode: 'night', on: true })
  await until(() => /data-mode="perm" data-modenode="pc">On</.test(page.text()), 'both on')
  const v = page.text()
  assert.match(v, /<button class="sw on" type="button" role="switch" aria-checked="true" data-mode="night" data-modenode="pc">On<\/button>/)
  assert.match(v, /<button class="sw on" type="button" role="switch" aria-checked="true" data-mode="perm" data-modenode="pc">On<\/button>/)
  assert.match(v, /Night mode \(pc\) &middot; since just now/)
  assert.match(v, /Perm given \(pc\) &middot; since just now/)
  assert.match(page.toast(), /Night mode on \(pc\)/)
  assert.deepEqual(s.mode, { night: true, perm: true, night_since: s.mode.night_since, perm_since: s.mode.perm_since })
})

test('perm off: a tap on Perm given when on sends on:false; only that row shows Off', async () => {
  const { routes } = hubOf({ mode: { night: true, perm: true, night_since: new Date().toISOString(), perm_since: new Date().toISOString() } })
  const page = openPage({ routes })
  await until(() => /data-mode="perm" data-modenode="pc">On</.test(page.text()), 'rows on')
  page.els.view.fire('click', tap('perm', 'pc'))
  await until(() => posts(page, '/v1/agentd/mode').length === 1, 'POST')
  assert.deepEqual(posts(page, '/v1/agentd/mode')[0].body, { node: 'pc', mode: 'perm', on: false })
  await until(() => /data-mode="perm" data-modenode="pc">Off</.test(page.text()), 'perm off')
  assert.match(page.text(), /data-mode="night" data-modenode="pc">On</)
  assert.match(page.toast(), /Perm given off \(pc\)/)
})

test('a 404 on the mode GET: no mode rows, no error text, the Away row stays', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes: (p, c) => (p === '/v1/agentd/mode' ? json(404, { error: 'not_found' }) : routes(p, c)) })
  await until(() => page.text().includes('data-away="pc">Off'), 'away row')
  await sleep(30)
  const v = page.text()
  assert.match(v, /Away mode \(pc\)/)
  assert.doesNotMatch(v, /Night mode|Perm given|data-mode=|dgmsg bad/)
})

test('a failing POST: the row keeps its value, the error text shows, and so does the toast', async () => {
  const { routes } = hubOf({ modePost: () => json(500, { error: 'mode_failed', message: 'cannot write the mode' }) })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-mode="night"'), 'rows')
  page.els.view.fire('click', tap('night', 'pc'))
  await until(() => page.text().includes('cannot write the mode'), 'error line')
  assert.match(page.text(), /<div class="dgmsg bad">cannot write the mode<\/div>/)
  assert.match(page.text(), /data-mode="night" data-modenode="pc">Off</, 'old value kept')
  assert.match(page.toast(), /cannot write the mode/)
})

test('versions: APP_VERSION and SW_VERSION are equal date versions', () => {
  const app = /var APP_VERSION = '([^']+)'/.exec(chatAppJs())
  const sw = /var SW_VERSION = '([^']+)'/.exec(CHAT_SW)
  assert.match(app[1], /^\d{4}-\d{2}-\d{2}-\d+$/)
  assert.equal(sw[1], app[1])
})
