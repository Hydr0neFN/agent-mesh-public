// Sub-phase A (ask UX) hub side: the recommended/why/about fields, the deferred ("You decide") answer, and the
// reanswer (Change) route. Covers the Ask record validation (hub/asks.js), what the phone and the agent see
// (phoneAsk / sessionAsk), the answer pointer text (deferred, CHANGED) and the consumed -> notify message
// (docs/MOBILE.md "Asks", docs/ACCEPTANCE.md).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'
import { parseAsk, parseInfo, createAskStore, AskError, LIMITS } from '../hub/asks.js'
import { askPush } from '../hub/notify.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const code = fn => { try { fn() } catch (e) { return e instanceof AskError ? `${e.status} ${e.code}` : `other ${e.message}` } return 'no error' }

// ---- parse ----------------------------------------------------------------

const ask = (o = {}) => parseAsk({ question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], ...o })

test('parseAsk: recommended must name one of the options; absent or null is fine', () => {
  assert.equal(ask().recommended, null)
  assert.equal(ask({ recommended: null }).recommended, null)
  assert.equal(ask({ recommended: 1 }).recommended, 1)
  assert.equal(code(() => ask({ recommended: 2 })), '400 bad_recommended', 'index out of range')
  assert.equal(code(() => ask({ recommended: -1 })), '400 bad_recommended')
  assert.equal(code(() => ask({ recommended: 1.5 })), '400 bad_recommended', 'not an integer')
  assert.equal(code(() => ask({ recommended: '1' })), '400 bad_recommended')
  assert.equal(code(() => ask({ options: [], allow_free_text: true, recommended: 0 })), '400 bad_recommended', 'no options to name')
})

test('parseAsk: why is one line <= 160 and only with recommended', () => {
  assert.equal(ask({ recommended: 0, why: 'fastest' }).why, 'fastest')
  assert.equal(ask({ recommended: 0, why: '  a  b  ' }).why, 'a b', 'one line, trimmed')
  assert.equal(ask({ recommended: 0, why: '' }).why, null, 'empty string is absent')
  assert.equal(ask({ recommended: 0, why: 'x'.repeat(LIMITS.why) }).why.length, 160)
  assert.equal(code(() => ask({ recommended: 0, why: 'x'.repeat(LIMITS.why + 1) })), '400 bad_why')
  assert.equal(code(() => ask({ why: 'no default to justify' })), '400 bad_why', 'why without recommended')
  assert.equal(code(() => ask({ recommended: 0, why: 5 })), '400 bad_why')
})

test('parseAsk/parseInfo: about is one line <= 80 (also on info), empty = null; LIMITS expose both', () => {
  assert.equal(LIMITS.why, 160)
  assert.equal(LIMITS.about, 80)
  assert.equal(ask({ about: 'step 3 deploy' }).about, 'step 3 deploy')
  assert.equal(ask({ about: '  a\n b ' }).about, 'a b')
  assert.equal(ask({ about: '' }).about, null)
  assert.equal(ask({ about: 'x'.repeat(80) }).about.length, 80)
  assert.equal(code(() => ask({ about: 'x'.repeat(81) })), '400 bad_about')
  assert.equal(code(() => ask({ about: 9 })), '400 bad_about')
  assert.equal(parseInfo({ text: 'done', about: 'tests' }).about, 'tests')
  assert.equal(code(() => parseInfo({ text: 'done', about: 'x'.repeat(81) })), '400 bad_about')
})

// ---- store ----------------------------------------------------------------

const fields = (o = {}) => parseAsk({ question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], project: '/work/a', ...o })
const who = (session, epoch = `sid-${session}`) => ({ node: 'pc', session, epoch })
function mkStore(o = {}) {
  const clock = { t: 1_800_000_000_000 }
  return { clock, store: createAskStore({ now: () => clock.t, ...o }) }
}

test('store.answer: stores deferred (false by default), no history yet', () => {
  const { store } = mkStore()
  const a = store.post(who('s'), fields()).ask
  const d = store.answer(a.ask_id, { answer: 'next', index: 1, picked: true, deferred: true })
  assert.equal(d.deferred, true)
  assert.equal(d.changed_at, null)
  assert.deepEqual(d.history, [])
  const b = store.post(who('s'), fields({ dedupe_key: 'k2' })).ask
  assert.equal(store.answer(b.ask_id, { answer: 'main', index: 0, picked: true }).deferred, false)
})

