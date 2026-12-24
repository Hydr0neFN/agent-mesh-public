// A2 MCP flow: two real MCP servers (one hub) in one project; the second one is a RESUME of the first one's conversation.
// A fake Claude Code config dir (CLAUDE_CONFIG_DIR) holds the registry records and transcripts; no real claude is involved.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startMesh, startSession, peerList, until, sleep, tmpDir } from './acceptance/helpers.js'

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

test('A2 flow: a tab that resumed the live holder\'s conversation takes the name; the old tab drops to its fallback and is told once; an unrelated newer tab does not', { timeout: 120000 }, async () => {
  const m = await startMesh({ pages: false })
  const cfg = tmpDir('mesh-a2-flow-cfg-'), home = tmpDir('mesh-a2-flow-home-')
  const env = { CLAUDE_CONFIG_DIR: cfg }
  const sidA = randomUUID(), sidB = randomUUID(), sidC = randomUUID()
  const history = [randomUUID(), randomUUID(), randomUUID()]
  tab(cfg, 'tabA', sidA, T0); transcript(cfg, sidA, history)
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watcher' })
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId: sidA, env })
  const peers = async () => (await peerList(watcher)).filter(p => p.address.startsWith('pc/'))
  const holder = await until(async () => (await peers()).find(p => p.session_id === sidA && p.online), 'A registered', 30000)
  const name = holder.address.slice('pc/'.length)
  const recA = await until(() => lineageOf(home, name)?.session_id === sidA && lineageOf(home, name), 'A lineage record')
  assert.equal(recA.claude_started_at, T0)

  // an unrelated newer tab (its own history) never takes the name
  tab(cfg, 'tabC', sidC, T0 + 500_000); transcript(cfg, sidC, [randomUUID(), randomUUID()])
  const c = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId: sidC, env })
  await until(async () => (await peers()).find(p => p.session_id === sidC && p.online), 'C registered on its fallback', 30000)
  await sleep(9000)
  assert.equal((await peers()).find(p => p.address === `pc/${name}`).session_id, sidA, 'no resume proof: A keeps the name')
  await c.close()

  // the resumed tab starts without its transcript (as Claude Code does), so it first registers on the fallback name
  tab(cfg, 'tabB', sidB, T0 + 60_000)
  const b = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId: sidB, env })
  const onFallback = await until(async () => (await peers()).find(p => p.session_id === sidB && p.online), 'B registered', 30000)
  assert.notEqual(onFallback.address, `pc/${name}`)
  assert.equal((await peers()).find(p => p.address === `pc/${name}`).session_id, sidA)
  transcript(cfg, sidB, [...history, randomUUID()])   // the copy of A's history appears

  await until(async () => (await peers()).find(p => p.address === `pc/${name}` && p.session_id === sidB && p.online), 'B takes the name', 60000, 250)
  // B writes its record after the hub gave it the name (under the 10 s heartbeat, which writes it too)
  const recB = await until(() => lineageOf(home, name)?.session_id === sidB && lineageOf(home, name), 'B lineage record', 5000)
  assert.equal(recB.predecessor, sidA)
  assert.deepEqual(recB.chain, [sidA])
  assert.equal(recB.claude_started_at, T0 + 60_000)
  // the old tab is online again under its fallback name and keeps it
  const aNow = await until(async () => (await peers()).find(p => p.session_id === sidA && p.online && p.address !== `pc/${name}`), 'A back on a fallback name', 30000, 250)
  assert.match(aNow.address, new RegExp(`^pc/${name}-`))

  // A is told once, on its next tool result
  const first = await a.call('mesh_peers', {})
  const text = first.text
  assert.match(text, /moved to a newer Claude Code tab that resumed this conversation/)
  assert.match(text, new RegExp(aNow.address.slice(3)))
  const second = await a.call('mesh_peers', {})
  assert.doesNotMatch(second.text, /moved to a newer/)
  assert.equal(lineageOf(home, name).session_id, sidB, 'the displaced holder does not take the record back')

  // a message to the name reaches B, not A
  const sent = await watcher.ok('mesh_send', { to: `pc/${name}`, text: 'hello resumed tab' })
  await until(() => b.claude.callsFor(sent.msg_id).length > 0, 'postman run for B', 30000)
  assert.equal(a.claude.callsFor(sent.msg_id).length, 0)
  await b.close(); await a.close(); await watcher.close(); await m.stop()
})
