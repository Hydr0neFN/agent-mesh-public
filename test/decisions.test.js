// Decision log (hub/asks.js, hub/meshd.js, hub/chat.js): append-only decisions.jsonl,
// Row v1 schema, followed_recommended, answer_latency_s, seq across restarts, kind on ask_post,
// why / answer_index on ask_withdraw, GET /v1/decisions + decision_reader, and terminal receipt UI.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { startHub, tmpDir } from './helpers.js'
import { createAskStore, parseAsk, parseInfo, AskError, LIMITS, ASK_KINDS } from '../hub/asks.js'
import { normalizeConfig } from '../hub/meshd.js'
import { chatAppJs } from '../hub/chat.js'

const H = 3600_000
const WHO = { node: 'pc', session: 'dev', epoch: 'sid-1' }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const code = fn => { try { fn() } catch (e) { return e instanceof AskError ? `${e.status} ${e.code}` : `other ${e.message}` } return 'no error' }
const fields = (o = {}) => parseAsk({ question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], project: '/work/a', ...o })
const readRows = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l)) : [])

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

test('normalizeConfig: decision_reader defaults to false and only literal true counts', () => {
  const c = normalizeConfig({ nodes: { a: { decision_reader: true }, b: {}, c: { decision_reader: 'yes' }, d: { decision_reader: 1 } } })
  assert.deepEqual(
    [c.nodes.get('a').decision_reader, c.nodes.get('b').decision_reader, c.nodes.get('c').decision_reader, c.nodes.get('d').decision_reader],
    [true, false, false, false],
  )
})

test('parseAsk: optional kind enum and 400 bad_kind', () => {
  assert.equal(fields().ask_kind, null)
  assert.equal(fields({ kind: null }).ask_kind, null)
  for (const k of ASK_KINDS) assert.equal(fields({ kind: k }).ask_kind, k)
  for (const bad of ['', 'DEPLOY', 'unknown', 123, true, ['deploy']]) {
    assert.equal(code(() => fields({ kind: bad })), '400 bad_kind', JSON.stringify(bad))
  }
})

