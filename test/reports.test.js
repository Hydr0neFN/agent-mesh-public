// Reports (docs/MOBILE.md "Reports"): the store (hub/reports.js), POST /v1/reports from sessions and from jobs on an
// allowlisted node, the phone's routes, the SSE `report` event, the Inbox badge and the push (hub/notify.js).
// The MCP tool and the `mesh report` CLI are test/reports-cli.test.js; the phone page is test/mobile-reports-ui.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { decryptPayload } from '../hub/push.js'
import { plainText } from '../hub/notify.js'
import { mdHtml } from '../hub/chat.js'
import {
  createReportStore, parseReport, ReportError, MAX_BODY_BYTES, MAX_PER_SENDER, MAX_GLOBAL, DEDUPE_WINDOW_MS, RATE_WINDOW_MS, LIMITS,
} from '../hub/reports.js'
import { redact } from '../lib/transcript.js'

const H = 3600_000
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const code = fn => { try { fn() } catch (e) { return e instanceof ReportError ? `${e.status} ${e.code}` : `other ${e.message}` } return 'no error' }

// ---- store ----

const fields = (o = {}) => parseReport({ title: 'Morning report', body: 'All green.', ...o })
const who = (session = 'dev', node = 'pc') => ({ node, session, label: session })
function mkStore(o = {}) {
  const clock = { t: Date.UTC(2026, 9, 24, 8, 0, 0) }
  return { clock, store: createReportStore({ now: () => clock.t, ...o }) }
}

test('parseReport: defaults, kinds, formats, via, control characters', () => {
  const f = fields()
  assert.deepEqual([f.kind, f.format, f.via, f.dedupe_key, f.project], ['other', 'markdown', null, null, ''])
  assert.equal(fields({ kind: 'morning' }).kind, 'morning')
  assert.equal(code(() => fields({ kind: 'weekly' })), '400 bad_kind')
  assert.equal(fields({ format: 'html' }).format, 'html')
  assert.equal(code(() => fields({ format: 'pdf' })), '400 bad_format')
  assert.equal(code(() => fields({ format: 5 })), '400 bad_format')
  assert.equal(fields({ via: 'cron-job_1' }).via, 'cron-job_1')
  for (const via of ['CLI', 'a b', 'x'.repeat(21), '../x', 7]) assert.equal(code(() => fields({ via })), '400 bad_via', String(via))
  assert.equal(fields({ via: 'x'.repeat(20) }).via.length, 20)
  assert.equal(code(() => fields({ title: '  ' })), '400 bad_title')
  assert.equal(code(() => fields({ title: 7 })), '400 bad_title')
  assert.equal(code(() => fields({ body: '' })), '400 bad_body')
  assert.equal(code(() => fields({ body: {} })), '400 bad_body')
  const c = fields({ title: 'a\nb\u0000c', body: 'x\r\ny\u0007z\tw' })
  assert.equal(c.title, 'a b c')
  assert.equal(c.body, 'x\ny z\tw', 'the body keeps its newlines and tabs, other control characters go')
})

test('parseReport: caps - title 200 characters, body 256 KB of UTF-8 (html too)', () => {
  assert.equal(LIMITS.title, 200)
  assert.equal(MAX_BODY_BYTES, 262144)
  assert.equal(fields({ title: 't'.repeat(200) }).title.length, 200)
  assert.equal(code(() => fields({ title: 't'.repeat(201) })), '400 bad_title')
  for (const format of ['markdown', 'html']) {
    assert.equal(fields({ format, body: 'x'.repeat(262144) }).body.length, 262144, `${format} at the cap`)
    assert.equal(code(() => fields({ format, body: 'x'.repeat(262145) })), '400 bad_body', `${format} over the cap`)
  }
  // bytes, not characters: 3 bytes each
  assert.equal(code(() => fields({ body: '€'.repeat(Math.floor(262144 / 3) + 1) })), '400 bad_body')
  assert.ok(fields({ body: '€'.repeat(Math.floor(262144 / 3)) }).body.length > 0)
  assert.equal(code(() => fields({ dedupe_key: 'k'.repeat(101) })), '400 bad_dedupe_key')
  assert.equal(fields({ dedupe_key: ' day 1 ' }).dedupe_key, 'day 1')
})

test('parseReport: redaction of tokens and of whole BEGIN...END blocks, in title, markdown and html', () => {
  const token = 'sk-' + 'a1B2c3D4'.repeat(4)
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7\nabcdef\n-----END RSA PRIVATE KEY-----'
  const cert = '-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIE\n-----END CERTIFICATE-----'
  const f = fields({ title: `deploy ${token}`, body: `key ${token}\n\n${pem}\n\nafter\n${cert}\nend` })
  assert.ok(!f.title.includes(token) && f.title.includes('[redacted]'))
  assert.ok(!f.body.includes(token))
  assert.ok(!/MIIEow|abcdef|MIIDdz|BEGIN|END RSA/.test(f.body), f.body)
  assert.match(f.body, /after/)
  assert.match(f.body, /end$/)
  const html = fields({ format: 'html', body: `<pre>${pem}</pre>
<p>token=${token}</p>
<p>password: hunter2hunter2</p>` })
  assert.ok(!/MIIEow|sk-a1B2|hunter2/.test(html.body), html.body)
  assert.match(html.body, /^<pre>\[redacted\]<\/pre>/)
  // a private key that is cut off (no END line) loses everything after its header
  const cut = fields({ body: 'before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nmore secret' })
  assert.equal(cut.body, 'before\n[redacted]')
  // ordinary prose that mentions the words is left alone
  assert.equal(fields({ body: 'a BEGIN and an END line' }).body, 'a BEGIN and an END line')
})

