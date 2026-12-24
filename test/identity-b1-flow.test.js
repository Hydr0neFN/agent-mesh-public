// Identity Phase B, sub-phase B1, MCP flow level (checklist rows 1, 2, 3 end to end), written from the test plan
// the test plan before the implementation: every test here is red on 137f2d9.
// Real MCP servers against one hub; a fake Claude Code config dir (CLAUDE_CONFIG_DIR) holds the registry records and
// transcripts, no real claude is involved. tab()/transcript()/lineageOf() and the setup are those of identity-a2-flow.test.js.
// Plan rows: 1.5, 1.6, 2.7, 3.7 (2b.9 was dropped with the cross-node transfer). The row id is in a `// row x.y` comment.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startMesh, startSession, until, sleep, tmpDir, REPO } from './acceptance/helpers.js'
import { writeLineage } from '../lib/lineage.js'

const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const TOKEN = /^[A-Za-z0-9_-]{43,}$/               // >= 32 random bytes, base64url

const cwd = process.cwd()   // the MCP servers inherit it: the derived name is the directory name
const T0 = Date.now() - 3_600_000
function tab(cfg, key, sid, startedAt) {
  fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true })
  // a non-numeric file name: the MCP server then finds the record through the session id in its env (no process-table walk)
  fs.writeFileSync(path.join(cfg, 'sessions', `${key}.json`), JSON.stringify({ pid: 90_000 + startedAt % 1000, sessionId: sid, name: 'x', nameSource: 'derived', startedAt }))
}
function transcript(cfg, sid, uuids) {
  const d = path.join(cfg, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'))
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, `${sid}.jsonl`), uuids.map(uuid => JSON.stringify({ type: 'user', uuid, message: { content: 'hi' } })).join('\n') + '\n')
}
const lineageOf = (home, name) => { try { return JSON.parse(fs.readFileSync(path.join(home, 'sessions', `${name}.json`), 'utf8')) } catch { return null } }

// One mesh + fake config dir + MESH_HOME + a watcher on mac; hub peers rows are read straight from the hub (pc view).
async function setup(prefix) {
  const m = await startMesh({ pages: false })
  const cfg = tmpDir(`mesh-b1-flow-${prefix}-cfg-`), home = tmpDir(`mesh-b1-flow-${prefix}-home-`)
  const x = { m, cfg, home, env: { CLAUDE_CONFIG_DIR: cfg }, sessions: [] }
  x.start = async (opts) => { const s = await startSession({ hubUrls: m.nodeUrl('pc'), home, env: x.env, ...opts }); x.sessions.push(s); return s }
  x.watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watcher' })
  x.sessions.push(x.watcher)
  x.peers = async () => (await m.call('mac', 'GET', '/v1/peers')).body.peers.filter(p => p.address.startsWith('pc/'))
  x.cleanup = async () => {
    for (const s of x.sessions.reverse()) await s.close().catch(() => {})
    await m.stop().catch(() => {})
    for (const d of [cfg, home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 })
  }
  return x
}

// The A2 flow scenario up to "B holds pc/<name>" (tabs A, C unrelated, B resumed with A's history copied into its transcript).
async function resumeScenario(x) {
  const { cfg, home } = x
  const sidA = randomUUID(), sidB = randomUUID(), sidC = randomUUID()
  const history = [randomUUID(), randomUUID(), randomUUID()]
  tab(cfg, 'tabA', sidA, T0); transcript(cfg, sidA, history)
  const a = await x.start({ sessionId: sidA })
  const holder = await until(async () => (await x.peers()).find(p => p.session_id === sidA && p.online), 'A registered', 30000)
  const name = holder.address.slice('pc/'.length)
  const recA = await until(() => lineageOf(home, name)?.session_id === sidA && lineageOf(home, name), 'A lineage record')

  // an unrelated newer tab (its own history) never takes the name, and gets its own conversation
  tab(cfg, 'tabC', sidC, T0 + 500_000); transcript(cfg, sidC, [randomUUID(), randomUUID()])
  const c = await x.start({ sessionId: sidC })
  const rowC = await until(async () => (await x.peers()).find(p => p.session_id === sidC && p.online), 'C registered on its fallback', 30000)
  await sleep(9000)
  assert.equal((await x.peers()).find(p => p.address === `pc/${name}`).session_id, sidA, 'no resume proof: A keeps the name')
  await c.close()

  // the resumed tab starts without its transcript (as Claude Code does), so it first registers on the fallback name
  tab(cfg, 'tabB', sidB, T0 + 60_000)
  const b = await x.start({ sessionId: sidB })
  await until(async () => (await x.peers()).find(p => p.session_id === sidB && p.online), 'B registered', 30000)
  transcript(cfg, sidB, [...history, randomUUID()])   // the copy of A's history appears
  await until(async () => (await x.peers()).find(p => p.address === `pc/${name}` && p.session_id === sidB && p.online), 'B takes the name', 60000, 250)
  return { a, b, c, sidA, sidB, sidC, name, recA, rowC }
}