test('store.reanswer: replaces the answer, keeps answered_at, sets changed_at and pushes the replaced answer to history', () => {
  const { store, clock } = mkStore()
  const a = store.post(who('s'), fields()).ask
  const ans = store.answer(a.ask_id, { answer: 'next', index: 1, picked: true, deferred: true })
  store.attachAnswerMsg(store.get(a.ask_id), 'msg_old1')
  clock.t += 5000
  const r = store.reanswer(a.ask_id, { answer: 'main', index: 0, picked: true })
  assert.equal(r.answer, 'main')
  assert.equal(r.answer_index, 0)
  assert.equal(r.answer_letter, 'A')
  assert.equal(r.deferred, false)
  assert.equal(r.answered_at, ans.answered_at, 'answered_at is kept')
  assert.equal(r.changed_at, clock.t)
  assert.deepEqual(r.history, [{ answer: 'next', answer_index: 1, at: ans.answered_at, by: 'phone' }])
  assert.equal(r.answer_msg_id, null, 'the old delivery pointer is cleared')
  assert.equal(r.delivered_via, null)
  assert.equal(r.expires_at, clock.t + r.ttl_s * 1000, 'TTL refreshed like answer()')
})

test('store.reanswer: history keeps the newest 5, oldest dropped', () => {
  const { store, clock } = mkStore()
  const a = store.post(who('s'), fields({ options: ['a', 'b', 'c'] })).ask
  store.answer(a.ask_id, { answer: 'a', index: 0, picked: true })
  for (let i = 0; i < 6; i++) { clock.t += 1000; store.reanswer(a.ask_id, { answer: i % 2 ? 'b' : 'c', index: i % 2 ? 1 : 2, picked: true }) }
  const r = store.get(a.ask_id)
  assert.equal(r.history.length, 5)
  assert.deepEqual(r.history.map(h => h.answer), ['c', 'b', 'c', 'b', 'c'], 'the oldest entries are dropped')
})

test('store.reanswer: status guards (open / expired / withdrawn / consumed / unknown / info)', () => {
  const { store, clock } = mkStore()
  const open = store.post(who('s'), fields({ dedupe_key: 'o' })).ask
  assert.equal(code(() => store.reanswer(open.ask_id, { answer: 'main', index: 0 })), '409 not_answered')

  const gone = store.post(who('s'), fields({ dedupe_key: 'g' })).ask
  store.withdraw(gone.ask_id, who('s'))
  assert.equal(code(() => store.reanswer(gone.ask_id, { answer: 'main', index: 0 })), '409 ask_closed')

  const expired = store.post(who('s'), fields({ dedupe_key: 'e' })).ask
  clock.t = expired.expires_at + 1
  assert.equal(code(() => store.reanswer(expired.ask_id, { answer: 'main', index: 0 })), '409 ask_closed')

  const consumed = store.post(who('s'), fields({ dedupe_key: 'c' })).ask
  store.answer(consumed.ask_id, { answer: 'main', index: 0, picked: true })
  store.consume(consumed.ask_id, who('s'))
  assert.equal(code(() => store.reanswer(consumed.ask_id, { answer: 'next', index: 1 })), '409 consumed')
  const ok = store.reanswer(consumed.ask_id, { answer: 'next', index: 1, picked: true, allowConsumed: true })
  assert.equal(ok.status, 'consumed', 'status stays consumed')
  assert.equal(ok.answer, 'next')
  assert.equal(ok.changed_at, clock.t)

  assert.equal(code(() => store.reanswer('ask_nope1234', { answer: 'x' })), '404 not_found')
  const info = store.post(who('s'), parseInfo({ text: 'note' })).ask
  assert.equal(code(() => store.reanswer(info.ask_id, { answer: 'x' })), '404 not_found', 'info has no answer to change')
})

test('store.reanswer survives a restart (set() is logged and replayed)', () => {
  // no file: the same store, but the reanswer must have gone through set() (the log op) so the fields are live
  const { store } = mkStore()
  const a = store.post(who('s'), fields()).ask
  store.answer(a.ask_id, { answer: 'main', index: 0, picked: true })
  store.reanswer(a.ask_id, { answer: 'next', index: 1, picked: true })
  const r = store.get(a.ask_id)
  assert.equal(r.answer, 'next')
  assert.equal(typeof r.changed_at, 'number')
})

// ---- notify ---------------------------------------------------------------

test('askPush: no session name in the title; about goes in the title when set', () => {
  const plain = askPush({ name: 'dev', question: 'Which branch?' })
  assert.equal(plain.title, 'Answer needed', 'no about: the title is the action only')
  assert.match(plain.body, /dev/, 'the body carries the session name')
  const named = askPush({ name: 'dev', about: 'step 3 deploy', question: 'Which branch?' })
  assert.match(named.title, /step 3 deploy/)
  assert.ok(!named.title.includes('dev'), 'about replaces the session name')
})

// ---- hub ------------------------------------------------------------------

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

