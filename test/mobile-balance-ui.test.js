// The phone page's balance line (DeepSeek and other providers) on the home screen. The page script runs against a DOM
// shim and a scripted fake hub (the hub side is test/balance-hub.test.js); no key and no real API is involved.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs, chatAppCss, CHAT_SW } from '../hub/chat.js'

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

function openPage({ remote = true, routes }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  let hash = ''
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
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return { els, calls, run: code => vm.runInContext(code, ctx), text: () => els.view.innerHTML }
}

const MIN = 60000
// the clock() helper of the page: HH:MM today, else M/D HH:MM
const clk = ms => {
  const d = new Date(ms), n = new Date(), p = x => (x < 10 ? '0' : '') + x
  const hm = p(d.getHours()) + ':' + p(d.getMinutes())
  return d.toDateString() === n.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}
const entry = (o = {}) => ({ provider: 'deepseek', node: 'pc', ok: true, currency: 'CNY', total_balance: 12.34, available: true, as_of: Date.now() - 5 * MIN, received_at: Date.now() - 5 * MIN, ...o })

// `s.balance`: the body of GET /v1/agentd/balance, or a status number for a failure
function hubOf(state = {}) {
  const s = { balance: { now: Date.now(), balances: [] }, ...state }
  const routes = path => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/activity': return json(200, { events: [], status: null })
      case '/v1/chat/agents': return json(200, { agents: [] })
      case '/v1/agentd/machines': return json(200, { machines: [{ node: 'pc', online: true }] })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      case '/v1/agentd/balance': return typeof s.balance === 'number' ? json(s.balance, {}) : json(200, s.balance)
      default: return undefined
    }
  }
  return { s, routes }
}
// open the home screen with these entries and wait until the balance was fetched and the home drawn
async function homeWith(balances, extra = {}) {
  const hub = hubOf({ balance: { now: Date.now(), balances }, ...extra })
  const page = openPage({ routes: hub.routes })
  await until(() => page.calls.some(c => c.path === '/v1/agentd/balance') && page.text().includes('data-new="1"'), 'home with the balance fetched')
  await sleep(30)
  return { ...hub, page }
}
const polled = page => page.run('ctl.at = 0; refreshCtl()')
const line = (page, p = 'deepseek') => page.text().match(new RegExp(`<div class="(balline[^"]*)" data-bal="${p}">([^<]*)</div>`))

test('no entries: no balance line at all', async () => {
  const { page } = await homeWith([])
  assert.doesNotMatch(page.text(), /balline|data-bal/)
  assert.match(page.text(), /data-new="1"/)
})

test('a normal balance: "DeepSeek ¥12.34 · HH:MM", plain class, placed above the controls', async () => {
  const e = entry()
  const { page } = await homeWith([e])
  const m = line(page)
  assert.ok(m, page.text())
  assert.equal(m[1], 'balline')
  assert.equal(m[2], `DeepSeek ¥12.34 · ${clk(e.as_of)}`)
  assert.ok(page.text().indexOf('data-bal=') < page.text().indexOf('data-new="1"'), 'before + New session')
  assert.deepEqual(page.calls.filter(c => c.path === '/v1/agentd/balance').map(c => c.method), ['GET'])
})

test('1.99 CNY: bad + 低於 ¥2; 3 CNY: warn; exactly 2.00: warn, not bad; exactly 5: plain', async () => {
  let m = line((await homeWith([entry({ total_balance: 1.99 })])).page)
  assert.equal(m[1], 'balline bad')
  assert.match(m[2], /^DeepSeek ¥1\.99 · .* ⚠ 低於 ¥2$/)
  m = line((await homeWith([entry({ total_balance: 3 })])).page)
  assert.equal(m[1], 'balline warn')
  assert.match(m[2], /^DeepSeek ¥3\.00 · \d/)
  assert.doesNotMatch(m[2], /低於/)
  m = line((await homeWith([entry({ total_balance: 2 })])).page)
  assert.equal(m[1], 'balline warn')
  assert.doesNotMatch(m[2], /低於|⚠/)
  m = line((await homeWith([entry({ total_balance: 5 })])).page)
  assert.equal(m[1], 'balline')
})

