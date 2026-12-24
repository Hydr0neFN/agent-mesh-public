// report_update: the posting session edits its own report (hub/reports.js store.update + POST /v1/reports/update, the MCP tool).
// Store level: scrub, caps, the poster check, updated_at across reload and compaction, unread reset, sort order, rate limit.
// Hub level: the route (404 for unknown and not-yours alike / 400), no push, the SSE 'updated' event, scoped tokens refused. MCP: the tool.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { startMesh, startSession } from './acceptance/helpers.js'
import { decryptPayload } from '../hub/push.js'
import {
  createReportStore, createReportRoutes, parseReport, parseReportUpdate, mayEdit, ReportError, MAX_BODY_BYTES, MAX_UPDATES_PER_SENDER, MAX_GLOBAL_UPDATES, RATE_WINDOW_MS, MAX_PER_SENDER,
} from '../hub/reports.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, pc2: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const code = fn => { try { fn() } catch (e) { return e instanceof ReportError ? `${e.status} ${e.code}` : `other ${e.message}` } return 'no error' }

// ---- store ----

const fields = (o = {}) => parseReport({ title: 'Morning report', body: 'All green.', project: '/work/a', ...o })
const who = (session = 'dev', node = 'pc') => ({ node, session, label: session })
const caller = (session = 'dev', project = '/work/a', node = 'pc') => ({ node, session, project })
function mkStore(o = {}) {
  const clock = { t: Date.UTC(2026, 9, 24, 8, 0, 0) }
  return { clock, store: createReportStore({ now: () => clock.t, ...o }) }
}

test('parseReportUpdate: only what was sent; nothing to change is 400; same scrub, caps and format whitelist as a post', () => {
  assert.deepEqual(parseReportUpdate({ title: ' New\ntitle ' }), { title: 'New title' })
  assert.deepEqual(parseReportUpdate({ body: 'a\r\nb\u0007c', format: 'html' }), { body: 'a\nb c', format: 'html' })
  assert.equal(code(() => parseReportUpdate({})), '400 nothing_to_update')
  assert.equal(code(() => parseReportUpdate({ title: null, body: undefined, session: 'x', report_id: 'rep_aaaaaaaa' })), '400 nothing_to_update')
  assert.equal(code(() => parseReportUpdate({ title: '  ' })), '400 bad_title')
  assert.equal(code(() => parseReportUpdate({ title: 5 })), '400 bad_title')
  assert.equal(code(() => parseReportUpdate({ title: 't'.repeat(201) })), '400 bad_title')
  assert.equal(parseReportUpdate({ title: 't'.repeat(200) }).title.length, 200)
  assert.equal(code(() => parseReportUpdate({ body: '' })), '400 bad_body')
  assert.equal(code(() => parseReportUpdate({ body: {} })), '400 bad_body')
  assert.equal(parseReportUpdate({ body: 'x'.repeat(MAX_BODY_BYTES) }).body.length, MAX_BODY_BYTES)
  assert.equal(code(() => parseReportUpdate({ body: 'x'.repeat(MAX_BODY_BYTES + 1) })), '400 bad_body', 'size limit')
  assert.equal(code(() => parseReportUpdate({ body: '€'.repeat(Math.floor(MAX_BODY_BYTES / 3) + 1) })), '400 bad_body', 'bytes, not characters')
  assert.equal(code(() => parseReportUpdate({ format: 'pdf' })), '400 bad_format')
  assert.equal(code(() => parseReportUpdate({ format: '' })), '400 bad_format')
  const token = 'sk-' + 'a1B2c3D4'.repeat(4)
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7\n-----END RSA PRIVATE KEY-----'
  const f = parseReportUpdate({ title: `deploy ${token}`, body: `key ${token}\n${pem}\nafter` })
  assert.ok(!f.title.includes(token) && f.title.includes('[redacted]'), 'token in the title')
  assert.ok(!f.body.includes(token) && !f.body.includes('MIIEow') && f.body.includes('after'), 'token and PEM block in the body')
})