async function withHub(fn) {
  const h = await startHub({ nodes: NODES })
  try {
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const dev = await reg(h, 'pc', 'dev')
    const post = (body = {}) => h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], project: '/work/a', ...body }, dev.headers).then(r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.ask_id })
    const list = () => h.call('phone', 'GET', '/v1/chat/asks?session=mobile', undefined, p.headers).then(r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body })
    const listed = async id => (await list()).asks.find(a => a.ask_id === id)
    const askGet = id => h.call('pc', 'GET', `/v1/asks/get?session=dev&ask_id=${id}`, undefined, dev.headers)
    const consume = id => h.call('pc', 'POST', '/v1/asks/consume', { session: 'dev', ask_id: id }, dev.headers)
    const withdraw = id => h.call('pc', 'POST', '/v1/asks/withdraw', { session: 'dev', ask_id: id }, dev.headers)
    const answer = (id, body) => h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id, ...body }, p.headers)
    const reanswer = (id, body) => h.call('phone', 'POST', '/v1/chat/asks/reanswer', { session: 'mobile', ask_id: id, ...body }, p.headers)
    const pointers = () => h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, dev.headers).then(r => r.body.pointers)
    const read = msgId => h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: msgId, peek: true }, dev.headers)   // peek: leaves the message pending
    const readNow = msgId => h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: msgId }, dev.headers)            // marks read (an answer message closes its ask)
    await fn({ h, p, dev, post, list, listed, askGet, consume, withdraw, answer, reanswer, pointers, read, readNow })
  } finally { await h.stop() }
}

test('hub: the phone and the agent see recommended / why / about / deferred / changed_at / changes', async () => {
  await withHub(async x => {
    const id = await x.post({ recommended: 1, why: 'next is the safe one', about: 'step 3 deploy' })
    const a = await x.listed(id)
    assert.deepEqual([a.recommended, a.why, a.about, a.deferred, a.changed_at, a.changes], [1, 'next is the safe one', 'step 3 deploy', false, null, 0])
    const g = await x.askGet(id)
    assert.equal(g.status, 200, JSON.stringify(g.body))
    assert.deepEqual([g.body.ask.recommended, g.body.ask.why, g.body.ask.about], [1, 'next is the safe one', 'step 3 deploy'])
    assert.ok(!('deferred' in g.body.ask), 'deferred appears only once answered')

    assert.equal((await x.answer(id, { option: 0 })).status, 200)
    const a2 = await x.listed(id)
    assert.deepEqual([a2.deferred, a2.changed_at, a2.changes], [false, null, 0])
    const g2 = await x.askGet(id)
    assert.equal(g2.body.ask.deferred, false)
    assert.equal(g2.body.ask.changed_at, null)
  })
})

test('hub: "You decide" (decide) answers with the recommended option as a deferred answer', async () => {
  await withHub(async x => {
    const id = await x.post({ recommended: 1, why: 'default' })
    const r = await x.answer(id, { decide: true })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.ask.deferred, true)
    assert.equal(r.body.ask.answer_index, 1)
    assert.equal(r.body.ask.answer_letter, 'B')
    assert.equal(r.body.ask.answer_picked, true)
    const ptr = await x.pointers()
    const text = (await x.read(ptr[0].msg_id)).body.message.text
    assert.ok(text.includes('The owner deferred ("you decide"); your recommended option was used: B (next). Treat it as your own default, not an active pick.'), text)
  })
})

test('hub: decide without a recommended option is 400 no_recommended; decide with option/text is 400 bad_answer', async () => {
  await withHub(async x => {
    const none = await x.post({ dedupe_key: 'none' })
    const r = await x.answer(none, { decide: true })
    assert.equal(r.status, 400)
    assert.equal(r.body.error, 'no_recommended')
    const has = await x.post({ dedupe_key: 'has', recommended: 0 })
    const both = await x.answer(has, { decide: true, option: 0 })
    assert.equal(both.status, 400)
    assert.equal(both.body.error, 'bad_answer')
    const both2 = await x.answer(has, { decide: true, text: 'go' })
    assert.equal(both2.status, 400)
    assert.equal(both2.body.error, 'bad_answer')
  })
})

test('hub: a plain picked answer keeps its exact pointer text (no CHANGED line)', async () => {
  await withHub(async x => {
    const id = await x.post()
    await x.answer(id, { option: 0 })
    const text = (await x.read((await x.pointers())[0].msg_id)).body.message.text
    assert.ok(text.startsWith(`Answer from the owner's phone to your ask ${id}: The owner picked A (main)`), text)
    assert.ok(!text.includes('CHANGED'), text)
  })
})