test('available false: bad + 不可用', async () => {
  const m = line((await homeWith([entry({ available: false })])).page)
  assert.equal(m[1], 'balline bad')
  assert.match(m[2], /^DeepSeek ¥12\.34 · .* ⚠ 不可用$/)
})

test('stale after 90 minutes (91 min stale and grey, 89 min not)', async () => {
  let m = line((await homeWith([entry({ as_of: Date.now() - 91 * MIN })])).page)
  assert.equal(m[1], 'balline stale')
  assert.match(m[2], / · stale$/)
  m = line((await homeWith([entry({ as_of: Date.now() - 89 * MIN })])).page)
  assert.equal(m[1], 'balline')
  assert.doesNotMatch(m[2], /stale/)
})

test('age counts the time since the poll: a fresh entry fetched 2 hours ago is stale', async () => {
  const { page } = await homeWith([entry()])
  assert.equal(line(page)[1], 'balline')
  page.run('bal.got = Date.now() - 120 * 60000; renderList()')
  assert.equal(line(page)[1], 'balline stale')
})

test('ok:false: the last value stays, with "refresh failing"; the error code is not shown', async () => {
  const e = entry({ ok: false, code: 'http_401', total_balance: 7.5, error_at: Date.now() })
  const m = line((await homeWith([e])).page)
  assert.equal(m[2], `DeepSeek ¥7.50 · ${clk(e.as_of)} · refresh failing`)
  assert.doesNotMatch(m[2], /http_401/)
})

test('USD only: $ prefix and no threshold; another currency: code + space', async () => {
  let m = line((await homeWith([entry({ currency: 'USD', total_balance: 0.5 })])).page)
  assert.equal(m[1], 'balline')
  assert.match(m[2], /^DeepSeek \$0\.50 · /)
  m = line((await homeWith([entry({ currency: 'EUR', total_balance: 1 })])).page)
  assert.equal(m[1], 'balline')
  assert.match(m[2], /^DeepSeek EUR 1\.00 · /)
})