test('store: newest 200 and 90 days, pruned on post and by sweep', () => {
  const { store, clock } = mkStore({ maxReports: 3 })
  const ids = []
  for (let i = 0; i < 5; i++) { ids.push(store.post(who('dev'), fields({ title: `r${i}`, dedupe_key: `k${i}` })).report.report_id); clock.t += 1000 }
  assert.equal(store.size(), 3)
  assert.deepEqual(store.list().map(r => r.title), ['r4', 'r3', 'r2'], 'the newest stay')
  assert.equal(store.get(ids[0]), null)
  const a = mkStore()
  a.store.post(who('dev'), fields({ dedupe_key: 'old' }))
  a.clock.t += 89 * 24 * H
  a.store.post(who('dev'), fields({ title: 'newer', dedupe_key: 'new' }))
  assert.equal(a.store.size(), 2, '89 days: still there')
  a.clock.t += 2 * 24 * H
  assert.equal(a.store.sweep(), 1, 'the sweep drops what is older than 90 days')
  assert.deepEqual(a.store.list().map(r => r.title), ['newer'])
  a.clock.t += 90 * 24 * H
  a.store.post(who('dev'), fields({ title: 'third', dedupe_key: 'third' }))
  assert.deepEqual(a.store.list().map(r => r.title), ['third'], 'a post prunes too')
})

test('store: replay of reports.jsonl (set, del, defaults of old records), a torn last line is skipped and repaired', () => {
  const file = path.join(tmpDir(), 'reports.jsonl')
  const { store, clock } = mkStore({ file })
  const a = store.post(who('dev'), fields({ title: 'A', format: 'html', via: 'cron', dedupe_key: 'a' })).report
  clock.t += 1000
  const b = store.post({ node: 'mac', session: null, label: 'nightly' }, fields({ title: 'B', dedupe_key: 'b' })).report
  clock.t += 1000
  const c = store.post(who('dev'), fields({ title: 'C', dedupe_key: 'c' })).report
  store.markRead([a.report_id], true)
  store.archive(b.report_id, true)
  store.delete(c.report_id)
  assert.deepEqual([a.source, b.source], ['session', 'node'])
  fs.appendFileSync(file, '{"op":"report","report":{"report_id":"rep_zzzzzzzzzz00","tit')           // a crash mid-write
  const again = createReportStore({ file, now: () => clock.t })
  assert.deepEqual(again.list().map(r => r.title), ['A'], 'B is archived, C deleted')
  assert.deepEqual(again.list({ archived: true }).map(r => r.title), ['B'])
  assert.equal(again.get(a.report_id).format, 'html')
  assert.equal(again.get(a.report_id).via, 'cron')
  assert.equal(again.get(a.report_id).source, 'session')
  assert.equal(again.get(b.report_id).source, 'node')
  assert.ok(again.get(a.report_id).read_at > 0)
  assert.deepEqual(again.counts(), { unread: 0, total: 1, archived: 1 })
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('\n') && fs.readFileSync(file, 'utf8').split('\n').every(l => !l || JSON.parse(l)), 'compacted: every line parses')
  // a record of an older version (no format / source / via) gets the defaults
  const old = { report_id: 'rep_oldoldold001', from_node: 'pc', from_session: 'dev', from_name: 'dev', from_agent: null, project: '', title: 'Old', body: 'x', kind: 'final', dedupe_key: 'z', created_at: clock.t, read_at: null, archived_at: null }
  fs.appendFileSync(file, JSON.stringify({ op: 'report', report: old }) + '\n')
  const third = createReportStore({ file, now: () => clock.t })
  const o = third.get('rep_oldoldold001')
  assert.deepEqual([o.format, o.source, o.via], ['markdown', 'session', null])
})

test('store: compaction after many ops keeps the live records and the file stays small', () => {
  const file = path.join(tmpDir(), 'reports.jsonl')
  const { store, clock } = mkStore({ file })
  const r = store.post(who('dev'), fields()).report
  for (let i = 0; i < 520; i++) { store.markRead([r.report_id], i % 2 === 0); clock.t += 1 }
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
  assert.ok(lines.length < 100, `${lines.length} lines`)
  assert.equal(createReportStore({ file, now: () => clock.t }).size(), 1)
})

test('store: the same node + project + key within 24 h is the first report; after 24 h it is a new one', () => {
  const { store, clock } = mkStore()
  const first = store.post(who('dev'), fields({ dedupe_key: 'daily' }))
  assert.equal(first.existing, false)
  clock.t += 23 * H + 59 * 60_000
  const again = store.post(who('dev'), fields({ dedupe_key: 'daily', title: 'other title' }))
  assert.deepEqual([again.existing, again.report.report_id], [true, first.report.report_id])
  assert.equal(store.size(), 1)
  clock.t += 2 * 60_000
  const next = store.post(who('dev'), fields({ dedupe_key: 'daily' }))
  assert.equal(next.existing, false, 'older than 24 h: a new record')
  assert.notEqual(next.report.report_id, first.report.report_id)
  // other node / other project do not collide
  assert.equal(store.post(who('dev', 'mac'), fields({ dedupe_key: 'daily' })).existing, false)
  assert.equal(store.post(who('dev'), fields({ dedupe_key: 'daily', project: '/work/b' })).existing, false)
  assert.equal(DEDUPE_WINDOW_MS, 24 * H)
})

