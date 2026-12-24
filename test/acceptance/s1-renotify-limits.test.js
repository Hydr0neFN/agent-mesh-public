// S1.9 re-notify + undelivered, S1.13 limits (1 MiB, notification rate limit).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startMesh, startSession, peerList, until, sleep, tmpDir, allText, fs, path } from './helpers.js'

const RENOTIFY_MS = 1500

async function online(watcher, address) {
  return until(async () => (await peerList(watcher)).find(p => p.address === address && p.online), `${address} online`, 20000)
}

async function pair(env = {}) {
  const m = await startMesh({ pages: false })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice', ...env })
  const bob = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'bob', ...env })
  await online(alice, 'pc/bob')
  await online(bob, 'mac/alice')
  return { m, alice, bob, async stop() { await alice.close(); await bob.close(); await m.stop() } }
}

test('S1.9 unread notified message: postman re-runs (bounded to 3 re-notifies), then undelivered and the sender is told', { timeout: 90000 }, async () => {
  const p = await pair({ renotifyMs: RENOTIFY_MS })
  try {
    const { msg_id } = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'are you there?' })
    await until(async () => (await p.alice.status(msg_id)) === 'undelivered', 'state undelivered', 60000, 250)
    const runs = p.bob.claude.callsFor(msg_id).length
    // "the postman runs again, at most 3 times": 1 initial + up to 3 re-runs. At least 3 runs total
    // (initial + >= 2 re-runs) so re-notify demonstrably happened; never more than 4.
    assert.ok(runs >= 3 && runs <= 4, `postman runs for an unread message: ${runs}`)
    for (const c of p.bob.claude.callsFor(msg_id)) assert.ok(allText(c).includes(`uds:${p.bob.socket}`))
    // re-runs are spaced by the re-notify interval, not a burst
    const ts = p.bob.claude.callsFor(msg_id).map(c => c.t)
    for (let i = 1; i < ts.length; i++) assert.ok(ts[i] - ts[i - 1] >= RENOTIFY_MS * 0.8, `re-notify too early: ${ts[i] - ts[i - 1]} ms`)

    // the sender is told: alice's own postman wakes her with a pointer that names msg_id + undelivered
    const told = await until(() => p.alice.claude.callsFor(msg_id).find(c => /undelivered/i.test(allText(c))), 'sender told about undelivered', 30000)
    assert.ok(allText(told).includes(`uds:${p.alice.socket}`))

    // and it stops there
    await sleep(RENOTIFY_MS * 3)
    assert.equal(p.bob.claude.callsFor(msg_id).length, runs, 'no further postman runs after undelivered')
    assert.equal(await p.alice.status(msg_id), 'undelivered')
  } finally { await p.stop() }
})

test('S1.9 a message read promptly is not re-notified', { timeout: 60000 }, async () => {
  const p = await pair({ renotifyMs: RENOTIFY_MS })
  try {
    const { msg_id } = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'quick one' })
    await until(() => p.bob.claude.callsFor(msg_id).length, 'first postman', 30000)
    await p.bob.ok('mesh_read', { msg_id })
    await sleep(RENOTIFY_MS * 4)
    assert.equal(p.bob.claude.callsFor(msg_id).length, 1)
    assert.equal(await p.alice.status(msg_id), 'read')
    assert.equal(p.alice.claude.callsFor(msg_id).length, 0, 'sender is not bothered when the message was read')
  } finally { await p.stop() }
})

test('S1.9 default re-notify interval is 5 minutes (no re-run within the first minute)', { timeout: 120000 }, async () => {
  const p = await pair()   // MESH_RENOTIFY_MS not set
  try {
    const { msg_id } = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'default interval' })
    await until(() => p.bob.claude.callsFor(msg_id).length, 'first postman', 30000)
    await sleep(65000)
    assert.equal(p.bob.claude.callsFor(msg_id).length, 1)
    assert.equal(await p.alice.status(msg_id), 'notified')
  } finally { await p.stop() }
})