// row 1.5
test('B1 flow: the MCP stores conversation_id and resume_token in its lineage record under MESH_HOME, never in the cwd, never in a tool result', { timeout: 120000 }, async () => {
  const x = await setup('r15')
  try {
    const sidA = randomUUID()
    tab(x.cfg, 'tabA', sidA, T0)
    const before = fs.readdirSync(REPO)
    const a = await x.start({ sessionId: sidA })
    const peerRow = await until(async () => (await x.peers()).find(p => p.session_id === sidA && p.online), 'A registered', 30000)
    const name = peerRow.address.slice('pc/'.length)
    assert.match(String(peerRow.conversation_id), UUID7, 'the hub peers row carries a conversation_id')
    const rec = await until(() => lineageOf(x.home, name)?.session_id === sidA && lineageOf(x.home, name), 'A lineage record')
    assert.equal(rec.conversation_id, peerRow.conversation_id)
    assert.match(String(rec.conversation_id), UUID7)
    assert.match(String(rec.resume_token), TOKEN)
    assert.deepEqual(fs.readdirSync(REPO), before, 'nothing was written into the cwd')
    // a few tool results on both sessions: the token never shows in any of them
    await a.call('mesh_peers', {})
    await x.watcher.call('mesh_peers', {})
    for (const s of [a, x.watcher]) for (const text of s.results) assert.ok(!text.includes(rec.resume_token), 'the resume_token is not in a tool result')
  } finally { await x.cleanup() }
})

// row 1.6
test('B1 flow: a lineage record written before B1 (no conversation_id) gains one on register and keeps its other fields', { timeout: 120000 }, async () => {
  const x = await setup('r16')
  try {
    const sidA = randomUUID()
    tab(x.cfg, 'tabA', sidA, T0)
    const name = path.basename(cwd)   // the derived name is the directory name
    writeLineage(x.home, name, { session_id: sidA, pid: 1, cwd, updated_at: Date.now(), claude_started_at: T0, chain: ['old-1'] })
    assert.equal(lineageOf(x.home, name)?.session_id, sidA, 'the pre-B1 record was written')
    await x.start({ sessionId: sidA })
    const peerRow = await until(async () => (await x.peers()).find(p => p.session_id === sidA && p.online), 'A registered', 30000)
    assert.equal(peerRow.address, `pc/${name}`, 'A registered under the name of the pre-B1 record')
    const rec = await until(() => lineageOf(x.home, name)?.conversation_id && lineageOf(x.home, name), 'A lineage record gains a conversation_id')
    assert.match(String(rec.conversation_id), UUID7)
    assert.deepEqual(rec.chain, ['old-1'])
    assert.equal(rec.claude_started_at, T0)
  } finally { await x.cleanup() }
})

// row 2.7
test('B1 flow: a proven resume (A2 transcript overlap) continues the conversation; an unrelated newer tab gets its own', { timeout: 120000 }, async () => {
  const x = await setup('r27')
  try {
    const { name, recA, rowC, sidB } = await resumeScenario(x)
    assert.match(String(recA.conversation_id), UUID7, 'A holds a conversation')
    const recB = await until(() => lineageOf(x.home, name)?.session_id === sidB && lineageOf(x.home, name), 'B lineage record')
    assert.equal(recB.conversation_id, recA.conversation_id, 'the resumed tab continues the conversation')
    assert.match(String(recB.resume_token), TOKEN)
    assert.notEqual(recB.resume_token, recA.resume_token, 'the takeover rotated the token')
    assert.match(String(rowC.conversation_id), UUID7)
    assert.notEqual(rowC.conversation_id, recA.conversation_id, 'the unrelated tab has its own conversation')
  } finally { await x.cleanup() }
})

// row 3.7
test('B1 flow: the superseded MCP\'s next tool call carries "superseded by <session>" and its ask_post is refused with stale_epoch', { timeout: 120000 }, async () => {
  const x = await setup('r37')
  try {
    const { a, sidB, name } = await resumeScenario(x)
    const peersText = await a.call('mesh_peers')
    assert.match(peersText.text, /superseded by/)
    assert.ok(peersText.text.includes(sidB) || peersText.text.includes(`pc/${name}`), `the notice names the new holder: ${peersText.text}`)
    const ask = await a.call('ask_post', { question: 'q?', dedupe_key: 'b1-flow' })
    assert.equal(ask.isError, true, ask.text)
    assert.ok(ask.text.includes('stale_epoch'), `ask_post refusal: ${ask.text}`)
  } finally { await x.cleanup() }
})
