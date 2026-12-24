// Short lock-screen text for every push kind (hub/notify.js): title <= 40, body <= 90, one line.
// The policy itself is test/notify.test.js; this pins the composed text, the clip helpers and the hub's ask push.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { startHub } from './helpers.js'
import { decryptPayload } from '../hub/push.js'
import { createNotifier, clipText, shortName, pushTitle, pushBody, askPush, TITLE_MAX, BODY_MAX } from '../hub/notify.js'

const S = 1000
const A = 'n/mobile'
const sleep = ms => new Promise(r => setTimeout(r, ms))

function rig({ windowMs = 10 * S } = {}) {
  const r = { t: 1_000_000_000, sent: [], timers: [] }
  r.n = createNotifier({
    now: () => r.t, windowMs,
    send: (phone, msg) => r.sent.push({ phone, ...msg }),
    setTimer: (fn, delay) => { const tm = { fn, delay, cleared: false, fired: false }; r.timers.push(tm); return tm },
    clearTimer: tm => { tm.cleared = true },
  })
  r.fire = () => { for (const tm of r.timers) if (!tm.cleared && !tm.fired) { tm.fired = true; tm.fn() } }
  r.one = fn => { fn(); r.fire(); return r.sent.at(-1) }
  return r
}

const single = msg => {
  assert.ok(!/[\r\n]/.test(msg.title), `title is one line: ${JSON.stringify(msg.title)}`)
  assert.ok(!/[\r\n]/.test(msg.body), `body is one line: ${JSON.stringify(msg.body)}`)
  assert.ok(msg.title.length <= TITLE_MAX, `title ${msg.title.length} <= ${TITLE_MAX}: ${msg.title}`)
  assert.ok(msg.body.length <= BODY_MAX, `body ${msg.body.length} <= ${BODY_MAX}: ${msg.body}`)
}

// ---- every kind, exact text ----

