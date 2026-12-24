// A2: a resumed Claude Code tab takes the mesh name over from the live tab it resumed (newest tab wins).
//   - lib/lineage.js: classify (live holder + proof), mayWriteLineage, makeResumeChecker (fake config dirs, no real claude)
//   - lib/claude-session.js: startedAt of the registry record
//   - hub: register with supersede (the check in hub/meshd.js handleRegister)
// The MCP flow (two MCP servers, one hub) is test/identity-a2-flow.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startHub, tmpDir } from './helpers.js'
import { classify, mayWriteLineage, makeResumeChecker, FRESH_MS, RESUME_LOOK_MS, RESUME_MAX_MISSES, RESUME_GIVE_UP_MS } from '../lib/lineage.js'
import { readClaudeSession } from '../lib/claude-session.js'

// ---- classify -------------------------------------------------------------------------------

const NOW = 1_000_000
const holder = { session_id: 'old', pid: 100, cwd: '/p', updated_at: NOW - 1000, claude_started_at: 5000 }
const me = { sessionId: 'new', pid: 200, cwd: '/p', sameProjectRequired: true, startedAt: 9000, now: NOW, alive: () => true }
const proof = () => true

test('A2 classify: a live holder + proof + a strictly newer claude process -> predecessor with supersede and the chain', () => {
  const seen = []
  const r = classify(holder, { ...me, resumeOf: (sid, cwd) => { seen.push([sid, cwd]); return true } })
  assert.deepEqual(r, { predecessor: 'old', sibling: false, supersede: true, chain: ['old'] })
  assert.deepEqual(seen, [['old', '/p']])
  // the holder's own chain continues, at most 8 long
  const long = Array.from({ length: 12 }, (_, i) => `c${i}`)
  assert.deepEqual(classify({ ...holder, chain: ['older', 'oldest'] }, { ...me, resumeOf: proof }).chain, ['old', 'older', 'oldest'])
  assert.equal(classify({ ...holder, chain: long }, { ...me, resumeOf: proof }).chain.length, 8)
})

test('A2 classify: live holder without proof, or an older/equal/unknown claude start, is a sibling exactly as before', () => {
  const sib = { predecessor: null, sibling: true }
  assert.deepEqual(classify(holder, { ...me, resumeOf: () => false }), sib, 'no proof')
  assert.deepEqual(classify(holder, me), sib, 'no checker at all')
  assert.deepEqual(classify(holder, { ...me, startedAt: 4000, resumeOf: proof }), sib, 'older claude process: the old tab never takes the name back')
  assert.deepEqual(classify(holder, { ...me, startedAt: 5000, resumeOf: proof }), sib, 'equal start')
  assert.deepEqual(classify(holder, { ...me, startedAt: undefined, resumeOf: proof }), sib, 'our start unknown')
  assert.deepEqual(classify(holder, { ...me, startedAt: null, resumeOf: proof }), sib, 'our start null')
  assert.deepEqual(classify({ ...holder, claude_started_at: undefined }, { ...me, resumeOf: proof }), sib, 'the holder recorded no start')
  assert.deepEqual(classify(holder, { ...me, cwd: '/other', resumeOf: proof }), sib, 'derived name from another project')
  assert.deepEqual(classify(holder, { ...me, cwd: '/other', sameProjectRequired: false, resumeOf: proof }), { predecessor: 'old', sibling: false, supersede: true, chain: ['old'] }, 'explicit name: any directory')
})

