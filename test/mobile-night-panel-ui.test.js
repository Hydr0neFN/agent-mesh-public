// The phone night-board panel (hub/chat.js): shown at the top of #/asks when GET /v1/agentd/night?node=
// returns active:true, plus a one-line banner on the home screen linking to it, and a red cancel button with
// confirm sheet that POSTs /v1/agentd/night/cancel. Runs against a DOM shim and a scripted fake hub.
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
const tapAttr = (attr, val) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: a => (a === attr ? val : null) } : null) } })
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
  const intervals = []
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}), hidden: false },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length },
    setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined, signal: init.signal }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  return { els, calls, intervals, location, run: code => vm.runInContext(code, ctx), text: () => els.view.innerHTML, toast: () => els.toast.textContent }
}

const ACTIVE_BOARD = {
  ok: true,
  active: true,
  id: 'nb_1',
  started: 1_750_000_000_000,
  shutdown: 'countdown',
  shutdown_at: 1_750_000_120_000,
  gate: 'waiting for 1 session',
  sessions: [
    { name: 'build', state: 'voted', note: 'all green', summary: 'done' },
    { name: '<script>evil</script>', state: 'working', note: '<img src=x onerror=alert(1)>', summary: '' },
  ],
}

function hubOf(state = {}) {
  const s = { night: ACTIVE_BOARD, nightGet: null, nightCancel: null, ...state }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: [{ node: 'pc', online: true }] })
      case '/v1/agentd/away': return json(200, { ok: true, away: false })
      case '/v1/agentd/mode': return json(200, { ok: true, night: true, perm: true })
      case '/v1/agentd/night': return s.nightGet ? s.nightGet(c) : json(200, s.night)
      case '/v1/agentd/night/cancel': {
        if (s.nightCancel) return s.nightCancel(c)
        s.night = { ok: true, active: false }
        return json(200, { ok: true, active: false, cancelled: true })
      }
      default: return undefined
    }
  }
  return { s, routes }
}
const posts = (page, path) => page.calls.filter(c => c.method === 'POST' && c.path === path)

test('panel shown at top of #/asks only when active, with escaped session names; hidden when inactive or 404/error', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('Night board (pc)'), 'night panel')
  const v = page.text()
  assert.ok(v.indexOf('data-nightcard="pc"') < v.indexOf('<h2>Controls</h2>'), 'placed above Controls at the top of the menu')
  assert.match(v, /Night board \(pc\)/)
  assert.match(v, /countdown/)
  assert.match(v, /waiting for 1 session/)
  assert.match(v, /Cancel shutdown &amp; close board/)
  assert.doesNotMatch(v, /<script>evil<\/script>|<img src=x/, 'session names and notes are escaped')
  assert.match(v, /&lt;script&gt;evil&lt;\/script&gt;/)
  assert.match(v, /&lt;img src=x onerror=alert\(1\)&gt;/)

  // inactive -> no panel
  const inactive = openPage({ routes: hubOf({ night: { ok: true, active: false } }).routes })
  await until(() => inactive.text().includes('Away mode (pc)'), 'away row')
  assert.doesNotMatch(inactive.text(), /Night board|data-nightcard|dgmsg bad/)

  // 404 / error -> no panel, no error banner
  const err404 = openPage({ routes: hubOf({ nightGet: () => json(404, { error: 'unsupported' }) }).routes })
  await until(() => err404.text().includes('Away mode (pc)'), 'away row on 404')
  assert.doesNotMatch(err404.text(), /Night board|data-nightcard|dgmsg bad/)
})

test('home screen banner links to #/asks; cancel confirm sheet posts {node}, toasts, and hides panel and banner', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-nightcancel="pc"'), 'cancel button')

  // navigate home: one-line banner links to #/asks
  page.location.hash = ''
  await until(() => page.text().includes('Night board on pc: waiting for 1 session'), 'home banner')
  assert.match(page.text(), /data-nightlink="1"/)
  page.els.view.fire('click', tapAttr('data-nightlink', '1'))
  assert.equal(page.location.hash, '#/asks')
  await until(() => page.text().includes('data-nightcancel="pc"'), 'back on menu')

  // tap red button -> confirm sheet; Keep armed dismisses without POST
  page.els.view.fire('click', tapAttr('data-nightcancel', 'pc'))
  await until(() => page.text().includes('The PC will stay on. Sessions keep working.'), 'confirm sheet')
  page.els.view.fire('click', tapAttr('data-nightno', 'pc'))
  await until(() => page.text().includes('data-nightcancel="pc"'), 'sheet dismissed')
  assert.equal(posts(page, '/v1/agentd/night/cancel').length, 0)

  // confirm -> POST { node: 'pc' }, toast, panel hidden
  page.els.view.fire('click', tapAttr('data-nightcancel', 'pc'))
  await until(() => page.text().includes('data-nightgo="pc"'), 'confirm button')
  page.els.view.fire('click', tapAttr('data-nightgo', 'pc'))
  await until(() => posts(page, '/v1/agentd/night/cancel').length === 1, 'POST cancel')
  assert.deepEqual(posts(page, '/v1/agentd/night/cancel')[0].body, { node: 'pc' })
  await until(() => !page.text().includes('data-nightcard="pc"'), 'panel hidden')
  assert.match(page.toast(), /Shutdown cancelled \(pc\)/)

  // home banner is also gone
  page.location.hash = ''
  await until(() => page.text().includes('Online (0)'), 'home view')
  assert.doesNotMatch(page.text(), /Night board on pc/)
})

test('failing cancel POST shows errText error line and keeps panel visible', async () => {
  const { routes } = hubOf({ nightCancel: () => json(422, { error: 'cancel_failed', message: 'script returned exit 1' }) })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-nightcancel="pc"'), 'cancel button')
  page.els.view.fire('click', tapAttr('data-nightcancel', 'pc'))
  await until(() => page.text().includes('data-nightgo="pc"'), 'confirm button')
  page.els.view.fire('click', tapAttr('data-nightgo', 'pc'))
  await until(() => page.text().includes('script returned exit 1'), 'error line')
  assert.match(page.text(), /<div class="dgmsg bad">script returned exit 1<\/div>/)
  assert.match(page.text(), /data-nightcard="pc"/)
  assert.match(page.toast(), /script returned exit 1/)
})

test('refresh: refreshes after 30 s while menu is open; does not poll /v1/agentd/night when menu is closed', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, hash: '' })
  await until(() => page.calls.some(c => c.path === '/v1/peers'), 'initial home tick')
  const nightGets = () => page.calls.filter(c => c.method === 'GET' && c.path === '/v1/agentd/night').length
  assert.equal(nightGets(), 0, 'no night poll when menu is closed')
  await page.run('tick()')
  assert.equal(nightGets(), 0, 'still no night poll on home ticks')

  // open menu -> loads immediately, then after 30 s tickAsks() refreshes
  page.location.hash = '#/asks'
  await until(() => nightGets() === 1, 'initial menu load')
  page.run('awayS.at = Date.now() - 31000')
  await page.run('tickAsks()')
  await until(() => nightGets() === 2, 'refreshed after 30 s while visible')
})

test('versions: APP_VERSION and SW_VERSION are equal date versions', () => {
  const app = /var APP_VERSION = '([^']+)'/.exec(chatAppJs())
  const sw = /var SW_VERSION = '([^']+)'/.exec(CHAT_SW)
  assert.match(app[1], /^\d{4}-\d{2}-\d{2}-\d+$/)
  assert.equal(sw[1], app[1])
})
