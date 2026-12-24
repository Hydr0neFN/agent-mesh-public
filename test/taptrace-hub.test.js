// Notification-tap diagnostics, hub side: POST/GET /v1/chat/taptrace (phone origin only, passkey cookie + CSRF + the
// chat session token), the sanitizer, the audit entry, the journal line, the persisted last-20 store.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { createTapTraces, sanitizeTrace, summarize, logLine, cleanText } from '../hub/taptrace.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

async function setup({ dataDir, logger, now, headers: again } = {}) {
  const lines = []
  const h = await startHub({ nodes: NODES, ...(dataDir ? { dataDir } : {}), ...(now ? { now } : {}), hubOptions: { logger: (c, m) => { lines.push(`${c}: ${m}`); logger?.(c, m) } } })
  let headers = again       // a restarted hub keeps the session and its token
  if (!headers) {
    const r = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'sid-phone-mobile', chat: true, poll_wait_s: 0 })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    headers = hdr(r.body)
  }
  const post = (trace, extra = {}) => h.call('phone', 'POST', '/v1/chat/taptrace', { session: 'mobile', trace, ...extra }, headers)
  const get = () => h.call('phone', 'GET', '/v1/chat/taptrace?session=mobile', undefined, headers)
  return { h, lines, headers, post, get }
}

const step = (k, ok = true, d = '', w = 'page', t = 1000) => ({ t, w, k, ok, d })
const goodTrace = (over = {}) => ({
  app: '2026-10-23-3', worker: '2026-10-23-3', standalone: true, vis: 'visible', href: '/chat#/', url: '/chat#/asks/abcdefghijklmnopqrstuvwx', t0: 1000,
  steps: [step('start', true, '', 'page', 1000), step('pending-read', true, 'found age=800', 'page', 1100), step('apply', true, 'hash', 'page', 1200)],
  sw: null, ...over,
})

// ---- unit: sanitizer, summary, log line, store ----

test('cleanText: control chars, scheme urls and 32+ char token runs are removed; a 24-char ask id and short text survive; clipping', () => {
  assert.equal(cleanText('a\u0000b\u001bc\nd\u007fe', 50), 'a b c d e')
  assert.equal(cleanText('before https://fcm.googleapis.com/fcm/send/abc:APA91b-xyz after', 100), 'before [url] after')
  assert.equal(cleanText('x wss://host/a?b=c', 100), 'x [url]')
  assert.equal(cleanText('tok ' + 'A'.repeat(32) + ' end', 100), 'tok [redacted] end')
  assert.equal(cleanText('tok ' + 'A'.repeat(31) + ' end', 100), 'tok ' + 'A'.repeat(31) + ' end', '31 chars is not a secret')
  assert.equal(cleanText('b64 ' + 'Zm9vYmFy+/='.repeat(10) + ' end', 200), 'b64 [redacted] end')
  assert.equal(cleanText('#/asks/abcdefghijklmnopqrstuvwx', 100), '#/asks/abcdefghijklmnopqrstuvwx')
  assert.equal(cleanText('ab '.repeat(100), 200).length, 200)
  assert.equal(cleanText({ a: 1 }, 10), '')
  assert.equal(cleanText(undefined, 10), '')
  assert.equal(cleanText(42, 10), '42')
})

