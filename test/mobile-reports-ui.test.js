// The phone Inbox, Reports tab (docs/MOBILE.md "Reports UI (phone)"): the Asks | Reports tabs with the unread count, the list (newest
// first, unread marker, preview), the reader (markdown, marks read once drawn), Mark unread / Archive / Delete, the Archived fold, deep
// links, the live `report` event on the ask stream, the home badge and the escaping of everything an agent wrote. The page script runs
// against a DOM shim and a scripted fake hub that follows the plan's API contract (the hub side is test/reports.test.js).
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

const T0 = 1790000000000
const rep = (n, o = {}) => ({
  report_id: `rep_${n}`, title: `Report ${n}`, from_name: 'builder-1', from_node: 'pc', from_session: 'dev', from_agent: null, project: '/work/a', kind: 'other',
  created_at: T0 - n * 60000, format: 'markdown', source: 'session', via: null, read_at: null, archived_at: null, preview: `preview of ${n}`, size: 100, body: `# Heading ${n}\n\nSome **bold** text and a [link](https://example.com/x).\n\n- one\n- two`, ...o,
})
const META = ['report_id', 'title', 'from_name', 'from_node', 'from_session', 'from_agent', 'project', 'kind', 'format', 'source', 'via', 'created_at', 'read_at', 'archived_at', 'preview', 'size']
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
  const byNew = l => [...l].sort((a, b) => b.created_at - a.created_at)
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

test('tabs: Asks | Reports (N) sit on top of both tabs; the selected one has aria-selected; N = unread, none at 0', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 1'), 'list')
  let v = page.text()
  assert.match(v, /^<div class="intabs" role="tablist"><button class="intab" type="button" role="tab" aria-selected="false" data-inbtab="asks">Asks<\/button><button class="intab on" type="button" role="tab" aria-selected="true" data-inbtab="reports">Reports \(2\)<\/button><\/div>/)
  assert.equal(page.title(), 'Inbox')
  assert.equal(page.els.back.hidden, false)
  // the Asks tab has the same bar with the other tab selected
  page.els.view.fire('click', tap('data-inbtab', 'asks'))
  assert.equal(page.hash(), '#/asks')
  await until(() => /aria-selected="true" data-inbtab="asks"/.test(page.text()) && page.text().includes('Nothing waiting'), 'asks tab')
  assert.match(page.text(), /data-inbtab="reports">Reports \(2\)</)
  assert.match(page.text(), /Nothing waiting/)
  // all read: no number
  s.reports.forEach(r => { r.read_at = T0 })
  page.els.view.fire('click', tap('data-inbtab', 'reports'))
  assert.equal(page.hash(), '#/reports')
  await until(() => /data-inbtab="reports">Reports<\/button>/.test(page.text()), 'no number at 0')
})

test('list: newest first, unread marker (dot with aria-label, bold title class), sender, kind, relative time, 2-line preview; real buttons; no inline style', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 3'), 'list')
  const v = page.text()
  assert.ok(v.indexOf('Report 1') < v.indexOf('Report 2') && v.indexOf('Report 2') < v.indexOf('Report 3'), 'newest (smallest n) first')
  const c1 = v.slice(v.indexOf('data-repopen="rep_1"'), v.indexOf('data-repopen="rep_2"'))
  assert.match(v, /<button class="row repc unread" type="button" data-repopen="rep_1">/)
  assert.match(c1, /<span class="repdot" role="img" aria-label="unread"><\/span><span class="rtitle">Report 1<\/span>/)
  assert.match(c1, /<div class="sub">builder-1 &middot; pc &middot; \d+ d ago<\/div><div class="sub repprev">preview of 1<\/div>/)
  const c2 = v.slice(v.indexOf('data-repopen="rep_2"'), v.indexOf('data-repopen="rep_3"'))
  assert.match(v, /<button class="row repc" type="button" data-repopen="rep_2">/, 'a read report: no unread class')
  assert.doesNotMatch(c2, /repdot|aria-label="unread"/)
  assert.match(v, /<div class="sub"><span class="dgb">morning<\/span> builder-1/, 'morning kind badge')
  assert.doesNotMatch(v, /style=/)
  assert.doesNotMatch(v, /data-repfold/, 'nothing archived: no fold')
  const css = chatAppCss()
  for (const k of ['.intab', '.repc.unread', '.repdot', '.repread', '.repprev']) assert.ok(css.includes(k), `css has ${k}`)
  assert.equal(page.calls.find(c => c.path === '/v1/chat/reports').query.get('session'), 'mobile')
  assert.equal(page.calls.find(c => c.path === '/v1/chat/reports').query.get('archived'), '0')
})

