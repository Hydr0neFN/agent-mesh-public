// Inbox triage on reports (docs/MOBILE.md "Reports"): snooze (a report hidden from the unread/total counts until a
// time) and read-all, in the store (hub/reports.js), over the phone routes and across a reload of reports.jsonl.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { createReportStore, parseReport, parseReportUpdate, ReportError } from '../hub/reports.js'

const H = 3600_000
const D = 24 * H
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const code = fn => { try { fn() } catch (e) { return e instanceof ReportError ? `${e.status} ${e.code}` : `other ${e.message}` } return 'no error' }

// ---- store ----

const fields = (o = {}) => parseReport({ title: 'Morning report', body: 'All green.', ...o })
const who = (session = 'dev', node = 'pc') => ({ node, session, label: session })
const mac = { node: 'mac', session: null, label: 'mac' }
function mkStore(o = {}) {
  const clock = { t: Date.UTC(2026, 9, 24, 8, 0, 0) }
  return { clock, store: createReportStore({ now: () => clock.t, ...o }) }
}

test('store.snooze: sets and clears snoozed_until, meta carries it, and it survives a reload of the jsonl', () => {
  const file = path.join(tmpDir(), 'reports.jsonl')
  const { clock, store } = mkStore({ file })
  const a = store.post(who('dev'), fields({ title: 'A', dedupe_key: 'a' })).report
  assert.equal(a.snoozed_until, null, 'a new report is not snoozed')
  const until = clock.t + 2 * H
  const changed = store.snooze([a.report_id], until)
  assert.deepEqual(changed.map(r => r.report_id), [a.report_id])
  assert.equal(store.get(a.report_id).snoozed_until, until)
  assert.equal(store.meta(store.get(a.report_id)).snoozed_until, until)
  assert.deepEqual(store.snooze([a.report_id], until), [], 'the same until is not a change')
  assert.deepEqual(store.snooze(['rep_doesnotexist1'], until), [], 'an unknown id is skipped')
  // the set line replays on the next start
  const again = createReportStore({ file, now: () => clock.t })
  assert.equal(again.get(a.report_id).snoozed_until, until)
  assert.equal(again.meta(again.get(a.report_id)).snoozed_until, until)
  // and so does the un-snooze
  store.snooze([a.report_id], null)
  const third = createReportStore({ file, now: () => clock.t })
  assert.equal(third.get(a.report_id).snoozed_until, null)
})

test('store.counts: a snoozed report leaves unread/total until the clock passes until; archived stays archived', () => {
  const { clock, store } = mkStore()
  const a = store.post(who('dev'), fields({ title: 'A', dedupe_key: 'a' })).report
  const b = store.post(mac, fields({ title: 'B', dedupe_key: 'b' })).report
  assert.deepEqual(store.counts(), { unread: 2, total: 2, archived: 0 })
  const until = clock.t + H
  store.snooze([a.report_id], until)
  assert.deepEqual(store.counts(), { unread: 1, total: 1, archived: 0, snoozed: 1 })
  clock.t = until
  assert.deepEqual(store.counts(), { unread: 2, total: 2, archived: 0 }, 'at until it is back and the key is gone')
  // snoozing keeps read_at and archived_at exactly as they were
  store.markRead([a.report_id], true)
  const readAt = store.get(a.report_id).read_at
  store.snooze([a.report_id], clock.t + H)
  assert.deepEqual([store.get(a.report_id).read_at, store.get(a.report_id).archived_at], [readAt, null])
  store.snooze([a.report_id], null)
  store.archive(b.report_id, true)
  store.snooze([b.report_id], clock.t + H)
  assert.deepEqual(store.counts(), { unread: 0, total: 1, archived: 1 }, 'an archived snoozed report is archived only')
  assert.ok(store.get(b.report_id).archived_at > 0)
})