test('store: without a key one is derived from sender, format, title and the UTC date', () => {
  const { store, clock } = mkStore()
  const a = store.post(who('dev'), fields())
  assert.match(a.report.dedupe_key, /^[0-9a-f]{24}$/)
  const want = crypto.createHash('sha256').update('pc/dev\nmarkdown\nMorning report\n2026-10-24').digest('hex').slice(0, 24)
  assert.equal(a.report.dedupe_key, want)
  assert.equal(store.post(who('dev'), fields()).existing, true, 'same title again the same day')
  assert.equal(store.post(who('dev'), fields({ body: 'a different body, same title' })).existing, true, 'the body does not matter')
  assert.equal(store.post(who('dev'), fields({ title: 'Another' })).existing, false, 'another title')
  assert.equal(store.post(who('dev'), fields({ format: 'html' })).existing, false, 'another format')
  assert.equal(store.post(who('web'), fields()).existing, false, 'another sender')
  clock.t = Date.UTC(2026, 9, 25, 0, 5, 0)
  const next = store.post(who('dev'), fields())
  assert.equal(next.existing, false, 'the next UTC day')
  assert.notEqual(next.report.dedupe_key, a.report.dedupe_key)
})

test('store: 30 new reports per hour per sender, 120 in all; a dedupe hit costs nothing; the window slides', () => {
  const { store, clock } = mkStore({ maxReports: 1000 })
  for (let i = 0; i < MAX_PER_SENDER; i++) store.post(who('a'), fields({ dedupe_key: `k${i}` }))
  assert.equal(code(() => store.post(who('a'), fields({ dedupe_key: 'over' }))), '429 rate_limited')
  assert.equal(store.post(who('a'), fields({ dedupe_key: 'k3' })).existing, true, 'a repeat is no new report')
  store.post(who('b'), fields({ dedupe_key: 'b0' }))
  clock.t += RATE_WINDOW_MS + 1
  store.post(who('a'), fields({ dedupe_key: 'again' }))
  // global cap
  const g = mkStore({ maxReports: 1000 })
  for (const s of ['s1', 's2', 's3', 's4']) for (let i = 0; i < MAX_PER_SENDER; i++) g.store.post(who(s), fields({ dedupe_key: `${s}-${i}` }))
  assert.equal(g.store.size(), MAX_GLOBAL)
  assert.equal(code(() => g.store.post(who('s5'), fields({ dedupe_key: 'x' }))), '429 rate_limited', 'the 121st new report in an hour')
  assert.equal(g.store.post(who('s1'), fields({ dedupe_key: 's1-0' })).existing, true)
  g.clock.t += RATE_WINDOW_MS + 1
  assert.equal(g.store.post(who('s5'), fields({ dedupe_key: 'x' })).existing, false)
})

// ---- hub ----

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}
function phoneKeys() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
  return { priv: ecdh.getPrivateKey(), p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
}
function pushService() {
  const reqs = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { reqs.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.statusCode = 201; res.end() })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    reqs, url: `http://127.0.0.1:${server.address().port}`,
    async waitFor(n, ms = 3000) { const end = Date.now() + ms; while (reqs.length < n) { if (Date.now() > end) throw new Error(`expected ${n} push request(s), got ${reqs.length}`); await sleep(15) } },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }),
  })))
}

// a hub with a phone (chat session "mobile"), a session pc/dev and a mock push service; windowMs = the coalescing window
async function setup({ windowMs = 20, now, dataDir, config = {} } = {}) {
  const svc = await pushService()
  const h = await startHub({ nodes: NODES, config, ...(now ? { now } : {}), ...(dataDir ? { dataDir } : {}), hubOptions: { pushOptions: { allowInsecure: true }, notifyOptions: { windowMs } } })
  const dev = await reg(h, 'pc', 'dev')
  const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const keys = phoneKeys()
  const subscribe = () => h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: { endpoint: `${svc.url}/push/one`, keys: { p256dh: keys.p256dh, auth: keys.auth } } }, p.headers)
  const decrypt = r => JSON.parse(decryptPayload(r.body, keys.priv, keys.p256dh, keys.auth).toString())
  const post = (body = {}) => h.call('pc', 'POST', '/v1/reports', { session: 'dev', title: 'Morning report', body: 'All green.', ...body }, dev.headers)
  const job = (body = {}, node = 'mac') => h.call(node, 'POST', '/v1/reports', { title: 'Nightly backup', body: 'Backup ok.', ...body })
  const list = (q = '') => h.call('phone', 'GET', `/v1/chat/reports?session=mobile${q}`, undefined, p.headers)
  const get = id => h.call('phone', 'GET', `/v1/chat/reports/get?session=mobile&report_id=${id}`, undefined, p.headers)
  const act = (verb, body) => h.call('phone', 'POST', `/v1/chat/reports/${verb}`, { session: 'mobile', ...body }, p.headers)
  const close = async () => { await h.stop(); await svc.close() }
  return { h, svc, dev, p, keys, subscribe, decrypt, post, job, list, get, act, close }
}
async function withHub(fn, opts) {
  const x = await setup(opts)
  try { await fn(x) } finally { await x.close() }
}

