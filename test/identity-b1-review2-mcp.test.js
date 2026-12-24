// Identity B1, review round 2, MCP client findings (written before the fixes):
//   M1  a 409 stale_epoch on an ASK of an earlier run of the same name (ask_consume of an old ask) is an ordinary tool error: only a
//       409 that names the new holder (superseded_by) counts as supersession. The tab stays alive and keeps sending.
//   M2  a parseable lineage record with unusable fields (conversation_id '', over-long tokens) must not stop the register with a 400:
//       the fields are ignored and the session registers with a conversation of its own.
// Real hub + real MCP processes (harness of test/acceptance).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { startMesh, startSession, until, tmpDir } from './acceptance/helpers.js'

const homes = []
after(() => { for (const d of homes) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }) })

test('M1: stale_epoch of an ask from an earlier run is a plain tool error, the tab is not superseded', async () => {
  const m = await startMesh({ pages: false })
  const sessions = []
  try {
    const peers = async () => (await m.call('mac', 'GET', '/v1/peers')).body.peers
    // an earlier run of the explicit name "crit" posts an ask and closes cleanly
    const old = (await m.call('pc', 'POST', '/v1/register', { session: 'crit', session_id: 'sid-old', conversation_id: null })).body
    const oh = { 'x-mesh-token': old.token, 'x-mesh-session-id': 'sid-old' }
    const k = (await m.call('pc', 'POST', '/v1/asks', { session: 'crit', question: 'q?', dedupe_key: 'k1', options: ['x', 'y'], project: process.cwd() }, oh)).body
    assert.ok(k.ask_id, JSON.stringify(k))
    await m.call('pc', 'POST', '/v1/unregister', { session: 'crit' }, oh)
    const w = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watcher' }); sessions.push(w)
    const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'crit' }); sessions.push(s)
    await until(async () => (await peers()).find(p => p.address === 'pc/crit' && p.session_id === s.sessionId && p.online), 'registered', 30000)
    const c = await s.call('ask_consume', { ask_id: k.ask_id })
    assert.equal(c.isError, true, `consuming the ask of an earlier run must fail: ${c.text}`)
    const snd = await s.call('mesh_send', { to: 'mac/watcher', text: 'hi' })
    assert.equal(snd.isError, false, `a plain ask-level stale_epoch must not make the tab refuse sends: ${snd.text}`)
    assert.ok(!/superseded|newer session|newer Claude Code tab/i.test(snd.text), snd.text)
    const mine = (await peers()).filter(p => p.address === 'pc/crit')
    assert.equal(mine.length, 1)
    assert.equal(mine[0].session_id, s.sessionId)
    assert.equal(mine[0].online, true)
    assert.ok(!(await peers()).some(p => p.node === 'pc' && p.address !== 'pc/crit' && p.session_id === s.sessionId), 'must not have dropped to a fallback name')
  } finally { for (const s of sessions) await s.close(); await m.stop() }
})

test('M1 harness: a port that fetch blocks is not used, even when the OS hands one out', async () => {
  // the first listen of every server gets a blocked port, until the list is used up
  const blocked = [6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080], seen = new WeakSet(), listen = net.Server.prototype.listen
  net.Server.prototype.listen = function (port, ...rest) {
    if (port === 0 && !seen.has(this) && blocked.length) { seen.add(this); port = blocked.shift() }
    return listen.call(this, port, ...rest)
  }
  let m
  try {
    m = await startMesh({ pages: false })
    assert.equal((await m.call('mac', 'GET', '/v1/peers')).status, 200)
    assert.equal((await fetch(`${m.nodeUrl('pc')}/v1/peers`)).status, 200)
  } finally { net.Server.prototype.listen = listen; await m?.stop() }
})

for (const [label, fields] of [
  ['empty conversation_id and resume_token', { conversation_id: '', resume_token: '' }],
  ['over-long conversation_id and tokens', { conversation_id: 'c'.repeat(101), resume_token: 't'.repeat(201), resume_tokens_prev: ['', 'p'.repeat(201), 7] }],
]) {
  test(`M2: lineage record with ${label} is ignored, the session still registers`, async () => {
    const m = await startMesh({ pages: false })
    const home = tmpDir('r2lin-home-'); homes.push(home)
    const sid = randomUUID()
    fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
    fs.writeFileSync(path.join(home, 'sessions', 'crit.json'), JSON.stringify({ name: 'crit', session_id: sid, pid: 1, cwd: process.cwd(), updated_at: Date.now(), ...fields }))
    let s
    try {
      s = await startSession({ hubUrls: m.nodeUrl('pc'), home, session: 'crit', sessionId: sid })
      await until(async () => (await m.call('mac', 'GET', '/v1/peers')).body.peers.find(p => p.address === 'pc/crit' && p.session_id === sid && p.online), 'registered as pc/crit despite the unusable lineage record', 20000)
    } finally { if (s) await s.close(); await m.stop() }
  })
}