test('the sender line shows the node as well when it differs; a job post whose label is the node shows it once', async () => {
  const { routes } = hubOf({ reports: [
    rep(1, { from_name: 'worker', from_node: 'hub-1' }),
    rep(2, { from_name: 'hub-1', from_node: 'hub-1', source: 'node', via: 'cron', title: 'Job two' }),
  ] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 1') && page.text().includes('Job two'), 'list')
  const v = page.text()
  const c1 = v.slice(v.indexOf('data-repopen="rep_1"'), v.indexOf('data-repopen="rep_2"'))
  assert.match(c1, /<div class="sub">worker &middot; hub-1 &middot; \d+ d ago<\/div>/)
  const c2 = v.slice(v.indexOf('data-repopen="rep_2"'))
  assert.match(c2, /<div class="sub"><span class="dgb">job &middot; cron<\/span> hub-1 &middot; \d+ d ago<\/div>/)
  assert.doesNotMatch(c2, /hub-1 &middot; hub-1/, 'the node is not repeated when it is the label')
  // the reader header shows the same sender line
  page.els.view.fire('click', tap('data-repopen', 'rep_1'))
  await until(() => page.text().includes('<h1 class="reptitle">Report 1</h1>'), 'reader 1')
  assert.match(page.text(), /<span class="achip k\d"><i><\/i><span>worker &middot; hub-1<\/span><\/span>/)
  page.els.back.click()
  await until(() => page.text().includes('data-repopen="rep_2"'), 'list again')
  page.els.view.fire('click', tap('data-repopen', 'rep_2'))
  await until(() => page.text().includes('<h1 class="reptitle">Job two</h1>'), 'reader 2')
  const r2 = page.text()
  assert.match(r2, /<span class="achip k\d"><i><\/i><span>hub-1<\/span><\/span>/)
  assert.doesNotMatch(r2, /hub-1 &middot; hub-1/)
})

test('empty state: the exact text; with only archived reports another line and the fold', async () => {
  const { s, routes } = hubOf({ reports: [] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('No reports yet'), 'empty')
  assert.match(page.text(), /<div class="banner">No reports yet\. Morning and final reports from your sessions stack up here\.<\/div>/)
  assert.doesNotMatch(page.text(), /data-repfold|Loading/)
  s.reports = [rep(4, { archived_at: T0 })]
  await page.run('loadReports(true)')
  await until(() => page.text().includes('Archived ones are below'), 'archived only')
  assert.match(page.text(), /data-repfold="1"/)
})

test('reader: tap opens #/reports/<id>, GET get, renders markdown, then POSTs read once; the tab count and the home badge drop; Back returns to the list', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 1'), 'list')
  page.els.view.fire('click', tap('data-repopen', 'rep_1'))
  assert.equal(page.hash(), '#/reports/rep_1')
  await until(() => page.text().includes('data-repread="rep_1"'), 'reader')
  await until(() => posts(page, '/v1/chat/reports/read').length === 1, 'read POST')
  const v = page.text()
  assert.match(v, /<h1 class="reptitle">Report 1<\/h1>/)
  assert.match(v, /<div class="md repbody"><div class="md-h">Heading 1<\/div><div class="md-p">Some <b>bold<\/b> text and a <a href="https:\/\/example\.com\/x" target="_blank" rel="noopener noreferrer">link<\/a>\.<\/div><ul class="md-l"><li>one<\/li><li>two<\/li><\/ul><\/div>/)
  assert.doesNotMatch(v, /role="tablist"/, 'the reader has no tabs')
  assert.equal(page.title(), 'Report')
  assert.equal(page.calls.find(c => c.path === '/v1/chat/reports/get').query.get('report_id'), 'rep_1')
  assert.deepEqual(posts(page, '/v1/chat/reports/read')[0].body, { session: 'mobile', report_id: 'rep_1', read: true })
  assert.ok(s.reports[0].read_at, 'the hub has it read')
  await sleep(40)
  assert.equal(posts(page, '/v1/chat/reports/read').length, 1, 'once, not on every redraw')
  assert.match(page.text(), /data-repmark="1"[^>]*>Mark unread</, 'now read: the button says Mark unread')
  // back to the list: the dot is gone, Reports (1)
  page.els.back.click()
  assert.equal(page.hash(), '#/reports')
  await until(() => page.text().includes('Reports (1)'), 'count 1')
  assert.doesNotMatch(page.text().slice(page.text().indexOf('data-repopen="rep_1"'), page.text().indexOf('data-repopen="rep_2"')), /repdot/)
  // an already read report is not POSTed again
  page.els.view.fire('click', tap('data-repopen', 'rep_2'))
  await until(() => page.text().includes('data-repread="rep_2"'), 'reader 2')
  await sleep(40)
  assert.equal(posts(page, '/v1/chat/reports/read').length, 1)
  // the header back button leaves the reader for the list, then the list for the home
  page.els.back.click()
  assert.equal(page.hash(), '#/reports')
  page.els.back.click()
  assert.equal(page.hash(), '')
})

test('Mark unread: POST read:false, back to the list with the dot and the count; opening it again marks it read again', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports/rep_2' })
  await until(() => page.text().includes('data-repmark="1"'), 'reader')
  assert.match(page.text(), /Mark unread/)
  assert.equal(posts(page, '/v1/chat/reports/read').length, 0, 'already read: no auto read')
  page.els.view.fire('click', tap('data-repmark'))
  await until(() => posts(page, '/v1/chat/reports/read').length === 1, 'POST')
  assert.deepEqual(posts(page, '/v1/chat/reports/read')[0].body, { session: 'mobile', report_id: 'rep_2', read: false })
  assert.equal(s.reports[1].read_at, null)
  await until(() => page.hash() === '#/reports', 'list')
  await until(() => page.text().includes('Reports (3)') && /repc unread" type="button" data-repopen="rep_2"/.test(page.text()), 'unread again')
  page.els.view.fire('click', tap('data-repopen', 'rep_2'))
  await until(() => posts(page, '/v1/chat/reports/read').length === 2, 'read again on open')
  assert.equal(posts(page, '/v1/chat/reports/read')[1].body.read, true)
})

test('Archive: POST archive {archived:true}, back to the list, the report leaves it for the Archived fold; Unarchive brings it back', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => page.text().includes('data-reparch="1"'), 'reader')
  assert.match(page.text(), /data-reparch="1"[^>]*>Archive</)
  page.els.view.fire('click', tap('data-reparch'))
  await until(() => posts(page, '/v1/chat/reports/archive').length === 1, 'POST')
  assert.deepEqual(posts(page, '/v1/chat/reports/archive')[0].body, { session: 'mobile', report_id: 'rep_1', archived: true })
  assert.ok(s.reports[0].archived_at)
  await until(() => page.hash() === '#/reports', 'list')
  await until(() => !page.text().includes('data-repopen="rep_1"') && page.text().includes('Archived (1)'), 'archived out of the list')
  assert.match(page.text(), /Reports \(1\)/, 'rep_3 is the only unread one left')
  assert.match(page.toast(), /Archived/)
  // the fold: aria-expanded, loads archived=1
  assert.match(page.text(), /data-repfold="1" type="button" aria-expanded="false"/)
  page.els.view.fire('click', tap('data-repfold'))
  assert.match(page.text(), /aria-expanded="true"/)
  await until(() => page.text().includes('data-repopen="rep_1"'), 'archived report listed')
  assert.ok(page.calls.some(c => c.path === '/v1/chat/reports' && c.query.get('archived') === '1'))
  // open it from the fold: the reader offers Unarchive
  page.els.view.fire('click', tap('data-repopen', 'rep_1'))
  await until(() => /data-reparch="1"[^>]*>Unarchive</.test(page.text()), 'Unarchive')
  assert.match(page.text(), /<span class="dgb">archived<\/span>/)
  page.els.view.fire('click', tap('data-reparch'))
  await until(() => posts(page, '/v1/chat/reports/archive').length === 2, 'POST 2')
  assert.deepEqual(posts(page, '/v1/chat/reports/archive')[1].body, { session: 'mobile', report_id: 'rep_1', archived: false })
  await until(() => page.hash() === '#/reports' && /data-repopen="rep_1"/.test(page.text()) && page.text().includes('Archived (0)'), 'back in the list, the open fold is empty')
})