test('mayEdit: source session only, same node, then same session or the same non-empty project', () => {
  const r = { source: 'session', from_node: 'pc', from_session: 'dev', project: '/work/a' }
  assert.equal(mayEdit(r, caller('dev', '')), true, 'same session, no project')
  assert.equal(mayEdit(r, caller('dev', '/other')), true, 'same session, another project')
  assert.equal(mayEdit(r, caller('dev2', '/work/a')), true, 'same project, other session')
  assert.equal(mayEdit(r, caller('dev2', '/other')), false)
  assert.equal(mayEdit(r, caller('dev2', '')), false, 'no project is never a match')
  assert.equal(mayEdit({ ...r, project: '' }, caller('dev2', '')), false, 'both empty is not a match')
  assert.equal(mayEdit(r, caller('dev', '/work/a', 'pc2')), false, 'other node')
  assert.equal(mayEdit({ ...r, source: 'node', from_session: null }, caller('dev', '/work/a')), false, 'a node-level report')
  assert.equal(mayEdit({ ...r, source: 'node' }, caller('dev', '/work/a')), false, 'source node even with a session name on it')
  assert.equal(mayEdit(r, { node: 'pc', session: '', project: '/work/a' }), false)
  assert.equal(mayEdit(r, { node: 'pc', session: null, project: '/work/a' }), false)
})

test('store.update: the owner changes title, body, format; updated_at set; the rest (kind, project, dedupe key, from) is untouched', () => {
  const { clock, store } = mkStore()
  const id = store.post(who('dev'), fields({ kind: 'morning', dedupe_key: 'k1' })).report.report_id
  clock.t += 5000
  const a = store.update(caller('dev'), id, parseReportUpdate({ title: 'Edited', body: '# New', format: 'html' }))
  assert.equal(a.changed, true)
  const r = store.get(id)
  assert.deepEqual([r.title, r.body, r.format, r.updated_at, r.kind, r.project, r.dedupe_key, r.from_session, r.source], ['Edited', '# New', 'html', clock.t, 'morning', '/work/a', 'k1', 'dev', 'session'])
  assert.equal(store.meta(r).updated_at, clock.t)
  assert.equal(store.meta(r).preview, 'New', 'the preview follows the new body')
  // one field at a time keeps the others
  clock.t += 1000
  store.update(caller('dev'), id, parseReportUpdate({ title: 'Only title' }))
  assert.deepEqual([store.get(id).title, store.get(id).body, store.get(id).format], ['Only title', '# New', 'html'])
  // an edit that changes nothing is not an edit
  const before = store.get(id).updated_at
  clock.t += 1000
  assert.equal(store.update(caller('dev'), id, parseReportUpdate({ title: 'Only title' })).changed, false)
  assert.equal(store.get(id).updated_at, before)
  assert.equal(store.meta(store.post(who('dev'), fields({ title: 'plain', dedupe_key: 'p' })).report).updated_at, null, 'a never edited report: updated_at null')
})

test('store.update: wrong session / wrong node / project rules / node-level report / unknown id (all 404: no existence oracle)', () => {
  const { store } = mkStore()
  const id = store.post(who('dev'), fields()).report.report_id
  const u = parseReportUpdate({ title: 'X' })
  assert.equal(code(() => store.update(caller('other', '/other'), id, u)), '404 not_found', 'other session, other project')
  assert.equal(code(() => store.update(caller('other', ''), id, u)), '404 not_found', 'other session, no project')
  assert.equal(code(() => store.update(caller('dev', '/work/a', 'pc2'), id, u)), '404 not_found', 'same session name on another node')
  assert.equal(code(() => store.update(caller('other', '/work/a', 'pc2'), id, u)), '404 not_found', 'same project on another node')
  assert.equal(store.get(id).title, 'Morning report', 'nothing changed by the refused ones')
  assert.equal(code(() => store.update(caller('other', '/work/a'), id, u)), 'no error', 'same project, other session')
  assert.equal(store.get(id).title, 'X')
  assert.equal(code(() => store.update(caller('dev'), 'rep_doesnotexist1', u)), '404 not_found')
  // a node-level job report: never, whatever the caller says
  const job = store.post({ node: 'pc', session: null, label: 'pc' }, fields({ title: 'Nightly', project: '/work/a' })).report.report_id
  assert.equal(code(() => store.update(caller('dev', '/work/a'), job, u)), '404 not_found')
  assert.equal(code(() => store.update(caller('pc', '/work/a'), job, u)), '404 not_found', 'a session named like the job label')
})