test('store.readAll: every unread not archived report, the source filter, idempotent, archived untouched, snoozed read too', () => {
  const { clock, store } = mkStore()
  const a = store.post(who('dev'), fields({ title: 'A', dedupe_key: 'a' })).report
  const b = store.post(who('dev'), fields({ title: 'B', dedupe_key: 'b' })).report
  const c = store.post(mac, fields({ title: 'C', dedupe_key: 'c' })).report
  const d = store.post(mac, fields({ title: 'D', dedupe_key: 'd' })).report
  store.markRead([a.report_id], true)
  assert.deepEqual(store.readAll('session').map(r => r.report_id), [b.report_id])
  assert.deepEqual(store.readAll('session'), [], 'idempotent')
  assert.equal(store.get(c.report_id).read_at, null, 'the node reports were not touched')
  assert.deepEqual(store.readAll('').map(r => r.report_id).sort(), [c.report_id, d.report_id].sort())
  assert.deepEqual(store.counts(), { unread: 0, total: 4, archived: 0 })
  assert.deepEqual(store.readAll(''), [])
  // archived: never
  const e = store.post(who('dev'), fields({ title: 'E', dedupe_key: 'e' })).report
  store.archive(e.report_id, true)
  assert.deepEqual(store.readAll(''), [])
  assert.equal(store.get(e.report_id).read_at, null)
  // a snoozed report is marked read too
  const f = store.post(who('dev'), fields({ title: 'F', dedupe_key: 'f' })).report
  store.snooze([f.report_id], clock.t + H)
  assert.deepEqual(store.readAll('').map(r => r.report_id), [f.report_id])
  assert.ok(store.get(f.report_id).read_at > 0)
})

test('store.update: an edit clears the snooze (the report comes back and is unread)', () => {
  const { clock, store } = mkStore()
  const id = store.post(who('dev'), fields({ title: 'A', dedupe_key: 'a', project: '/work/a' })).report.report_id
  store.markRead([id], true)
  store.snooze([id], clock.t + H)
  assert.equal(store.get(id).snoozed_until, clock.t + H)
  clock.t += 1000
  const { changed } = store.update({ node: 'pc', session: 'dev', project: '/work/a' }, id, parseReportUpdate({ title: 'Edited' }))
  assert.equal(changed, true)
  assert.deepEqual([store.get(id).snoozed_until, store.get(id).read_at], [null, null])
  assert.equal(code(() => store.update({ node: 'pc', session: 'dev', project: '/work/a' }, id, parseReportUpdate({ title: 'Edited' }))), 'no error')
  assert.equal(store.get(id).snoozed_until, null, 'a no-op edit leaves the cleared snooze alone')
})

// ---- phone routes ----

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}
async function withHub(fn, opts = {}) {
  const h = await startHub({ nodes: NODES, ...opts })
  try {
    const dev = await reg(h, 'pc', 'dev', { project: '/work/a' })
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const job = (body = {}) => h.call('mac', 'POST', '/v1/reports', { title: 'Nightly backup', body: 'Backup ok.', ...body })
    const post = (body = {}) => h.call('pc', 'POST', '/v1/reports', { session: 'dev', title: 'Morning report', body: 'All green.', project: '/work/a', ...body }, dev.headers)
    const act = (name, body = {}) => h.call('phone', 'POST', `/v1/chat/reports/${name}`, { session: 'mobile', ...body }, p.headers)
    const list = () => h.call('phone', 'GET', '/v1/chat/reports?session=mobile', undefined, p.headers)
    const get = id => h.call('phone', 'GET', `/v1/chat/reports/get?session=mobile&report_id=${id}`, undefined, p.headers)
    await fn({ h, dev, p, job, post, act, list, get })
  } finally { await h.stop() }
}

test('phone route snooze: one, many, un-snooze with null; counts; the list still returns a snoozed report', async () => {
  await withHub(async x => {
    const ids = []
    for (const [title, body, dedupe_key] of [['N0', {}, 'n0'], ['N1', {}, 'n1'], ['S0', { session: 'dev', project: '/work/a' }, 's0']]) {
      ids.push((await (body.session ? x.post({ title, dedupe_key }) : x.job({ title, dedupe_key }))).body.report_id)
    }
    const until = Date.now() + H
    let r = await x.act('snooze', { report_id: ids[0], until })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual([r.body.ok, r.body.reports.length, r.body.reports[0].snoozed_until], [true, 1, until])
    assert.deepEqual(r.body.counts, { unread: 2, total: 2, archived: 0, snoozed: 1 })
    r = await x.act('snooze', { report_ids: [ids[1], ids[2]], until })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.reports.map(z => z.report_id), [ids[1], ids[2]])
    assert.deepEqual(r.body.counts, { unread: 0, total: 0, archived: 0, snoozed: 3 })
    assert.equal((await x.list()).body.reports.length, 3, 'a snoozed report is still listed')
    r = await x.act('snooze', { report_id: ids[0], until: null })
    assert.deepEqual([r.body.reports[0].snoozed_until, r.body.counts], [null, { unread: 1, total: 1, archived: 0, snoozed: 2 }])
  })
})

