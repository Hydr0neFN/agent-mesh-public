// E2E-5: reports. A Claude Code session (real MCP server over stdio) posts and edits reports; the phone lists, opens, reads, archives
// and snoozes them over the real HTTP API and in the real /chat page (headless browser); the report push carries the Inbox badge.
// docs/MOBILE.md "Reports".
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { startE2E, until, closeBrowser } from './harness.js'

after(closeBrowser)

const REP_ID = /^rep_[A-Za-z0-9_-]{8,}$/
const H = 3600_000
const reports = async (x, q = '') => (await x.phone.get('/v1/chat/reports' + q)).body
const counts = async x => (await reports(x)).counts
const act = (x, name, body) => x.phone.post(`/v1/chat/reports/${name}`, body)
const askCounts = async x => (await x.phone.get('/v1/chat/asks/count')).body

test('E2E-5 report lifecycle: report_post, the phone lists it, opens it, marks it read and unread, counts follow', async () => {
  const x = await startE2E()
  try {
    const dev = await x.session('dev')
    assert.deepEqual(await reports(x), { reports: [], counts: { unread: 0, total: 0, archived: 0 } })

    const post = { title: 'Morning summary', body: '# Done\n\nAll green, 3 tests added.', kind: 'morning' }
    const a = await dev.ok('report_post', post)
    assert.match(a.report_id, REP_ID)
    assert.equal(a.existing, false)
    // the same title the same day is the first report (docs: derived dedupe key)
    const again = await dev.ok('report_post', post)
    assert.deepEqual([again.report_id, again.existing], [a.report_id, true])

    // listed without body, unread; the Inbox badge counts it (the key `reports` is only there while there are unread ones)
    const list = await reports(x)
    assert.deepEqual(list.counts, { unread: 1, total: 1, archived: 0 })
    assert.equal(list.reports.length, 1)
    const m = list.reports[0]
    assert.deepEqual(
      [m.report_id, m.title, m.from_name, m.from_session, m.from_node, m.source, m.via, m.kind, m.format, m.read_at, m.archived_at, m.updated_at ?? null],
      [a.report_id, 'Morning summary', 'dev', 'dev', 'pc', 'session', 'mcp', 'morning', 'markdown', null, null, null])
    assert.equal(m.body, undefined, 'the list has no body')
    assert.ok(m.preview.includes('All green'), m.preview)
    assert.deepEqual(await askCounts(x), { blocking: 0, open: 0, info: 0, answered: 0, reports: 1, badge: 1 })

    // opening does not mark it read; the full record has the body
    const got = await x.phone.get(`/v1/chat/reports/get?report_id=${a.report_id}`)
    assert.equal(got.status, 200, JSON.stringify(got.body))
    assert.equal(got.body.report.body, post.body)
    assert.equal(got.body.report.read_at, null)
    assert.equal((await counts(x)).unread, 1)

    // mark read: counts and badge follow; then mark unread again
    const read = await act(x, 'read', { report_id: a.report_id, read: true })
    assert.equal(read.status, 200, JSON.stringify(read.body))
    assert.deepEqual(await counts(x), { unread: 0, total: 1, archived: 0 })
    assert.ok((await reports(x)).reports[0].read_at > 0)
    assert.deepEqual(await askCounts(x), { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
    assert.equal((await act(x, 'read', { report_id: a.report_id, read: false })).status, 200)
    assert.deepEqual(await counts(x), { unread: 1, total: 1, archived: 0 })
    assert.equal((await askCounts(x)).badge, 1)

    // an unknown report is a 404, not a crash
    assert.equal((await x.phone.get('/v1/chat/reports/get?report_id=rep_doesnotexist1')).status, 404)
  } finally { await x.stop() }
})

test('E2E-5 report_update: the owning session edits (updated flag, unread again, no push); a session of another project gets 404', async () => {
  const x = await startE2E()
  try {
    const dev = await x.session('dev')
    // another conversation in another working directory, hence another project: it must not be able to edit dev's report
    const other = await x.session('other', { cwd: x.dir('other-project') })
    await x.phone.subscribe()

    const a = await dev.ok('report_post', { title: 'Status', body: 'draft one' })
    await x.push.waitFor(1)
    assert.equal((await act(x, 'read', { report_id: a.report_id, read: true })).status, 200)
    assert.equal((await counts(x)).unread, 0)

    const u = await dev.ok('report_update', { report_id: a.report_id, title: 'Status (final)', body: '# Final\n\nship it' })
    assert.deepEqual([u.report_id, u.changed], [a.report_id, true])
    assert.ok(u.updated_at > 0)
    const m = (await reports(x)).reports[0]
    assert.deepEqual([m.report_id, m.title, m.updated_at, m.read_at], [a.report_id, 'Status (final)', u.updated_at, null])
    assert.deepEqual(await counts(x), { unread: 1, total: 1, archived: 0 }, 'an edit makes it unread again')
    assert.equal((await x.phone.get(`/v1/chat/reports/get?report_id=${a.report_id}`)).body.report.body, '# Final\n\nship it')
    // the same edit again changes nothing
    assert.equal((await dev.ok('report_update', { report_id: a.report_id, title: 'Status (final)', body: '# Final\n\nship it' })).changed, false)

    // not the owner: 404, same as an unknown id; the report is as the owner left it
    const bad = await other.call('report_update', { report_id: a.report_id, title: 'hijacked' })
    assert.equal(bad.isError, true)
    assert.match(bad.text, /404/)
    const gone = await other.call('report_update', { report_id: 'rep_doesnotexist1', title: 'x' })
    assert.equal(gone.isError, true)
    assert.equal(gone.text.replace(/rep_\w+/, ''), bad.text.replace(/rep_\w+/, ''), 'no way to tell a foreign id from an unknown one')
    assert.equal((await reports(x)).reports[0].title, 'Status (final)')
    assert.equal((await x.phone.get(`/v1/chat/reports/get?report_id=${a.report_id}`)).body.report.body, '# Final\n\nship it')

    // an edit is not a new report: no push
    await x.push.quiet(1)
  } finally { await x.stop() }
})

test('E2E-5 triage: mark all read, archive and unarchive, snooze until the clock passes', async () => {
  const x = await startE2E({ clock: true })
  try {
    const dev = await x.session('dev')
    const ids = []
    for (const t of ['Report one', 'Report two', 'Report three']) ids.push((await dev.ok('report_post', { title: t, body: `body of ${t}` })).report_id)
    const [r1, r2, r3] = ids
    assert.deepEqual(await counts(x), { unread: 3, total: 3, archived: 0 })
    assert.equal((await askCounts(x)).badge, 3)

    // mark all read
    const all = await act(x, 'readall', {})
    assert.equal(all.status, 200, JSON.stringify(all.body))
    assert.equal(all.body.changed, 3)
    assert.deepEqual(all.body.counts, { unread: 0, total: 3, archived: 0 })
    assert.deepEqual(await askCounts(x), { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
    assert.equal((await act(x, 'readall', {})).body.changed, 0, 'nothing left to mark')

    // archive: out of the list and of unread/total, in the archived fold; unarchive brings it back
    assert.equal((await act(x, 'read', { report_id: r1, read: false })).status, 200)
    assert.deepEqual(await counts(x), { unread: 1, total: 3, archived: 0 })
    const arch = await act(x, 'archive', { report_id: r1, archived: true })
    assert.equal(arch.status, 200, JSON.stringify(arch.body))
    assert.deepEqual(await counts(x), { unread: 0, total: 2, archived: 1 })
    assert.deepEqual((await reports(x)).reports.map(r => r.report_id).sort(), [r2, r3].sort())
    assert.deepEqual((await reports(x, '?archived=1')).reports.map(r => r.report_id), [r1])
    assert.equal((await askCounts(x)).badge, 0)
    assert.equal((await act(x, 'archive', { report_id: r1, archived: false })).status, 200)
    assert.deepEqual(await counts(x), { unread: 1, total: 3, archived: 0 })
    assert.deepEqual((await reports(x, '?archived=1')).reports, [])

    // snooze r2 for an hour: gone from unread/total (the `snoozed` key shows up), still listed; back when the clock passes `until`
    assert.equal((await act(x, 'read', { report_id: r2, read: false })).status, 200)
    assert.deepEqual(await counts(x), { unread: 2, total: 3, archived: 0 })
    const until1 = x.clock.t + H
    const sn = await act(x, 'snooze', { report_id: r2, until: until1 })
    assert.equal(sn.status, 200, JSON.stringify(sn.body))
    assert.deepEqual(sn.body.counts, { unread: 1, total: 2, archived: 0, snoozed: 1 })
    assert.equal((await reports(x)).reports.find(r => r.report_id === r2).snoozed_until, until1)
    assert.equal((await askCounts(x)).reports, 1)
    x.advance(H - 1)
    assert.equal((await counts(x)).snoozed, 1, 'one ms before')
    x.advance(1)
    assert.deepEqual(await counts(x), { unread: 2, total: 3, archived: 0 }, 'at until it is back and the key is gone')
    assert.equal((await askCounts(x)).badge, 2)

    // a snooze into the past is refused; null un-snoozes
    const past = await act(x, 'snooze', { report_id: r3, until: x.clock.t - 1000 })
    assert.equal(past.status, 400)
    assert.equal(past.body.error, 'bad_until')
    await act(x, 'snooze', { report_id: r3, until: x.clock.t + 2 * H })
    assert.equal((await counts(x)).snoozed, 1)
    assert.equal((await act(x, 'snooze', { report_id: r3, until: null })).status, 200)
    assert.deepEqual(await counts(x), { unread: 2, total: 3, archived: 0 })
  } finally { await x.stop() }
})

test('E2E-5 push badge: the report push carries open asks + unread reports', async () => {
  const x = await startE2E()
  try {
    const dev = await x.session('dev')
    await x.phone.subscribe()

    // one open blocking ask: badge 1
    const ask = await dev.ok('ask_post', { question: 'Which branch?', options: ['main', 'next'], dedupe_key: 'branch', blocking: true })
    const [p0] = await x.push.waitFor(1)
    assert.equal(p0.badge, 1)

    // + one unread report: badge 2; the push itself is addressed as documented
    const r1 = await dev.ok('report_post', { title: 'Nightly result', body: 'All checks passed on 12 files.' })
    const [, p1] = await x.push.waitFor(2)
    assert.equal(p1.title, 'New report')
    assert.equal(p1.body, 'dev - Nightly result')
    assert.equal(p1.tag, `report:${r1.report_id}`)
    assert.equal(p1.url, `/chat#/reports/${r1.report_id}`)
    assert.equal(p1.badge, 2)
    assert.equal(p1.badge, (await askCounts(x)).badge)

    // read the report and answer the ask: the next report is the only unread thing, badge 1
    assert.equal((await act(x, 'read', { report_id: r1.report_id, read: true })).status, 200)
    assert.equal((await x.phone.post('/v1/chat/asks/answer', { ask_id: ask.ask_id, option: 0 })).status, 200)
    assert.equal((await askCounts(x)).badge, 0)
    const r2 = await dev.ok('report_post', { title: 'Second result', body: 'More text.' })
    const [, , p2] = await x.push.waitFor(3)
    assert.equal(p2.tag, `report:${r2.report_id}`)
    assert.equal(p2.badge, 1)

    // a dedupe hit pushes nothing
    assert.equal((await dev.ok('report_post', { title: 'Second result', body: 'More text.' })).existing, true)
    await x.push.quiet(3)
  } finally { await x.stop() }
})

test('E2E-5 reports in the browser: #/reports lists the titles, a card opens the reader with the body, Mark all read zeroes the unread count, no page errors', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const dev = await x.session('dev')
    const a = await dev.ok('report_post', { title: 'Alpha report', body: '# Alpha heading\n\nalpha paragraph text' })
    const b = await dev.ok('report_post', { title: 'Beta report', body: 'beta paragraph text' })
    const page = await x.openPage({ hash: '#/reports' })
    await page.waitForSelector('.repc')
    const titles = () => page.$$eval('.repc .rtitle', els => els.map(e => e.textContent.trim()))
    assert.deepEqual((await titles()).sort(), ['Alpha report', 'Beta report'])
    assert.equal(await page.$$eval('.repc.unread', els => els.length), 2)
    assert.match(await page.textContent('.intab[data-inbtab="reports"]'), /2/, 'the tab shows the unread count')

    // open the first one: the reader shows the rendered body and marks it read
    await page.click(`[data-repopen="${a.report_id}"]`)
    await page.waitForSelector('.repbody')
    assert.ok((await page.textContent('.repbody')).includes('alpha paragraph text'))
    assert.equal((await page.textContent('.reptitle')).trim(), 'Alpha report')
    assert.equal(decodeURIComponent(new URL(page.url()).hash), `#/reports/${a.report_id}`)
    await until(async () => (await counts(x)).unread === 1, 'the reader to mark the report read', 8000, 100)

    // back to the list: one unread left, Mark all read clears it
    await page.click('#back')
    await page.waitForSelector('[data-repreadall]')
    assert.equal(await page.$$eval('.repc.unread', els => els.length), 1)
    await page.click('[data-repreadall]')
    await until(async () => (await counts(x)).unread === 0, 'Mark all read to reach the hub', 8000, 100)
    await until(async () => (await page.$$eval('.repc.unread', els => els.length)) === 0, 'no unread card left on the page', 8000, 100)
    assert.equal(await page.$('[data-repreadall]'), null, 'the button goes when nothing is unread')
    assert.deepEqual((await titles()).sort(), ['Alpha report', 'Beta report'])
    assert.equal((await reports(x)).reports.find(r => r.report_id === b.report_id).read_at > 0, true)
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})