test('store.update: the report is unread again, sorts by the later of created_at and updated_at, and the archive state stays', () => {
  const { clock, store } = mkStore()
  const a = store.post(who('dev'), fields({ title: 'A', dedupe_key: 'a' })).report.report_id
  clock.t += 1000
  const b = store.post(who('dev'), fields({ title: 'B', dedupe_key: 'b' })).report.report_id
  clock.t += 1000
  const c = store.post(who('dev'), fields({ title: 'C', dedupe_key: 'c' })).report.report_id
  assert.deepEqual(store.list().map(r => r.title), ['C', 'B', 'A'])
  store.markRead([a, b, c], true)
  assert.equal(store.counts().unread, 0)
  clock.t += 1000
  store.update(caller('dev'), a, parseReportUpdate({ body: 'changed' }))
  assert.equal(store.get(a).read_at, null, 'unread again')
  assert.equal(store.get(b).read_at !== null, true, 'the others stay read')
  assert.equal(store.counts().unread, 1)
  assert.deepEqual(store.list().map(r => r.title), ['A', 'C', 'B'], 'an edited report moves to the top')
  store.archive(b, true)
  clock.t += 1000
  store.update(caller('dev'), b, parseReportUpdate({ title: 'B2' }))
  assert.notEqual(store.get(b).archived_at, null, 'an edit does not unarchive')
})

test('store.update: updated_at, the new text and the unread state survive a reload and a compaction; old records without updated_at still load', () => {
  const dir = tmpDir('mesh-repupd-')
  const file = path.join(dir, 'reports.jsonl')
  const { clock, store } = mkStore({ file })
  const id = store.post(who('dev'), fields({ title: 'Edited later', dedupe_key: 'k' })).report.report_id
  const old = store.post(who('dev'), fields({ title: 'Never edited', dedupe_key: 'o' })).report.report_id
  store.markRead([id], true)
  clock.t += 7000
  store.update(caller('dev'), id, parseReportUpdate({ title: 'Edited now', body: 'new body' }))
  const at = clock.t
  const reload = () => createReportStore({ file, now: () => clock.t })
  let s2 = reload()
  assert.deepEqual([s2.get(id).title, s2.get(id).body, s2.get(id).updated_at, s2.get(id).read_at], ['Edited now', 'new body', at, null], 'replay of the log')
  assert.equal(s2.get(old).updated_at, undefined, 'a record without updated_at has none')
  assert.equal(s2.meta(s2.get(old)).updated_at, null)
  s2.markRead([id], true)                 // a later set op on the edited record
  s2.compact()
  s2 = reload()
  assert.deepEqual([s2.get(id).updated_at, s2.get(id).title, s2.get(id).read_at !== null], [at, 'Edited now', true], 'after compaction')
  // the log of an older hub: records with no updated_at at all
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  for (const l of lines) delete l.report?.updated_at
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l) + '\n').join(''))
  const s3 = reload()
  assert.equal(s3.size(), 2)
  assert.equal(s3.get(id).updated_at, undefined)
  assert.equal(s3.get(id).title, 'Edited now')
  // many edits: the log is compacted on the way and nothing is lost
  for (let i = 0; i < 25; i++) { clock.t += 1000; s3.update(caller('dev'), id, parseReportUpdate({ body: `v${i}` })); if (i % 10 === 9) clock.t += RATE_WINDOW_MS }
  const s4 = reload()
  assert.deepEqual([s4.get(id).body, s4.get(id).updated_at], ['v24', clock.t], 'last edit wins on replay')
})

test('store.update: its own rate limit (30 an hour per sender) that does not touch the post limit', () => {
  const { clock, store } = mkStore()
  const id = store.post(who('dev'), fields()).report.report_id
  for (let i = 0; i < MAX_UPDATES_PER_SENDER; i++) { clock.t += 10; store.update(caller('dev'), id, parseReportUpdate({ body: `v${i}` })) }
  assert.equal(code(() => store.update(caller('dev'), id, parseReportUpdate({ body: 'one more' }))), '429 rate_limited')
  assert.equal(store.get(id).body, `v${MAX_UPDATES_PER_SENDER - 1}`)
  assert.equal(store.update(caller('dev'), id, parseReportUpdate({ body: `v${MAX_UPDATES_PER_SENDER - 1}` })).changed, false, 'no-ops are free')
  assert.equal(code(() => store.update(caller('dev2'), id, parseReportUpdate({ body: 'other sender' }))), 'no error', 'a second sender (same project) has its own budget')
  // posts are unaffected by 30 edits: the post budget is the full MAX_PER_SENDER, minus the one post made above
  for (let i = 0; i < MAX_PER_SENDER - 1; i++) assert.equal(store.post(who('dev'), fields({ title: `n${i}`, dedupe_key: `n${i}` })).existing, false, `post ${i}`)
  assert.equal(code(() => store.post(who('dev'), fields({ dedupe_key: 'over' }))), '429 rate_limited')
  // and posts do not use the edit budget: after the window the edits are back
  clock.t += RATE_WINDOW_MS + 1
  assert.equal(code(() => store.update(caller('dev'), id, parseReportUpdate({ body: 'after the window' }))), 'no error')
})