test('A2 classify: the proof is never asked for an agentd run, explicit name, or our own record', () => {
  const never = () => { throw new Error('resumeOf must not be called') }
  assert.deepEqual(classify({ ...holder, agentd_run: true }, { ...me, resumeOf: proof }), { predecessor: null, sibling: true }, 'live agentd run')
  assert.deepEqual(classify(holder, { ...me, sameProjectRequired: false, alive: () => false, resumeOf: never }), { predecessor: 'old', sibling: false })
  // a derived dead / stale holder checks proof for continuation (no proof -> fresh conversation)
  assert.deepEqual(classify(holder, { ...me, alive: () => false }), { predecessor: 'old', sibling: false, holderDead: true, continues: false, defer: false })
  assert.deepEqual(classify(holder, { ...me, now: NOW + FRESH_MS + 1000 }), { predecessor: 'old', sibling: false, holderDead: false, continues: false, defer: false })
  // our own record: chain only when the record has one
  const own = { session_id: 'new', pid: 200, cwd: '/p', predecessor: 'old', updated_at: NOW }
  assert.deepEqual(classify(own, { ...me, resumeOf: never }), { predecessor: 'old', sibling: false })
  // a proven takeover (chain starts with the predecessor) keeps its supersede flag when it registers again; any other chain does not
  assert.deepEqual(classify({ ...own, chain: ['old', 'older'] }, { ...me, resumeOf: never }), { predecessor: 'old', sibling: false, chain: ['old', 'older'], supersede: true })
  assert.deepEqual(classify({ ...own, chain: ['x'] }, { ...me, resumeOf: never }), { predecessor: 'old', sibling: false, chain: ['x'] })
  // the same process (pid) under another session id is not a live sibling
  assert.deepEqual(classify({ ...holder, pid: 200 }, me), { predecessor: 'old', sibling: false, holderDead: false, continues: true, defer: false })
})

// ---- the lineage record may not be taken back by the displaced holder -------------------------------

test('A2 mayWriteLineage: another live fresh holder\'s record is only overwritten by a provably newer claude process', () => {
  const o = { sessionId: 'new', pid: 200, startedAt: 9000, now: NOW, alive: () => true }
  assert.equal(mayWriteLineage(null, o), true, 'no record')
  assert.equal(mayWriteLineage({ session_id: 'new', pid: 1, updated_at: NOW }, o), true, 'our session id')
  assert.equal(mayWriteLineage({ session_id: 'x', pid: 200, updated_at: NOW }, o), true, 'our process (session id changed)')
  assert.equal(mayWriteLineage({ ...holder }, o), true, 'older holder, we are newer (the takeover itself)')
  assert.equal(mayWriteLineage({ ...holder, claude_started_at: 20_000 }, o), false, 'the displaced old holder must not overwrite the newer holder')
  assert.equal(mayWriteLineage({ ...holder, claude_started_at: 9000 }, o), false, 'equal start')
  assert.equal(mayWriteLineage({ ...holder, claude_started_at: undefined }, o), false, 'unknown start of the holder: not provable')
  assert.equal(mayWriteLineage({ ...holder, claude_started_at: 20_000 }, { ...o, startedAt: undefined }), false, 'our start unknown')
  assert.equal(mayWriteLineage({ ...holder, claude_started_at: 20_000 }, { ...o, alive: () => false }), true, 'holder dead')
  assert.equal(mayWriteLineage({ ...holder, claude_started_at: 20_000, updated_at: NOW - FRESH_MS - 1 }, o), true, 'holder stale')
})

// ---- readClaudeSession: startedAt ---------------------------------------------------------------

test('A2 readClaudeSession returns the claude process start (ms) when the registry record has one, and no key otherwise', () => {
  const dir = tmpDir('mesh-a2-cfg-')
  fs.mkdirSync(path.join(dir, 'sessions'))
  const env = { CLAUDE_CONFIG_DIR: dir }
  const sid = randomUUID(), sid2 = randomUUID()
  fs.writeFileSync(path.join(dir, 'sessions', 'a.json'), JSON.stringify({ pid: 4001, sessionId: sid, name: 'N', nameSource: 'user', startedAt: 1_700_000_000_123 }))
  fs.writeFileSync(path.join(dir, 'sessions', 'b.json'), JSON.stringify({ pid: 4002, sessionId: sid2, startedAt: 'yesterday' }))
  assert.equal(readClaudeSession(sid, { env, ancestors: [1] }).startedAt, 1_700_000_000_123)
  assert.equal('startedAt' in readClaudeSession(sid2, { env, ancestors: [1] }), false)
  assert.equal('startedAt' in readClaudeSession('nothing', { env, ancestors: [1] }), false)
})