test('POST /v1/reports from a session: source "session", the session is the sender; wrong or missing token is 401', async () => {
  await withHub(async x => {
    const r = await x.post({ kind: 'morning', via: 'mcp', dedupe_key: 'm1', from_agent: 'planner' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.ok, true)
    assert.equal(r.body.existing, false)
    assert.match(r.body.report_id, /^rep_[a-z0-9]+$/)
    const meta = (await x.list()).body.reports[0]
    assert.deepEqual([meta.report_id, meta.source, meta.via, meta.format, meta.kind, meta.from_node, meta.from_session, meta.from_agent, meta.from_name],
      [r.body.report_id, 'session', 'mcp', 'markdown', 'morning', 'pc', 'dev', 'planner', 'planner'])
    assert.equal(meta.preview, 'All green.')
    assert.equal(meta.size, 10)
    assert.ok(!('body' in meta), 'the list has no body')

    assert.equal((await x.h.call('pc', 'POST', '/v1/reports', { session: 'dev', title: 't', body: 'b' }, { 'x-mesh-token': 'nope', 'x-mesh-session-id': x.dev.session_id })).status, 401)
    assert.equal((await x.h.call('pc', 'POST', '/v1/reports', { session: 'dev', title: 't', body: 'b' })).status, 401, 'a session name without its token')
    assert.equal((await x.h.call('pc', 'POST', '/v1/reports', { session: 'ghost', title: 't', body: 'b' }, x.dev.headers)).status >= 400, true)
    assert.equal((await x.list()).body.reports.length, 1, 'nothing stored by the refused ones')
  })
})

test('POST /v1/reports without a session: a job on an allowlisted node, source "node", sender = from_name or the node; a stranger is refused', async () => {
  await withHub(async x => {
    const a = await x.job({ kind: 'final', via: 'cron' })
    assert.equal(a.status, 200, JSON.stringify(a.body))
    const b = await x.job({ title: 'Other', from_name: 'nightly-backup' })
    assert.equal(b.status, 200)
    const metas = (await x.list()).body.reports
    const ma = metas.find(m => m.report_id === a.body.report_id), mb = metas.find(m => m.report_id === b.body.report_id)
    assert.deepEqual([ma.source, ma.via, ma.from_node, ma.from_session, ma.from_name, ma.kind], ['node', 'cron', 'mac', null, 'mac', 'final'])
    assert.deepEqual([mb.source, mb.from_name], ['node', 'nightly-backup'])
    const s = await x.job({}, 'stranger')
    assert.ok(s.status === 401 || s.status === 403, `a stranger gets ${s.status}`)
    assert.equal((await x.list()).body.reports.length, 2)
  })
})

test('POST /v1/reports validation: kind, format, via, title, body, caps (256 KB markdown and html), redaction on ingest', async () => {
  await withHub(async x => {
    const bad = async (body, err) => { const r = await x.job(body); assert.equal(r.status, 400, JSON.stringify(r.body)); assert.equal(r.body.error, err) }
    await bad({ kind: 'weekly' }, 'bad_kind')
    await bad({ format: 'pdf' }, 'bad_format')
    await bad({ via: 'Bad Via' }, 'bad_via')
    await bad({ title: '' }, 'bad_title')
    await bad({ title: 'x'.repeat(201) }, 'bad_title')
    await bad({ body: '' }, 'bad_body')
    await bad({ body: 'x'.repeat(262145) }, 'bad_body')
    await bad({ format: 'html', body: '<p>' + 'x'.repeat(262144) + '</p>' }, 'bad_body')
    assert.equal((await x.job({ title: 'x'.repeat(200), body: 'x'.repeat(262144), dedupe_key: 'big' })).status, 200, 'exactly at the caps')
    assert.equal((await x.job({ title: 'h', format: 'html', body: '<p>' + 'x'.repeat(262000) + '</p>' })).status, 200, 'a big html body')

    const token = 'sk-' + 'Zy9Xw8Vu'.repeat(4)
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n-----END PRIVATE KEY-----'
    const r = await x.job({ title: `t ${token}`, format: 'html', body: `<p>${token}</p><pre>${pem}</pre>`, dedupe_key: 'red' })
    const got = (await x.get(r.body.report_id)).body.report
    assert.ok(!JSON.stringify(got).includes(token) && !/MIIEvQ|BEGIN PRIVATE/.test(got.body), got.body)
    assert.equal(got.format, 'html')
    assert.match(got.body, /\[redacted\]/)
    assert.equal(fs.readFileSync(path.join(x.h.dataDir, 'reports.jsonl'), 'utf8').includes(token), false, 'not on disk either')
  })
})

test('POST /v1/reports: same key within 24 h is existing:true (one record, no event), 24 h later a new record (fake clock)', async () => {
  const clock = { t: Date.now() }
  await withHub(async x => {
    const s = await openStream(x.h, x.p)
    try {
      await s.waitFor(1)
      const a = await x.job({ dedupe_key: 'daily' })
      const b = await x.job({ dedupe_key: 'daily', title: 'changed' })
      assert.deepEqual([a.body.existing, b.body.existing, b.body.report_id], [false, true, a.body.report_id])
      assert.equal((await x.list()).body.reports.length, 1)
      clock.t += 25 * H
      const c = await x.job({ dedupe_key: 'daily' })
      assert.deepEqual([c.body.existing, c.body.report_id === a.body.report_id], [false, false])
      // derived key: the same title twice the same UTC day is one
      const d1 = await x.job({ title: 'Derived' }), d2 = await x.job({ title: 'Derived' })
      assert.deepEqual([d1.body.existing, d2.body.existing, d2.body.report_id], [false, true, d1.body.report_id])
      const events = (await s.waitFor(4)).filter(e => e.event === 'report')
      assert.equal(events.length, 3, 'a, c and d1 are posted events; the repeats are not')
    } finally { s.close() }
  }, { now: () => clock.t })
})

test('POST /v1/reports: 30 per hour per sender and 120 in all answer 429 rate_limited over HTTP', async () => {
  await withHub(async x => {
    for (let i = 0; i < 30; i++) assert.equal((await x.job({ dedupe_key: `k${i}` })).status, 200)
    const r = await x.job({ dedupe_key: 'over' })
    assert.deepEqual([r.status, r.body.error], [429, 'rate_limited'])
    assert.equal((await x.job({ dedupe_key: 'k1' })).body.existing, true, 'a repeat is still answered')
    assert.equal((await x.job({ dedupe_key: 'other-sender', from_name: 'second' })).status, 429, 'a node-level poster has one bucket whatever its from_name')
    assert.equal((await x.list()).body.reports.length, 30)
  })
})

test('store: the whole hub allows 120 new reports an hour', () => {
  const { store } = mkStore()
  for (let i = 0; i < 120; i++) store.post({ node: `n${i}`, session: `s${i}`, label: `s${i}` }, fields({ title: `T${i}` }))
  assert.equal(code(() => store.post({ node: 'n-over', session: 's-over', label: 's-over' }, fields({ title: 'Over' }))), '429 rate_limited')
})

test('POST /v1/reports: a node-level poster has one hourly bucket whatever its from_name', async () => {
  await withHub(async x => {
    for (let i = 0; i < 30; i++) assert.equal((await x.job({ title: `Node report ${i}`, from_name: `sender${i}` })).status, 200, `${i}`)
    const r = await x.job({ title: 'Node report 30', from_name: 'sender30' })
    assert.deepEqual([r.status, r.body.error], [429, 'rate_limited'], 'the 31st')
  })
})

test('phone routes: list (newest first, archived, source filter, report=), get with body + format, never marks read', async () => {
  const clock = { t: Date.now() }
  await withHub(async x => {
    const ids = []
    for (const [i, o] of [{ title: 'R0', kind: 'morning', format: 'html', body: '<h1>Hello</h1><p>world</p>' }, { title: 'R1' }, { title: 'R2', kind: 'final' }].entries()) {
      ids.push((await (i === 1 ? x.post({ ...o, dedupe_key: `k${i}` }) : x.job({ ...o, dedupe_key: `k${i}` }))).body.report_id)
      clock.t += 1000
    }
    const all = (await x.list()).body
    assert.deepEqual(all.reports.map(r => r.title), ['R2', 'R1', 'R0'])
    assert.deepEqual(all.counts, { unread: 3, total: 3, archived: 0 })
    assert.deepEqual((await x.list('&source=session')).body.reports.map(r => r.title), ['R1'])
    assert.deepEqual((await x.list('&source=node')).body.reports.map(r => r.title), ['R2', 'R0'])
    assert.equal((await x.list('&source=robot')).status, 400)
    const g = await x.get(ids[0])
    assert.equal(g.status, 200)
    assert.deepEqual([g.body.report.format, g.body.report.body, g.body.report.read_at, g.body.report.title], ['html', '<h1>Hello</h1><p>world</p>', null, 'R0'])
    assert.equal((await x.list()).body.counts.unread, 3, 'get does not mark it read')
    assert.equal((await x.get('rep_nope00000000')).status, 404)
    assert.equal((await x.get('nope')).status, 400)

    assert.equal((await x.act('archive', { report_id: ids[1], archived: true })).status, 200)
    assert.deepEqual((await x.list()).body.reports.map(r => r.title), ['R2', 'R0'])
    assert.deepEqual((await x.list('&archived=1')).body.reports.map(r => r.title), ['R1'])
    assert.deepEqual((await x.list(`&report=${ids[1]}`)).body.reports.map(r => r.title), ['R2', 'R0', 'R1'], 'report= forces an archived one in')
    assert.deepEqual((await x.list(`&source=node&report=${ids[1]}`)).body.reports.map(r => r.report_id).includes(ids[1]), true)
  }, { now: () => clock.t })
})

test('phone routes: read / unread (one, many, idempotent), archive, delete; counts follow', async () => {
  await withHub(async x => {
    const ids = []
    for (let i = 0; i < 3; i++) ids.push((await x.job({ title: `R${i}`, dedupe_key: `k${i}` })).body.report_id)
    let r = await x.act('read', { report_id: ids[0], read: true })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(r.body.counts, { unread: 2, total: 3, archived: 0 })
    assert.ok(r.body.reports[0].read_at > 0)
    r = await x.act('read', { report_id: ids[0], read: true })
    assert.deepEqual(r.body.counts, { unread: 2, total: 3, archived: 0 }, 'idempotent')
    r = await x.act('read', { report_ids: ids, read: true })
    assert.deepEqual([r.body.counts.unread, r.body.reports.length], [0, 3])
    r = await x.act('read', { report_id: ids[2], read: false })
    assert.deepEqual([r.body.counts.unread, r.body.reports[0].read_at], [1, null])
    assert.equal((await x.act('read', { report_id: ids[0] })).status, 400, 'read must be a boolean')
    assert.equal((await x.act('read', { report_ids: [], read: true })).status, 400)
    assert.equal((await x.act('read', { report_ids: Array.from({ length: 51 }, () => ids[0]), read: true })).status, 400)
    assert.equal((await x.act('read', { report_id: 'rep_nope00000000', read: true })).status, 404)

    r = await x.act('archive', { report_id: ids[2], archived: true })
    assert.deepEqual([r.status, r.body.report.archived_at > 0, r.body.counts], [200, true, { unread: 0, total: 2, archived: 1 }])
    r = await x.act('archive', { report_id: ids[2], archived: false })
    assert.deepEqual(r.body.counts, { unread: 1, total: 3, archived: 0 })
    assert.equal((await x.act('archive', { report_id: ids[2], archived: 'yes' })).status, 400)
    assert.equal((await x.act('archive', { report_id: 'rep_nope00000000', archived: true })).status, 404)

    r = await x.act('delete', { report_id: ids[2] })
    assert.deepEqual([r.status, r.body.counts], [200, { unread: 0, total: 2, archived: 0 }])
    assert.equal((await x.get(ids[2])).status, 404)
    assert.equal((await x.act('delete', { report_id: ids[2] })).status, 404)
    assert.equal(fs.readFileSync(path.join(x.h.dataDir, 'reports.jsonl'), 'utf8').includes('"op":"del"'), true)
  })
})

test('phone routes: need the phone token; the tailnet listener and ordinary sessions cannot use them; foreign Origin is a 403 (CSRF)', async () => {
  await withHub(async x => {
    const { h, p, dev } = x
    const id = (await x.job()).body.report_id
    assert.equal((await h.call('phone', 'GET', '/v1/chat/reports?session=mobile')).status, 401)
    assert.equal((await h.call('phone', 'GET', `/v1/chat/reports/get?session=mobile&report_id=${id}`)).status, 401)
    for (const [verb, body] of [['read', { read: true }], ['archive', { archived: true }], ['delete', {}]]) {
      assert.equal((await h.call('phone', 'POST', `/v1/chat/reports/${verb}`, { session: 'mobile', report_id: id, ...body })).status, 401, `${verb} without token`)
      assert.equal((await h.call('phone', 'POST', `/v1/chat/reports/${verb}`, { session: 'mobile', report_id: id, ...body }, { 'x-mesh-token': 'nope', 'x-mesh-session-id': p.session_id })).status, 401, `${verb} wrong token`)
      assert.equal((await h.call('mac', 'POST', `/v1/chat/reports/${verb}`, { session: 'mobile', report_id: id, ...body }, p.headers)).status, 404, `${verb} on the tailnet listener`)
      assert.equal((await h.call('phone', 'POST', `/v1/chat/reports/${verb}`, { session: 'mobile', report_id: id, ...body }, { ...p.headers, origin: 'https://evil.example' })).status, 403, `${verb} foreign origin`)
    }
    assert.equal((await h.call('mac', 'GET', '/v1/chat/reports?session=mobile', undefined, p.headers)).status, 404)
    assert.equal((await fetch(`${h.phoneUrl}/v1/chat/reports?session=dev`, { headers: dev.headers })).status, 404, 'an ordinary session')
    assert.equal((await x.get(id)).body.report.archived_at, null, 'nothing was changed by the refused calls')
    assert.equal((await x.list()).body.counts.total, 1)
  })
})

// ---- SSE and the badge ----

async function openStream(h, p) {
  const ac = new AbortController()
  const res = await fetch(`${h.phoneUrl}/v1/chat/asks/stream?session=mobile`, { headers: p.headers, signal: ac.signal })
  const frames = []
  let wake = null
  ;(async () => {
    const dec = new TextDecoder(); let buf = ''
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) { frames.push(buf.slice(0, i)); buf = buf.slice(i + 2); wake?.() }
      }
    } catch { /* aborted */ }
    frames.push('<closed>'); wake?.()
  })()
  const events = () => frames.filter(f => /^event: /m.test(f)).map(f => ({ event: /^event: (.*)$/m.exec(f)[1], data: JSON.parse(/^data: (.*)$/m.exec(f)[1]) }))
  const waitFor = async (n, ms = 3000) => {
    const end = Date.now() + ms
    while (events().length < n) {
      if (Date.now() > end) throw new Error(`expected ${n} events, got ${JSON.stringify(frames)}`)
      await new Promise(r => { wake = r; setTimeout(r, 25) })
    }
    return events()
  }
  return { res, frames, events, waitFor, close: () => ac.abort() }
}