test('store.update: a refused edit (not yours, unknown) costs no budget; the edit never creates a record or changes created_at', () => {
  const { clock, store } = mkStore()
  const id = store.post(who('dev'), fields()).report.report_id
  const created = store.get(id).created_at
  for (let i = 0; i < 40; i++) assert.equal(code(() => store.update(caller('evil', '/x'), id, parseReportUpdate({ body: 'x' }))), '404 not_found')
  clock.t += 5
  assert.equal(code(() => store.update(caller('dev'), id, parseReportUpdate({ body: 'mine' }))), 'no error')
  assert.equal(store.size(), 1)
  assert.equal(store.get(id).created_at, created)
})

test('store.update: a report of someone else answers exactly like an unknown id (same status, code and message)', () => {
  const { store } = mkStore()
  const id = store.post(who('dev'), fields()).report.report_id
  const u = parseReportUpdate({ title: 'X' })
  const probe = fn => { try { fn() } catch (e) { return [e.status, e.code, e.message] } return null }
  assert.deepEqual(probe(() => store.update(caller('other', '/x'), id, u)), probe(() => store.update(caller('other', '/x'), 'rep_doesnotexist1', u)))
  assert.deepEqual(probe(() => store.update(caller('other', '/x'), id, u)), [404, 'not_found', 'no such report'])
})

test('from_conv (B2 shared display name): kept on the record, never in meta; a same-name caller of another conversation is refused, an absent id keeps the old rule', () => {
  const file = path.join(tmpDir(), 'reports.jsonl')
  const { store } = mkStore({ file })
  const id = store.post({ ...who('dev'), conv: 'conv_A' }, fields()).report.report_id
  assert.equal(store.get(id).from_conv, 'conv_A')
  assert.ok(!('from_conv' in store.meta(store.get(id))), 'meta does not expose it')
  assert.ok(!JSON.stringify(store.meta(store.get(id))).includes('conv_A'))
  const u = n => parseReportUpdate({ title: n })
  assert.equal(code(() => store.update({ ...caller('dev'), conv: 'conv_B' }, id, u('B'))), '404 not_found', 'same name, other conversation')
  assert.equal(code(() => store.update({ ...caller('dev', '/work/a'), conv: 'conv_B' }, id, u('B2'))), '404 not_found', 'same name, other conversation, same project')
  assert.equal(store.get(id).title, 'Morning report')
  assert.equal(code(() => store.update({ ...caller('dev'), conv: 'conv_A' }, id, u('A'))), 'no error', 'same conversation')
  assert.equal(code(() => store.update(caller('dev'), id, u('no conv'))), 'no error', 'caller without a conversation id: old rule')
  assert.equal(code(() => store.update({ ...caller('dev2', '/work/a'), conv: 'conv_C' }, id, u('sibling'))), 'no error', 'another session name of the same project')
  assert.equal(mayEdit({ source: 'session', from_node: 'pc', from_session: 'dev', project: '', from_conv: 'a' }, { ...caller('dev'), conv: 'b' }), false)
  // a record without from_conv (posted before this existed, or by a caller with no conversation): old behaviour
  const old = store.post(who('dev'), fields({ title: 'old', dedupe_key: 'old' })).report.report_id
  assert.ok(!('from_conv' in store.get(old)))
  assert.equal(code(() => store.update({ ...caller('dev'), conv: 'conv_B' }, old, u('ok'))), 'no error', 'record without from_conv')
  // it survives a reload (a non-string value is dropped)
  const again = createReportStore({ file })
  assert.equal(again.get(id).from_conv, 'conv_A')
  assert.equal(code(() => again.update({ ...caller('dev'), conv: 'conv_B' }, id, u('X'))), '404 not_found')
  fs.appendFileSync(file, JSON.stringify({ op: 'report', report: { ...again.get(old), report_id: 'rep_badconvvv1', from_conv: 5 } }) + '\n')
  assert.ok(!('from_conv' in createReportStore({ file }).get('rep_badconvvv1')))
})

