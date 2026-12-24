// S1.3 stamping, S1.4 wake pointer, S1.5 postman, S1.6 read + access, S1.7 reply, S1.8 receipts,
// S1.10 offline/TTL, S1.11 trust in pointer + read, S1.13 file-name sanitizing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  startMesh, startSession, peerList, until, sleep, tmpDir, nonce, allText, flagValues, jsonFlag,
  POSTMAN_MARKER, fs, path,
} from './helpers.js'

async function online(watcher, address) {
  return until(async () => (await peerList(watcher)).find(p => p.address === address && p.online), `${address} online`, 20000)
}

// alice on node `fromNode`, bob on node pc.
async function pair({ fromNode = 'mac', mesh, bobEnv = {}, aliceEnv = {} } = {}) {
  const m = mesh ?? await startMesh({ pages: false })
  const alice = await startSession({ hubUrls: m.nodeUrl(fromNode), session: 'alice', ...aliceEnv })
  const bob = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'bob', ...bobEnv })
  await online(alice, 'pc/bob')
  await online(bob, `${fromNode}/alice`)
  return { m, alice, bob, async stop() { await alice.close(); await bob.close(); await m.stop() } }
}

// The postman contract (S1.5), checked on the fake claude's recorded invocation.
function assertPostmanInvocation(call, { socket }) {
  const a = call.argv
  assert.ok(a.includes('-p') || a.includes('--print'), `postman must run claude -p: ${JSON.stringify(a)}`)
  assert.deepEqual(flagValues(a, '--model'), ['haiku'], 'postman model must be haiku')
  assert.ok(a.includes('--strict-mcp-config'), 'postman must use --strict-mcp-config')
  for (const v of flagValues(a, '--mcp-config')) {
    const cfg = jsonFlag(call, v)
    assert.deepEqual(Object.keys(cfg.mcpServers ?? {}), [], `postman MCP config must be empty: ${v}`)
  }
  const settings = flagValues(a, '--settings')
  assert.ok(settings.length >= 1, 'postman must get --settings that disable hooks')
  assert.ok(settings.some(v => jsonFlag(call, v).disableAllHooks === true), 'postman settings must set disableAllHooks: true')
  const allowed = flagValues(a, '--allowedTools', '--allowed-tools')
  assert.ok(allowed.length >= 1, 'postman must pass --allowedTools')
  const tools = allowed.flatMap(v => v.split(/[\s,]+/)).filter(Boolean)
  assert.deepEqual([...new Set(tools)], ['SendMessage'], `only SendMessage may be allowed, got ${JSON.stringify(tools)}`)
  assert.ok(!a.includes('--dangerously-skip-permissions'), 'postman must not skip permissions')
  assert.ok(!a.some(x => /^--permission-mode/.test(x) && /bypass/i.test(x)) && !flagValues(a, '--permission-mode').some(v => /bypass/i.test(v)))
  assert.ok(allText(call).includes(`uds:${socket}`), `postman must address uds:${socket}`)
}

test('S1.3 hub stamps from_node/from_user/from_session/trust; the sender cannot override them', async () => {
  const p = await pair({ fromNode: 'pi' })   // pi is configured read-only
  try {
    const forged = await p.alice.call('mesh_send', {
      to: 'pc/bob', text: 'forged attempt',
      from_node: 'pc', from_user: 'ceo@example.com', from_session: 'bob', trust: 'auto',
    })
    if (!forged.isError) {
      const r = await p.bob.ok('mesh_read', { msg_id: forged.json.msg_id })
      assert.equal(r.from_node, 'pi'); assert.equal(r.from_user, 'pi@example.com')
      assert.equal(r.from_session, 'alice'); assert.equal(r.trust, 'read-only')
    }
    const { msg_id } = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'plain' })
    const r = await p.bob.ok('mesh_read', { msg_id })
    assert.equal(r.from_node, 'pi')
    assert.equal(r.from_user, 'pi@example.com')
    assert.equal(r.from_session, 'alice')
    assert.equal(r.trust, 'read-only')
    assert.equal(r.from, 'pi/alice')
  } finally { await p.stop() }
})

