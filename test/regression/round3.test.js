// Regression tests for the round-3 critic findings:
//   R6.1  pure: a session's own lineage record hands back the predecessor it took the name from
//   R6.2  failover to a stale replica that still lists the predecessor: the rightful successor stays reachable
//   R6.3  explicit name lost in a long blip (different MESH_HOME): the session moves to its fallback name
//         and stays reachable instead of going silent
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import fs from 'node:fs'
import { startMesh, startSession, until, sleep, tmpDir } from '../acceptance/helpers.js'
import { classify } from '../../lib/lineage.js'

// A TCP forwarder in front of a hub that can be blacked out and re-pointed at another hub.
function forwarder(target) {
  let t = new URL(target)
  let black = false
  const socks = new Set()
  const srv = net.createServer(c => {
    if (black) return c.destroy()
    const u = net.connect(+t.port, t.hostname)
    socks.add(c); socks.add(u)
    c.pipe(u); u.pipe(c)
    const k = () => { c.destroy(); u.destroy(); socks.delete(c); socks.delete(u) }
    c.on('error', k); u.on('error', k); c.on('close', k); u.on('close', k)
  })
  const drop = () => { for (const s of socks) s.destroy() }
  return {
    listen: () => new Promise(r => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`))),
    blackout(on) { black = on; if (on) drop() },
    retarget(x) { t = new URL(x); drop() },
    close() { srv.close() },
  }
}

test('R6.1 pure: our own record returns the predecessor we took over from; a different session never inherits it', () => {
  const rec = { session_id: 'me', pid: 1, cwd: '/p', predecessor: 'old', updated_at: Date.now() }
  const me = { sessionId: 'me', pid: 1, cwd: '/p', sameProjectRequired: true }
  assert.deepEqual(classify(rec, me), { predecessor: 'old', sibling: false })
  assert.deepEqual(classify({ ...rec, predecessor: undefined }, me), { predecessor: null, sibling: false })
  // another session: the predecessor is the recorded holder, never the holder's own predecessor
  assert.deepEqual(classify({ ...rec, pid: 2, updated_at: 0 }, { ...me, sessionId: 'other' }), { predecessor: 'me', sibling: false })
  assert.deepEqual(classify(rec, { ...me, sessionId: 'other', pid: process.pid, alive: () => true }), { predecessor: null, sibling: true })
})

test('R6.2 failover to a stale replica that still lists the predecessor: the successor is still notified', { timeout: 150000 }, async () => {
  const m1 = await startMesh()
  const fw = forwarder(m1.nodeUrl('pc'))
  const url = await fw.listen()
  const home = tmpDir('r6-home-')
  const P = await startSession({ hubUrls: url, home })
  const name = await until(async () => (await P.ok('mesh_peers', {})).you.session, 'P registered')
  await sleep(1500)
  await P.close(); await sleep(1500)
  const d2 = tmpDir('r6-replica-'); fs.cpSync(m1.dataDir, d2, { recursive: true })   // replica taken while P is the holder
  const A = await startSession({ hubUrls: url, home })
  await until(async () => (await A.ok('mesh_peers', {})).you.session === name, 'A takes over the project name', 30000, 500)
  await m1.stop()
  const m2 = await startMesh({ dataDir: d2 })
  fw.retarget(m2.nodeUrl('pc'))
  const alice = await startSession({ hubUrls: m2.nodeUrl('mac'), session: 'alice' })
  await sleep(3000)
  const { msg_id } = await alice.ok('mesh_send', { to: `pc/${name}`, text: 'for A after failover' })
  await until(async () => (await alice.status(msg_id)) === 'notified', 'message to A notified on the replica', 40000, 1000)
  assert.ok(A.claude.callsFor(msg_id).length >= 1, 'A was woken')
  assert.doesNotMatch(A.stderr(), /stopped polling/)
  fw.close()
})

test('R6.3 explicit name lost in a 40 s blip (different MESH_HOME): the first session moves to its fallback name and stays reachable', { timeout: 180000 }, async () => {
  const m = await startMesh({ pages: false })
  const fw = forwarder(m.nodeUrl('pc'))
  const url = await fw.listen()
  const s1 = await startSession({ hubUrls: url, session: 'dup', home: tmpDir('r6-x1-') })
  await until(async () => (await s1.ok('mesh_peers', {})).you.session === 'dup', 's1 holds dup')
  fw.blackout(true); await sleep(40000)
  const s2 = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dup', home: tmpDir('r6-x2-') })
  await until(async () => (await s2.ok('mesh_peers', {})).you.session === 'dup', 's2 holds dup')
  fw.blackout(false)
  // s1 notices the takeover and re-registers under its fallback name
  const n1 = await until(async () => { const n = (await s1.ok('mesh_peers', {})).you.session; return n !== 'dup' && n }, 's1 on a fallback name', 60000, 1000)
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  const { msg_id } = await alice.ok('mesh_send', { to: `pc/${n1}`, text: 'for s1' })
  await until(async () => (await alice.status(msg_id)) === 'notified', 'message to the fallback name notified', 40000, 1000)
  assert.ok(s1.claude.callsFor(msg_id).length >= 1, 's1 was woken')
  await m.stop(); fw.close()
})