test('store.update: a global cap on edits of the whole hub (MAX_GLOBAL_UPDATES an hour), counted only for edits that went through', () => {
  assert.equal(MAX_GLOBAL_UPDATES, 120)
  const { clock, store } = mkStore()
  const ids = []
  for (let i = 0; i < 5; i++) ids.push(store.post(who(`s${i}`), fields({ title: `t${i}`, dedupe_key: `k${i}`, project: `/p${i}` })).report.report_id)
  let n = 0
  const edit = i => { clock.t += 10; return code(() => store.update(caller(`s${i}`, `/p${i}`), ids[i], parseReportUpdate({ body: `v${n++}` }))) }
  // 4 senders x 30 edits = 120 edits, then the hub is full although a fifth sender has used none of its 30
  for (let r = 0; r < MAX_UPDATES_PER_SENDER; r++) for (let i = 0; i < 4; i++) assert.equal(edit(i), 'no error', `edit ${r}/${i}`)
  assert.equal(edit(0), '429 rate_limited', 'a sender over its own limit')
  assert.equal(edit(4), '429 rate_limited', 'the hub is full although s4 has used none of its 30')
  const err = (() => { try { store.update(caller('s4', '/p4'), ids[4], parseReportUpdate({ body: 'zz' })) } catch (e) { return e } })()
  assert.match(err.message, /120 in all/)
  assert.equal(store.update(caller('s4', '/p4'), ids[4], parseReportUpdate({ body: store.get(ids[4]).body })).changed, false, 'a no-op is free, also when full')
  assert.equal(code(() => store.update(caller('evil', '/x'), ids[4], parseReportUpdate({ body: 'x' }))), '404 not_found', 'a refused one is not a 429')
  assert.equal(store.get(ids[4]).updated_at, undefined, 'nothing was applied to s4')
  clock.t += RATE_WINDOW_MS + 1
  assert.equal(edit(4), 'no error', 'after the window')
  // the global edit cap does not touch posts
  assert.equal(store.post(who('s9'), fields({ title: 'p', dedupe_key: 'p9' })).existing, false)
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
    req.on('data', () => {})
    req.on('end', () => { reqs.push(req.url); res.statusCode = 201; res.end() })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    reqs, url: `http://127.0.0.1:${server.address().port}`,
    async waitFor(n, ms = 3000) { const end = Date.now() + ms; while (reqs.length < n) { if (Date.now() > end) throw new Error(`expected ${n} push request(s), got ${reqs.length}`); await sleep(15) } },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }),
  })))
}
async function setup() {
  const svc = await pushService()
  const h = await startHub({ nodes: NODES, hubOptions: { pushOptions: { allowInsecure: true }, notifyOptions: { windowMs: 20 } } })
  const dev = await reg(h, 'pc', 'dev', { project: '/work/a' })
  const dev2 = await reg(h, 'pc', 'dev2', { project: '/work/a' })
  const dev3 = await reg(h, 'pc', 'dev3', { project: '/work/b' })
  const dev4 = await reg(h, 'pc', 'dev4')
  const pc2dev = await reg(h, 'pc2', 'dev', { project: '/work/a' })
  const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const keys = phoneKeys()
  await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: { endpoint: `${svc.url}/push/one`, keys: { p256dh: keys.p256dh, auth: keys.auth } } }, p.headers)
  const post = (body = {}) => h.call('pc', 'POST', '/v1/reports', { session: 'dev', title: 'Morning report', body: 'All green.', project: '/work/a', ...body }, dev.headers)
  const job = (body = {}) => h.call('mac', 'POST', '/v1/reports', { title: 'Nightly backup', body: 'Backup ok.', ...body })
  const update = (body, node = 'pc', headers = dev.headers) => h.call(node, 'POST', '/v1/reports/update', { session: 'dev', project: '/work/a', ...body }, headers)
  const list = () => h.call('phone', 'GET', '/v1/chat/reports?session=mobile', undefined, p.headers)
  const get = id => h.call('phone', 'GET', `/v1/chat/reports/get?session=mobile&report_id=${id}`, undefined, p.headers)
  const read = (id, v) => h.call('phone', 'POST', '/v1/chat/reports/read', { session: 'mobile', report_id: id, read: v }, p.headers)
  const close = async () => { await h.stop(); await svc.close() }
  return { h, svc, dev, dev2, dev3, dev4, pc2dev, p, keys, post, job, update, list, get, read, close }
}
async function withHub(fn) {
  const x = await setup()
  try { await fn(x) } finally { await x.close() }
}