test('Archived fold: collapses again and keeps its count', async () => {
  const { routes } = hubOf({ reports: [rep(1), rep(5, { archived_at: T0, read_at: T0 }), rep(6, { archived_at: T0, read_at: T0 })] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Archived (2)'), 'fold')
  assert.doesNotMatch(page.text(), /Report 5/)
  assert.equal(page.calls.filter(c => c.query.get('archived') === '1').length, 0, 'closed: not loaded')
  page.els.view.fire('click', tap('data-repfold'))
  await until(() => page.text().includes('Report 5') && page.text().includes('Report 6'), 'both')
  page.els.view.fire('click', tap('data-repfold'))
  assert.doesNotMatch(page.text(), /Report 5/)
  assert.match(page.text(), /aria-expanded="false"/)
})

test('Delete asks first: Delete -> confirm line with Delete / Cancel, nothing sent; Cancel backs out; Delete again POSTs and the report is gone', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => page.text().includes('data-repdel="1"'), 'reader')
  page.els.view.fire('click', tap('data-repdel'))
  assert.match(page.text(), /role="group" aria-label="Confirm delete">Delete this report for good\?/)
  assert.match(page.text(), /data-repdelgo="1"/)
  assert.doesNotMatch(page.text(), /data-repmark|data-reparch/, 'the other actions are out of the way')
  await sleep(30)
  assert.equal(posts(page, '/v1/chat/reports/delete').length, 0, 'nothing sent by the first tap')
  page.els.view.fire('click', tap('data-repdelcancel'))
  assert.match(page.text(), /data-repdel="1"/)
  assert.doesNotMatch(page.text(), /data-repdelgo/)
  page.els.view.fire('click', tap('data-repdel'))
  page.els.view.fire('click', tap('data-repdelgo'))
  await until(() => posts(page, '/v1/chat/reports/delete').length === 1, 'POST')
  assert.deepEqual(posts(page, '/v1/chat/reports/delete')[0].body, { session: 'mobile', report_id: 'rep_1' })
  assert.equal(s.reports.length, 2)
  await until(() => page.hash() === '#/reports' && !page.text().includes('Report 1') && page.text().includes('Reports (1)'), 'gone from the list, count 1')
  assert.match(page.toast(), /Deleted/)
})

test('an error from the hub is shown in the reader and as a toast; the buttons come back; a hub that is down says so', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes: (p, c) => (p === '/v1/chat/reports/archive' ? json(500, { error: 'x', message: 'disk full <b>' }) : routes(p, c)), hash: '#/reports/rep_2' })
  await until(() => page.text().includes('data-reparch="1"'), 'reader')
  page.els.view.fire('click', tap('data-reparch'))
  await until(() => page.text().includes('dgmsg bad'), 'error line')
  assert.match(page.text(), /disk full &lt;b&gt;/)
  assert.match(page.toast(), /disk full/)
  assert.doesNotMatch(page.text(), /data-reparch="1" disabled/)
  assert.equal(page.hash(), '#/reports/rep_2', 'stays in the reader')
  const down = openPage({ routes: (p, c) => (p === '/v1/chat/reports/delete' ? Promise.reject(new Error('net')) : routes(p, c)), hash: '#/reports/rep_2' })
  await until(() => down.text().includes('data-repdel="1"'), 'reader down')
  down.els.view.fire('click', tap('data-repdel'))
  down.els.view.fire('click', tap('data-repdelgo'))
  await until(() => down.text().includes('Cannot reach the hub'), 'network error')
})