// ---- makeResumeChecker --------------------------------------------------------------------------------

const slug = cwd => cwd.replace(/[^A-Za-z0-9]/g, '-')
const record = uuid => JSON.stringify({ type: 'user', uuid, parentUuid: null, message: { role: 'user', content: 'hello' } })
function fakeClaude() {
  const dir = tmpDir('mesh-a2-claude-')
  const cwd = path.join(dir, 'work', 'proj')
  return {
    dir, cwd, env: { CLAUDE_CONFIG_DIR: dir },
    transcript(sid, uuids, { inCwd = cwd, pad = '' } = {}) {
      const d = path.join(dir, 'projects', slug(inCwd))
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, `${sid}.jsonl`), uuids.map(record).join('\n') + '\n' + pad)
      return path.join(d, `${sid}.jsonl`)
    },
  }
}
const ids = n => Array.from({ length: n }, () => randomUUID())

test('A2 resume checker: no transcript yet is not proof; once it exists and shares a uuid with the holder it is, and stays so', () => {
  const c = fakeClaude(), clock = { t: 1_000_000 }
  const history = ids(5)
  c.transcript('OLD', history)
  const resumeOf = makeResumeChecker({ env: c.env, cwd: c.cwd, sessionId: 'NEW', now: () => clock.t })
  assert.equal(resumeOf('OLD', c.cwd), false, 'our transcript does not exist at MCP start')
  clock.t += RESUME_LOOK_MS + 1
  assert.equal(resumeOf('OLD', c.cwd), false, 'still missing: not counted against us')
  c.transcript('NEW', [...history, randomUUID()])
  assert.equal(resumeOf('OLD', c.cwd), false, 'looked less than RESUME_LOOK_MS ago: no new look yet')
  clock.t += RESUME_LOOK_MS + 1
  assert.equal(resumeOf('OLD', c.cwd), true)
  fs.rmSync(path.join(c.dir, 'projects'), { recursive: true, force: true })
  assert.equal(resumeOf('OLD', c.cwd), true, 'a positive answer is kept for good')
})

test('A2 resume checker: a brand-new session shares no uuid -> no proof, and it stops looking after RESUME_MAX_MISSES looks', () => {
  const c = fakeClaude(), clock = { t: 1_000_000 }
  c.transcript('OLD', ids(5))
  const mine = ids(3)
  c.transcript('NEW', mine)
  const resumeOf = makeResumeChecker({ env: c.env, cwd: c.cwd, sessionId: 'NEW', now: () => clock.t })
  for (let i = 0; i < RESUME_MAX_MISSES; i++) { assert.equal(resumeOf('OLD', c.cwd), false); clock.t += RESUME_LOOK_MS + 1 }
  // given up: even a holder transcript that later shares our history is not looked at again (it was no resume when it started)
  c.transcript('OLD', mine)
  assert.equal(resumeOf('OLD', c.cwd), false)
})