test('POST /v1/reports/update: the owner edits title, body, format; the phone sees updated_at and the new text; scrubbed; not a new report', async () => {
  await withHub(async x => {
    const id = (await x.post()).body.report_id
    const token = 'sk-' + 'a1B2c3D4'.repeat(4)
    const r = await x.update({ report_id: id, title: 'Edited title', body: `# Edited\n\nkey ${token}`, format: 'html' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual([r.body.ok, r.body.report_id, r.body.changed], [true, id, true])
    assert.ok(r.body.updated_at > 0)
    const g = (await x.get(id)).body.report
    assert.deepEqual([g.title, g.format, g.updated_at, g.read_at], ['Edited title', 'html', r.body.updated_at, null])
    assert.ok(g.body.startsWith('# Edited') && !g.body.includes(token) && g.body.includes('[redacted]'), 'the new body is scrubbed')
    const l = (await x.list()).body
    assert.equal(l.reports.length, 1, 'still one report')
    assert.equal(l.reports[0].updated_at, r.body.updated_at)
    assert.ok(!('body' in l.reports[0]))
    // the same title posted again the same day is not the old title any more but dedupe still holds on the stored key
    const again = await x.post()
    assert.equal(again.body.existing, true)
  })
})

test('POST /v1/reports/update validation: nothing to change, bad id, bad fields, size limit; unknown id 404; missing session or token 4xx', async () => {
  await withHub(async x => {
    const id = (await x.post()).body.report_id
    const bad = async (body, status, err) => { const r = await x.update(body); assert.deepEqual([r.status, r.body.error], [status, err], JSON.stringify(r.body)) }
    await bad({ report_id: id }, 400, 'nothing_to_update')
    await bad({ report_id: 'nope', title: 'x' }, 400, 'bad_report_id')
    await bad({ title: 'x' }, 400, 'bad_report_id')
    await bad({ report_id: id, title: '' }, 400, 'bad_title')
    await bad({ report_id: id, title: 'x'.repeat(201) }, 400, 'bad_title')
    await bad({ report_id: id, body: 'x'.repeat(MAX_BODY_BYTES + 1) }, 400, 'bad_body')
    await bad({ report_id: id, format: 'pdf' }, 400, 'bad_format')
    await bad({ report_id: 'rep_doesnotexist1', title: 'x' }, 404, 'not_found')
    assert.equal((await x.update({ report_id: id, body: 'x'.repeat(MAX_BODY_BYTES) })).status, 200, 'exactly at the cap')
    assert.equal((await x.update({ report_id: id, title: 'x' }, 'pc', { 'x-mesh-token': 'nope', 'x-mesh-session-id': x.dev.session_id })).status, 401)
    assert.equal((await x.update({ report_id: id, title: 'x' }, 'pc', {})).status, 401, 'no token')
    assert.equal((await x.update({ report_id: id, title: 'x', session: '' })).status, 400, 'no session')
    assert.equal((await x.get(id)).body.report.title, 'Morning report')
  })
})

test('POST /v1/reports/update auth: other session (registered with another project or none), other node, a job report and the phone are refused; same project, other session is allowed', async () => {
  await withHub(async x => {
    const id = (await x.post()).body.report_id
    const jobId = (await x.job()).body.report_id
    const denied = async (r, why) => { assert.deepEqual([r.status, r.body.error, r.body.message], [404, 'not_found', 'no such report'], why + ' ' + JSON.stringify(r.body)) }
    await denied(await x.update({ report_id: id, title: 'hijack', session: 'dev3' }, 'pc', x.dev3.headers), 'other session, registered with another project')
    await denied(await x.update({ report_id: id, title: 'hijack', session: 'dev4' }, 'pc', x.dev4.headers), 'other session, registered without a project')
    await denied(await x.update({ report_id: id, title: 'hijack', session: 'dev' }, 'pc2', x.pc2dev.headers), 'same session name, other node')
    await denied(await x.update({ report_id: id, title: 'hijack', session: 'dev', project: '/work/a' }, 'pc2', x.pc2dev.headers), 'same name and project, other node')
    await denied(await x.update({ report_id: jobId, title: 'hijack' }), 'a node-level job report')
    // the phone's chat token is not a session token for this route
    const ph = await x.h.call('phone', 'POST', '/v1/reports/update', { session: 'mobile', report_id: id, title: 'hijack' }, x.p.headers)
    assert.ok(ph.status >= 400, `the phone: ${ph.status}`)
    assert.notEqual(ph.status, 200)
    // a session of the node cannot borrow another session's token
    const stolen = await x.update({ report_id: id, title: 'hijack', session: 'dev3' }, 'pc', x.dev.headers)
    assert.ok(stolen.status >= 400 && stolen.status !== 404, `${stolen.status}`)
    assert.equal((await x.get(id)).body.report.title, 'Morning report', 'nothing changed')
    assert.equal((await x.get(jobId)).body.report.title, 'Nightly backup')
    // same project, another session of the node: allowed
    const ok = await x.update({ report_id: id, title: 'By a sibling', session: 'dev2' }, 'pc', x.dev2.headers)
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal((await x.get(id)).body.report.title, 'By a sibling')
  })
})

test('POST /v1/reports/update: the project is the one the session registered with; a project in the body is ignored', async () => {
  await withHub(async x => {
    const id = (await x.post()).body.report_id
    // dev3 registered /work/b: claiming /work/a in the body does not make it a sibling
    const claim = await x.update({ report_id: id, title: 'claimed', session: 'dev3', project: '/work/a' }, 'pc', x.dev3.headers)
    assert.deepEqual([claim.status, claim.body.error], [404, 'not_found'], JSON.stringify(claim.body))
    // dev4 registered no project: the body cannot give it one
    const none = await x.update({ report_id: id, title: 'claimed', session: 'dev4', project: '/work/a' }, 'pc', x.dev4.headers)
    assert.equal(none.status, 404)
    // dev2 registered /work/a: a wrong (or missing) body project does not take it away
    const ok = await x.update({ report_id: id, title: 'by dev2', session: 'dev2', project: '/somewhere/else' }, 'pc', x.dev2.headers)
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    const ok2 = await x.update({ report_id: id, body: 'again', session: 'dev2', project: undefined }, 'pc', x.dev2.headers)
    assert.equal(ok2.status, 200, JSON.stringify(ok2.body))
    assert.equal((await x.get(id)).body.report.title, 'by dev2')
  })
})

test('POST /v1/reports: the poster conversation is stored as from_conv and never sent to the phone', async () => {
  await withHub(async x => {
    const id = (await x.post()).body.report_id
    const rec = fs.readFileSync(path.join(x.h.dataDir, 'reports.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(o => o.op === 'report' && o.report.report_id === id).report
    assert.equal(typeof rec.from_conv, 'string', 'stored')
    assert.ok(rec.from_conv.length > 0)
    assert.ok(!JSON.stringify((await x.get(id)).body).includes(rec.from_conv), 'not in the detail')
    assert.ok(!JSON.stringify((await x.list()).body).includes(rec.from_conv), 'not in the list')
    // the owner session itself still edits (same conversation)
    assert.equal((await x.update({ report_id: id, title: 'mine' })).status, 200)
  })
})

test('POST /v1/reports/update: no push (the phone gets the post only), an SSE "updated" event with the unread count, and the report is unread again', async () => {
  await withHub(async x => {
    const ac = new AbortController()
    const res = await fetch(`${x.h.phoneUrl}/v1/chat/asks/stream?session=mobile`, { headers: x.p.headers, signal: ac.signal })
    const frames = []
    ;(async () => {
      const dec = new TextDecoder(); let buf = ''
      try { for await (const chunk of res.body) { buf += dec.decode(chunk, { stream: true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { frames.push(buf.slice(0, i)); buf = buf.slice(i + 2) } } } catch { /* aborted */ }
    })()
    const events = () => frames.filter(f => /^event: report/m.test(f)).map(f => JSON.parse(/^data: (.*)$/m.exec(f)[1]))
    const waitEvents = async n => { const end = Date.now() + 3000; while (events().length < n) { if (Date.now() > end) throw new Error(`events: ${JSON.stringify(frames)}`); await sleep(15) } return events() }
    try {
      const id = (await x.post()).body.report_id
      await x.svc.waitFor(1)
      await waitEvents(1)
      await x.read(id, true)
      await waitEvents(2)
      assert.equal((await x.list()).body.counts.unread, 0)
      const r = await x.update({ report_id: id, body: 'v2' })
      assert.equal(r.status, 200)
      const ev = (await waitEvents(3))[2]
      assert.equal(ev.event, 'updated')
      assert.deepEqual([ev.report.report_id, ev.report.updated_at, ev.report.read_at, ev.counts.reports, ev.counts.badge], [id, r.body.updated_at, null, 1, 1])
      assert.ok(!('body' in ev.report))
      assert.equal((await x.list()).body.counts.unread, 1)
      const n = await x.update({ report_id: id, body: 'v2' })     // nothing changed: no event either
      assert.equal(n.body.changed, false)
      await sleep(400)
      assert.equal(x.svc.reqs.length, 1, 'only the post was pushed, the edit sent nothing')
      assert.equal(events().length, 3)
    } finally { ac.abort() }
  })
})

test('POST /v1/reports/update: 30 edits an hour per sender, then 429; new posts are not blocked by it', async () => {
  await withHub(async x => {
    const id = (await x.post()).body.report_id
    for (let i = 0; i < MAX_UPDATES_PER_SENDER; i++) assert.equal((await x.update({ report_id: id, body: `v${i}` })).status, 200, `edit ${i}`)
    const r = await x.update({ report_id: id, body: 'too many' })
    assert.deepEqual([r.status, r.body.error], [429, 'rate_limited'])
    assert.equal((await x.post({ title: 'A new one' })).status, 200, 'posting still works')
  })
})

test('POST /v1/reports/update: a scoped token never edits (the route is not in SCOPED_ROUTES, and the handler refuses a scope grant)', async () => {
  const { SCOPED_ROUTES, SCOPED_TOOLS } = await import('../hub/scoped.js')
  assert.ok(!SCOPED_ROUTES.has('POST /v1/reports/update'))
  assert.ok(!SCOPED_TOOLS.includes('report_update'))
  const store = createReportStore()
  const routes = createReportRoutes({
    store, HttpError: class extends Error { constructor(status, code) { super(code); this.status = status; this.code = code } }, readJson: async () => ({ session: 'dev', report_id: 'rep_aaaaaaaa', title: 'x' }),
    audit: { record() {} }, authSession: () => ({}), authChat() {}, authSessionChat() {}, emit() {}, askCounts: () => ({}), notifyPhones() {},
  })
  await assert.rejects(() => routes.update({ node: 'pc' }, { scopeGrant: { session: 'dev' } }), e => e.status === 403 && e.code === 'scope_denied')
})

// ---- MCP ----

test('MCP: report_update is listed with its schema; edits the report in place (no new push record), repeats say changed:false, bad input is an error', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  const s2 = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev2' })
  try {
    const { tools } = await s.client.listTools()
    const t = tools.find(x => x.name === 'report_update')
    assert.ok(t, 'report_update is a tool')
    assert.deepEqual(t.inputSchema.required, ['report_id'])
    assert.deepEqual(Object.keys(t.inputSchema.properties).sort(), ['body', 'format', 'report_id', 'title'])
    assert.match(t.description, /no new notification/i)
    const post = tools.find(x => x.name === 'report_post')
    assert.deepEqual(Object.keys(post.inputSchema.properties).sort(), ['body', 'dedupe_key', 'format', 'from_agent', 'images', 'kind', 'title'], 'report_post is unchanged')
    assert.deepEqual([...post.inputSchema.required].sort(), ['body', 'title'])
    const a = await s.ok('report_post', { title: 'Status', body: 'draft' })
    const u = await s.ok('report_update', { report_id: a.report_id, body: '# Final\n\ndone', title: 'Status (final)' })
    assert.deepEqual([u.report_id, u.changed], [a.report_id, true])
    assert.ok(u.updated_at > 0)
    const recs = fs.readFileSync(path.join(m.dataDir, 'reports.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(o => o.op === 'report')
    const last = recs.filter(o => o.report.report_id === a.report_id).at(-1).report
    assert.deepEqual([last.title, last.body, last.updated_at, last.from_session], ['Status (final)', '# Final\n\ndone', u.updated_at, 'dev'])
    assert.equal(new Set(recs.map(o => o.report.report_id)).size, 1, 'one report')
    const same = await s.ok('report_update', { report_id: a.report_id, body: '# Final\n\ndone' })
    assert.equal(same.changed, false)
    // a session of the same project may edit it too (both sessions run in this working directory)
    const sib = await s2.ok('report_update', { report_id: a.report_id, title: 'By dev2' })
    assert.equal(sib.changed, true)
    const none = await s.call('report_update', { report_id: a.report_id })
    assert.equal(none.isError, true)
    assert.match(none.text, /at least one/)
    assert.equal((await s.call('report_update', { title: 'x' })).isError, true, 'report_id is required')
    assert.equal((await s.call('report_update', { report_id: a.report_id, format: 'pdf' })).isError, true)
    const gone = await s.call('report_update', { report_id: 'rep_doesnotexist1', title: 'x' })
    assert.equal(gone.isError, true)
    assert.match(gone.text, /404|not_found/)
  } finally { await s2.close(); await s.close(); await m.stop() }
})
