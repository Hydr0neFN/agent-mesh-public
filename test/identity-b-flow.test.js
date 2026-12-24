// Identity Phase B, sub-phases B2/B3, MCP flow level (checklist rows 7, 8, 9, 11 end to end), written from the test plan
// the test plan before the implementation. Real MCP servers against one hub; a fake Claude Code config dir
// (CLAUDE_CONFIG_DIR) holds the registry records and transcripts, no real claude is involved. tab() / transcript() / lineageOf()
// and the A-then-B resume setup are those of identity-a2-flow.test.js (the unrelated third tab C is left out: the rows do not need it).
// Plan rows: 7.9, 8.9 (covers 9.3), 11.7. Test names are the plan's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startMesh, startSession, until, sleep, tmpDir, allText, DEFAULT_NODES } from './acceptance/helpers.js'

const H = 3600_000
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

const NODES = { ...DEFAULT_NODES, phone: { trust: 'auto' } }
const PHONE = { session: 'mobile', session_id: 'web-phone', chat: true, poll_wait_s: 0 }

// A2 resume setup: A registered and holding pc/<name>; `beforeB(a)` runs while only A exists; then B (the resumed tab, history copied)
// starts, first lands on a fallback name, and takes pc/<name>.
async function resumeScenario(m, beforeB) {
  const cfg = tmpDir('mesh-b23-flow-cfg-'), home = tmpDir('mesh-b23-flow-home-')
  const env = { CLAUDE_CONFIG_DIR: cfg }
  const sidA = randomUUID(), sidB = randomUUID()
  const history = [randomUUID(), randomUUID(), randomUUID()]
  tab(cfg, 'tabA', sidA, T0); transcript(cfg, sidA, history)
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watcher' })
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId: sidA, env })
  const peers = async () => (await m.call('mac', 'GET', '/v1/peers')).body.peers.filter(p => p.address.startsWith('pc/'))
  const holder = await until(async () => (await peers()).find(p => p.session_id === sidA && p.online), 'A registered', 30000)
  const name = holder.address.slice('pc/'.length)
  await until(() => lineageOf(home, name)?.session_id === sidA && lineageOf(home, name), 'A lineage record')
  const before = beforeB ? await beforeB(a) : undefined

  tab(cfg, 'tabB', sidB, T0 + 60_000)
  const b = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId: sidB, env })
  await until(async () => (await peers()).find(p => p.session_id === sidB && p.online), 'B registered', 30000)
  transcript(cfg, sidB, [...history, randomUUID()])   // the copy of A's history appears
  await until(async () => (await peers()).find(p => p.address === `pc/${name}` && p.session_id === sidB && p.online), 'B takes the name', 60000, 250)
  return { a, b, watcher, sidA, sidB, name, before }
}

// row 7.9
test('B2 7.9 mesh_send: a name shared by two live conversations goes to the newer one; the @ form addresses one exactly', { timeout: 120000 }, async () => {
  const m = await startMesh({ nodes: NODES, pages: false })
  const pointers = s => m.call('pc', 'GET', `/v1/pointers?session=${encodeURIComponent(s.name)}&wait=0`, undefined, { 'x-mesh-token': s.token, 'x-mesh-session-id': s.session_id })
    .then(p => (p.status === 200 ? p.body.pointers.map(x => x.msg_id) : []))
  try {
    const SID_A = '11111111-1111-4111-8111-111111111111', SID_U = '33333333-3333-4333-8333-333333333333'
    const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watcher' })
    // the second live registration of the display name carries the decided signal share_name: true (design-b23.md section 2)
    const A = await m.call('pc', 'POST', '/v1/register', { session: 'AgentMesh6', session_id: SID_A, cwd: '/work/proj', started_at: T0 - 2 * H })
    await sleep(10)   // a distinct registered_at: U registers after A
    const U = await m.call('pc', 'POST', '/v1/register', { session: 'AgentMesh6', session_id: SID_U, cwd: '/work/other', started_at: T0 - 1 * H, share_name: true })
    assert.equal(A.status, 200, JSON.stringify(A.body))
    assert.equal(U.status, 200, JSON.stringify(U.body))
    const r1 = await watcher.ok('mesh_send', { to: 'pc/AgentMesh6', text: 'x' })
    assert.equal(typeof r1.msg_id, 'string')
    assert.deepEqual(await pointers({ ...A.body, name: 'AgentMesh6' }), [], 'the older conversation gets nothing')
    assert.deepEqual(await pointers({ ...U.body, name: 'AgentMesh6' }), [r1.msg_id], 'exactly one message for the newer one')
    const r2 = await watcher.ok('mesh_send', { to: 'pc/@' + A.body.conversation_id, text: 'y' })
    assert.equal(typeof r2.msg_id, 'string')
    assert.deepEqual(await pointers({ ...A.body, name: 'AgentMesh6' }), [r2.msg_id], 'the @ form reaches the older conversation')
  } finally { await m.stop() }
})

// rows 8.9 and 9.3
test('B2 8.9/9.3 during a real two-process takeover a message wakes only the new tab, once, at its uds address', { timeout: 120000 }, async () => {
  const m = await startMesh({ nodes: NODES, pages: false })
  try {
    const { a, b, watcher, name } = await resumeScenario(m)
    const { msg_id } = await watcher.ok('mesh_send', { to: 'pc/' + name, text: 'after resume' })
    await until(() => b.claude.callsFor(msg_id).length, 'b woken', 30000)
    await sleep(8000)
    assert.equal(b.claude.callsFor(msg_id).length, 1)
    assert.ok(allText(b.claude.callsFor(msg_id)[0]).includes(`uds:${b.socket}`), 'b is woken at its own uds address')
    assert.equal(a.claude.callsFor(msg_id).length, 0)
    assert.equal((await watcher.ok('mesh_status', { msg_id })).state, 'notified')
  } finally { await m.stop() }
})

// row 11.7
test('B3 11.7 incident end to end: ask_post in the old tab, real resume, phone answer wakes the resumed tab via uds', { timeout: 120000 }, async () => {
  const m = await startMesh({ nodes: NODES, pages: false })
  try {
    const { a, b, before } = await resumeScenario(m, tabA => tabA.ok('ask_post', { question: 'Deploy now?', options: ['yes', 'no'], blocking: true, dedupe_key: 'incident-1023' }))
    const { ask_id } = before
    assert.equal(typeof ask_id, 'string', 'the old tab posted the ask')
    const reg = await m.call('phone', 'POST', '/v1/register', PHONE)
    assert.equal(reg.status, 200, JSON.stringify(reg.body))
    const phoneHeaders = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': reg.body.session_id }
    await m.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id, option: 0 }, phoneHeaders)
    await until(() => b.claude.calls().some(c => allText(c).includes('phone/mobile')), 'b woken', 30000)
    await sleep(8000)
    const woke = b.claude.calls().filter(c => allText(c).includes('phone/mobile'))
    assert.ok(allText(woke[0]).includes(`uds:${b.socket}`), 'b is woken at its own uds address')
    assert.equal(a.claude.calls().filter(c => allText(c).includes('phone/mobile')).length, 0)
    assert.equal((await b.ok('ask_get', { ask_id })).status, 'answered')
    await b.ok('ask_consume', { ask_id })
    const r = await a.call('ask_consume', { ask_id })
    assert.equal(r.isError, true, r.text)
    assert.match(r.text, /stale_epoch|superseded/)
  } finally { await m.stop() }
})