test('sanitizeTrace: shape errors give null; keys are whitelisted; steps capped at 100; field types and clips', () => {
  assert.equal(sanitizeTrace(null), null)
  assert.equal(sanitizeTrace('x'), null)
  assert.equal(sanitizeTrace([]), null)
  assert.equal(sanitizeTrace({}), null)
  assert.equal(sanitizeTrace({ steps: 'no' }), null)
  assert.equal(sanitizeTrace({ steps: [1] }), null)
  assert.equal(sanitizeTrace({ steps: [{ k: 5 }] }), null)
  assert.equal(sanitizeTrace({ steps: [{ w: 'page' }] }), null)

  const t = sanitizeTrace({
    ...goodTrace(), evil: 'x', __proto__: { a: 1 }, app: 'a b '.repeat(30), href: '/' + 'h'.repeat(20) + '#' + 'q y '.repeat(100), standalone: 'yes',
    steps: Array.from({ length: 150 }, (_, i) => ({ t: i, w: i % 2 ? 'sw' : 'zzz', k: 'k '.repeat(30), ok: i === 3 ? 'maybe' : i % 5 === 0 ? false : null, d: 'd '.repeat(250), extra: 1 })),
  })
  assert.deepEqual(Object.keys(t).sort(), ['app', 'href', 'standalone', 'steps', 'sw', 't0', 'url', 'vis', 'worker'])
  assert.equal(t.app.length, 40)
  assert.equal(t.href.length, 200)
  assert.equal(t.standalone, null)
  assert.equal(t.steps.length, 100)
  assert.deepEqual(Object.keys(t.steps[0]).sort(), ['d', 'k', 'ok', 't', 'w'])
  assert.equal(t.steps[0].k.length, 40)
  assert.equal(t.steps[0].d.length, 200)
  assert.equal(t.steps[0].w, 'page', 'an unknown w falls back to page')
  assert.equal(t.steps[1].w, 'sw')
  assert.equal(t.steps[0].ok, false)
  assert.equal(t.steps[3].ok, null, 'ok is true, false or null')
  assert.equal(t.sw, null)
})

test('sanitizeTrace: the sw part is whitelisted and sanitized, a malformed one is dropped', () => {
  const sw = { id: 'abc', app: '2026-10-23-3', t0: 5, url: '/chat#/asks/x', tag: 'ask:1', secret: 'no', steps: [{ t: 6, w: 'page', k: 'click', ok: true, d: 'https://x.test/y' }, { t: 'bad', k: 'post', ok: false, d: 'e', x: 1 }] }
  const t = sanitizeTrace(goodTrace({ sw }))
  assert.deepEqual(Object.keys(t.sw).sort(), ['app', 'id', 'steps', 't0', 'tag', 'url'])
  assert.equal(t.sw.steps[0].w, 'page', 'a valid w is kept')
  assert.equal(t.sw.steps[0].d, '[url]')
  assert.equal(t.sw.steps[1].t, 0, 'a non-number t becomes 0')
  assert.equal(t.sw.steps[1].w, 'sw', 'a missing w in the sw part is sw')
  assert.equal(sanitizeTrace(goodTrace({ sw: { steps: 'no' } })).sw, null)
  assert.equal(sanitizeTrace(goodTrace({ sw: 'x' })).sw, null)
  assert.equal(sanitizeTrace(goodTrace({ sw: { steps: [{ k: 1 }] } })).sw, null)
})

test('summarize: last page step, first failing step (page first, then sw), sw presence; <= 180 chars', () => {
  assert.equal(summarize(sanitizeTrace(goodTrace())), 'last=page:apply first-fail=none sw=no')
  const t = sanitizeTrace(goodTrace({
    steps: [step('start'), step('pending-read', false, 'err'), step('send', false)],
    sw: { id: 'i', steps: [step('click', true, '', 'sw'), step('focus', false, 'no', 'sw')] },
  }))
  assert.equal(summarize(t), 'last=page:send first-fail=page:pending-read sw=yes')
  const swOnly = sanitizeTrace(goodTrace({ steps: [step('start')], sw: { id: 'i', steps: [step('click', true, '', 'sw'), step('focus', false, 'no', 'sw')] } }))
  assert.equal(summarize(swOnly), 'last=page:start first-fail=sw:focus sw=yes')
  assert.equal(summarize(sanitizeTrace(goodTrace({ steps: [] }))), 'last=none first-fail=none sw=no')
  const long = sanitizeTrace(goodTrace({ steps: [step('k '.repeat(20), false)] }))
  assert.ok(summarize(long).length <= 180)
  assert.ok(!/secret/.test(summarize(sanitizeTrace(goodTrace({ steps: [step('x', false, 'secret detail')] })))), 'free text never reaches the summary')
})