test('store: followed_recommended, latency, reanswer history, withdraw why/index, expiry, info, seq & replay', () => {
  const dir = tmpDir('mesh-decisions-')
  const file = path.join(dir, 'asks.jsonl')
  const decisionFile = path.join(dir, 'decisions.jsonl')
  const clock = { t: 1_800_000_000_000 }
  const open = () => createAskStore({ file, decisionFile, now: () => clock.t })
  let store = open()

  // 1. Tapped recommended -> true; latency on first answer
  const a1 = store.post(WHO, fields({ dedupe_key: 'a1', recommended: 1, why: 'safe', about: 'step 1', kind: 'deploy', blocking: true })).ask
  clock.t += 12_400
  store.answer(a1.ask_id, { answer: 'next', by: 'phone', index: 1, picked: true })
  // Reanswer carries history, latency is null, tapped other -> false
  clock.t += 5_000
  store.reanswer(a1.ask_id, { answer: 'main', by: 'phone', index: 0, picked: true })

  // 2. Deferred ("You decide") -> deferred: true, followed_recommended: null
  const a2 = store.post(WHO, fields({ dedupe_key: 'a2', recommended: 0 })).ask
  clock.t += 3_000
  store.answer(a2.ask_id, { answer: 'main', by: 'phone', index: 0, picked: true, deferred: true })

  // 3. Auto -> auto: true, followed_recommended: null
  const a3 = store.post(WHO, fields({ dedupe_key: 'a3', recommended: 1, risk: 'low', auto_after_s: 300 })).ask
  clock.t += 300_000
  store.answer(a3.ask_id, { answer: 'next', by: 'auto', index: 1, picked: true, deferred: true, auto: true })

  // 4. Free text -> followed_recommended: false
  const a4 = store.post(WHO, fields({ dedupe_key: 'a4', recommended: 0 })).ask
  clock.t += 2_000
  store.answer(a4.ask_id, { answer: 'something custom', by: 'phone', index: null, picked: false })

  // 5. Terminal withdraw with why + answer_index -> fields set, latency computed, followed_recommended computed
  const a5 = store.post(WHO, fields({ dedupe_key: 'a5', recommended: 1, kind: 'merge' })).ask
  clock.t += 7_600
  store.withdraw(a5.ask_id, WHO, { reason: 'answered_in_terminal', answer: 'use next', why: '  owner\npreferred safety  ', answer_index: 1 })
  // Idempotent repeat writes no row
  store.withdraw(a5.ask_id, WHO, { reason: 'no_longer_needed' })

  // 6. no_longer_needed withdraw -> row with that reason, latency null, followed_recommended null
  const a6 = store.post(WHO, fields({ dedupe_key: 'a6', recommended: 0 })).ask
  clock.t += 4_000
  store.withdraw(a6.ask_id, WHO)

  // 7. Open ask TTL expiry -> expired row; answered ask TTL expiry -> no row; info note -> no row
  const a7 = store.post(WHO, fields({ dedupe_key: 'a7', recommended: 0 })).ask
  const a8 = store.post(WHO, fields({ dedupe_key: 'a8', recommended: 0 })).ask
  store.answer(a8.ask_id, { answer: 'main', by: 'phone', index: 0, picked: true })
  const n1 = store.post(WHO, parseInfo({ text: 'all good' })).ask
  store.seen(n1.ask_id)
  const n2 = store.post(WHO, parseInfo({ text: 'expires' })).ask
  clock.t += 25 * H
  const expired = store.expireDue(clock.t)
  assert.ok(expired.some(x => x.ask_id === a7.ask_id))
  assert.ok(expired.some(x => x.ask_id === a8.ask_id))
  assert.ok(expired.some(x => x.ask_id === n2.ask_id))

  const rows = readRows(decisionFile)
  assert.deepEqual(rows.map(r => [r.seq, r.event, r.ask_id]), [
    [1, 'answered', a1.ask_id],
    [2, 'reanswered', a1.ask_id],
    [3, 'answered', a2.ask_id],
    [4, 'answered', a3.ask_id],
    [5, 'answered', a4.ask_id],
    [6, 'withdrawn', a5.ask_id],
    [7, 'withdrawn', a6.ask_id],
    [8, 'answered', a8.ask_id],
    [9, 'expired', a7.ask_id],
  ])

  const [r1, r2, r3, r4, r5, r6, r7, , r9] = rows
  assert.deepEqual([r1.v, r1.kind, r1.signed, r1.answer_latency_s, r1.followed_recommended], [1, 'deploy', false, 12, true])
  assert.deepEqual([r2.answer_latency_s, r2.followed_recommended, r2.history.length, r2.history[0].answer], [null, false, 1, 'next'])
  assert.deepEqual([r3.deferred, r3.followed_recommended], [true, null])
  assert.deepEqual([r4.auto, r4.deferred, r4.followed_recommended], [true, true, null])
  assert.deepEqual([r5.answer_index, r5.followed_recommended], [null, false])
  assert.deepEqual(
    [r6.withdraw_reason, r6.withdraw_answer, r6.withdraw_why, r6.withdraw_index, r6.kind, r6.answer_latency_s, r6.followed_recommended],
    ['answered_in_terminal', 'use next', 'owner preferred safety', 1, 'merge', 8, true],
  )
  assert.deepEqual([r7.withdraw_reason, r7.answer_latency_s, r7.followed_recommended], ['no_longer_needed', null, null])
  assert.deepEqual([r9.expired_reason, r9.answer_latency_s, r9.followed_recommended], ['ttl', null, null])

  // Re-creating the store from the same asks.jsonl writes no rows, and seq strictly increases
  store = open()
  assert.equal(readRows(decisionFile).length, 9, 'replay at start writes no decision rows')
  const a9 = store.post(WHO, fields({ dedupe_key: 'a9', recommended: 0 })).ask
  store.answer(a9.ask_id, { answer: 'next', by: 'phone', index: 1, picked: true })
  const rows2 = readRows(decisionFile)
  assert.equal(rows2.length, 10)
  assert.deepEqual([rows2[9].seq, rows2[9].followed_recommended], [10, false])
})

