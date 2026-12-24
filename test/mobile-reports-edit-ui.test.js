// The phone Inbox Reports tab for an edited report (docs/MOBILE.md "Reports"): the list marks and orders it by its last edit, the reader
// shows a grey "edited <time>" line, a live 'updated' event re-reads the open report, and an unedited report shows none of it. The page
// script runs against the same DOM shim and scripted fake hub as test/mobile-reports-ui.test.js (the hub side is test/reports-update.test.js).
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
  return { els, win, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, hash: () => location.hash, toast: () => els.toast.textContent, title: () => els.title.textContent }
}
const posts = (page, path) => page.calls.filter(c => c.method === 'POST' && c.path === path)

const T0 = Date.now()      // ages are read off these: a fixed date makes "93 d ago" match /3 d ago/ later
const rep = (n, o = {}) => ({
  report_id: `rep_${n}`, title: `Report ${n}`, from_name: 'builder-1', from_node: 'pc', from_session: 'dev', from_agent: null, project: '/work/a', kind: 'other',
  created_at: T0 - n * 60000, format: 'markdown', source: 'session', via: null, read_at: null, archived_at: null, preview: `preview of ${n}`, size: 100, body: `# Heading ${n}\n\nSome **bold** text and a [link](https://example.com/x).\n\n- one\n- two`, ...o,
})
const META = ['report_id', 'title', 'from_name', 'from_node', 'from_session', 'from_agent', 'project', 'kind', 'format', 'source', 'via', 'created_at', 'updated_at', 'read_at', 'archived_at', 'preview', 'size']
const meta = r => Object.fromEntries(META.map(k => [k, r[k]]))