test('logLine: ok/fail/unknown markers and relative ms; the SW steps are included; always <= 1500 bytes, keeping the first and last steps', () => {
  const t = sanitizeTrace(goodTrace({ steps: [step('a', true, 'one', 'page', 1500), step('b', false, 'two', 'page', 1700), step('c', null, 'three', 'page', 1900)], sw: { id: 'i', tag: 'ask:9', t0: 100, steps: [step('click', true, '', 'sw', 130)] } }))
  const line = logLine(t)
  assert.match(line, /^tap trace app=2026-10-23-3 worker=2026-10-23-3 url=\/chat#\/asks\/abcdefghijklmnopqrstuvwx standalone=true vis=visible href=\/chat#\/ sw=ask:9 steps:/)
  assert.ok(line.includes('page:a+one@+500'), line)
  assert.ok(line.includes('page:b!two@+700'), line)
  assert.ok(line.includes('page:c=three@+900'), line)
  assert.ok(line.includes('sw:click+@+30'), line)
  const big = sanitizeTrace(goodTrace({
    steps: Array.from({ length: 100 }, (_, i) => step(i === 0 ? 'first' : i === 99 ? 'last' : `step${i}`, true, 'd '.repeat(100), 'page', 1000 + i)),
    sw: { id: 'i', steps: Array.from({ length: 100 }, (_, i) => step(`swk${i}`, true, 'e '.repeat(100), 'sw', 1000 + i)) },
    href: '#' + 'h '.repeat(95),
  }))
  const l2 = logLine(big)
  assert.ok(Buffer.byteLength(l2) <= 1500, String(Buffer.byteLength(l2)))
  assert.ok(l2.includes('page:first+'), 'the start is kept')
  assert.ok(l2.includes('swk99+'), 'the end is kept')
  assert.match(l2, /\.\.\.\(\d+ more\)/)
  assert.ok(!l2.includes('\n'))
})

test('createTapTraces: keeps the last 20 (oldest first), persists atomically with mode 0600, reloads, tolerates a torn or missing file', () => {
  const dir = tmpDir('mesh-taptrace-')
  const file = path.join(dir, 'taptrace.json')
  const a = createTapTraces({ file })
  assert.equal(a.size(), 0)
  for (let i = 0; i < 25; i++) a.add('phone', sanitizeTrace(goodTrace({ url: `/n${i}` })), 1000 + i)
  assert.equal(a.size(), 20)
  assert.deepEqual(a.list().map(e => e.trace.url), Array.from({ length: 20 }, (_, i) => `/n${i + 5}`))
  assert.equal(a.list()[19].at, 1024)
  assert.equal(a.list()[0].who, 'phone')
  assert.ok(!fs.existsSync(file + '.tmp'), 'the temp file is renamed away')
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const b = createTapTraces({ file })
  assert.deepEqual(b.list(), a.list())
  assert.equal(createTapTraces({ file, max: 3 }).size(), 3, 'a smaller max trims on load')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 50))
  assert.equal(createTapTraces({ file }).size(), 0, 'torn file')
  fs.writeFileSync(file, JSON.stringify({ v: 1, traces: [{ at: 1, who: 'p', trace: { steps: 'bad' } }, null, 5, { at: 2, who: 'p', trace: goodTrace() }] }))
  assert.equal(createTapTraces({ file }).size(), 1, 'bad entries are skipped')
  assert.equal(createTapTraces({ file: path.join(dir, 'nope.json') }).size(), 0)
  assert.equal(createTapTraces({ max: 2 }).add('p', sanitizeTrace(goodTrace())).who, 'p', 'works without a file')
})

test('createTapTraces: a write failure is logged, not thrown', () => {
  const dir = tmpDir('mesh-taptrace-')
  const blocker = path.join(dir, 'file')
  fs.writeFileSync(blocker, 'x')
  const logs = []
  const t = createTapTraces({ file: path.join(blocker, 'sub', 'taptrace.json'), logger: (c, m) => logs.push(m) })
  assert.doesNotThrow(() => t.add('p', sanitizeTrace(goodTrace())))
  assert.equal(t.size(), 1)
  assert.match(logs[0], /tap trace not written/)
})

