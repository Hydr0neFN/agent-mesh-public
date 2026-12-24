// The phone Inbox, Reports tab triage (docs/MOBILE.md "Reports UI (phone)"): the toast with Undo, Mark all read, swipe left to
// archive (Undo), swipe right (and the reader button) for snooze. Same DOM shim and scripted fake hub as test/mobile-reports-ui.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs, chatAppCss } from '../hub/chat.js'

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
// now = the page's clock stands still at this time (the snooze choices depend on the hour); without it the real clock
function openPage({ remote = true, hash = '', routes, now }) {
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
  if (now) vm.runInContext(`Date = class extends Date { constructor(...a) { super(...(a.length ? a : [${now}])) } static now() { return ${now} } }`, ctx)
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return { els, win, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, hash: () => location.hash, toast: () => els.toast.textContent, title: () => els.title.textContent }
}
const posts = (page, path) => page.calls.filter(c => c.method === 'POST' && c.path === path)

const T0 = 1790000000000
const rep = (n, o = {}) => ({
  report_id: `rep_${n}`, title: `Report ${n}`, from_name: 'builder-1', from_node: 'pc', from_session: 'dev', from_agent: null, project: '/work/a', kind: 'other',
  created_at: T0 - n * 60000, format: 'markdown', source: 'session', via: null, read_at: null, archived_at: null, snoozed_until: null, preview: `preview of ${n}`, size: 100,
  body: `# Heading ${n}\n\nSome **bold** text.`, ...o,
})
const META = ['report_id', 'title', 'from_name', 'from_node', 'from_session', 'from_agent', 'project', 'kind', 'format', 'source', 'via', 'created_at', 'read_at', 'archived_at', 'snoozed_until', 'preview', 'size']
const meta = r => Object.fromEntries(META.map(k => [k, r[k]]))