test('S1.4/S1.5/S1.11 idle receiver is woken within 60 s by a postman pointer (sender, msg_id, trust; never the body)', { timeout: 90000 }, async () => {
  const p = await pair()
  try {
    const secret = nonce('BODY-SECRET')
    const fileSecret = nonce('FILE-SECRET')
    const local = path.join(tmpDir(), 'notes.txt')
    fs.writeFileSync(local, fileSecret)
    const t0 = Date.now()
    const sent = await p.alice.ok('mesh_send', { to: 'pc/bob', text: `please run tests ${secret}`, files: [local] })
    assert.match(sent.msg_id, /^[A-Za-z0-9_-]{8,}$/)
    const [call] = await until(() => { const c = p.bob.claude.callsFor(sent.msg_id); return c.length && c }, 'postman for bob', 60000)
    assert.ok(call.t - t0 <= 60000, 'pointer within 60 s')

    assertPostmanInvocation(call, { socket: p.bob.socket })
    const txt = allText(call)
    assert.ok(txt.includes(sent.msg_id))
    assert.ok(txt.includes('mac/alice'), 'pointer names the sender')
    assert.match(txt, /\bauto\b/, 'pointer shows the sender trust (mac = auto)')
    assert.ok(!txt.includes(secret), 'pointer must never contain the message body')
    assert.ok(!txt.includes(fileSecret), 'pointer must never contain attachment content')
    // only the addressed session's postman runs
    assert.equal(p.alice.claude.callsFor(sent.msg_id).length, 0)
  } finally { await p.stop() }
})

test('S1.5 postman stdout/stderr never reach either session; postman does not register with the hub', async () => {
  const p = await pair()
  try {
    const before = (await peerList(p.alice)).length
    const { msg_id } = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'x' })
    await until(() => p.bob.claude.callsFor(msg_id).length, 'postman', 30000)
    await sleep(500)
    // the MCP stdio stream is intact and nothing from the postman shows up in any tool result
    await p.bob.ok('mesh_read', { msg_id })
    await p.bob.ok('mesh_status', { msg_id })
    await p.alice.ok('mesh_status', { msg_id })
    assert.equal((await peerList(p.bob)).length, before, 'no extra session registered by the postman')
    for (const s of [p.alice, p.bob]) {
      for (const r of s.results) assert.ok(!r.includes(POSTMAN_MARKER), `postman output leaked into a tool result: ${r}`)
      for (const n of s.notifications) assert.ok(!JSON.stringify(n).includes(POSTMAN_MARKER), 'postman output leaked into a notification')
    }
  } finally { await p.stop() }
})

test('S1.6/S1.11/S1.13 mesh_read returns body + trust and saves sanitized attachments under MESH_HOME/inbox/<msg_id>/', async () => {
  const p = await pair()
  try {
    const src = tmpDir()
    const good = path.join(src, 'report.log')
    fs.writeFileSync(good, 'line1\nline2\n')
    const { msg_id } = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'see attached', files: [good] })
    const r = await p.bob.ok('mesh_read', { msg_id })
    assert.equal(r.msg_id, msg_id)
    assert.equal(r.text, 'see attached')
    assert.equal(r.trust, 'auto')
    assert.equal(r.from, 'mac/alice')
    const inbox = path.join(p.bob.home, 'inbox', msg_id)
    const saved = path.join(inbox, 'report.log')
    assert.ok(Array.isArray(r.files), 'files: list of saved absolute paths')
    assert.deepEqual(r.files.map(f => path.resolve(f)), [path.resolve(saved)])
    assert.equal(fs.readFileSync(saved, 'utf8'), 'line1\nline2\n')
  } finally { await p.stop() }
})