test('store.withdraw validation: why and answer_index errors', () => {
  const store = createAskStore()
  const a = store.post(WHO, fields({ dedupe_key: 'v1' })).ask
  assert.equal(code(() => store.withdraw(a.ask_id, WHO, { reason: 'no_longer_needed', why: 'reason' })), '400 bad_why')
  assert.equal(code(() => store.withdraw(a.ask_id, WHO, { reason: 'no_longer_needed', answer_index: 0 })), '400 bad_answer_index')
  assert.equal(code(() => store.withdraw(a.ask_id, WHO, { reason: 'answered_in_terminal', why: 'x'.repeat(LIMITS.why + 1) })), '400 bad_why')
  assert.equal(code(() => store.withdraw(a.ask_id, WHO, { reason: 'answered_in_terminal', why: 123 })), '400 bad_why')
  assert.equal(code(() => store.withdraw(a.ask_id, WHO, { reason: 'answered_in_terminal', answer_index: 2 })), '400 bad_answer_index')
  assert.equal(code(() => store.withdraw(a.ask_id, WHO, { reason: 'answered_in_terminal', answer_index: -1 })), '400 bad_answer_index')
  assert.equal(code(() => store.withdraw(a.ask_id, WHO, { reason: 'answered_in_terminal', answer_index: '0' })), '400 bad_answer_index')
  assert.equal(store.get(a.ask_id).status, 'open')
})

test('store: decision log write failure logs via logger and never throws', () => {
  const logs = []
  const dir = tmpDir('mesh-dec-err-')
  const badPath = path.join(dir, 'missing-subdir', 'decisions.jsonl')
  const store = createAskStore({ decisionFile: badPath, logger: (tag, msg) => logs.push([tag, msg]) })
  const a = store.post(WHO, fields()).ask
  store.answer(a.ask_id, { answer: 'main', index: 0 })
  assert.ok(logs.some(([tag, msg]) => tag === 'meshd' && msg.startsWith('decision log failed:')))
})

test('HTTP: GET /v1/decisions auth, paging (including equal ts), bad lines, missing file, audit, and MESH_DECISION_LOG=0', async () => {
  let t = 1_800_000_000_000
  const nodes = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, reader: { trust: 'read-only', decision_reader: true } }
  const h = await startHub({ nodes, now: () => t })
  try {
    const dev = await reg(h, 'pc', 'dev')
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })

    // Missing file -> empty rows for reader, 403 for non-reader (+ decisions.denied audit)
    assert.equal((await h.call('pc', 'GET', '/v1/decisions')).status, 403)
    const nonReader = await h.call('pc', 'GET', '/v1/decisions')
    assert.equal(nonReader.body.error, 'not_decision_reader')
    const denied = h.hub.audit.list(50).filter(e => e.action === 'decisions.denied')
    assert.ok(denied.length >= 2 && denied.every(e => e.who === 'pc' && e.target === '' && e.result === 'not_decision_reader'))
    for (const badAfter of ['-1', '2.5', 'abc']) {
      const r = await h.call('reader', 'GET', `/v1/decisions?after=${encodeURIComponent(badAfter)}`)
      assert.deepEqual([r.status, r.body.error], [400, 'bad_after'], badAfter)
    }
    const empty = await h.call('reader', 'GET', '/v1/decisions')
    assert.deepEqual(empty.body, { ok: true, rows: [], next_after: 0, more: false })

    // Bad kind -> 400
    const badKind = await h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'q?', dedupe_key: 'badk', kind: 'bogus' }, dev.headers)
    assert.deepEqual([badKind.status, badKind.body.error], [400, 'bad_kind'])

    // Post 3 asks and decide all 3 at the exact same timestamp t
    const post = (k, extra = {}) => h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: `Q ${k}?`, dedupe_key: k, options: ['a', 'b'], recommended: 0, kind: 'design', ...extra }, dev.headers)
    const id1 = (await post('k1')).body.ask_id
    const id2 = (await post('k2')).body.ask_id
    const id3 = (await post('k3')).body.ask_id

    await h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id1, option: 0 }, p.headers)
    await h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id2, option: 1 }, p.headers)
    const wd = await h.call('pc', 'POST', '/v1/asks/withdraw', {
      session: 'dev', ask_id: id3, reason: 'answered_in_terminal', answer: 'a', why: 'picked first', answer_index: 0,
    }, dev.headers)
    assert.equal(wd.status, 200)
    assert.deepEqual([wd.body.withdraw_why, wd.body.withdraw_index], ['picked first', 0])

    // Inject an unreadable line to verify skipping
    fs.appendFileSync(path.join(h.dataDir, 'decisions.jsonl'), 'not-json\n')

    // Page over rows with identical ts using limit=2
    const p1 = await h.call('reader', 'GET', '/v1/decisions?after=0&limit=2')
    assert.equal(p1.status, 200)
    assert.deepEqual(p1.body.rows.map(r => [r.seq, r.ts, r.ask_id]), [[1, t, id1], [2, t, id2]])
    assert.equal(p1.body.next_after, 2)
    assert.equal(p1.body.more, true)

    const p2 = await h.call('reader', 'GET', `/v1/decisions?after=${p1.body.next_after}&limit=2`)
    assert.equal(p2.status, 200)
    assert.deepEqual(p2.body.rows.map(r => [r.seq, r.ts, r.ask_id, r.withdraw_why, r.followed_recommended]), [[3, t, id3, 'picked first', true]])
    assert.equal(p2.body.next_after, 3)
    assert.equal(p2.body.more, false)

    const audits = h.hub.audit.list(50).filter(e => e.action === 'decisions.read')
    assert.deepEqual(audits.slice(0, 2).map(e => [e.who, e.result]), [['reader', '1'], ['reader', '2']])
  } finally { await h.stop() }

  // MESH_DECISION_LOG=0 disables writing
  const hOff = await startHub({ nodes, hubOptions: { env: { ...process.env, MESH_DECISION_LOG: '0' } } })
  try {
    const dev = await reg(hOff, 'pc', 'dev')
    const p = await reg(hOff, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const ask = await hOff.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Q?', dedupe_key: 'k', options: ['a'] }, dev.headers)
    await hOff.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: ask.body.ask_id, option: 0 }, p.headers)
    assert.equal(fs.existsSync(path.join(hOff.dataDir, 'decisions.jsonl')), false)
  } finally { await hOff.stop() }
})

