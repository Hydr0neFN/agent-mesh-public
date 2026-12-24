// Hub wiring of the ask summarizer (hub/asksummary.js): the summary lands on the phone view, never on the session view,
// never changes risk / auto_after_s / status, never delays the POST, and its failures are only logged. Fake summarizer, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { startHub, tmpDir } from './helpers.js'
import { parseAsk, createAskStore } from '../hub/asks.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const AI = { summary: ['Pick a branch.', 'next has the new code.'], risk: 'low', llm_risk: 'low', unrated: false, model: 'dsv4', ms: 12 }

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// summarize returns `reply(ask)` (may be a promise or throw); every call is counted
function fake(reply = () => AI, enabled = () => true) {
  const f = { calls: [], enabled, summarize(ask) { f.calls.push(ask.ask_id); return reply(ask) } }
  return f
}

// A restarted hub still holds the registrations of the run before it: the headers of the first run on a dataDir are kept.
const registered = new Map()

async function withHub(summarizer, fn, { dataDir = tmpDir(), logger } = {}) {
  const h = await startHub({ nodes: NODES, dataDir, hubOptions: { summarizerOptions: { summarizer }, ...(logger ? { logger } : {}) } })
  try {
    let regs = registered.get(dataDir)
    if (!regs) {
      const p = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'sid-phone-mobile', chat: true, poll_wait_s: 0 })
      assert.equal(p.status, 200, JSON.stringify(p.body))
      const dev = await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-pc-dev' })
      assert.equal(dev.status, 200, JSON.stringify(dev.body))
      regs = { ph: { 'x-mesh-token': p.body.token, 'x-mesh-session-id': p.body.session_id }, dev: hdr(dev.body) }
      registered.set(dataDir, regs)
    }
    const post = (body = {}) => h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], project: '/work/a', ...body }, regs.dev)
    const list = async () => { const r = await h.call('phone', 'GET', '/v1/chat/asks?session=mobile', undefined, regs.ph); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.asks }
    await fn({ h, regs, post, list })
  } finally { await h.stop() }
}

// an SSE stream ({ text: what it received so far, close() })
function get(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, res => {
      const st = { text: '', close: () => { req.destroy(); res.destroy() } }
      res.on('data', c => { st.text += c })
      resolve(st)
    })
    req.on('error', reject)
  })
}

// poll the phone list until `want(ask)` holds (or a short timeout)
async function until(list, id, want) {
  for (let i = 0; i < 100; i++) {
    const a = (await list()).find(x => x.ask_id === id)
    if (a && want(a)) return a
    await new Promise(r => setTimeout(r, 10))
  }
  assert.fail(`ask ${id} did not reach the expected state`)
}

test('a. the POST is not delayed by a summarizer that never resolves', async () => {
  const s = fake(() => new Promise(() => {}))
  await withHub(s, async ({ post }) => {
    const t0 = Date.now()
    const r = await post()
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.ok(Date.now() - t0 < 2000)
    assert.deepEqual(s.calls, [r.body.ask_id], 'the summarizer was started')
  })
})

test('b. ai shows in the phone list and survives a restart (asks.jsonl replay)', async () => {
  const dataDir = tmpDir()
  const s = fake()
  let id
  await withHub(s, async ({ post, list }) => {
    id = (await post()).body.ask_id
    const a = await until(list, id, x => x.ai)
    assert.deepEqual({ ...a.ai, ms: typeof a.ai.ms }, { ...AI, ms: 'number' })
  }, { dataDir })
  await withHub(fake(() => assert.fail('no summarize on reload')), async ({ list }) => {
    assert.deepEqual((await list()).find(x => x.ask_id === id).ai, AI)
  }, { dataDir })
  assert.match(fs.readFileSync(path.join(dataDir, 'asks.jsonl'), 'utf8'), /"ai":/)
})

test('b2. an unrated summary with no lines is stored and shown on the phone', async () => {
  const failed = { summary: [], risk: 'high', llm_risk: null, unrated: true, model: 'dsv4', ms: 12 }
  await withHub(fake(() => failed), async ({ post, list }) => {
    const r = await post()
    const a = await until(list, r.body.ask_id, x => x.ai)
    assert.deepEqual(a.ai, failed)
    assert.equal(a.ai.unrated, true)
  })
})

test('c. the session view has no ai key', async () => {
  const s = fake()
  await withHub(s, async ({ h, regs, post, list }) => {
    const r = await post()
    assert.equal('ai' in r.body.ask, false)
    await until(list, r.body.ask_id, x => x.ai)
    const l = await h.call('pc', 'GET', '/v1/asks?session=dev', undefined, regs.dev)
    assert.equal(l.status, 200, JSON.stringify(l.body))
    assert.equal(l.body.asks.length, 1)
    assert.equal('ai' in l.body.asks[0], false)
    const g = await h.call('pc', 'GET', `/v1/asks/get?session=dev&ask_id=${r.body.ask_id}`, undefined, regs.dev)
    assert.equal('ai' in g.body.ask, false)
  })
})