test('every kind: action-only title, body starts with shortName (report/unread keep detail), tag and url unchanged', () => {
  const needs = rig()
  assert.deepEqual(needs.one(() => needs.n.status({ key: 'pc/dev', prev: 'busy', status: 'waiting', label: 'input needed', phones: [A] })),
    { phone: A, title: 'Needs you', body: 'dev', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev' })

  const fin = rig()
  assert.deepEqual(fin.one(() => fin.n.status({ key: 'pc/dev', prev: 'busy', status: 'idle', busySince: fin.t - 70 * S, phones: [A], lastText: () => 'all done' })),
    { phone: A, title: 'Finished', body: 'dev', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev' })

  const rep = rig()
  assert.deepEqual(rep.one(() => rep.n.report({ id: 'rep_1', key: 'pc/dev', name: 'planner', title: 'Morning report', body: 'All green.', phones: [A] })),
    { phone: A, title: 'New report', body: 'planner - Morning report', tag: 'report:rep_1', url: '/chat#/reports/rep_1' })

  const unr = rig()
  assert.deepEqual(unr.one(() => unr.n.unread({ key: 'pc/dev', body: 'message m1 from pc/dev: nobody read it', phones: [A] })),
    { phone: A, title: 'Message unread', body: 'dev - from pc/dev: nobody read it', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev' })
  assert.deepEqual(unr.one(() => unr.n.unread({ key: 'pc/dev', body: '', phones: [A] })),
    { phone: A, title: 'Message unread', body: 'dev', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev' })

  const mes = rig()
  assert.deepEqual(mes.one(() => mes.n.message({ phone: A, peer: 'pc/dev', text: 'Build is green.', notify: true })),
    { phone: A, title: 'New message', body: 'dev', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev' })

  assert.deepEqual(askPush({ name: 'dev', question: 'Which branch?', askId: 'ask_1' }),
    { title: 'Answer needed', body: 'dev', tag: 'ask:ask_1', url: '/chat#/asks/ask_1' })
  assert.deepEqual(askPush({ name: 'dev', question: 'Which branch?', askId: 'ask_1', again: true }),
    { title: 'Still needs answer', body: 'dev', tag: 'ask:ask_1', url: '/chat#/asks/ask_1' })
  assert.deepEqual(askPush({ name: 'dev', about: 'deploy prod', question: 'Which branch?', askId: 'ask_1' }),
    { title: 'Answer needed: deploy prod', body: 'dev', tag: 'ask:ask_1', url: '/chat#/asks/ask_1' })

  for (const msg of [needs.sent[0], fin.sent[0], rep.sent[0], unr.sent[0], mes.sent[0], askPush({ name: 'dev', question: 'Which branch?', askId: 'ask_1' })]) single(msg)
})

// ---- worst cases ----

test('worst cases: long name, hash suffix, 500-char texts, newlines: single line, title <= 40 with the action intact, body <= 90 with "…"', () => {
  const longName = 'x'.repeat(60)
  const veryLongName = 'v'.repeat(120)
  const fin = rig()
  const f = fin.one(() => fin.n.status({ key: `pc/${longName}`, prev: 'busy', status: 'idle', busySince: fin.t - 70 * S, phones: [A], lastText: () => 'y'.repeat(500) }))
  single(f)
  assert.equal(f.title, 'Finished')
  assert.equal(f.body, longName)

  const fLong = rig()
  const fl = fLong.one(() => fLong.n.status({ key: `pc/${veryLongName}`, prev: 'busy', status: 'idle', busySince: fLong.t - 70 * S, phones: [A], lastText: () => 'done' }))
  single(fl)
  assert.ok(fl.body.endsWith('…'), 'a name over BODY_MAX is clipped')

  const hashed = rig()
  const h = hashed.one(() => hashed.n.status({ key: 'pc/Proj-deb60dae', prev: 'busy', status: 'idle', busySince: hashed.t - 70 * S, phones: [A], lastText: () => 'done' }))
  assert.equal(h.title, 'Finished')
  assert.equal(h.body, 'Proj', 'the hub hash suffix is dropped')
  single(h)

  const rep = rig()
  const r = rep.one(() => rep.n.report({ id: 'rep_2', key: 'pc/dev', name: longName, title: 'T'.repeat(500), body: 'b'.repeat(500), phones: [A] }))
  single(r)
  assert.equal(r.title, 'New report')
  assert.ok(r.body.startsWith(longName + ' - '), r.body)
  assert.ok(r.body.endsWith('…'), 'the report title is clipped')

  const needs = rig()
  const n = needs.one(() => needs.n.status({ key: `pc/${veryLongName}`, prev: 'busy', status: 'waiting', label: 'L'.repeat(500), phones: [A] }))
  single(n)
  assert.ok(n.body.endsWith('…'))

  const unread = rig()
  const u = unread.one(() => unread.n.unread({ key: `pc/${veryLongName}`, body: 'U'.repeat(500), phones: [A] }))
  single(u)
  assert.equal(u.title, 'Message unread')
  assert.ok(u.body.endsWith('…'))

  const mes = rig()
  const m = mes.one(() => mes.n.message({ phone: A, peer: `pc/${veryLongName}`, text: 'line one\r\nline two\n\n' + 'z'.repeat(500), notify: true }))
  single(m)
  assert.ok(m.body.startsWith('vvvv'))
  assert.ok(m.body.endsWith('…'))

  const ask = askPush({ name: veryLongName, question: 'q'.repeat(500), askId: 'ask_2' })
  single(ask)
  assert.equal(ask.title, 'Answer needed')
  assert.ok(ask.body.endsWith('…'))

  const askAbout = askPush({ name: 'dev', about: veryLongName, question: 'q'.repeat(500), askId: 'ask_3' })
  single(askAbout)
  assert.equal(askAbout.title, `Answer needed: ${shortName(veryLongName, TITLE_MAX - 'Answer needed'.length - 2)}`)
  assert.equal(askAbout.body, 'dev')

  const again = askPush({ name: longName, question: 'q'.repeat(500), askId: 'ask_2', again: true })
  single(again)
  assert.equal(again.title, 'Still needs answer')
})

// ---- the helpers ----

test('clipText: collapse and trim, exactly max stays, max+1 gets "…", code points are never split', () => {
  assert.equal(clipText('', 10), '')
  assert.equal(clipText(null, 10), '')
  assert.equal(clipText('  a\n\n b\t c  ', 10), 'a b c')
  assert.equal(clipText('a'.repeat(10), 10), 'a'.repeat(10))
  assert.equal(clipText('b'.repeat(11), 10), 'b'.repeat(9) + '…')
  assert.equal(clipText('abc   def', 5), 'abc…', 'the space before the cut is trimmed')
  const emoji = clipText('😀'.repeat(20), 5)
  assert.equal(emoji, '😀😀…')
  assert.equal(Array.from(emoji).length, 3)
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji), 'no lone surrogate')
  assert.equal(pushBody('p'.repeat(500)), 'p'.repeat(89) + '…')
  assert.equal(pushBody(undefined), '')
})

test('shortName: drop one hash suffix, clip to 18 by default, empty -> "session"', () => {
  assert.equal(shortName(''), 'session')
  assert.equal(shortName('   '), 'session')
  assert.equal(shortName(null), 'session')
  assert.equal(shortName('Proj-deb60dae'), 'Proj')
  assert.equal(shortName('Proj-deb60dae-12345678'), 'Proj-deb60dae', 'one suffix only')
  assert.equal(shortName('Proj-DEB60DAE'), 'Proj-DEB60DAE', 'lowercase hex only')
  assert.equal(shortName('a'.repeat(18)), 'a'.repeat(18))
  assert.equal(shortName('a'.repeat(19)), 'a'.repeat(17) + '…')
  assert.equal(shortName('  two   words  '), 'two words')
  assert.equal(shortName('a'.repeat(40), 5), 'aaaa…')
})

test('pushTitle: "<Action>: <name>"; a long name shrinks, the action stays whole and the title stays <= 40', () => {
  assert.equal(pushTitle('dev', 'finished'), 'Finished: dev')
  assert.equal(pushTitle('A-problem-that-I-observed-earlier', 'finished'), 'Finished: A-problem-that-I-observed-ear…')
  const t = pushTitle('n'.repeat(60), 'still needs answer')
  assert.equal(t, 'Still needs answer: ' + shortName('n'.repeat(60), TITLE_MAX - 'Still needs answer'.length - 2))
  assert.ok(t.length <= TITLE_MAX)
  const long = pushTitle('n'.repeat(60), 'a'.repeat(25))       // an action past 20 chars: only the name shrinks
  assert.equal(long.length, TITLE_MAX)
  assert.ok(long.startsWith('A' + 'a'.repeat(24) + ': '))
  assert.equal(long, 'A' + 'a'.repeat(24) + ': ' + shortName('n'.repeat(60), TITLE_MAX - 25 - 2))
})

// ---- digests ----

test('digests: the title text stays, the body is clipped with pushBody', () => {
  const mixed = rig()
  mixed.n.status({ key: 'pc/dev', prev: 'busy', status: 'idle', busySince: mixed.t - 70 * S, phones: [A] })
  mixed.n.status({ key: 'pc/web', prev: 'busy', status: 'idle', busySince: mixed.t - 70 * S, phones: [A] })
  mixed.n.status({ key: 'pc/api', prev: 'busy', status: 'waiting', label: 'input needed', phones: [A] })
  mixed.fire()
  assert.equal(mixed.sent.length, 1)
  assert.deepEqual([mixed.sent[0].title, mixed.sent[0].body, mixed.sent[0].tag, mixed.sent[0].url], ['3 sessions: 2 finished, 1 needs you', 'dev, web, api', 'mesh-digest', '/chat'])
  single(mixed.sent[0])

  const reports = rig()
  for (const [id, title] of [['r1', 'One'], ['r2', 'Two'], ['r3', 'T'.repeat(100)]]) reports.n.report({ id, key: 'pc/dev', name: 'planner', title, body: 'x', phones: [A] })
  reports.fire()
  assert.equal(reports.sent.length, 1)
  assert.equal(reports.sent[0].title, '3 new reports')
  assert.equal(reports.sent[0].tag, 'mesh-digest')
  assert.equal(reports.sent[0].url, '/chat#/reports')
  single(reports.sent[0])
  assert.ok(reports.sent[0].body.startsWith('One, Two, T'), reports.sent[0].body)
  assert.ok(reports.sent[0].body.endsWith('…'), 'long report titles are clipped')
})

test('digests: a five-kind digest title is cut to TITLE_MAX', () => {
  const d = rig()
  d.n.status({ key: 'pc/a', prev: 'busy', status: 'idle', busySince: d.t - 70 * S, phones: [A] })
  d.n.status({ key: 'pc/b', prev: 'busy', status: 'waiting', label: 'x', phones: [A] })
  d.n.unread({ key: 'pc/c', body: 'r', phones: [A] })
  d.n.message({ phone: A, peer: 'pc/d', text: 'hi', notify: true })
  d.n.report({ id: 'r1', key: 'pc/e', name: 'e', title: 'T', body: 'b', phones: [A] })
  d.fire()
  assert.equal(d.sent.length, 1)
  assert.ok(d.sent[0].title.startsWith('5 sessions: 1 finished'), d.sent[0].title)
  single(d.sent[0])
})

// ---- the hub's blocking-ask push ----

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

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

async function askHub({ clock = { t: Date.now() } } = {}) {
  const svc = await pushService()
  const h = await startHub({ nodes: NODES, now: () => clock.t, config: { asks_renotify_s: 300 }, hubOptions: { pushOptions: { allowInsecure: true }, notifyOptions: { windowMs: 600_000 } } })
  const dev = { ...(await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })).body }
  dev.headers = hdr(dev)
  const p = { ...(await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'sid-mobile', chat: true, poll_wait_s: 0 })).body }
  p.headers = hdr(p)
  const keys = phoneKeys()
  assert.equal((await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: { endpoint: `${svc.url}/push/one`, keys: { p256dh: keys.p256dh, auth: keys.auth } } }, p.headers)).status, 200)
  const decrypt = r => JSON.parse(decryptPayload(r.body, keys.priv, keys.p256dh, keys.auth).toString())
  return { h, svc, dev, p, clock, decrypt, close: async () => { await h.stop(); await svc.close() } }
}

test('hub ask push: a blocking ask pushes "Answer needed", the name as the body; the re-notify says "Still needs answer"', async () => {
  const x = await askHub()
  try {
    const post = body => x.h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], project: '/work/a', ...body }, x.dev.headers)
    const r = await post({ blocking: true })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await x.svc.waitFor(1, 2000)
    const first = x.decrypt(x.svc.reqs[0])
    assert.equal(first.title, 'Answer needed')
    assert.equal(first.body, 'dev')
    assert.equal(first.tag, `ask:${r.body.ask_id}`)
    assert.equal(first.url, `/chat#/asks/${r.body.ask_id}`)
    single(first)

    x.clock.t += 301_000
    x.h.hub.sweep()
    await x.svc.waitFor(2, 2000)
    const again = x.decrypt(x.svc.reqs[1])
    assert.equal(again.title, 'Still needs answer')
    assert.equal(again.body, 'dev')
    assert.equal(again.tag, `ask:${r.body.ask_id}`)
    assert.equal(again.url, `/chat#/asks/${r.body.ask_id}`)
    single(again)
  } finally { await x.close() }
})