test('the badge counts only unread reports of a session that are under 7 days old; the list count stays full', async () => {
  const clock = { t: Date.now() }
  await withHub(async x => {
    const count = async () => {
      const b = (await x.h.call('phone', 'GET', '/v1/chat/asks/count?session=mobile', undefined, x.p.headers)).body
      return [b.badge, b.reports]
    }
    await x.job()
    assert.deepEqual(await count(), [0, 1], 'a job report')
    await x.post()
    assert.deepEqual(await count(), [1, 2], 'a session report')
    clock.t += 7 * 86400_000
    assert.deepEqual(await count(), [0, 2], 'older than 7 days')
  }, { now: () => clock.t })
})

test('SSE: a `report` event (posted, read, archived, deleted) with the meta and the Inbox counts; the badge counts unread reports', async () => {
  await withHub(async x => {
    const s = await openStream(x.h, x.p)
    try {
      assert.deepEqual((await s.waitFor(1))[0], { event: 'counts', data: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      let n = 1
      const next = async () => (await s.waitFor(++n))[n - 1]

      const id = (await x.job({ title: 'Nightly', format: 'html', body: '<p>x</p>', via: 'cron' })).body.report_id
      let e = await next()
      assert.equal(e.event, 'report')
      assert.equal(e.data.event, 'posted')
      assert.deepEqual([e.data.report.report_id, e.data.report.title, e.data.report.format, e.data.report.source, e.data.report.via], [id, 'Nightly', 'html', 'node', 'cron'])
      assert.ok(!('body' in e.data.report))
      assert.deepEqual(e.data.counts, { blocking: 0, open: 0, info: 0, answered: 0, reports: 1, badge: 0 })      // a job report: in the list count, not on the badge

      // a blocking ask and the job report
      await x.h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Which?', dedupe_key: 'q', options: ['a', 'b'], blocking: true, project: '/w' }, x.dev.headers)
      e = await next()
      assert.equal(e.event, 'ask')
      assert.deepEqual([e.data.counts.blocking, e.data.counts.reports, e.data.counts.badge], [1, 1, 1])
      assert.equal((await x.h.call('phone', 'GET', '/v1/chat/asks/count?session=mobile', undefined, x.p.headers)).body.badge, 1)

      await x.act('read', { report_id: id, read: true })
      e = await next()
      assert.deepEqual([e.event, e.data.event, e.data.report.read_at > 0, e.data.counts.badge, 'reports' in e.data.counts], ['report', 'read', true, 1, false])
      await x.act('read', { report_id: id, read: false })
      e = await next()
      assert.deepEqual([e.data.event, e.data.report.read_at, e.data.counts.reports], ['read', null, 1])
      await x.act('read', { report_id: id, read: false }); await x.act('archive', { report_id: id, archived: true })
      e = await next()
      assert.deepEqual([e.data.event, e.data.report.archived_at > 0, e.data.counts.badge], ['archived', true, 1], 'an unchanged read sends no event; an archived report is not counted')
      await x.act('delete', { report_id: id })
      e = await next()
      assert.deepEqual([e.data.event, e.data.report.report_id], ['deleted', id])
    } finally { s.close() }
  })
})

test('SSE: a stream opened later starts with the counts that include the unread reports', async () => {
  await withHub(async x => {
    await x.post({ dedupe_key: 'a' }); await x.post({ dedupe_key: 'b' })
    const s = await openStream(x.h, x.p)
    try {
      const first = (await s.waitFor(1))[0]
      assert.deepEqual(first, { event: 'counts', data: { blocking: 0, open: 0, info: 0, answered: 0, reports: 2, badge: 2 } })
    } finally { s.close() }
  })
})

// ---- push ----

test('push: one report -> "<name>: new report", tag report:<id>, url /chat#/reports/<id>, the report title and preview as the body', async () => {
  const x = await setup({ windowMs: 40 })
  try {
    await x.subscribe()
    const r = await x.post({ title: 'Morning report', body: '# Status\n\n**All** green, 3 jobs done.', from_agent: 'planner' })
    await x.svc.waitFor(1)
    await sleep(120)
    assert.equal(x.svc.reqs.length, 1)
    const msg = x.decrypt(x.svc.reqs[0])
    assert.equal(msg.title, 'New report')
    assert.equal(msg.tag, `report:${r.body.report_id}`)
    assert.equal(msg.url, `/chat#/reports/${r.body.report_id}`)
    assert.equal(msg.body, 'planner - Morning report')
    assert.ok(!/[#*]/.test(msg.body), msg.body)
    assert.ok(msg.body.length <= 90)
  } finally { await x.close() }
})

test('push: several reports in the window are ONE digest "N new reports" with url /chat#/reports', async () => {
  const x = await setup({ windowMs: 300 })
  try {
    await x.subscribe()
    await x.job({ title: 'One', dedupe_key: '1' }); await x.job({ title: 'Two', dedupe_key: '2' }); await x.post({ title: 'Three', dedupe_key: '3' })
    await sleep(100)
    assert.equal(x.svc.reqs.length, 0, 'held for the window')
    await x.svc.waitFor(1)
    await sleep(450)
    assert.equal(x.svc.reqs.length, 1)
    const msg = x.decrypt(x.svc.reqs[0])
    assert.equal(msg.title, '3 new reports')
    assert.equal(msg.url, '/chat#/reports')
    assert.equal(msg.tag, 'mesh-digest')
  } finally { await x.close() }
})

test('push: a report beside another kind keeps the digest wording ("... 1 report") and url /chat', async () => {
  const x = await setup({ windowMs: 300 })
  try {
    await x.subscribe()
    assert.equal((await x.h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text: 'go', from_session: 'mobile' }, x.p.headers)).status, 200)
    await x.h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'busy' }, x.dev.headers)
    await x.h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'idle' }, x.dev.headers)
    await x.job({ title: 'Nightly' })
    await x.svc.waitFor(1)
    await sleep(450)
    assert.equal(x.svc.reqs.length, 1)
    const msg = x.decrypt(x.svc.reqs[0])
    assert.match(msg.title, /^2 sessions: 1 finished, 1 report$/)
    assert.equal(msg.url, '/chat')
  } finally { await x.close() }
})