test('d. info posts and deduped asks do not call the summarizer again', async () => {
  const s = fake()
  await withHub(s, async ({ h, regs, post, list }) => {
    const i = await h.call('pc', 'POST', '/v1/asks/info', { session: 'dev', text: 'done' }, regs.dev)
    assert.equal(i.status, 200, JSON.stringify(i.body))
    const r1 = await post()
    const r2 = await post()
    assert.equal(r2.body.existing, true)
    assert.equal(r2.body.ask_id, r1.body.ask_id)
    await until(list, r1.body.ask_id, x => x.ai)
    assert.deepEqual(s.calls, [r1.body.ask_id])
  })
})

test('e. a disabled summarizer is never called', async () => {
  const s = fake(() => assert.fail('not called'), () => false)
  await withHub(s, async ({ h, regs, post, list }) => {
    const stream = await get(h.phoneUrl + '/v1/chat/asks/stream?session=mobile', regs.ph)
    try {
      const r = await post()
      assert.equal(r.status, 200)
      await new Promise(r => setTimeout(r, 50))
      assert.deepEqual(s.calls, [])
      assert.equal((await list())[0].ai, undefined)
      assert.match(stream.text, /"event":"posted","ask":\{"ask_id":"[^"]+"/, 'the phone stream payload is unchanged')
      assert.equal(stream.text.includes('"ai"'), false)
    } finally { stream.close() }
  })
})

test('f. a rejected or throwing summarizer is only logged; the ask stays open without ai', async () => {
  const cases = [
    () => Promise.reject(new Error('boom')),
    () => { throw new Error('sync boom') },
  ]
  for (const reply of cases) {
    const logged = []
    const logger = (scope, msg) => logged.push(`${scope}: ${msg}`)
    await withHub(fake(reply), async ({ post, list }) => {
      const r = await post()
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.ask.status, 'open')
      for (let i = 0; i < 100 && !logged.length; i++) await new Promise(r => setTimeout(r, 10))
      await new Promise(r => setTimeout(r, 20))
      assert.equal((await list())[0].ai, undefined)
      assert.equal((await list())[0].status, 'open')
      const mine = logged.filter(l => l.startsWith('meshd: ask summary failed: '))
      assert.ok(mine.length >= 1, JSON.stringify(logged))
    }, { logger })
  }
})

test('g. ai never changes risk / auto_after_s / status', async () => {
  const s = fake(() => ({ ...AI, risk: 'high', llm_risk: 'high' }))
  await withHub(s, async ({ post, list }) => {
    const r = await post({ risk: 'low', recommended: 1, auto_after_s: 600 })
    const a = await until(list, r.body.ask_id, x => x.ai)
    assert.equal(a.ai.risk, 'high')
    assert.equal(a.risk, 'low')
    assert.equal(a.auto_after_s, 600)
    assert.equal(a.status, 'open')
    assert.ok(Number.isInteger(a.auto_at))
  })
})

test('g2. setAi: bad shapes and closed asks are refused and change nothing', () => {
  const clock = { t: 1_800_000_000_000 }
  const store = createAskStore({ now: () => clock.t })
  const who = { node: 'pc', session: 'dev', epoch: 'sid' }
  const a = store.post(who, parseAsk({ question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], risk: 'low', recommended: 0, auto_after_s: 600 })).ask
  const before = JSON.stringify(a)
  assert.equal(store.setAi('ask_unknown', AI), false)
  for (const bad of [null, {}, { ...AI, summary: [] }, { ...AI, summary: ['a', 'b', 'c'] }, { ...AI, summary: ['x'.repeat(161)] }, { ...AI, summary: [1] },
    { ...AI, risk: 'medium' }, { ...AI, llm_risk: 'low ' }, { ...AI, unrated: 'no' }, { ...AI, model: 'x'.repeat(41) }, { ...AI, ms: -1 }, { ...AI, ms: 1.5 }]) {
    assert.equal(store.setAi(a.ask_id, bad), false, JSON.stringify(bad))
  }
  assert.equal(JSON.stringify(a), before)
  assert.equal(JSON.stringify(a), before)
  assert.equal(store.setAi(a.ask_id, AI), true)
  assert.deepEqual(a.ai, AI)
  assert.equal(a.risk, 'low')
  assert.equal(a.auto_after_s, 600)
  assert.equal(a.status, 'open')
  store.answer(a.ask_id, { answer: 'main', index: 0 })
  assert.equal(store.setAi(a.ask_id, AI), false, 'answered ask refused')
})