// ---- hub routes ----

test('route auth: no cookie/token/session fails, the tailnet listener has no phone route, a non-chat session is refused', async () => {
  const x = await setup()
  try {
    const { h, headers } = x
    assert.equal((await h.call('phone', 'POST', '/v1/chat/taptrace', { session: 'mobile', trace: goodTrace() })).status, 401, 'no session token')
    assert.equal((await h.call('phone', 'POST', '/v1/chat/taptrace', { session: 'mobile', trace: goodTrace() }, { 'x-mesh-token': 'wrong', 'x-mesh-session-id': headers['x-mesh-session-id'] })).status, 401, 'bad token')
    assert.equal((await h.call('phone', 'POST', '/v1/chat/taptrace', { session: 'other', trace: goodTrace() }, headers)).status, 404, 'a session the phone has not registered')
    assert.equal((await h.call('phone', 'POST', '/v1/chat/taptrace', { session: '../x', trace: goodTrace() }, headers)).status, 400)
    assert.equal((await h.call('phone', 'POST', '/v1/chat/taptrace', { trace: goodTrace() }, headers)).status, 400, 'no session')
    assert.equal((await h.call('phone', 'POST', '/v1/chat/taptrace', { session: 'mobile', trace: goodTrace() }, { ...headers, origin: 'https://evil.test' })).status, 403, 'CSRF: a foreign origin')
    assert.equal((await h.call('phone', 'GET', '/v1/chat/taptrace?session=mobile')).status, 401)
    assert.equal((await h.call('phone', 'GET', '/v1/chat/taptrace?session=mobile', undefined, { 'x-mesh-token': 'wrong' })).status, 401)
    // a plain MCP session of another node cannot use it, and the tailnet listener does not serve the route at all
    const pc = await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-pc' })
    const pcHeaders = hdr(pc.body)
    assert.equal((await h.call('mac', 'POST', '/v1/chat/taptrace', { session: 'dev', trace: goodTrace() }, pcHeaders)).status, 404)
    assert.equal((await h.call('mac', 'GET', '/v1/chat/taptrace?session=dev', undefined, pcHeaders)).status, 404)
    const plain = await h.call('phone', 'POST', '/v1/register', { session: 'plain', session_id: 'sid-plain' })
    assert.equal((await fetch(h.url + '/v1/chat/taptrace', { method: 'POST', headers: { 'x-test-node': 'phone', 'content-type': 'application/json', ...hdr(plain.body) }, body: JSON.stringify({ session: 'plain', trace: goodTrace() }) })).status, 404, 'tailnet listener, even with a valid token')
    // the phone node's own non-chat session over the phone origin: refused
    assert.equal((await h.call('phone', 'POST', '/v1/chat/taptrace', { session: 'plain', trace: goodTrace() }, hdr(plain.body))).status, 403)
    assert.equal((await x.get()).body.traces.length, 0, 'nothing was stored by any refused call')
  } finally { await x.h.stop() }
})

test('POST validates the shape: 400 bad_trace; nothing stored; 413 above 8 KiB', async () => {
  const x = await setup()
  try {
    for (const bad of [undefined, null, 'x', 5, [], { steps: 'no' }, { steps: {} }, { steps: [null] }, { steps: [{ k: 1 }] }, { steps: [{ w: 'page' }] }, { app: 'x' }]) {
      const r = await x.post(bad)
      assert.equal(r.status, 400, JSON.stringify(bad))
      assert.equal(r.body.error, 'bad_trace')
    }
    assert.equal((await x.get()).body.traces.length, 0)
    const big = await x.post(goodTrace({ steps: Array.from({ length: 100 }, (_, i) => step('k' + i, true, 'dd '.repeat(30))) }))
    assert.equal(big.status, 413, 'a 100-step trace with long details is above the cap')
    assert.equal((await x.get()).body.traces.length, 0)
    const ok = await x.post(goodTrace({ steps: Array.from({ length: 100 }, (_, i) => step('k' + i, true, '')) }))
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.stored, 1)
  } finally { await x.h.stop() }
})