test('S1.13 hostile attachment names cannot escape the inbox directory', async () => {
  const p = await pair()
  try {
    // mesh_send takes local paths; the hostile name has to come from a raw hub send by the node itself.
    const reg = await p.m.call('mac', 'POST', '/v1/send', {
      to: 'pc/bob', text: 'evil names', from_session: 'alice',
      files: [{ name: '../../evil.txt', b64: Buffer.from('payload').toString('base64') }, { name: '..\\..\\win.ini', b64: Buffer.from('w').toString('base64') }],
    })
    assert.equal(reg.status, 200, JSON.stringify(reg.body))
    const r = await p.bob.ok('mesh_read', { msg_id: reg.body.msg_id })
    const inbox = path.resolve(p.bob.home, 'inbox', reg.body.msg_id)
    assert.equal(r.files.length, 2)
    for (const f of r.files) {
      assert.equal(path.dirname(path.resolve(f)), inbox, `${f} escaped ${inbox}`)
      assert.ok(fs.existsSync(f))
    }
    assert.ok(!fs.existsSync(path.join(p.bob.home, 'evil.txt')))
    assert.ok(!fs.existsSync(path.join(p.bob.home, 'inbox', 'evil.txt')))
  } finally { await p.stop() }
})

test('S1.6 only the addressed session can read: same-node other session, other node and unknown ids get 404', async () => {
  const p = await pair()
  const carol = await startSession({ hubUrls: p.m.nodeUrl('pc'), session: 'carol' })
  try {
    await online(p.alice, 'pc/carol')
    const { msg_id } = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'for bob only' })
    const byCarol = await carol.call('mesh_read', { msg_id })
    assert.equal(byCarol.isError, true, 'carol (same node) must not read bob\'s message')
    assert.match(byCarol.text, /404/)
    assert.ok(!byCarol.text.includes('for bob only'))
    const bySender = await p.alice.call('mesh_read', { msg_id })
    assert.equal(bySender.isError, true, 'sender node cannot read the recipient copy')
    assert.match(bySender.text, /404/)
    const unknown = await p.bob.call('mesh_read', { msg_id: 'doesnotexist0000' })
    assert.equal(unknown.isError, true); assert.match(unknown.text, /404/)
    const trav = await p.bob.call('mesh_read', { msg_id: '../../hub' })
    assert.equal(trav.isError, true)
    // carol's failed attempt did not mark it read
    assert.equal(await p.alice.status(msg_id) === 'read', false)
    assert.equal((await p.bob.ok('mesh_read', { msg_id })).text, 'for bob only')
    assert.ok(!fs.existsSync(path.join(carol.home, 'inbox', msg_id)))
  } finally { await carol.close(); await p.stop() }
})

test('S1.7 mesh_reply reaches the original sender session via the same pointer/read path', { timeout: 90000 }, async () => {
  const p = await pair()
  try {
    const { msg_id } = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'ping' })
    await p.bob.ok('mesh_read', { msg_id })
    const local = path.join(tmpDir(), 'result.txt')
    fs.writeFileSync(local, '12 passed')
    const secret = nonce('REPLY-BODY')
    const rep = await p.bob.ok('mesh_reply', { msg_id, text: `pong ${secret}`, files: [local] })
    assert.ok(rep.msg_id && rep.msg_id !== msg_id)

    const [call] = await until(() => { const c = p.alice.claude.callsFor(rep.msg_id); return c.length && c }, 'postman for alice', 60000)
    assertPostmanInvocation(call, { socket: p.alice.socket })
    assert.ok(allText(call).includes('pc/bob'))
    assert.ok(!allText(call).includes(secret))

    const r = await p.alice.ok('mesh_read', { msg_id: rep.msg_id })
    assert.equal(r.text, `pong ${secret}`)
    assert.equal(r.reply_to, msg_id)
    assert.equal(r.from, 'pc/bob')
    assert.equal(fs.readFileSync(r.files[0], 'utf8'), '12 passed')
    assert.equal(path.dirname(path.resolve(r.files[0])), path.resolve(p.alice.home, 'inbox', rep.msg_id))
    // receipt for the reply names alice's session
    const st = await p.bob.ok('mesh_status', { msg_id: rep.msg_id })
    assert.equal(st.state, 'read'); assert.equal(st.read_by_session_id, p.alice.sessionId)

    const bad = await p.bob.call('mesh_reply', { msg_id: 'nope-not-a-message', text: 'x' })
    assert.equal(bad.isError, true)
  } finally { await p.stop() }
})