test('push: every subscribed phone is told whatever its all / mine preference', async () => {
  const x = await setup({ windowMs: 20 })
  try {
    await x.subscribe()
    assert.equal((await x.h.call('phone', 'POST', '/v1/chat/push/prefs', { session: 'mobile', scope: 'mine' }, x.p.headers)).status, 200)
    await x.job({ title: 'Mine only?' })
    await x.svc.waitFor(1, 2000)
    assert.equal(x.decrypt(x.svc.reqs[0]).title, 'New report')
  } finally { await x.close() }
})

test('push: no subscription = no push (the report is stored and counted); a repeat (existing: true) pushes nothing', async () => {
  const x = await setup({ windowMs: 20 })
  try {
    await x.job({ dedupe_key: 'a' })
    await sleep(120)
    assert.equal(x.svc.reqs.length, 0, 'no subscription')
    assert.equal((await x.list()).body.reports.length, 1)
    await x.subscribe()
    const first = await x.job({ dedupe_key: 'b' })
    await x.svc.waitFor(1)
    await sleep(120)
    const again = await x.job({ dedupe_key: 'b' })
    assert.equal(again.body.existing, true)
    assert.equal(again.body.report_id, first.body.report_id)
    await sleep(200)
    assert.equal(x.svc.reqs.length, 1, 'only the first one pushed')
  } finally { await x.close() }
})