// the fake hub of the Inbox + Reports with the triage routes (readall, snooze)
function hubOf(state = {}) {
  const s = { asks: [], reports: [rep(1), rep(2, { read_at: T0 }), rep(3, { kind: 'morning' })], sse: false, readallStatus: 0, ...state }
  s.rcounts = () => {
    const t = Date.now()
    const live = s.reports.filter(r => !r.archived_at && !(r.snoozed_until > t))
    return { unread: live.filter(r => !r.read_at).length, total: live.length, archived: s.reports.filter(r => !!r.archived_at).length }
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
      case '/v1/chat/asks': return json(200, { asks: s.asks, counts: s.counts() })
      case '/v1/chat/asks/count': return json(200, s.counts())
      case '/v1/chat/asks/stream': return json(404, { error: 'not_found' })
      case '/v1/chat/reports': {
        const want = c.query.get('archived') === '1'
        const src = c.query.get('source')
        let l = byNew(s.reports.filter(r => !!r.archived_at === want && (!src || r.source === src))).slice(0, 200)
        const forced = c.query.get('report') && find(c.query.get('report'))
        if (forced && !l.includes(forced)) l = [...l, forced]
        return json(200, { reports: l.map(meta), counts: s.rcounts() })
      }
      case '/v1/chat/reports/get': {
        const r = find(c.query.get('report_id'))
        return r ? json(200, { report: r }) : json(404, { error: 'not_found' })
      }
      case '/v1/chat/reports/read': {
        const ids = c.body.report_ids ?? [c.body.report_id]
        for (const id of ids) { const r = find(id); if (r) r.read_at = c.body.read ? (r.read_at ?? T0 + 1) : null }
        return json(200, { ok: true, reports: ids.map(find).filter(Boolean).map(meta), counts: s.rcounts() })
      }
      case '/v1/chat/reports/readall': {
        if (s.readallStatus) return json(s.readallStatus, { error: 'x', message: 'nope <b>' })
        const src = c.body.source
        const ids = s.reports.filter(r => !r.archived_at && !r.read_at && (!src || r.source === src)).map(r => r.report_id)
        for (const id of ids) find(id).read_at = T0 + 3
        return json(200, { ok: true, changed: ids.length, reports: ids.slice(0, 50).map(id => meta(find(id))), counts: s.rcounts() })
      }
      case '/v1/chat/reports/snooze': {
        const ids = c.body.report_ids ?? [c.body.report_id]
        const out = []
        for (const id of ids) { const r = find(id); if (r) { r.snoozed_until = c.body.until ?? null; out.push(meta(r)) } }
        return json(200, { ok: true, reports: out, counts: s.rcounts() })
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

// a touch drag over the view: `row` stands in for the [data-repopen] button the finger starts on
const rowEl = id => ({ attrs: { 'data-repopen': id }, style: {}, getAttribute(k) { return this.attrs[k] ?? null } })
const touchTarget = row => ({ closest: sel => (sel === '[data-repopen]' ? row : null) })
function swipe(page, row, x0, y0, x1, y1) {
  page.els.view.fire('touchstart', { touches: [{ clientX: x0, clientY: y0 }], target: touchTarget(row) })
  page.els.view.fire('touchmove', { touches: [{ clientX: x1, clientY: y1 }] })
  page.els.view.fire('touchend', { touches: [] })
}

// ---- 1. toast with an action ----

test('toast: an action appends the middle dot + Undo, class show act, one click runs it once; a plain toast clears it', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('Online'), 'home')
  page.run("window.acts = 0; toast('Archived', { fn: function () { window.acts += 1 } })")
  assert.equal(page.els.toast.textContent, 'Archived · Undo')
  assert.equal(page.els.toast.className, 'show act')
  page.els.toast.click()
  assert.equal(page.win.acts, 1)
  assert.equal(page.els.toast.className, '', 'the toast hides after the action')
  page.els.toast.click()
  assert.equal(page.win.acts, 1, 'the action runs once')
  // a later plain toast does not inherit the pending action and keeps exactly the message
  page.run("toast('Archived', { fn: function () { window.acts += 1 } }); toast('Plain note')")
  assert.equal(page.els.toast.textContent, 'Plain note')
  assert.equal(page.els.toast.className, 'show')
  page.els.toast.click()
  assert.equal(page.win.acts, 1)
  assert.ok(chatAppCss().includes('#toast.act{pointer-events:auto}'))
})

// ---- 2. Mark all read ----

test('Mark all read: only with unread > 0; All sends no source; the dots go, the count and badge drop, toast says how many', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 1'), 'list')
  assert.match(page.text(), /data-repreadall="1"[^>]*>Mark all read</)
  page.els.view.fire('click', tap('data-repreadall'))
  await until(() => posts(page, '/v1/chat/reports/readall').length === 1, 'readall POST')
  assert.deepEqual(posts(page, '/v1/chat/reports/readall')[0].body, { session: 'mobile' }, 'All sends no source')
  await until(() => page.toast().includes('Marked 2 read'), 'toast')
  await until(() => /data-inbtab="reports">Reports<\/button>/.test(page.text()), 'no count')
  assert.equal(page.run('reports.counts.unread'), 0)
  assert.ok(s.reports.every(r => r.read_at), 'the hub has them read')
  const list = page.text()
  assert.doesNotMatch(list.slice(list.indexOf('data-repopen="rep_1"'), list.indexOf('data-repopen="rep_2"')), /repdot/)
  assert.doesNotMatch(list.slice(list.indexOf('data-repopen="rep_3"')), /repdot/)
  assert.doesNotMatch(page.text(), /data-repreadall/, 'the button is gone at 0')
})