test('A2 resume checker: gives up RESUME_GIVE_UP_MS after the first question; a holder transcript in another project dir is found by scanning', () => {
  const c = fakeClaude(), clock = { t: 1_000_000 }
  const history = ids(4)
  c.transcript('NEW', history)
  const resumeOf = makeResumeChecker({ env: c.env, cwd: c.cwd, sessionId: () => 'NEW', now: () => clock.t })
  assert.equal(resumeOf('OLD', c.cwd), false, 'holder transcript missing')
  c.transcript('OLD', ids(2).concat(history), { inCwd: path.join(c.dir, 'elsewhere') })   // projects/<other slug>/OLD.jsonl
  clock.t += RESUME_LOOK_MS + 1
  assert.equal(resumeOf('OLD', '/not/where/it/is'), true, 'found by scanning projects/*')
  // 10 minutes after the first question there are no more looks
  const slow = makeResumeChecker({ env: c.env, cwd: c.cwd, sessionId: 'NEW', now: () => clock.t })
  assert.equal(slow('NOPE', c.cwd), false)
  clock.t += RESUME_GIVE_UP_MS + 1
  c.transcript('LATE', history)
  assert.equal(slow('LATE', c.cwd), false)
})

test('A2 resume checker: the give-up clock starts when our transcript first has records (a resumed tab idle before its first prompt)', () => {
  const c = fakeClaude(), clock = { t: 1_000_000 }
  const history = ids(4)
  c.transcript('OLD', history)
  const resumeOf = makeResumeChecker({ env: c.env, cwd: c.cwd, sessionId: 'NEW', now: () => clock.t })
  for (let i = 0; i < 5; i++) { assert.equal(resumeOf('OLD', c.cwd), false, 'no transcript yet'); clock.t += RESUME_GIVE_UP_MS }
  c.transcript('NEW', history)
  clock.t += RESUME_LOOK_MS + 1
  assert.equal(resumeOf('OLD', c.cwd), true)
})

test('A2 resume checker: bad ids, ourselves, and anon- ids are never a resume; a uuid across a read-chunk border is found', () => {
  const c = fakeClaude(), clock = { t: 1_000_000 }
  const shared = randomUUID()
  c.transcript('NEW', [shared])
  const big = path.join(c.dir, 'projects', slug(c.cwd), 'BIG.jsonl')
  const chunk = 4 * 1024 * 1024
  const line = `{"uuid":"${shared}"}`
  // the uuid starts 10 bytes before the first 4 MiB chunk ends
  const prefix = Buffer.alloc(chunk - 10 - line.indexOf(shared) + 0, 'x')
  fs.writeFileSync(big, Buffer.concat([prefix, Buffer.from(line)]))
  const resumeOf = makeResumeChecker({ env: c.env, cwd: c.cwd, sessionId: 'NEW', now: () => clock.t })
  assert.equal(resumeOf('../BIG', c.cwd), false)
  assert.equal(resumeOf('NEW', c.cwd), false)
  assert.equal(makeResumeChecker({ env: c.env, cwd: c.cwd, sessionId: 'anon-123', now: () => clock.t })('BIG', c.cwd), false)
  assert.equal(resumeOf('BIG', c.cwd), true)
})

// ---- hub: register with supersede -----------------------------------------------------------------------