test('push: a report posted by a session suppresses that session\'s own "finished" push right after; a job report does not', async () => {
  const x = await setup({ windowMs: 150 })
  try {
    await x.subscribe()
    const act = status => x.h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status }, x.dev.headers)
    assert.equal((await x.h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text: 'run it', from_session: 'mobile' }, x.p.headers)).status, 200)
    await act('busy')
    await x.post({ title: 'Final report', kind: 'final' })
    await act('idle')
    await x.svc.waitFor(1)
    await sleep(400)
    assert.equal(x.svc.reqs.length, 1, 'one push: the report, not "dev finished"')
    assert.equal(x.decrypt(x.svc.reqs[0]).title, 'New report')
  } finally { await x.close() }
})

// ---- ReDoS bounds ----

test('parseReport: a body of repeated BEGIN headers with no END is linear', () => {
  let t0 = performance.now()
  parseReport({ title: 't', body: '-----BEGIN A-----'.repeat(15000) })
  assert.ok(performance.now() - t0 < 1000, `body took ${performance.now() - t0} ms`)
  t0 = performance.now()
  assert.equal(code(() => parseReport({ title: '-----BEGIN A-----'.repeat(117000), body: 'x' })), '400 bad_title')
  assert.ok(performance.now() - t0 < 200, `title took ${performance.now() - t0} ms`)
})