test('Mark all read with the Sessions filter sends source=session and leaves the Jobs unread', async () => {
  const { s, routes } = hubOf({ reports: [rep(1), rep(2, { source: 'node', via: 'cron', title: 'Job two' })] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 1'), 'list')
  page.els.view.fire('click', tap('data-repfilter', 'session'))
  await until(() => !page.text().includes('Job two') && page.text().includes('Report 1'), 'sessions only')
  page.els.view.fire('click', tap('data-repreadall'))
  await until(() => posts(page, '/v1/chat/reports/readall').length === 1, 'readall POST')
  assert.deepEqual(posts(page, '/v1/chat/reports/readall')[0].body, { session: 'mobile', source: 'session' })
  assert.ok(s.reports[0].read_at)
  assert.equal(s.reports[1].read_at, null, 'the job report stays unread')
})

test('Mark all read: a hub error keeps the dots and says so in a toast', async () => {
  const { s, routes } = hubOf({ readallStatus: 500 })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('Report 1'), 'list')
  page.els.view.fire('click', tap('data-repreadall'))
  await until(() => posts(page, '/v1/chat/reports/readall').length === 1, 'readall POST')
  await until(() => page.toast().includes('nope'), 'error toast')
  await sleep(30)
  assert.match(page.text(), /repdot/, 'the unread dots are still there')
  assert.equal(s.reports.filter(r => !r.read_at).length, 2)
  assert.match(page.text(), /data-repreadall="1"/)
})

// ---- 3. swipe left = archive with undo ----

test('swipe left: the card leaves at once, archive {archived:true}, toast Archived + Undo; Undo posts archived:false and the card is back', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('data-repopen="rep_1"'), 'list')
  swipe(page, rowEl('rep_1'), 200, 300, 80, 305)
  assert.doesNotMatch(page.text(), /data-repopen="rep_1"/, 'gone before the answer')
  await until(() => posts(page, '/v1/chat/reports/archive').length === 1, 'archive POST')
  assert.deepEqual(posts(page, '/v1/chat/reports/archive')[0].body, { session: 'mobile', report_id: 'rep_1', archived: true })
  await until(() => page.els.toast.textContent === 'Archived · Undo', 'undo toast')
  assert.equal(page.els.toast.className, 'show act')
  assert.ok(s.reports[0].archived_at)
  // Undo from the toast
  page.els.toast.click()
  await until(() => posts(page, '/v1/chat/reports/archive').length === 2, 'undo POST')
  assert.deepEqual(posts(page, '/v1/chat/reports/archive')[1].body, { session: 'mobile', report_id: 'rep_1', archived: false })
  assert.equal(s.reports[0].archived_at, null)
  await until(() => page.text().includes('data-repopen="rep_1"'), 'card back')
  assert.match(page.toast(), /Moved back to the inbox/)
})

test('swipe left: a short drag and a mostly vertical drag do nothing; the click after a swipe does not open the report', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('data-repopen="rep_1"'), 'list')
  swipe(page, rowEl('rep_1'), 200, 300, 150, 302)     // dx -50
  const row2 = rowEl('rep_2')
  swipe(page, row2, 200, 300, 180, 420)               // mostly vertical
  await sleep(30)
  assert.equal(posts(page, '/v1/chat/reports/archive').length, 0)
  assert.equal(page.hash(), '#/reports')
  assert.ok(page.text().includes('data-repopen="rep_1"') && page.text().includes('data-repopen="rep_2"'))
  // a real swipe, then the click that ends it
  swipe(page, rowEl('rep_1'), 200, 300, 80, 300)
  page.els.view.fire('click', tap('data-repopen', 'rep_2'))
  assert.equal(page.hash(), '#/reports', 'the tap that ends the swipe is swallowed')
})

test('swipe left: an archive failure puts the card back and says so', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes: (p, c) => (p === '/v1/chat/reports/archive' ? json(500, { error: 'x', message: 'disk full' }) : routes(p, c)), hash: '#/reports' })
  await until(() => page.text().includes('data-repopen="rep_1"'), 'list')
  swipe(page, rowEl('rep_1'), 200, 300, 80, 300)
  assert.doesNotMatch(page.text(), /data-repopen="rep_1"/)
  await until(() => page.text().includes('data-repopen="rep_1"'), 'card restored')
  await until(() => page.toast().includes('disk full'), 'error toast')
})

// ---- 4. snooze ----

test('snoozeChoices: 1h, tonight 20:00 only when at least 30 min ahead, tomorrow 08:00', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('Online'), 'home')
  const at = (h, m) => new Date(2026, 9, 28, h, m, 0, 0).getTime()
  const early = JSON.parse(page.run(`JSON.stringify(snoozeChoices(${at(19, 0)}))`))
  assert.deepEqual(early.map(c => c.id), ['1h', 'tonight', 'tomorrow'])
  assert.equal(early[0].until, at(19, 0) + 3600000)
  assert.equal(early[0].label, 'In 1 hour')
  assert.equal(early[1].until, at(20, 0))
  assert.equal(early[1].label, 'Tonight 20:00')
  const tm = new Date(early[2].until)
  assert.equal(tm.getHours(), 8)
  assert.equal(tm.getMinutes(), 0)
  assert.equal(tm.getDate(), 29)
  assert.equal(early[2].label, 'Tomorrow 08:00')
  // 20:10: tonight is in the past
  const late = JSON.parse(page.run(`JSON.stringify(snoozeChoices(${at(20, 10)}))`))
  assert.deepEqual(late.map(c => c.id), ['1h', 'tomorrow'])
  // 19:20: 20:00 is less than 30 min ahead
  const near = JSON.parse(page.run(`JSON.stringify(snoozeChoices(${at(19, 40)}))`))
  assert.deepEqual(near.map(c => c.id), ['1h', 'tomorrow'])
})

