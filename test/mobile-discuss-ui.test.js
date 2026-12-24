// The report reader's "Discuss" button (docs/MOBILE.md "Reports UI (phone)"): a report posted by a session opens that
// session's thread with `Re report "<title>": ` prefilled and the cursor at the end; a draft in the composer wins, the
// prefill is used once, and a node job's report has no button. The page runs against a DOM shim and a scripted fake hub
// like test/mobile-reports-ui.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs } from '../hub/chat.js'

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
const tap = (attr, value = '1') => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
function openPage({ remote = true, hash = '', routes }) {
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
    document: { getElementById: id => (els[id] ??= new El(id)), title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      calls.push({ method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined })
      return (await routes(pathname, calls.at(-1))) ?? json(404, { error: 'not_found' })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return { els, win, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, hash: () => location.hash, toast: () => els.toast.textContent }
}

const T0 = 1790000000000
const rep = (n, o = {}) => ({
  report_id: `rep_${n}`, title: `Report ${n}`, from_name: 'builder-1', from_node: 'pc', from_session: 'dev', from_agent: null, project: '/work/a', kind: 'other',
  created_at: T0 - n * 60000, format: 'markdown', source: 'session', via: null, read_at: null, archived_at: null, preview: `preview of ${n}`, size: 100, body: `# Heading ${n}`, ...o,
})

// the fake hub of the Inbox + Reports tabs; `s` is mutable
function hubOf(state = {}) {
  const s = { reports: [rep(1), rep(2)], peers: [], ...state }
  const find = id => s.reports.find(r => r.report_id === id)
  const rcounts = () => {
    const live = s.reports.filter(r => !r.archived_at)
    return { unread: live.filter(r => !r.read_at).length, total: live.length, archived: s.reports.length - live.length }
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, reports: rcounts().unread, badge: rcounts().unread } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, reports: rcounts().unread, badge: rcounts().unread })
      case '/v1/chat/reports': return json(200, { reports: s.reports.filter(r => !r.archived_at), counts: rcounts() })
      case '/v1/chat/reports/get': {
        const r = find(c.query.get('report_id'))
        return r ? json(200, { report: r }) : json(404, { error: 'not_found' })
      }
      case '/v1/chat/reports/read': {
        const r = find(c.body.report_id)
        if (r) r.read_at = c.body.read ? (r.read_at ?? T0 + 1) : null
        return json(200, { ok: true, reports: r ? [r] : [], counts: rcounts() })
      }
      default: return undefined
    }
  }
  return { s, routes }
}

async function openReader(reportId, state = {}) {
  const { s, routes } = hubOf(state)
  const page = openPage({ routes, hash: `#/reports/${reportId}` })
  await until(() => page.text().includes('data-repfoot') || page.text().includes('data-repmark'), 'report reader')
  return { s, page }
}

test('a report from a session has Discuss; a tap opens that session thread with the first line prefilled', async () => {
  const { page } = await openReader('rep_1')
  assert.match(page.text(), /<div class="dgact"><button class="startbtn alt" type="button" data-repdiscuss="1">Discuss<\/button><button class="startbtn alt" type="button" data-repmark="1">/)
  page.els.view.fire('click', tap('data-repdiscuss'))
  assert.equal(page.hash(), '#/peer/pc%2Fdev')
  assert.equal(page.els.input.value, 'Re report "Report 1": ')
  assert.equal(page.els.composer.hidden, false, 'the thread composer is there')
})

test('the peer record of the session is used, and an online one wins', async () => {
  const peers = [
    { node: 'pc', session: 'dev', peer: 'pc/dev-old', online: false },
    { node: 'pc', session: 'dev', peer: 'pc/dev-live', online: true },
  ]
  const { page } = await openReader('rep_1', { peers })
  page.run(`peers = ${JSON.stringify(peers)}`)
  page.els.view.fire('click', tap('data-repdiscuss'))
  assert.equal(page.hash(), '#/peer/' + encodeURIComponent('pc/dev-live'))
  assert.equal(page.els.input.value, 'Re report "Report 1": ')
})

test('the title is whitespace-collapsed, its double quotes become single ones and a long one is cut at 80 with an ellipsis', async () => {
  const title = 'He said "hi"   and   ' + 'then '.repeat(30)
  const { page } = await openReader('rep_2', { reports: [rep(2, { title })] })
  page.els.view.fire('click', tap('data-repdiscuss'))
  const flat = title.replace(/\s+/g, ' ').trim()
  const want = flat.slice(0, 80).replace(/"/g, "'") + '…'
  assert.equal(page.els.input.value, 'Re report "' + want + '": ')
  assert.ok(!page.els.input.value.includes('"hi"'), 'double quotes inside the title are single quotes')
})

test('a report a node job posted has no Discuss button', async () => {
  const { page } = await openReader('rep_2', { reports: [rep(2, { from_session: null, from_name: 'cron', from_node: 'pc', source: 'node' })] })
  assert.doesNotMatch(page.text(), /data-repdiscuss/)
  assert.match(page.text(), /data-repmark="1"/, 'the other reader buttons are still there')
})

test('a draft in the composer is kept (with a Draft kept toast), never replaced', async () => {
  const { page } = await openReader('rep_1')
  page.go('#/peer/pc%2Fdev')      // a draft belongs to its thread: write it there, then open the report
  page.els.input.value = 'half-written message'
  page.go('#/reports/rep_1')
  await until(() => page.text().includes('data-repdiscuss'), 'reader again')
  page.els.view.fire('click', tap('data-repdiscuss'))
  assert.equal(page.hash(), '#/peer/pc%2Fdev')
  assert.equal(page.els.input.value, 'half-written message')
  assert.equal(page.toast(), 'Draft kept')
})

test('the prefill is used once: a second visit to the same thread begins empty', async () => {
  const { page } = await openReader('rep_1')
  page.els.view.fire('click', tap('data-repdiscuss'))
  assert.equal(page.els.input.value, 'Re report "Report 1": ')
  page.els.input.value = ''
  page.go('#/reports/rep_1')
  await until(() => page.text().includes('data-repdiscuss'), 'reader again')
  page.go('#/peer/pc%2Fdev')
  assert.equal(page.els.input.value, '')
})

test('the Discuss button is not in the delete-confirm view', async () => {
  const { page } = await openReader('rep_1')
  page.run('reports.delArm = true; renderReports()')
  assert.doesNotMatch(page.text(), /data-repdiscuss/)
  assert.match(page.text(), /data-repdelgo="1"/)
})