test('store: torn line without trailing newline keeps seq unique and stays isolated', () => {
  const dir = tmpDir('mesh-dec-torn-')
  const file = path.join(dir, 'asks.jsonl')
  const decisionFile = path.join(dir, 'decisions.jsonl')
  fs.writeFileSync(
    decisionFile,
    JSON.stringify({ v: 1, seq: 1, ask_id: 'old_1', event: 'answered' }) + '\n' +
    JSON.stringify({ v: 1, seq: 2, ask_id: 'old_2', event: 'answered' }) + '\n' +
    '{"v":1,"seq":3,"ask_id":"torn',
  )
  const clock = { t: 1_800_000_000_000 }
  const open = () => createAskStore({ file, decisionFile, now: () => clock.t })
  let store = open()

  const a1 = store.post(WHO, fields({ dedupe_key: 't1' })).ask
  store.answer(a1.ask_id, { answer: 'main', by: 'phone', index: 0 })
  const a2 = store.post(WHO, fields({ dedupe_key: 't2' })).ask
  store.answer(a2.ask_id, { answer: 'next', by: 'phone', index: 1 })

  store = open()
  const a3 = store.post(WHO, fields({ dedupe_key: 't3' })).ask
  store.answer(a3.ask_id, { answer: 'main', by: 'phone', index: 0 })

  const rawLines = fs.readFileSync(decisionFile, 'utf8').split('\n').filter(l => l.trim())
  assert.equal(rawLines.length, 6)
  assert.equal(rawLines[2], '{"v":1,"seq":3,"ask_id":"torn')
  assert.throws(() => JSON.parse(rawLines[2]))
  const parsed = rawLines.filter((_, i) => i !== 2).map(l => JSON.parse(l))
  const newSeqs = parsed.slice(2).map(r => r.seq)
  assert.ok(newSeqs.every(s => s > 2))
  assert.equal(new Set(newSeqs).size, 3)
  assert.ok(newSeqs[0] < newSeqs[1] && newSeqs[1] < newSeqs[2])

  const res = store.readDecisions(0, 100)
  assert.deepEqual(res.rows.map(r => r.seq), [1, 2, ...newSeqs])
  assert.equal(res.next_after, newSeqs[2])
  assert.equal(res.more, false)
})