test('S1.13 limits: text 1 MiB; files 25 MiB per message, uploaded and downloaded as files (no 1 MiB file limit any more)', { timeout: 120000 }, async () => {
  const p = await pair()
  try {
    const dir = tmpDir()
    const ok = path.join(dir, 'ok.bin'), big = path.join(dir, 'big.bin'), edge = path.join(dir, 'edge.bin'), tooBig = path.join(dir, 'toobig.bin')
    fs.writeFileSync(ok, Buffer.alloc(1024 * 1024 - 16, 0x61))
    fs.writeFileSync(big, Buffer.alloc(3 * 1024 * 1024 + 1, 0x62))
    fs.writeFileSync(edge, Buffer.alloc(25 * 1024 * 1024, 0x63))
    fs.writeFileSync(tooBig, Buffer.alloc(25 * 1024 * 1024 + 1, 0x64))
    const r1 = await p.alice.call('mesh_send', { to: 'pc/bob', text: 'small', files: [ok] })
    assert.equal(r1.isError, false, r1.text)
    // above the old 1 MiB limit: now fine, and the bytes arrive intact
    const r2 = await p.alice.call('mesh_send', { to: 'pc/bob', text: 'x', files: [big] })
    assert.equal(r2.isError, false, r2.text)
    const got = await p.bob.ok('mesh_read', { msg_id: JSON.parse(r2.text).msg_id })
    assert.equal(got.files.length, 1)
    assert.equal(fs.statSync(got.files[0]).size, 3 * 1024 * 1024 + 1)
    assert.ok(fs.readFileSync(got.files[0]).equals(fs.readFileSync(big)))
    // exactly 25 MiB is accepted, one byte more is refused as a tool error before anything is uploaded
    const r5 = await p.alice.call('mesh_send', { to: 'pc/bob', text: 'edge', files: [edge] })
    assert.equal(r5.isError, false, r5.text)
    const r6 = await p.alice.call('mesh_send', { to: 'pc/bob', text: 'x', files: [tooBig] })
    assert.equal(r6.isError, true)
    assert.match(r6.text, /413|too large|25 ?MiB/i)
    // the text itself is still limited to 1 MiB
    const r3 = await p.alice.call('mesh_send', { to: 'pc/bob', text: 'y'.repeat(1024 * 1024 + 1) })
    assert.equal(r3.isError, true)
    const r4 = await p.alice.call('mesh_send', { to: 'pc/bob', text: 'missing', files: [path.join(dir, 'nope.txt')] })
    assert.equal(r4.isError, true, 'a missing local file is a tool error, not a crash')
    // The server is still alive afterwards.
    await p.alice.ok('mesh_peers', {})
  } finally { await p.stop() }
})

test('S1.13 at most 20 notifications per session per minute; excess stays queued and readable (no postman storm)', { timeout: 120000 }, async () => {
  const p = await pair()
  try {
    const ids = []
    for (let i = 0; i < 25; i++) ids.push((await p.alice.ok('mesh_send', { to: 'pc/bob', text: `burst ${i}` })).msg_id)
    // let delivery settle
    await until(async () => {
      const st = await Promise.all(ids.map(id => p.alice.status(id)))
      return st.filter(s => s === 'notified').length >= 20
    }, '20 notified', 40000, 500).catch(() => {})
    await sleep(3000)
    const states = await Promise.all(ids.map(id => p.alice.status(id)))
    const notified = states.filter(s => s === 'notified').length
    const queued = states.filter(s => s === 'queued').length
    assert.ok(notified >= 1 && notified <= 20, `notified within the first minute: ${notified}`)
    assert.equal(notified + queued, 25, `unexpected states: ${JSON.stringify(states)}`)
    assert.ok(queued >= 5, 'excess stays queued')
    const runs = p.bob.claude.calls().length
    assert.ok(runs <= 20, `postman runs within the first minute: ${runs}`)
    // nothing is lost: every message is still readable by bob
    for (const [i, id] of ids.entries()) assert.equal((await p.bob.ok('mesh_read', { msg_id: id })).text, `burst ${i}`)
  } finally { await p.stop() }
})