test('plainText and mdHtml are linear on unclosed link brackets', () => {
  const many = '['.repeat(262000)
  let t0 = performance.now()
  assert.equal(typeof plainText(many), 'string')
  assert.ok(performance.now() - t0 < 3000, `plainText took ${performance.now() - t0} ms`)
  t0 = performance.now()
  assert.equal(typeof mdHtml(many), 'string')
  assert.ok(performance.now() - t0 < 3000, `mdHtml took ${performance.now() - t0} ms`)
  t0 = performance.now()
  mdHtml('[a](https://x'.repeat(20000))
  assert.ok(performance.now() - t0 < 1500, `mdHtml on unclosed link took ${performance.now() - t0} ms`)
  assert.equal(plainText('[label](https://example.com/x)'), 'label')
  assert.match(mdHtml('[label](https://example.com/x)'), /<a href="https:\/\/example\.com\/x"/)
})

test('redact: adversarial 256 KB inputs are linear, real URL credentials and JWTs are still redacted', async () => {
  const { redact } = await import('../lib/transcript.js')
  for (const input of ['-eyJ'.repeat(65000), 'a.'.repeat(131072), 'a-'.repeat(131072), '-token'.repeat(43000), 'a://u:'.repeat(43000)]) {
    const t0 = performance.now()
    assert.equal(typeof redact(input), 'string')
    assert.ok(performance.now() - t0 < 1500, `redact took ${performance.now() - t0} ms on ${input.slice(0, 8)}`)
  }
  const url = redact('postgres://user:' + 'hunter' + '2@host/db')
  assert.ok(url.includes('postgres://') && !url.includes('hunter2'), url)
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dBjftJeZ4CVPmB92K27uhbUJU1p1r'].join('.')
  assert.ok(!redact(`t=${jwt}`).includes('dBjftJeZ'), 'a JWT is redacted')
})