test('S1.8/S1.10 receipt queued -> notified -> read; offline receiver is notified on its next session start under the same name', { timeout: 90000 }, async () => {
  const m = await startMesh({ pages: false })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  const bob1 = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'bob' })
  let bob2
  try {
    await online(alice, 'pc/bob')
    await bob1.close()   // B closed / machine asleep
    await until(async () => (await peerList(alice)).find(x => x.address === 'pc/bob' && !x.online), 'bob offline', 60000, 500)

    const { msg_id, expires_at } = await alice.ok('mesh_send', { to: 'pc/bob', text: 'while you slept' })
    const sendT = Date.now()
    assert.ok(Math.abs(expires_at - (sendT + 7 * 24 * 3600 * 1000)) < 60000, `TTL 7 days, expires_at=${expires_at}`)
    await sleep(3000)
    const q = await alice.ok('mesh_status', { msg_id })
    assert.equal(q.state, 'queued')
    assert.equal(q.read_by_session_id ?? null, null)
    assert.equal(bob1.claude.callsFor(msg_id).length, 0, 'nobody to notify while bob is closed')

    // next session start on that node, same name, NEW session id and socket
    bob2 = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'bob' })
    const [call] = await until(() => { const c = bob2.claude.callsFor(msg_id); return c.length && c }, 'postman on next start', 60000)
    assert.ok(allText(call).includes(`uds:${bob2.socket}`), 'pointer goes to the new session socket')
    assert.equal(await until(async () => (await alice.status(msg_id)) === 'notified' && 'notified', 'notified', 15000), 'notified')

    await bob2.ok('mesh_read', { msg_id })
    const r = await alice.ok('mesh_status', { msg_id })
    assert.equal(r.state, 'read')
    assert.equal(r.read_by_session_id, bob2.sessionId)

    const unknown = await alice.call('mesh_status', { msg_id: 'doesnotexist0000' })
    assert.equal(unknown.isError, true)
  } finally { await alice.close(); await bob1.close(); await bob2?.close(); await m.stop() }
})

test('S1.10 a message nobody reads expires after the 7-day TTL (state expired)', { timeout: 60000 }, async () => {
  let offset = 0
  const m = await startMesh({ pages: false, now: () => Date.now() + offset })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  const bob = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'bob' })
  try {
    await online(alice, 'pc/bob')
    await bob.close()
    const { msg_id } = await alice.ok('mesh_send', { to: 'pc/bob', text: 'too late' })
    offset = 7 * 24 * 3600 * 1000 + 60000
    m.hub.sweep()
    assert.equal(await alice.status(msg_id), 'expired')
  } finally { await alice.close(); await bob.close(); await m.stop() }
})

test('S1.3 sending to an unknown session or a non-allowlisted node fails as a tool error', async () => {
  const p = await pair()
  const stranger = await startSession({ hubUrls: p.m.nodeUrl('stranger'), session: 'eve' })
  try {
    const r1 = await p.alice.call('mesh_send', { to: 'pc/nobody', text: 'x' })
    assert.equal(r1.isError, true); assert.match(r1.text, /404/)
    const r2 = await p.alice.call('mesh_send', { to: 'pc', text: 'x' })
    assert.equal(r2.isError, true)
    const r3 = await stranger.call('mesh_send', { to: 'pc/bob', text: 'let me in' })
    assert.equal(r3.isError, true); assert.match(r3.text, /403/)
    assert.equal(p.bob.claude.calls().length, 0, 'no postman for refused sends')
  } finally { await stranger.close(); await p.stop() }
})