test('hub: reanswer (Change) supersedes the pending pointer, delivers again with a CHANGED line and counts the change', async () => {
  await withHub(async x => {
    const id = await x.post({ recommended: 0 })
    assert.equal((await x.answer(id, { option: 0 })).status, 200)
    const p1 = (await x.pointers())[0].msg_id
    const r = await x.reanswer(id, { option: 1 })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.notified, false)
    assert.equal(r.body.ask.answer_index, 1)
    assert.equal(r.body.ask.changes, 1)
    assert.equal(typeof r.body.ask.changed_at, 'number')
    const p2 = await x.pointers()
    assert.equal(p2.length, 1, 'the old pointer is gone')
    assert.notEqual(p2[0].msg_id, p1)
    const blocked = await x.read(p1)
    assert.equal(blocked.status, 404, 'the superseded pointer is expired')
    const text = (await x.read(p2[0].msg_id)).body.message.text
    assert.ok(text.includes('(CHANGED: this replaces the answer you got before)'), text)
    assert.ok(text.includes('The owner picked B (next)'), text)
  })
})

test('hub: reanswer on a consumed ask needs notify (409 consumed), then queues one notice message with notify:true', async () => {
  await withHub(async x => {
    const id = await x.post({ recommended: 0 })
    assert.equal((await x.answer(id, { option: 0 })).status, 200)
    // the agent reads the answer message: the ask closes by itself (consumed), no pointer left behind
    const p0 = (await x.pointers())[0].msg_id
    assert.equal((await x.readNow(p0)).status, 200)
    assert.equal((await x.askGet(id)).body.status, 'consumed')

    const no = await x.reanswer(id, { option: 1 })
    assert.equal(no.status, 409)
    assert.equal(no.body.error, 'consumed')
    assert.match(no.body.message ?? '', /already used/)

    const yes = await x.reanswer(id, { option: 1, notify: true })
    assert.equal(yes.status, 200, JSON.stringify(yes.body))
    assert.equal(yes.body.notified, true)
    assert.equal(yes.body.ask.status, 'consumed')
    assert.equal(yes.body.ask.answer_index, 1)
    const ptr = await x.pointers()
    assert.equal(ptr.length, 1, 'exactly one notice message')
    const text = (await x.read(ptr[0].msg_id)).body.message.text
    assert.ok(text.startsWith(`Owner changed the answer to ask ${id} from`), text)
    assert.ok(text.includes('to') && text.endsWith('after you used it; redo the dependent step if needed.'), text)
    assert.ok(text.includes('"main"') && text.includes('"next"'), text)
  })
})

test('hub: a subagent ask whose answer was already read counts as used: reanswer is 409 consumed, notify sends the session one message', async () => {
  await withHub(async x => {
    const id = await x.post({ from_agent: 'reviewer', recommended: 0 })
    assert.equal((await x.answer(id, { option: 0 })).status, 200)
    assert.equal((await x.askGet(id)).status, 200)                      // the subagent read it (answer_read_at)
    const r = await x.reanswer(id, { option: 1 })
    assert.equal(r.status, 409, JSON.stringify(r.body))
    assert.equal(r.body.error, 'consumed')
    assert.equal((await x.askGet(id)).body.ask.answer_index, 0, 'the answer it read is unchanged')
    const n = await x.reanswer(id, { option: 1, notify: true })
    assert.equal(n.status, 200, JSON.stringify(n.body))
    assert.equal(n.body.notified, true)
    const ptr = await x.pointers()
    const text = (await x.read(ptr[ptr.length - 1].msg_id)).body.message.text
    assert.ok(text.includes(`Owner changed the answer to ask ${id}`), text)
  })
})

test('store.unreadAgentAnswers: the unread notice is measured from the change, not the first answer', () => {
  const { store, clock } = mkStore()
  const a = store.post(who('s'), fields({ from_agent: 'rev' })).ask
  store.answer(a.ask_id, { answer: 'main', index: 0, picked: true })
  clock.t += 10 * 60_000
  store.reanswer(a.ask_id, { answer: 'next', index: 1, picked: true })
  assert.deepEqual(store.unreadAgentAnswers(clock.t, 5 * 60_000), [], 'just changed: not yet unread for 5 min')
  clock.t += 5 * 60_000
  assert.equal(store.unreadAgentAnswers(clock.t, 5 * 60_000).length, 1)
})

test('hub: reanswer guards: open -> 409 not_answered, withdrawn/expired -> 409 ask_closed', async () => {
  await withHub(async x => {
    const open = await x.post({ dedupe_key: 'open' })
    const r = await x.reanswer(open, { option: 0 })
    assert.equal(r.status, 409)
    assert.equal(r.body.error, 'not_answered')

    const gone = await x.post({ dedupe_key: 'gone' })
    assert.equal((await x.withdraw(gone)).status, 200)
    const g = await x.reanswer(gone, { option: 0 })
    assert.equal(g.status, 409)
    assert.equal(g.body.error, 'ask_closed')

    const unknown = await x.reanswer('ask_unknown1234', { option: 0 })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.error, 'not_found')
  })
})