// h o'clock tomorrow: the fake hub counts snoozed reports with the real clock, which must stay behind every snooze time
const tomorrowAt = h => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(h, 0, 0, 0); return d.getTime() }

test('swipe right: the strip opens under the card; a choice snoozes it, the card moves to the Snoozed fold, Undo un-snoozes', async () => {
  const { s, routes } = hubOf({ reports: [rep(1), rep(2, { read_at: T0 })] })
  const t = tomorrowAt(12)
  const page = openPage({ routes, hash: '#/reports', now: t })
  await until(() => page.text().includes('data-repopen="rep_1"'), 'list')
  swipe(page, rowEl('rep_1'), 50, 300, 200, 300)
  const strip = page.text().slice(page.text().indexOf('data-repopen="rep_1"'))
  assert.match(strip, /<div class="repsnz" role="group" aria-label="Snooze">/)
  assert.match(strip, /data-repsnz="rep_1\|1h"[^>]*>In 1 hour</)
  assert.match(strip, /data-repsnz="rep_1\|tonight"[^>]*>Tonight 20:00</)
  assert.match(strip, /data-repsnz="rep_1\|tomorrow"[^>]*>Tomorrow 08:00</)
  assert.match(strip, /data-repsnzx="1"[^>]*>Cancel</)
  // Cancel closes it
  page.els.view.fire('click', tap('data-repsnzx'))
  assert.doesNotMatch(page.text(), /data-repsnz="rep_1\|/)
  // again, then pick In 1 hour
  swipe(page, rowEl('rep_1'), 50, 300, 200, 300)
  page.els.view.fire('click', { target: { closest: sel => (sel === '[data-repsnz]' ? { getAttribute: () => 'rep_1|1h' } : null) } })
  await until(() => posts(page, '/v1/chat/reports/snooze').length === 1, 'snooze POST')
  const body = posts(page, '/v1/chat/reports/snooze')[0].body
  assert.equal(body.session, 'mobile')
  assert.equal(body.report_id, 'rep_1')
  assert.equal(body.until, t + 3600000, 'until is an hour from now')
  assert.ok(s.reports[0].snoozed_until > Date.now())
  await until(() => page.text().includes('Snoozed (1)'), 'fold')
  assert.doesNotMatch(page.text().slice(0, page.text().indexOf('data-repsnzfold')), /data-repopen="rep_1"/, 'out of the live list')
  assert.match(page.toast(), /Snoozed until .* · Undo/)
  // the fold opens and shows the card with its snoozed line
  page.els.view.fire('click', tap('data-repsnzfold'))
  assert.match(page.text(), /<div class="sub">snoozed until [^<]+<\/div>/)
  assert.match(page.text(), /data-repopen="rep_1"/)
  // Undo from the toast: until null, the card is live again
  page.els.toast.click()
  await until(() => posts(page, '/v1/chat/reports/snooze').length === 2, 'undo POST')
  assert.equal(posts(page, '/v1/chat/reports/snooze')[1].body.until, null)
  assert.equal(s.reports[0].snoozed_until, null)
  await until(() => page.text().slice(0, page.text().indexOf('data-repsnzfold')).includes('data-repopen="rep_1"') && page.text().includes('Snoozed (0)'), 'back in the live list')
})

test('swipe right after 20:00: no "Tonight", "Tomorrow 08:00" snoozes to the next morning', async () => {
  const { s, routes } = hubOf({ reports: [rep(1)] })
  const t = tomorrowAt(21)
  const page = openPage({ routes, hash: '#/reports', now: t })
  await until(() => page.text().includes('data-repopen="rep_1"'), 'list')
  swipe(page, rowEl('rep_1'), 50, 300, 200, 300)
  assert.match(page.text(), /data-repsnz="rep_1\|1h"[^>]*>In 1 hour</)
  assert.match(page.text(), /data-repsnz="rep_1\|tomorrow"[^>]*>Tomorrow 08:00</)
  assert.doesNotMatch(page.text(), /Tonight|rep_1\|tonight/)
  page.els.view.fire('click', { target: { closest: sel => (sel === '[data-repsnz]' ? { getAttribute: () => 'rep_1|tomorrow' } : null) } })
  await until(() => posts(page, '/v1/chat/reports/snooze').length === 1, 'snooze POST')
  const morning = new Date(t)
  morning.setDate(morning.getDate() + 1)
  morning.setHours(8, 0, 0, 0)
  assert.equal(posts(page, '/v1/chat/reports/snooze')[0].body.until, morning.getTime())
  assert.equal(s.reports[0].snoozed_until, morning.getTime())
})

test('snooze: a report snoozed until a past time is shown in the live list, not the fold', async () => {
  const { routes } = hubOf({ reports: [rep(1, { snoozed_until: Date.now() - 60000 })] })
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('data-repopen="rep_1"'), 'live')
  assert.doesNotMatch(page.text(), /data-repsnzfold/)
  assert.doesNotMatch(page.text(), /snoozed until/)
})