test('POST stores a sanitized trace, replies { ok, stored }, GET returns it newest last; control chars and secrets are gone from the reply, the file and the journal', async () => {
  const dataDir = tmpDir('mesh-tt-hub-')
  const x = await setup({ dataDir })
  try {
    const secrets = ['https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bHunLongPushTokenValue', 'Z'.repeat(64), 'eyJhbGciOiJIUzI1NiJ9.' + 'a'.repeat(40) + '.sig', 'Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFy==']
    const trace = goodTrace({
      href: '/chat#/asks/abcdefghijklmnopqrstuvwx\u0000\u001b[2J',
      steps: [step('start', true, 'line1\nline2\u0007\u0000 ' + secrets.join(' | ')), step('send', false, 'p256dh=' + 'B'.repeat(87) + ' auth=' + secrets[0])],
      sw: { id: 'swid', app: '2026-10-23-3', t0: 900, url: '/chat#/asks/abcdefghijklmnopqrstuvwx', tag: 'ask:abcdefghijklmnopqrstuvwx', steps: [step('click', true, 'tap', 'sw', 950), step('focus', false, secrets[0], 'sw', 960)] },
      extra: 'dropped',
    })
    const r = await x.post(trace)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(r.body, { ok: true, stored: 1 })
    const g = await x.get()
    assert.equal(g.status, 200)
    assert.equal(g.body.traces.length, 1)
    const e = g.body.traces[0]
    assert.equal(e.who, 'phone')
    assert.ok(Math.abs(e.at - Date.now()) < 5000)
    assert.equal(e.trace.extra, undefined)
    assert.equal(e.trace.url, '/chat#/asks/abcdefghijklmnopqrstuvwx', 'the ask id survives')
    assert.equal(e.trace.steps[0].d.includes('\n'), false)
    assert.equal(e.trace.steps[0].d.includes('[url]'), true)
    assert.equal(e.trace.steps[0].d.includes('[redacted]'), true)
    const file = fs.readFileSync(path.join(dataDir, 'taptrace.json'), 'utf8')
    const journal = x.lines.join('\n')
    const audit = fs.readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8')
    const ctrl = new RegExp('[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + String.fromCharCode(127) + ']')
    for (const text of [JSON.stringify(g.body), file, journal, audit]) {
      for (const s of [...secrets, 'B'.repeat(87), 'fcm.googleapis.com', 'dQw4w9WgXcQ', 'APA91b']) assert.ok(!text.includes(s.slice(0, 30)), `leaked ${s.slice(0, 20)}`)
    }
    assert.ok(!ctrl.test(JSON.parse(file).traces[0].trace.href), 'no control chars in the stored href')
    const tapLine = x.lines.find(l => l.includes('tap trace'))
    assert.ok(!ctrl.test(tapLine), 'no control chars in the journal line')
    assert.ok(!ctrl.test(e.trace.href + e.trace.steps.map(s => s.d).join('')), 'no control chars in the stored text')
  } finally { await x.h.stop() }
})

test('audit entry: who phone:<node>, action tap.trace, target the tap url, result <= 180 naming the last step, the first failure and the sw presence; the phone can read it', async () => {
  const dataDir = tmpDir('mesh-tt-hub-')
  const x = await setup({ dataDir })
  try {
    await x.post(goodTrace({
      steps: [step('start'), step('pending-read', false, 'err'), step('send', true)],
      sw: { id: 'i', t0: 1, url: '/chat#/asks/zzz', tag: 't', steps: [step('click', true, '', 'sw'), step('focus', false, 'x', 'sw')] },
    }))
    const entries = fs.readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.action === 'tap.trace')
    assert.equal(entries.length, 1)
    assert.equal(entries[0].who, 'phone:phone')
    assert.equal(entries[0].target, '/chat#/asks/abcdefghijklmnopqrstuvwx')
    assert.equal(entries[0].result, 'last=page:send first-fail=page:pending-read sw=yes')
    assert.ok(entries[0].result.length <= 180)
    // without a page url the sw url is the target; a trace without either has an empty target
    await x.post(goodTrace({ url: '', sw: { id: 'i', t0: 1, url: '/chat#/asks/zzz', tag: 't', steps: [] } }))
    await x.post(goodTrace({ url: '' }))
    const all = fs.readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.action === 'tap.trace')
    assert.deepEqual(all.map(e => e.target), ['/chat#/asks/abcdefghijklmnopqrstuvwx', '/chat#/asks/zzz', ''])
  } finally { await x.h.stop() }
})