test('store.readDecisions: paging via byte index over 25 rows', () => {
  const dir = tmpDir('mesh-dec-page-')
  const decisionFile = path.join(dir, 'decisions.jsonl')
  const clock = { t: 1_800_000_000_000 }
  const store = createAskStore({ decisionFile, now: () => clock.t })
  for (let i = 1; i <= 25; i++) {
    const a = store.post(WHO, fields({ dedupe_key: `p${i}`, question: `Question ${i}?` })).ask
    store.answer(a.ask_id, { answer: 'main', by: 'phone', index: 0 })
  }

  const p1 = store.readDecisions(0, 10)
  assert.equal(p1.rows.length, 10)
  assert.deepEqual(p1.rows.map(r => r.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.equal(p1.next_after, 10)
  assert.equal(p1.more, true)

  const p2 = store.readDecisions(p1.next_after, 10)
  assert.equal(p2.rows.length, 10)
  assert.deepEqual(p2.rows.map(r => r.seq), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
  assert.equal(p2.next_after, 20)
  assert.equal(p2.more, true)

  const p3 = store.readDecisions(p2.next_after, 10)
  assert.equal(p3.rows.length, 5)
  assert.deepEqual(p3.rows.map(r => r.seq), [21, 22, 23, 24, 25])
  assert.equal(p3.next_after, 25)
  assert.equal(p3.more, false)

  assert.deepEqual(store.readDecisions(25, 10), { rows: [], next_after: 25, more: false })
})

test('store: decision log redacts tokens in free-text fields', () => {
  const dir = tmpDir('mesh-dec-redact-')
  const decisionFile = path.join(dir, 'decisions.jsonl')
  const clock = { t: 1_800_000_000_000 }
  const store = createAskStore({ decisionFile, now: () => clock.t })
  const secret = 'sk-' + 'a1B2c3D4'.repeat(4)

  const a1 = store.post(WHO, parseAsk({
    question: `Use ${secret}?`,
    dedupe_key: 'red1',
    options: [`opt ${secret}`, 'other'],
    about: `about ${secret}`,
  })).ask
  store.answer(a1.ask_id, { answer: `ans1 ${secret}`, by: 'phone', index: null, picked: false })
  store.reanswer(a1.ask_id, { answer: `ans2 ${secret}`, by: 'phone', index: null, picked: false })

  const a2 = store.post(WHO, fields({ dedupe_key: 'red2' })).ask
  store.withdraw(a2.ask_id, WHO, { reason: 'answered_in_terminal', answer: `wans ${secret}`, why: `wwhy ${secret}`, answer_index: 0 })

  const raw = fs.readFileSync(decisionFile, 'utf8')
  assert.ok(!raw.includes(secret), 'secret must not appear in decisions.jsonl')

  const rows = readRows(decisionFile)
  assert.equal(rows.length, 3)
  assert.equal(rows[0].question, 'Use [redacted]?')
  assert.deepEqual(rows[0].options, ['opt [redacted]', 'other'])
  assert.equal(rows[0].about, 'about [redacted]')
  assert.equal(rows[0].answer, 'ans1 [redacted]')
  assert.equal(rows[0].recommended, null)
  assert.equal(rows[1].answer, 'ans2 [redacted]')
  assert.equal(rows[1].history[0].answer, 'ans1 [redacted]')
  assert.equal(rows[2].withdraw_answer, 'wans [redacted]')
  assert.equal(rows[2].withdraw_why, 'wwhy [redacted]')
})

test('chat.js UI: askTerminal receipt shows agent: <withdraw_why> as a second line when present', () => {
  const ctx = vm.createContext({
    document: { getElementById: () => ({ addEventListener() {}, click() {}, style: {} }), title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: { addEventListener() {}, matchMedia: () => ({ matches: false }) },
    location: { hash: '', hostname: 'localhost' },
    console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: () => null, setItem() {} },
    AbortController, TextDecoder, Blob, Uint8Array,
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    // 404 like the other UI tests: a 200 '{}' makes the app's poll loop spin forever on microtasks
    fetch: async () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } }),
  })
  vm.runInContext(chatAppJs(), ctx)
  const withWhy = vm.runInContext('askReceiptHtml(' + JSON.stringify({ status: 'withdrawn', withdraw_reason: 'answered_in_terminal', withdraw_answer: 'next', withdraw_why: 'safer <x>' }) + ')', ctx)
  assert.match(withWhy, /<span class="recpt">Answered at the terminal: next<\/span>/)
  assert.match(withWhy, /<div class="askwhy">agent: safer &lt;x&gt;<\/div>/)
  const withoutWhy = vm.runInContext('askReceiptHtml(' + JSON.stringify({ status: 'withdrawn', withdraw_reason: 'answered_in_terminal', withdraw_answer: 'next' }) + ')', ctx)
  assert.equal(withoutWhy, '<span class="recpt">Answered at the terminal: next</span>')
})