// the fake hub of the Inbox + Reports; `s` is mutable. `sse: true` serves the ask stream, pushed to with s.push(event, data).
function hubOf(state = {}) {
  const s = { asks: [], reports: [rep(1), rep(2, { read_at: T0 }), rep(3, { kind: 'morning' })], sse: false, ctrl: null, streams: 0, cap: 200, getStatus: 0, ...state }
  const enc = new TextEncoder()
  s.push = (event, data) => s.ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
  s.rcounts = () => {
    const live = s.reports.filter(r => !r.archived_at)
    return { unread: live.filter(r => !r.read_at).length, total: live.length, archived: s.reports.length - live.length }
  }
  s.counts = () => ({ blocking: 0, open: 0, info: 0, answered: 0, reports: s.rcounts().unread, badge: s.rcounts().unread })
  const at = r => Math.max(r.created_at, r.updated_at ?? 0)
  const byNew = l => [...l].sort((a, b) => at(b) - at(a))
  const find = id => s.reports.find(r => r.report_id === id)
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      case '/v1/chat/asks': return json(200, { asks: s.asks, counts: s.counts() })
      case '/v1/chat/asks/count': return json(200, s.counts())
      case '/v1/chat/asks/seen': s.asks = []; return json(200, { ok: true, counts: s.counts() })
      case '/v1/chat/asks/stream': {
        if (!s.sse) return json(404, { error: 'not_found' })
        s.streams += 1
        return new Response(new ReadableStream({ start(ctrl) { s.ctrl = ctrl; ctrl.enqueue(enc.encode('retry: 2000\n\n')); s.push('counts', s.counts()) } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      case '/v1/chat/reports': {
        const want = c.query.get('archived') === '1'
        const src = c.query.get('source')
        let l = byNew(s.reports.filter(r => !!r.archived_at === want && (!src || r.source === src))).slice(0, s.cap)
        const forced = c.query.get('report') && find(c.query.get('report'))
        if (forced && !l.includes(forced)) l = [...l, forced]
        return json(200, { reports: l.map(meta), counts: s.rcounts() })
      }
      case '/v1/chat/reports/get': {
        if (s.getStatus) return json(s.getStatus, { error: 'boom' })
        const r = find(c.query.get('report_id'))
        return r ? json(200, { report: r }) : json(404, { error: 'not_found' })
      }
      case '/v1/chat/reports/read': {
        const ids = c.body.report_ids ?? [c.body.report_id]
        for (const id of ids) { const r = find(id); if (r) r.read_at = c.body.read ? (r.read_at ?? T0 + 1) : null }
        return json(200, { ok: true, reports: ids.map(find).filter(Boolean).map(meta), counts: s.rcounts() })
      }
      case '/v1/chat/reports/archive': {
        const r = find(c.body.report_id)
        if (!r) return json(404, { error: 'not_found' })
        r.archived_at = c.body.archived ? T0 + 2 : null
        return json(200, { ok: true, report: meta(r), counts: s.rcounts() })
      }
      case '/v1/chat/reports/delete': {
        if (!find(c.body.report_id)) return json(404, { error: 'not_found' })
        s.reports = s.reports.filter(r => r.report_id !== c.body.report_id)
        return json(200, { ok: true, counts: s.rcounts() })
      }
      default: return undefined
    }
  }
  return { s, routes }
}

const cardOf = (t, id) => { const i = t.indexOf(`data-repopen="${id}"`); return t.slice(i, t.indexOf('</button>', i)) }

test('list: an edited report is marked "edited <ago>" and sits by its last edit; an unedited one keeps its created time', async () => {
  const { routes } = hubOf({ reports: [rep(1), rep(2), rep(3, { created_at: T0 - 3 * 86400000, updated_at: T0 - 30000 })] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 3'), 'list')
  const t = page.text()
  assert.match(cardOf(t, 'rep_3'), /edited /)
  assert.doesNotMatch(cardOf(t, 'rep_3'), /3 d ago/, 'the edit time, not the 3 days since it was posted')
  assert.doesNotMatch(cardOf(t, 'rep_1'), /edited/)
  assert.ok(t.indexOf('data-repopen="rep_3"') < t.indexOf('data-repopen="rep_1"'), 'ordered by the hub: the edited one is on top')
})

test('reader: an edited report shows a small "edited <time>" line; an unedited one (missing or null updated_at) shows none', async () => {
  const { routes } = hubOf({ reports: [rep(1, { created_at: T0 - 3600000, updated_at: T0 }), rep(2, { updated_at: null }), rep(3)] })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => page.text().includes('data-repread="rep_1"') && page.text().includes('Heading 1'), 'reader of the edited report')
  const m = page.text().match(/<span class="repedited">edited ([^<]+)<\/span>/)
  assert.ok(m, 'the edited line')
  assert.match(m[1], /^(\d\d:\d\d|\d+\/\d+ \d\d:\d\d)$/, 'the page clock format')
  assert.doesNotMatch(page.text().slice(page.text().indexOf('repedited') - 30, page.text().indexOf('repedited') + 30), /style=/, 'no inline style')
  page.go('#/reports/rep_2')
  await until(() => page.text().includes('data-repread="rep_2"') && page.text().includes('Heading 2'), 'reader of an unedited report')
  assert.doesNotMatch(page.text(), /edited/)
  page.go('#/reports/rep_3')
  await until(() => page.text().includes('data-repread="rep_3"') && page.text().includes('Heading 3'), 'reader 3')
  assert.doesNotMatch(page.text(), /edited/)
})

test('live update: an "updated" event while the report is open loads the new text and the report is read again once it is drawn', async () => {
  const { s, routes } = hubOf({ sse: true })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => page.text().includes('data-repread="rep_1"') && page.text().includes('Heading 1') && s.ctrl, 'reader + stream')
  await until(() => posts(page, '/v1/chat/reports/read').length === 1, 'first auto read')
  assert.doesNotMatch(page.text(), /edited/)
  const gets0 = page.calls.filter(c => c.path === '/v1/chat/reports/get').length
  const lists0 = page.calls.filter(c => c.path === '/v1/chat/reports').length
  Object.assign(s.reports[0], { title: 'Report 1 revised', body: '# Revised body\n\nnew text', updated_at: T0 + 60000, read_at: null })
  s.push('report', { event: 'updated', report: meta(s.reports[0]), counts: s.counts() })
  await until(() => page.text().includes('Revised body'), 'the new body')
  assert.ok(page.calls.filter(c => c.path === '/v1/chat/reports/get').length > gets0, 'the report was fetched again')
  assert.ok(page.calls.filter(c => c.path === '/v1/chat/reports').length > lists0, 'the list was read again')
  assert.match(page.text(), /Report 1 revised/)
  assert.match(page.text(), /repedited/)
  await until(() => posts(page, '/v1/chat/reports/read').length === 2, 'read again once the new text is on screen')
  assert.notEqual(s.reports[0].read_at, null)
})

test('live update: an "updated" event on the list re-reads it; the edited report is unread again (dot, count) and moves to the top', async () => {
  const { s, routes } = hubOf({ sse: true, reports: [rep(1, { read_at: T0 }), rep(2, { read_at: T0 }), rep(3, { read_at: T0 })] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 3') && s.ctrl, 'list + stream')
  assert.doesNotMatch(page.text(), /repdot/)
  Object.assign(s.reports[2], { updated_at: T0 + 1000, read_at: null })
  s.push('report', { event: 'updated', report: meta(s.reports[2]), counts: s.counts() })
  await until(() => page.text().includes('class="repdot"'), 'unread dot')
  const t = page.text()
  assert.ok(t.indexOf('data-repopen="rep_3"') < t.indexOf('data-repopen="rep_1"'), 'on top')
  assert.match(t, /Reports \(1\)/)
  assert.match(cardOf(t, 'rep_3'), /edited /)
})

test('an edited report with a hostile title stays inert in the list and the reader', async () => {
  const { routes } = hubOf({ reports: [rep(1, { updated_at: T0 + 5000, title: '<img src=x onerror=alert(1)>' })] })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => page.text().includes('data-repread="rep_1"'), 'reader')
  assert.match(page.text(), /repedited/)
  assert.doesNotMatch(page.text(), /<img src=x/)
})