const NODES = { pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function withHub(fn) {
  const h = await startHub({ nodes: NODES })
  try { await fn(h) } finally { await h.stop() }
}
const register = (h, session, session_id, extra = {}, headers) => h.call('pc', 'POST', '/v1/register', { session, session_id, ...extra }, headers)
const pointers = (h, session, who) => h.call('pc', 'GET', `/v1/pointers?session=${session}&wait=0`, undefined, hdr(who))

test('A2 hub: register with supersede + the live holder\'s session id displaces it; the old holder is superseded on its next call, the name\'s messages and fallback names follow', async () => {
  await withHub(async h => {
    const a = (await register(h, 'dev', 'sid-A')).body
    const aFallback = (await register(h, 'dev-aaaa', 'sid-A')).body
    assert.ok(a.token && aFallback.token)
    const toName = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'for the name' })).body.msg_id
    const toFallback = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev-aaaa', text: 'for the fallback' })).body.msg_id
    const ask = (await h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Which?', dedupe_key: 'k1', options: ['x', 'y'], project: '/work/a' }, hdr(a))).body.ask_id
    assert.ok(ask)

    const b = await register(h, 'dev', 'sid-B', { previous_session_id: 'sid-A', supersede: true, derived: true })
    assert.equal(b.status, 200, JSON.stringify(b.body))
    assert.equal(b.body.address, 'pc/dev')
    // B1 (row 2.6): A registered without the conversation_id key, so its conversation is tokenless and this A2 proof is the
    // one-time transition: B continues A's conversation and is issued a token
    assert.match(String(a.conversation_id), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(b.body.conversation_id, a.conversation_id)
    assert.match(String(b.body.resume_token), /^[A-Za-z0-9_-]{43,}$/)
    const bh = { ...b.body }

    // the displaced holder goes through the existing superseded path on its next call
    const stale = await pointers(h, 'dev', a)
    assert.deepEqual([stale.status, stale.body.error], [409, 'superseded'])
    const staleAsk = await h.call('pc', 'GET', `/v1/asks/get?session=dev&ask_id=${ask}`, undefined, hdr(a))
    assert.deepEqual([staleAsk.status, staleAsk.body.error], [409, 'superseded'])

    // the name belongs to the newcomer: its pointers carry what was queued for the name and for the old holder's other name
    const got = (await pointers(h, 'dev', bh)).body.pointers.map(p => p.msg_id).sort()
    assert.deepEqual(got, [toName, toFallback].sort())
    const peers = (await h.call('pc', 'GET', '/v1/peers')).body.peers
    const dev = peers.find(p => p.address === 'pc/dev')
    assert.equal(dev.session_id, 'sid-B')
    assert.equal(dev.online, true)
    assert.equal(peers.find(p => p.address === 'pc/dev-aaaa'), undefined, 'the old holder\'s fallback name moved into the name')

    // B1 (row 4 inheritance): the open ask moves with the conversation to the newcomer
    const old = await h.call('pc', 'GET', `/v1/asks/get?session=dev&ask_id=${ask}`, undefined, hdr(bh))
    assert.equal(old.body.status, 'open')

    // the old holder comes back on a fallback name; it can never take the name back without the flag
    const back = await register(h, 'dev', 'sid-A', { previous_session_id: 'sid-B' })
    assert.deepEqual([back.status, back.body.error], [409, 'name_taken'])
    const again = await register(h, 'dev-aaaa', 'sid-A')
    assert.equal(again.status, 200)
  })
})

test('A2 hub: a live holder is NOT displaced without supersede === true and previous_session_id === the holder\'s session id', async () => {
  await withHub(async h => {
    const a = (await register(h, 'dev', 'sid-A')).body
    for (const extra of [
      {},
      { previous_session_id: 'sid-A' },
      { supersede: true },
      { supersede: true, previous_session_id: 'sid-other' },
      { supersede: 'true', previous_session_id: 'sid-A' },
      { supersede: 1, previous_session_id: 'sid-A' },
      { supersede: false, previous_session_id: 'sid-A' },
    ]) {
      const r = await register(h, 'dev', 'sid-B', extra)
      assert.deepEqual([r.status, r.body.error], [409, 'name_taken'], JSON.stringify(extra))
    }
    // the holder is untouched and keeps its inbox
    assert.equal((await pointers(h, 'dev', a)).status, 200)
    assert.equal((await h.call('pc', 'GET', '/v1/peers')).body.peers.find(p => p.address === 'pc/dev').session_id, 'sid-A')
    // supersede does not bypass the token rule of the holder's own session id
    const same = await register(h, 'dev', 'sid-A', { supersede: true, previous_session_id: 'sid-A' })
    assert.deepEqual([same.status, same.body.error], [409, 'name_taken'])
    // another node's name is a different key: nothing to displace there
    const mac = await h.call('mac', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-M', supersede: true, previous_session_id: 'sid-A' })
    assert.equal(mac.body.address, 'mac/dev')
    assert.equal((await pointers(h, 'dev', a)).status, 200)
  })
})