test('XSS: provider and currency are escaped; the class is never taken from the data', async () => {
  const evil = '<img src=x onerror=alert(1)>'
  const { page } = await homeWith([entry({ provider: evil, currency: evil, cls: 'bad', class: 'bad" onclick="x' })])
  const v = page.text()
  assert.doesNotMatch(v, /<img/)
  assert.match(v, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.doesNotMatch(v, /onclick=/)
})

test('several entries: the newest ok one per provider; an ok entry beats a newer failed one; another provider gets its own line', async () => {
  const old = entry({ node: 'a', total_balance: 9, as_of: Date.now() - 50 * MIN })
  const fresh = entry({ node: 'b', total_balance: 8.5, as_of: Date.now() - 2 * MIN })
  const failedNewer = entry({ node: 'c', ok: false, code: 'network', total_balance: 1, as_of: Date.now() - 1 * MIN })
  const other = entry({ provider: 'other', currency: 'USD', total_balance: 4 })
  for (const list of [[old, fresh, failedNewer, other], [other, failedNewer, fresh, old]]) {
    const { page } = await homeWith(list)
    const m = line(page)
    assert.match(m[2], /^DeepSeek ¥8\.50 · /)
    assert.doesNotMatch(m[2], /refresh failing/)
    assert.equal((page.text().match(/data-bal="deepseek"/g) || []).length, 1)
    assert.match(line(page, 'other')[2], /^other \$4\.00 · /)
  }
  const { page } = await homeWith([failedNewer])
  assert.match(line(page)[2], /refresh failing/, 'only a failed entry: it is shown')
})

test('the poll updates the line when a new balance arrives, and does not re-render when nothing changed', async () => {
  const { page, s } = await homeWith([entry()])
  assert.match(line(page)[2], /¥12\.34/)
  let writes = 0
  const view = page.els.view
  let html = view.innerHTML
  Object.defineProperty(view, 'innerHTML', { get: () => html, set: v => { writes++; html = v } })
  await polled(page)
  await polled(page)
  assert.equal(writes, 0, 'unchanged data: no re-render')
  s.balance = { now: Date.now(), balances: [entry({ total_balance: 1.5, as_of: Date.now() })] }
  await polled(page)
  await until(() => /¥1\.50/.test(page.text()), 'new balance drawn')
  assert.equal(line(page)[1], 'balline bad')
  assert.ok(writes >= 1)
})

test('an entry without currency / total_balance (a failed first report) renders no line; a good entry from another node shows', async () => {
  const noReading = { provider: 'deepseek', node: 'pc', ok: false, code: 'no_key', received_at: Date.now(), error_at: Date.now() }
  let h = await homeWith([noReading])
  assert.doesNotMatch(h.page.text(), /balline|data-bal/, 'alone: no line')
  assert.match(h.page.text(), /data-new="1"/)
  const good = entry({ node: 'mac', total_balance: 8.5 })
  for (const list of [[noReading, good], [good, noReading]]) {
    h = await homeWith(list)
    assert.equal((h.page.text().match(/data-bal="deepseek"/g) || []).length, 1)
    const m = line(h.page)
    assert.match(m[2], /^DeepSeek ¥8\.50 · /)
    assert.doesNotMatch(m[2], /refresh failing|NaN|undefined/)
  }
})

test('on a session detail screen the poll re-renders only when the balance text changes', async () => {
  const { page, s } = await homeWith([entry()])
  page.run("location.hash = '#/ctl/pc/0123456789abcdef'")
  await until(() => page.run('!!ctlView'), 'detail screen open')
  await sleep(50)
  page.run('globalThis.__n = 0; var __orig = renderCtl; renderCtl = function () { globalThis.__n++; return __orig.apply(this, arguments) }')
  const n = () => page.run('globalThis.__n')
  for (let i = 0; i < 3; i++) { await polled(page); await sleep(20) }
  assert.equal(n(), 0, 'unchanged data: renderCtl not called')
  s.balance = { now: Date.now(), balances: [entry({ total_balance: 1.5 })] }
  await polled(page)
  await until(() => n() >= 1, 'renderCtl after the balance changed')
  assert.equal(n(), 1)
  for (let i = 0; i < 3; i++) { await polled(page); await sleep(20) }
  assert.equal(n(), 1, 'the new text is remembered: no further renders')
})

test('a failed poll (500, 404, 403, malformed body) keeps the old line', async () => {
  const { page, s } = await homeWith([entry()])
  for (const st of [500, 404, 403]) {
    s.balance = st
    await polled(page)
    await sleep(20)
    assert.match(line(page)?.[2] ?? '', /^DeepSeek ¥12\.34 · /, `status ${st}`)
  }
  s.balance = { oops: true }
  await polled(page)
  assert.match(line(page)?.[2] ?? '', /¥12\.34/, 'malformed body')
})

test('not the passkey origin: no balance request and no line', async () => {
  const hub = hubOf({ balance: { now: Date.now(), balances: [entry()] } })
  const page = openPage({ remote: false, routes: hub.routes })
  await sleep(150)
  assert.equal(page.calls.some(c => c.path === '/v1/agentd/balance'), false)
  assert.doesNotMatch(page.text(), /data-bal/)
})

test('CSS: the line is one row and uses the theme variables; no key handling in the page', () => {
  const css = chatAppCss()
  assert.match(css, /\.balline\{[^}]*font-size:13px[^}]*white-space:nowrap/)
  assert.match(css, /\.balline\.bad\{color:var\(--bad\)/)
  assert.match(css, /\.balline\.warn\{color:var\(--warn\)/)
  assert.match(css, /\.balline\.stale\{color:var\(--muted\)/)
  assert.doesNotMatch(chatAppJs(), /deepseek-api-key|DEEPSEEK_KEY|api_key|apiKey/)
})

test('APP_VERSION and SW_VERSION are equal date versions', () => {
  const app = /var APP_VERSION = '([^']+)'/.exec(chatPage())
  assert.match(app[1], /^\d{4}-\d{2}-\d{2}-\d+$/)
  assert.equal(/var SW_VERSION = '([^']+)'/.exec(CHAT_SW)[1], app[1])
})