test('journal: one "tap trace" line per report, compact and <= 1.5 KB even for a huge trace', async () => {
  const x = await setup()
  try {
    await x.post(goodTrace())
    const small = x.lines.filter(l => l.includes('tap trace'))
    assert.equal(small.length, 1)
    assert.match(small[0], /^meshd: tap trace app=2026-10-23-3 worker=2026-10-23-3 url=\/chat#\/asks\/abcdefghijklmnopqrstuvwx standalone=true vis=visible href=\/chat#\/ steps: page:start\+@\+0 page:pending-read\+found age=800@\+100 page:apply\+hash@\+200$/)
    const steps = n => Array.from({ length: n }, (_, i) => step('s' + i, i % 3 ? true : false, 'dd '.repeat(10), 'page', 1000 + i))
    const r = await x.post(goodTrace({ steps: steps(50), sw: { id: 'i', t0: 1000, url: '/x', tag: 't', steps: steps(20).map(s => ({ ...s, w: 'sw' })) } }))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const lines = x.lines.filter(l => l.includes('tap trace'))
    assert.equal(lines.length, 2)
    assert.ok(Buffer.byteLength(lines[1]) <= 1500 + 'meshd: '.length, String(Buffer.byteLength(lines[1])))
    assert.ok(Buffer.byteLength(lines[1]) > 500, 'but not empty')
    assert.ok(!lines[1].includes('\n'))
  } finally { await x.h.stop() }
})

test('persistence: the file is created (0600), a restarted hub on the same data dir serves the earlier traces, and the last 20 are kept oldest first', async () => {
  const dataDir = tmpDir('mesh-tt-hub-')
  let x = await setup({ dataDir })
  try {
    for (let i = 0; i < 23; i++) assert.equal((await x.post(goodTrace({ url: `/chat#/n${i}` }))).status, 200)
    const file = path.join(dataDir, 'taptrace.json')
    assert.ok(fs.existsSync(file))
    assert.ok(!fs.existsSync(file + '.tmp'))
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    const before = (await x.get()).body.traces
    assert.equal(before.length, 20)
    assert.deepEqual(before.map(e => e.trace.url), Array.from({ length: 20 }, (_, i) => `/chat#/n${i + 3}`), 'newest last')
    assert.equal((await x.post(goodTrace())).body.stored, 20, 'stored is capped at 20')
    await x.h.stop()
    x = await setup({ dataDir, headers: x.headers })
    const after = (await x.get()).body.traces
    assert.equal(after.length, 20)
    assert.deepEqual(after.slice(0, 19).map(e => e.trace.url), before.slice(1).map(e => e.trace.url), 'the earlier ones, in order, after a restart')
    assert.equal(after[19].trace.url, '/chat#/asks/abcdefghijklmnopqrstuvwx')
    assert.equal((await x.post(goodTrace({ url: '/chat#/after' }))).body.stored, 20)
    assert.equal((await x.get()).body.traces[19].trace.url, '/chat#/after')
  } finally { await x.h.stop() }
})

test('a torn taptrace.json does not stop the hub', async () => {
  const dataDir = tmpDir('mesh-tt-hub-')
  fs.writeFileSync(path.join(dataDir, 'taptrace.json'), '{"v":1,"traces":[{"at":')
  const x = await setup({ dataDir })
  try {
    assert.equal((await x.get()).body.traces.length, 0)
    assert.equal((await x.post(goodTrace())).body.stored, 1)
  } finally { await x.h.stop() }
})