test('phone route snooze: bad until (past, over 31 days, string, missing) 400 bad_until; unknown id 404; id bounds', async () => {
  await withHub(async x => {
    const id = (await x.job()).body.report_id
    const now = Date.now()
    for (const until of [now - 1000, now + 32 * D, String(now + H), undefined, 0]) {
      const r = await x.act('snooze', until === undefined ? { report_id: id } : { report_id: id, until })
      assert.deepEqual([r.status, r.body.error], [400, 'bad_until'], String(until))
    }
    assert.equal((await x.act('snooze', { report_id: id, until: now + H })).status, 200)
    assert.equal((await x.act('snooze', { report_id: id, until: now + 31 * D - 60_000 })).status, 200, 'just inside 31 days is allowed')
    assert.equal((await x.act('snooze', { report_id: 'rep_nope00000000', until: now + H })).status, 404)
    assert.equal((await x.act('snooze', { report_id: 'nope', until: now + H })).status, 400)
    assert.equal((await x.act('snooze', { report_ids: [], until: now + H })).status, 400)
    assert.equal((await x.act('snooze', { report_ids: Array.from({ length: 51 }, () => id), until: now + H })).status, 400)
    const r = await x.act('snooze', { report_ids: [id, 'rep_nope00000000'], until: null })
    assert.equal(r.status, 200, 'an unknown id in a list is skipped')
    assert.deepEqual(r.body.reports.map(z => z.report_id), [id])
  })
})

test('phone route readall: all, source session / node, bad source 400, archived untouched, snoozed included', async () => {
  await withHub(async x => {
    const node1 = (await x.job({ title: 'N1', dedupe_key: 'n1' })).body.report_id
    const node2 = (await x.job({ title: 'N2', dedupe_key: 'n2' })).body.report_id
    const sess = (await x.post({ title: 'S1', dedupe_key: 's1' })).body.report_id
    const arch = (await x.job({ title: 'N3', dedupe_key: 'n3' })).body.report_id
    assert.equal((await x.act('archive', { report_id: arch, archived: true })).status, 200)
    assert.equal((await x.act('snooze', { report_id: node2, until: Date.now() + H })).status, 200)
    let r = await x.act('readall', { source: 'session' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual([r.body.changed, r.body.counts], [1, { unread: 1, total: 2, archived: 1, snoozed: 1 }])
    assert.deepEqual(r.body.reports.map(z => z.report_id), [sess])
    assert.ok(r.body.reports[0].read_at > 0)
    r = await x.act('readall', { source: 'node' })
    assert.deepEqual([r.body.changed, r.body.counts], [2, { unread: 0, total: 2, archived: 1, snoozed: 1 }], 'the snoozed node report is read too')
    assert.deepEqual(r.body.reports.map(z => z.report_id).sort(), [node1, node2].sort())
    for (const source of ['robot', 5, true]) {
      const b = await x.act('readall', { source })
      assert.deepEqual([b.status, b.body.error], [400, 'bad_source'], String(source))
    }
    r = await x.act('readall', {})
    assert.deepEqual([r.status, r.body.changed], [200, 0], 'nothing left; the archived one was not read')
    assert.equal((await x.get(arch)).body.report.read_at, null)
    // un-snoozed: it comes back read, and the snoozed key is gone
    r = await x.act('snooze', { report_id: node2, until: null })
    assert.deepEqual([r.body.reports[0].read_at > 0, 'snoozed' in r.body.counts], [true, false])
  })
})

test('phone route snooze / readall: need the phone token, like the read route; nothing changes when refused', async () => {
  await withHub(async x => {
    const { h, p } = x
    const id = (await x.job()).body.report_id
    const until = Date.now() + H
    for (const [route, body] of [['snooze', { report_id: id, until }], ['readall', {}]]) {
      assert.equal((await h.call('phone', 'POST', `/v1/chat/reports/${route}`, { session: 'mobile', ...body })).status, 401, `${route} without token`)
      assert.equal((await h.call('phone', 'POST', `/v1/chat/reports/${route}`, { session: 'mobile', ...body }, { 'x-mesh-token': 'nope', 'x-mesh-session-id': p.session_id })).status, 401, `${route} wrong token`)
      assert.equal((await h.call('mac', 'POST', `/v1/chat/reports/${route}`, { session: 'mobile', ...body }, p.headers)).status, 404, `${route} on the tailnet listener`)
      assert.equal((await h.call('phone', 'POST', `/v1/chat/reports/${route}`, { session: 'mobile', ...body }, { ...p.headers, origin: 'https://evil.example' })).status, 403, `${route} foreign origin`)
    }
    const { counts, reports } = (await x.list()).body
    assert.deepEqual([counts, reports[0].snoozed_until, reports[0].read_at], [{ unread: 1, total: 1, archived: 0 }, null, null])
  })
})