test('deep link #/reports/<id>: cold open shows the reader; a report beyond the first page and an archived one open too (report= is sent, the body comes from get)', async () => {
  const many = Array.from({ length: 5 }, (_, i) => rep(i + 1))
  const { routes } = hubOf({ reports: [...many, rep(99, { created_at: T0 - 9e9, title: 'Ancient one', body: 'old body' }), rep(98, { archived_at: T0, read_at: T0, title: 'Shelved', body: 'shelf body' })], cap: 3 })
  const old = openPage({ routes, hash: '#/reports/rep_99' })
  await until(() => old.text().includes('Ancient one') && old.text().includes('old body'), 'reader for a report beyond the page')
  assert.equal(old.calls.find(c => c.path === '/v1/chat/reports').query.get('report'), 'rep_99')
  assert.equal(old.els.back.hidden, false)
  const arch = openPage({ routes, hash: '#/reports/rep_98' })
  await until(() => arch.text().includes('Shelved') && arch.text().includes('shelf body'), 'archived reader')
  assert.match(arch.text(), /Unarchive/)
  // from a loaded page: the push click-through sets the hash
  const page = openPage({ routes })
  await until(() => page.text().includes('data-asks="1"'), 'home')
  page.go('#/reports/rep_99')
  await until(() => page.text().includes('Ancient one'), 'reader from home')
  page.go('#/reports')
  await until(() => page.text().includes('role="tablist"') && page.text().includes('Report 1'), 'list')
  // a report that is gone / a hostile id
  const gone = openPage({ routes, hash: '#/reports/rep_zzzzzz' })
  await until(() => gone.text().includes('This report no longer exists.'), '404 text')
  assert.doesNotMatch(gone.text(), /data-repback/, 'one Back only: the header one')
  const bad = openPage({ routes, hash: '#/reports/..%2Fx' })
  await sleep(50)
  assert.ok(!bad.calls.some(c => c.path === '/v1/chat/reports/get'), 'an id that is not rep_... never reaches the hub')
  const odd = openPage({ routes, hash: '#/reports/not-a-report' })
  await until(() => odd.text().includes('This link does not point to a report.'), 'bad id text')
  assert.ok(!odd.calls.some(c => c.path === '/v1/chat/reports/get'))
})

test('the Reports tab does not clear Asks notes (they are "seen" only when drawn); the Asks tab does', async () => {
  const note = { ask_id: 'ask_n1', kind: 'info', group: 'info', status: 'open', from: 'pc/dev', from_node: 'pc', from_session: 'dev', question: 'a note', options: [], context: [], created_at: T0 }
  const { routes } = hubOf({ asks: [note] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 1'), 'reports')
  await sleep(50)
  assert.equal(posts(page, '/v1/chat/asks/seen').length, 0)
  assert.ok(!page.calls.some(c => c.path === '/v1/chat/asks'), 'the asks list is not read for the Reports tab')
  page.els.view.fire('click', tap('data-inbtab', 'asks'))
  await until(() => page.text().includes('a note'), 'note drawn')
  await until(() => posts(page, '/v1/chat/asks/seen').length === 1, 'seen now')
})

test('home: the Inbox badge is counts.badge (it includes the unread reports); the stream keeps it current; the row remembers the tab', async () => {
  const { s, routes } = hubOf({ sse: true })
  const page = openPage({ routes })
  await until(() => page.text().includes('<span class="badge">2</span>'), 'badge 2 from the stream')
  assert.match(page.text(), /2 waiting for you/)
  // the hub says 5: the number is shown as is
  s.push('counts', { blocking: 1, open: 2, info: 0, answered: 0, reports: 2, badge: 5 })
  await until(() => page.text().includes('<span class="badge">5</span>'), 'badge 5')
  // the row opens Asks by default, Reports once that tab was the last one used
  page.els.view.fire('click', tap('data-asks'))
  assert.equal(page.hash(), '#/asks')
  page.go('#/reports')
  await until(() => page.text().includes('Report 1'), 'reports')
  page.go('')
  await until(() => page.text().includes('data-asks="1"'), 'home')
  page.els.view.fire('click', tap('data-asks'))
  assert.equal(page.hash(), '#/reports')
})

test('home poll (no stream): /v1/chat/asks/count carries reports and badge', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('<span class="badge">2</span>'), 'badge from the poll')
  assert.ok(page.calls.some(c => c.path === '/v1/chat/asks/count'))
})

test('reading a report lowers the home badge at once (no wait for the next count)', async () => {
  const { routes } = hubOf({ asks: [] })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => posts(page, '/v1/chat/reports/read').length === 1, 'read')
  await sleep(30)
  page.go('')
  await until(() => page.text().includes('<span class="badge">1</span>'), 'badge 1')
})

test('live update: a report event on the Reports tab reloads the list; on the Asks tab it moves the tab count; on the home it moves the badge', async () => {
  const { s, routes } = hubOf({ sse: true })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 1') && s.ctrl, 'list + stream')
  const lists = () => page.calls.filter(c => c.path === '/v1/chat/reports').length
  const l0 = lists()
  s.reports.unshift(rep(0, { title: 'Morning report', created_at: T0 + 1000 }))
  s.push('report', { event: 'posted', report: meta(s.reports[0]), counts: s.counts() })
  await until(() => page.text().includes('Morning report'), 'new card')
  assert.ok(lists() > l0)
  assert.ok(page.text().indexOf('Morning report') < page.text().indexOf('Report 1'), 'on top')
  assert.match(page.text(), /Reports \(3\)/)
  // another phone reads one: the dot goes away here
  s.reports[0].read_at = T0
  s.push('report', { event: 'read', report: meta(s.reports[0]), counts: s.counts() })
  await until(() => page.text().includes('Reports (2)'), 'count 2')
  assert.doesNotMatch(page.text().slice(page.text().indexOf('data-repopen="rep_0"'), page.text().indexOf('data-repopen="rep_1"')), /repdot/)
  // deleted elsewhere
  const gone = s.reports.shift()
  s.push('report', { event: 'deleted', report: meta(gone), counts: s.counts() })
  await until(() => !page.text().includes('Morning report'), 'card gone')
  // the Asks tab: only the label
  page.els.view.fire('click', tap('data-inbtab', 'asks'))
  await until(() => page.text().includes('Nothing waiting'), 'asks tab')
  const l1 = lists()
  s.reports.unshift(rep(7, { title: 'Final report' }))
  s.push('report', { event: 'posted', report: meta(s.reports[0]), counts: s.counts() })
  await until(() => page.text().includes('data-inbtab="reports">Reports (3)'), 'label 3')
  assert.equal(lists(), l1, 'the list is not read on the Asks tab')
  // the home: the badge
  page.go('')
  await until(() => page.text().includes('<span class="badge">3</span>'), 'home badge 3')
  s.reports.unshift(rep(8))
  s.push('report', { event: 'posted', report: meta(s.reports[0]), counts: s.counts() })
  await until(() => page.text().includes('<span class="badge">4</span>'), 'home badge 4')
})