test('reader: Snooze opens the strip in the foot (Cancel returns); a snoozed report shows the chip and Unsnooze posts until null', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => page.text().includes('data-repsnzopen="1"'), 'reader')
  assert.match(page.text(), /data-repsnzopen="1"[^>]*>Snooze</)
  page.els.view.fire('click', tap('data-repsnzopen'))
  assert.match(page.text(), /role="group" aria-label="Snooze"/)
  assert.doesNotMatch(page.text(), /data-repdel="1"/, 'the buttons give way to the strip')
  page.els.view.fire('click', tap('data-repsnzx'))
  assert.match(page.text(), /data-repdel="1"/)
  // a snoozed report in the reader
  s.reports[0].snoozed_until = Date.now() + 7200000
  await page.run('loadReportDetail("rep_1")')
  await until(() => page.text().includes('data-repsnzoff="1"'), 'Unsnooze')
  assert.match(page.text(), /<span class="dgb">snoozed until [^<]+<\/span>/)
  assert.match(page.text(), /data-repsnzoff="1"[^>]*>Unsnooze</)
  page.els.view.fire('click', tap('data-repsnzoff'))
  await until(() => posts(page, '/v1/chat/reports/snooze').length === 1, 'snooze POST')
  assert.deepEqual(posts(page, '/v1/chat/reports/snooze')[0].body, { session: 'mobile', report_id: 'rep_1', until: null })
  assert.equal(s.reports[0].snoozed_until, null)
})

test('touchcancel in the middle of a swipe resets the row and archives nothing (an iOS edge swipe, a call)', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('data-repopen="rep_1"'), 'list')
  const row = rowEl('rep_1')
  page.els.view.fire('touchstart', { touches: [{ clientX: 200, clientY: 300 }], target: touchTarget(row) })
  page.els.view.fire('touchmove', { touches: [{ clientX: 60, clientY: 303 }] })
  assert.match(row.style.transform, /translateX\(-/)
  page.els.view.fire('touchcancel', { touches: [] })
  assert.equal(row.style.transform, '')
  await sleep(50)
  assert.equal(posts(page, '/v1/chat/reports/archive').length, 0)
  assert.match(page.text(), /data-repopen="rep_1"/)
  assert.equal(s.reports[0].archived_at, null)
})

test('two quick archive swipes: one Undo brings both cards back; a swipe that starts at the left edge is ignored', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes, hash: '#/reports' })
  await until(() => page.text().includes('data-repopen="rep_1"') && page.text().includes('data-repopen="rep_2"'), 'list')
  swipe(page, rowEl('rep_1'), 5, 300, 5, 300)
  swipe(page, rowEl('rep_1'), 10, 300, -120, 305)
  await sleep(50)
  assert.equal(posts(page, '/v1/chat/reports/archive').length, 0, 'edge start ignored')
  swipe(page, rowEl('rep_1'), 200, 300, 80, 305)
  await until(() => posts(page, '/v1/chat/reports/archive').length === 1, 'first archive')
  await until(() => page.els.toast.textContent === 'Archived · Undo', 'toast 1')
  swipe(page, rowEl('rep_2'), 200, 300, 80, 305)
  await until(() => posts(page, '/v1/chat/reports/archive').length === 2, 'second archive')
  await sleep(100)      // the answer of the second archive re-arms the Undo
  page.els.toast.click()
  await until(() => posts(page, '/v1/chat/reports/archive').length === 4, 'both undone')
  assert.deepEqual(posts(page, '/v1/chat/reports/archive').slice(2).map(p => [p.body.report_id, p.body.archived]).sort(), [['rep_1', false], ['rep_2', false]])
  assert.equal(s.reports[0].archived_at, null)
})