test('live update: a report deleted elsewhere while it is open says so in the reader', async () => {
  const { s, routes } = hubOf({ sse: true })
  const page = openPage({ routes, hash: '#/reports/rep_2' })
  await until(() => page.text().includes('data-repread="rep_2"') && page.text().includes('Heading 2') && s.ctrl, 'reader + stream')
  const gone = s.reports.splice(1, 1)[0]
  s.push('report', { event: 'deleted', report: meta(gone), counts: s.counts() })
  await until(() => page.text().includes('This report was deleted.'), 'deleted text')
  assert.doesNotMatch(page.text(), /data-repback/, 'one Back only: the header one')
})

test('hostile report text is inert: title, sender, project, preview, ids and a markdown body with script, img onerror and javascript: links', async () => {
  const bad = '<img src=x onerror=alert(1)>'
  const body = [
    '# <script>alert(1)</script>', bad, '', '[click](javascript:alert(2)) [ok](https://example.com/a?b=1&c="><svg/onload=1>)', '[data](data:text/html,<b>)',
    '<a href="javascript:alert(3)" onclick="x()">raw</a> <iframe src=//evil></iframe>', '', '```', '<script>alert(4)</script>', '```', '| a | <b> |', '- <u>item</u>', '**<s>bold</s>**',
  ].join('\n')
  const hostile = rep(1, { report_id: 'rep_x1y2z3', title: `T ${bad} "'<`, from_name: '"><svg onload=1>', project: '</div><script>1</script>', preview: '<script>alert(5)</script>', body })
  const { routes } = hubOf({ reports: [hostile, rep(2)] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('data-repopen="rep_x1y2z3"'), 'list')
  const strict = v => {
    const tag = /<\/?[a-z0-9]+((?:\s+[a-z-]+(?:="[^"<>]*")?)*)\s*>/g
    const attrs = new Set()
    const ids = new Set()
    const rest = v.replace(tag, (m, a) => { for (const x of a.replace(/="[^"]*"/g, '').matchAll(/\s([a-z-]+)/g)) attrs.add(x[1]); for (const x of a.matchAll(/\sid="([^"]*)"/g)) ids.add(x[1]); return '' })
    assert.doesNotMatch(rest, /[<>]/, `leftover markup: ${rest.match(/.{0,30}[<>].{0,30}/)}`)
    const allowed = new Set(['class', 'id', 'type', 'role', 'aria-selected', 'aria-label', 'aria-expanded', 'disabled', 'data-inbtab', 'aria-pressed', 'data-repfilter', 'data-repopen', 'data-repfold', 'data-repback', 'data-repread', 'data-repmark', 'data-repdiscuss', 'data-reparch', 'data-repdel', 'data-repdelgo', 'data-repdelcancel', 'data-copy', 'href', 'target', 'rel', 'data-repreadall', 'data-repsnz', 'data-repsnzx', 'data-repsnzopen', 'data-repsnzoff', 'data-repsnzfold'])
    for (const a of attrs) assert.ok(allowed.has(a), `unexpected attribute ${a}`)
    for (const id of ids) assert.ok(['rephead', 'repcontent', 'repfoot'].includes(id), `unexpected id ${id}`)
    assert.doesNotMatch(v, /<(img|svg|script|iframe|u|s)[\s>]/i)
    assert.doesNotMatch(v, /<[^>]*\son[a-z]+=/i, 'no event handler attribute inside a tag')
  }
  strict(page.text())
  assert.match(page.text(), /T &lt;img src=x onerror=alert\(1\)&gt; &quot;&#39;&lt;/)
  page.els.view.fire('click', tap('data-repopen', 'rep_x1y2z3'))
  await until(() => page.text().includes('data-repread="rep_x1y2z3"') && page.text().includes('md repbody'), 'reader')
  const v = page.text()
  strict(v)
  assert.match(v, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.doesNotMatch(v, /href="javascript:|href="data:/i, 'no javascript: / data: link')
  assert.match(v, /\[click\]\(javascript:alert\(2\)\)/, 'shown as text')
  assert.equal((v.match(/<a /g) || []).length, 1, 'only the https link became a link')
  assert.match(v, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=&quot;&gt;&lt;svg\/onload=1&gt;" target="_blank" rel="noopener noreferrer">ok<\/a>/, 'attribute values escaped')
  assert.match(v, /<pre class="md-pre"><code>&lt;script&gt;alert\(4\)&lt;\/script&gt;<\/code><\/pre>/)
  // the id in the hash is not trusted either: it never becomes markup
  const hid = openPage({ routes, hash: '#/reports/rep_a"b' })
  await sleep(50)
  assert.doesNotMatch(hid.text(), /rep_a"b/)
})

test('accessibility: tablist with selected state, unread dot labelled, fold with aria-expanded, real buttons for every action, confirm group labelled', async () => {
  const { routes } = hubOf({ reports: [rep(1), rep(5, { archived_at: T0 })] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Archived (1)'), 'list')
  const v = page.text()
  assert.match(v, /role="tablist"/)
  assert.equal((v.match(/role="tab"/g) || []).length, 2)
  assert.match(v, /aria-label="unread"/)
  assert.match(v, /<button class="row" data-repfold="1" type="button" aria-expanded="false">/)
  assert.doesNotMatch(v, /<(div|span|a)[^>]*data-(repopen|repfold|inbtab)/, 'tappable things are buttons')
  page.els.view.fire('click', tap('data-repopen', 'rep_1'))
  await until(() => page.text().includes('data-repdel="1"'), 'reader')
  const r = page.text()
  for (const a of ['data-repmark', 'data-repdiscuss', 'data-reparch', 'data-repdel']) assert.match(r, new RegExp(`<button [^>]*${a}="1"`), `${a} is a button`)
  page.els.view.fire('click', tap('data-repdel'))
  assert.match(page.text(), /role="group" aria-label="Confirm delete"/)
})

test('actions are disabled while one is in flight (no double POST)', async () => {
  const gate = Promise.withResolvers()
  const { routes } = hubOf()
  const page = openPage({ routes: async (p, c) => { if (p === '/v1/chat/reports/archive') await gate.promise; return routes(p, c) }, hash: '#/reports/rep_2' })
  await until(() => page.text().includes('data-reparch="1"'), 'reader')
  page.els.view.fire('click', tap('data-reparch'))
  await until(() => posts(page, '/v1/chat/reports/archive').length === 1, 'POST')
  assert.match(page.text(), /data-reparch="1" disabled/)
  page.els.view.fire('click', tap('data-reparch'))
  page.els.view.fire('click', tap('data-repmark'))
  await sleep(30)
  assert.equal(posts(page, '/v1/chat/reports/archive').length, 1)
  assert.equal(posts(page, '/v1/chat/reports/read').length, 0)
  gate.resolve()
  await until(() => page.hash() === '#/reports', 'list')
})

test('a hub without the reports routes: the Reports tab says it could not load; the Asks tab is unaffected', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes: (p, c) => (p.startsWith('/v1/chat/reports') ? json(404, { error: 'not_found' }) : routes(p, c)), hash: '#/reports' })
  await until(() => page.text().includes('Could not load the reports (404)'), 'error')
  assert.doesNotMatch(page.text(), /No reports yet/)
  page.els.view.fire('click', tap('data-inbtab', 'asks'))
  await until(() => page.text().includes('Nothing waiting'), 'asks fine')
})

test('the tailnet page (no REMOTE) has no Inbox and never calls the reports routes', async () => {
  const { routes } = hubOf()
  const plain = openPage({ remote: false, routes })
  await until(() => plain.text().includes('Online'), 'plain home')
  assert.doesNotMatch(plain.text(), /data-asks|Inbox|data-inbtab/)
  assert.ok(!plain.calls.some(c => c.path.startsWith('/v1/chat/reports')))
})

test('versions: APP_VERSION and SW_VERSION are equal date versions; the worker opens /chat#/reports/<id> from a report push', async () => {
  const app = /var APP_VERSION = '([^']+)'/.exec(chatPage())
  assert.match(app[1], /^\d{4}-\d{2}-\d{2}-\d+$/)
  assert.equal(/var SW_VERSION = '([^']+)'/.exec(CHAT_SW)[1], app[1])
  // the worker's safeUrl keeps the hash of a report target; the click handler hands that url to openWindow / the page
  const safeUrl = new Function(`${CHAT_SW.match(/function safeUrl\(u\) \{[^\n]*\}/)[0]}; return safeUrl`)()
  for (const u of ['/chat#/reports/rep_abc123', '/chat#/reports', '/chat']) assert.equal(safeUrl(u), u)
  assert.equal(safeUrl('https://evil/chat#/reports/x'), '/chat')
  assert.equal(safeUrl('//evil'), '/chat')
  // and the page applies such a target as a route
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-asks="1"'), 'home')
  page.run("applyOpenTarget('/chat#/reports/rep_1', 'message')")
  await until(() => page.text().includes('data-repread="rep_1"'), 'reader opened by the push target')
  assert.equal(page.hash(), '#/reports/rep_1')
})

// ---- HTML reports (sandboxed frame) and the source chips ----

const CSP_META = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">'
const attrEsc = v => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const HOSTILE_HTML = [
  '<h1 style="color:red">Nightly</h1><script>alert(1)</script>', '<img src=x onerror="alert(2)">', '<a href="javascript:alert(3)">x</a>',
  '<p title="a" onmouseover=\'x()\'>q</p>', '"></iframe><script>alert(4)</script><iframe sandbox="allow-scripts allow-same-origin" srcdoc="', "'><svg onload=alert(5)>", '<img src="data:image/png;base64,AAAA">',
].join('\n')
const htmlRep = (n, o = {}) => rep(n, { format: 'html', body: HOSTILE_HTML, ...o })
const frames = v => [...v.matchAll(/<iframe\b/g)].length

test('html report: a sandbox="" frame (no allow- anywhere) with the CSP meta first in srcdoc; hostile html is only in the escaped attribute', async () => {
  const { routes } = hubOf({ reports: [htmlRep(7, { title: 'Nightly <b>' }), rep(1)] })
  const page = openPage({ routes, hash: '#/reports/rep_7' })
  await until(() => page.text().includes('<iframe'), 'iframe')
  const v = page.text()
  assert.equal(frames(v), 1)
  const m = /<iframe class="repframe" sandbox="" referrerpolicy="no-referrer" title="Report" srcdoc="([^"]*)"><\/iframe>/.exec(v)
  assert.ok(m, 'iframe tag has exactly these attributes: ' + v.match(/<iframe[^>]*>/))
  assert.doesNotMatch(v.replace(m[1], ''), /allow/i, 'no allow- token or allow attribute anywhere (the report text itself may say anything inside srcdoc)')
  assert.equal(m[1], attrEsc(CSP_META + HOSTILE_HTML))
  assert.ok(m[1].startsWith(attrEsc(CSP_META)), 'srcdoc starts with the CSP meta')
  // outside the srcdoc value nothing of the report body is in the page: no tag, no handler, no javascript: link
  const outside = v.replace(m[1], '')
  for (const bad of ['<script', 'onerror', 'onmouseover', 'onload', 'javascript:', '<svg', 'allow-scripts', 'alert(', 'data:image', 'Nightly</h1>']) assert.ok(!outside.includes(bad), bad + ' leaked outside srcdoc')
  assert.doesNotMatch(outside, /<(img|a|p|svg|script)[\s>]|<h1 style/i)
  // inside the value no raw markup character exists, so the closing-quote injection cannot end the attribute
  assert.doesNotMatch(m[1], /[<>"']/)
  assert.match(v, /HTML report \(sandboxed, no scripts\)/)
  assert.ok(!v.includes('md repbody'), 'no markdown body next to the frame')
  // the reader still works: marks read, buttons present
  await until(() => posts(page, '/v1/chat/reports/read').length === 1, 'read')
  assert.match(page.text(), /data-reparch="1"/)
})

test('html report: a live update that leaves the body alone does not redraw the sandboxed frame; a changed body does', async () => {
  const { s, routes } = hubOf({ sse: true, reports: [htmlRep(7, { title: 'Nightly' })] })
  const page = openPage({ routes, hash: '#/reports/rep_7' })
  await until(() => page.text().includes('<iframe') && s.ctrl, 'frame + stream')
  await until(() => page.els.repfoot.innerHTML.includes('Mark unread'), 'reader drawn and marked read')
  let drawn = 0, html = page.els.view.innerHTML
  Object.defineProperty(page.els.view, 'innerHTML', { configurable: true, get: () => html, set: v => { drawn += 1; html = v } })
  const base = drawn
  // the same body with a new title and read_at: the live event and the refetch only rewrite the head and the foot
  s.reports[0] = { ...s.reports[0], title: 'Nightly live', read_at: T0 + 5 }
  const lists = page.calls.filter(c => c.path === '/v1/chat/reports').length
  s.push('report', { event: 'read', report: meta(s.reports[0]), counts: s.counts() })
  await until(() => page.calls.filter(c => c.path === '/v1/chat/reports').length > lists, 'reports reloaded')
  await page.run('loadReportDetail("rep_7")')
  await until(() => page.els.rephead.innerHTML.includes('Nightly live'), 'head updated in place')
  assert.equal(drawn, base, 'the view was not redrawn')
  assert.equal(frames(html), 1, 'the sandboxed frame is still there')
  assert.doesNotMatch(html, /Nightly live/, 'the view html is the stale full reader')
  // a changed body: a full redraw with the new srcdoc
  s.reports[0] = { ...s.reports[0], body: '<h1>second</h1>' }
  await page.run('loadReportDetail("rep_7")')
  await until(() => page.text().includes(attrEsc(CSP_META + '<h1>second</h1>')), 'new srcdoc')
  assert.ok(drawn > base, 'a new body redraws the reader')
  assert.equal(frames(page.text()), 1)
})

test('markdown reports (format markdown, missing or unknown) render as markdown and never produce a frame', async () => {
  const bodyMd = '# Title\n\n<iframe src=//evil></iframe>\n\n<script>alert(1)</script>'
  for (const fmt of ['markdown', undefined, 'HTML', 'xhtml', null]) {
    const r = rep(4, { body: bodyMd })
    if (fmt === undefined) delete r.format; else r.format = fmt
    const { routes } = hubOf({ reports: [r] })
    const page = openPage({ routes, hash: '#/reports/rep_4' })
    await until(() => page.text().includes('md repbody'), 'markdown reader ' + fmt)
    const v = page.text()
    assert.equal(frames(v), 0, 'no iframe for format ' + fmt)
    assert.doesNotMatch(v, /<script|<iframe/)
    assert.match(v, /&lt;iframe src=\/\/evil&gt;&lt;\/iframe&gt;/)
  }
})

test('html report in the list: no frame, the preview stays escaped text', async () => {
  const { routes } = hubOf({ reports: [htmlRep(7, { preview: '<script>alert(9)</script>' })] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('data-repopen="rep_7"'), 'list')
  assert.equal(frames(page.text()), 0)
  assert.doesNotMatch(page.text(), /<script/)
})

test('chips: All | Sessions | Jobs with aria-pressed; a tap sends source=, the choice survives opening a report and coming back; All sends none', async () => {
  const jobs = [rep(5, { source: 'node', via: 'cron', title: 'Job five' }), rep(6, { source: 'node', via: null, title: 'Job six' })]
  const { routes } = hubOf({ reports: [rep(1), rep(2), ...jobs] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 1'), 'list')
  let v = page.text()
  assert.match(v, /<div class="repchips" role="group" aria-label="Filter reports"><button class="repchip" type="button" aria-pressed="true" data-repfilter="all">All<\/button><button class="repchip" type="button" aria-pressed="false" data-repfilter="session">Sessions<\/button><button class="repchip" type="button" aria-pressed="false" data-repfilter="node">Jobs<\/button><\/div>/)
  assert.ok(page.calls.filter(c => c.path === '/v1/chat/reports').every(c => !c.query.has('source')), 'All sends no source')
  // job tag on node-sourced cards only
  assert.match(v, /<span class="dgb">job &middot; cron<\/span> /)
  assert.match(v, /<span class="dgb">job<\/span> /)
  assert.equal((v.match(/>job/g) || []).length, 2)
  page.els.view.fire('click', tap('data-repfilter', 'node'))
  await until(() => page.calls.some(c => c.path === '/v1/chat/reports' && c.query.get('source') === 'node'), 'source=node sent')
  await until(() => !page.text().includes('Report 1') && page.text().includes('Job five'), 'jobs only')
  v = page.text()
  assert.match(v, /aria-pressed="true" data-repfilter="node">Jobs/)
  assert.match(v, /aria-pressed="false" data-repfilter="all">All/)
  assert.ok(v.includes('Job six'))
  page.els.view.fire('click', tap('data-repfilter', 'session'))
  await until(() => page.calls.some(c => c.path === '/v1/chat/reports' && c.query.get('source') === 'session'), 'source=session sent')
  await until(() => page.text().includes('Report 1') && !page.text().includes('Job five'), 'sessions only')
  page.els.view.fire('click', tap('data-repopen', 'rep_1'))
  await until(() => page.text().includes('data-repread="rep_1"'), 'reader')
  page.els.back.click()
  await until(() => page.text().includes('data-repfilter'), 'list again')
  assert.match(page.text(), /aria-pressed="true" data-repfilter="session">Sessions/)
  await sleep(50)
  const last = page.calls.filter(c => c.path === '/v1/chat/reports' && c.query.get('archived') === '0').at(-1)
  assert.equal(last.query.get('source'), 'session')
  page.els.view.fire('click', tap('data-repfilter', 'all'))
  await until(() => page.text().includes('Job five') && page.text().includes('Report 1'), 'all again')
  assert.ok(!page.calls.filter(c => c.path === '/v1/chat/reports').at(-1).query.has('source'))
})

test('chips: the archived fold follows the filter; an unknown chip value falls back to All; empty state text per filter', async () => {
  const { routes } = hubOf({ reports: [rep(1)] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 1'), 'list')
  page.els.view.fire('click', tap('data-repfilter', 'node'))
  await until(() => page.text().includes('No reports from jobs yet.'), 'jobs empty')
  page.els.view.fire('click', tap('data-repfilter', 'session'))
  await until(() => page.text().includes('Report 1'), 'sessions')
  page.els.view.fire('click', tap('data-repfilter', 'bogus'))
  await until(() => page.text().includes('Report 1') && page.text().includes('aria-pressed="true" data-repfilter="all"'), 'bogus = All')
  const none = openPage({ routes: hubOf({ reports: [] }).routes, hash: '#/reports' })
  await until(() => none.text().includes('No reports yet.'), 'all empty')
  none.els.view.fire('click', tap('data-repfilter', 'session'))
  await until(() => none.text().includes('No reports from sessions yet.'), 'sessions empty')
  const fold = hubOf({ reports: [rep(1), rep(5, { source: 'node', archived_at: T0 })] })
  const pf = openPage({ routes: fold.routes, hash: '#/reports' })
  await until(() => pf.text().includes('Archived (1)'), 'fold')
  pf.els.view.fire('click', tap('data-repfilter', 'node'))
  await until(() => pf.text().includes('No reports from jobs in the inbox. Archived ones may be below.'), 'filtered empty with archived')
  pf.els.view.fire('click', tap('data-repfold'))
  await until(() => pf.text().includes('Report 5'), 'archived job shown')
  assert.ok(pf.calls.some(c => c.path === '/v1/chat/reports' && c.query.get('archived') === '1' && c.query.get('source') === 'node'))
  pf.els.view.fire('click', tap('data-repfilter', 'all'))
  await until(() => pf.text().includes('Report 1'), 'all with one live report')
  assert.ok(!pf.text().includes('No reports'))
})

test('page CSP: a sandboxed srcdoc frame is allowed (frame-src about:, data: images) and script-src is not loosened', async () => {
  const { CHAT_PAGE_HEADERS, REMOTE_PAGE_HEADERS } = await import('../hub/chat.js')
  for (const h of [CHAT_PAGE_HEADERS, REMOTE_PAGE_HEADERS]) {
    const csp = h['content-security-policy']
    assert.match(csp, /frame-src about:(;|$)/)
    assert.match(csp, /img-src [^;]*data:/)
    assert.match(csp, /default-src 'none'/)
    assert.doesNotMatch(csp, /script-src[^;]*(unsafe-eval|https?:|\*|data:)/)
  }
  assert.match(REMOTE_PAGE_HEADERS['content-security-policy'], /script-src 'self';/)
  assert.doesNotMatch(REMOTE_PAGE_HEADERS['content-security-policy'], /unsafe-/)
})

test('list: the preview of a report shows no markdown signs', async () => {
  const { routes } = hubOf({ reports: [rep(1, { preview: '## Summary **3 of 3** restores `ok` | size | 4 GB |' })] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('repprev'), 'the list')
  assert.match(page.text(), /<div class="sub repprev">Summary 3 of 3 restores ok size 4 GB<\/div>/)
})

