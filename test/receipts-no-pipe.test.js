// Sender-side delivery truth: a recipient with no inbox pipe is undelivered at once (the sender is told, not left on a silent
// queue), and a receipt that is not final says so (pending) until the recipient reads (read_at).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub, tmpDir } from './helpers.js'
import { createPostman } from '../lib/postman.js'
import { NO_PIPE_WHY } from '../lib/directsend.js'
import { receiptFor, reoffer } from '../hub/delivery.js'
import fs from 'node:fs'
import path from 'node:path'

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const NODES = { pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
async function reg(h, node, session) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}` })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}
const POINTER = { kind: 'message', msg_id: 'mnopipe1', from: 'mac/src', trust: 'auto' }

test('postman: a pipe with no Claude Code registry entry on every try returns no_pipe (not false), spawns nothing', async () => {
  const lines = []
  const pm = createPostman({
    bin: 'no-such-claude-bin', socket: () => '/tmp/no-such-pipe.sock', sessionId: () => 'dad2be29-0000-0000-0000-000000000000', dir: tmpDir('mesh-np-pm-'),
    direct: { sessionsDir: tmpDir('mesh-np-sessions-'), enabled: true, retryDelaysMs: [0, 0] }, env: { MESH_DIRECT: '1' },
    spawnImpl: () => { throw new Error('spawn must not run') }, logger: m => lines.push(m),
  })
  assert.equal(await pm.notify(POINTER), 'no_pipe', lines.join('\n'))
  assert.ok(lines.some(l => l.includes(NO_PIPE_WHY) && /not retryable/.test(l)), lines.join('\n'))
})

test('hub: a no_pipe postman verdict makes the message undelivered at once and the sender is told; any other failure stays queued', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await reg(h, 'pc', 'dev')
    const src = await reg(h, 'mac', 'src')
    const send = async () => (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', from_session: 'src' }, hdr(src))).body.msg_id
    const receipt = async id => (await h.call('mac', 'GET', `/v1/status?session=src&msg_id=${id}`, undefined, hdr(src))).body

    const plain = await send()
    await h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: plain, kind: 'message', ok: false }, hdr(dev))
    const q = await receipt(plain)
    assert.deepEqual([q.state, q.pending], ['queued', true], 'a failed run alone keeps waiting')

    const id = await send()
    assert.ok((await h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev))).body.pointers.some(p => p.msg_id === id))
    const ack = await h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: id, kind: 'message', ok: false, outcome: 'no_pipe' }, hdr(dev))
    assert.equal(ack.status, 200, JSON.stringify(ack.body))
    const rc = await receipt(id)
    assert.equal(rc.state, 'undelivered')
    assert.equal(rc.last_run.outcome, 'no_pipe')
    assert.match(rc.note, /no inbox pipe/)
    assert.equal(rc.pending, undefined)
    const told = (await h.call('mac', 'GET', '/v1/pointers?session=src&wait=0', undefined, hdr(src))).body.pointers
    assert.ok(told.some(p => p.kind === 'undelivered' && p.msg_id === id), JSON.stringify(told))
  } finally { await h.stop() }
})

test('receipt: queued and notified are pending; read has read_at and is final', async () => {
  const base = { id: 'm1', to_node: 'pc', to_session: 'dev', created_at: 1, expires_at: 2 }
  assert.equal(receiptFor({ ...base, state: 'queued' }).pending, true)
  assert.equal(receiptFor({ ...base, state: 'notified' }).pending, true)
  const read = receiptFor({ ...base, state: 'read', read_at: 9, read_by_session_id: 's1' })
  assert.equal(read.pending, undefined)
  assert.equal(read.read_at, 9)

  const h = await startHub({ nodes: NODES })
  try {
    const dev = await reg(h, 'pc', 'dev')
    const src = await reg(h, 'mac', 'src')
    const id = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', from_session: 'src' }, hdr(src))).body.msg_id
    const rc = async () => (await h.call('mac', 'GET', `/v1/status?session=src&msg_id=${id}`, undefined, hdr(src))).body
    assert.equal((await rc()).pending, true)
    await h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: id, kind: 'message', ok: true }, hdr(dev))
    assert.deepEqual([(await rc()).state, (await rc()).pending], ['notified', true])
    await h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: id }, hdr(dev))
    const done = await rc()
    assert.equal(done.state, 'read')
    assert.equal(done.pending, undefined)
    assert.ok(done.read_at > 0, JSON.stringify(done))
  } finally { await h.stop() }
})

test('postman: no_pipe only when EVERY try found no registry entry; an earlier different failure makes it a plain failed run', async () => {
  const sessionsDir = tmpDir('mesh-np-mixed-')
  const pipe = '/tmp/mixed-pipe.sock'
  const lines = []
  fs.writeFileSync(path.join(sessionsDir, '4242.json'), JSON.stringify({ pid: 4242, sessionId: 'dad2be29-0000-0000-0000-000000000000', messagingSocketPath: pipe, version: '2.1.320' }))
  const pm = createPostman({
    bin: 'no-such-claude-bin', socket: () => pipe, sessionId: () => 'dad2be29-0000-0000-0000-000000000000', dir: tmpDir('mesh-np-pm2-'),
    direct: {
      sessionsDir, enabled: true, retryDelaysMs: [1, 1], attempts: 2,
      // try 1 finds the entry but no key file; during the backoff the entry vanishes, so the LAST try says "no registry entry"
      sleep: async () => fs.renameSync(path.join(sessionsDir, '4242.json'), path.join(sessionsDir, '4242.gone')),
      isAlive: () => true,
    },
    env: { MESH_DIRECT: '1', MESH_DIRECT_ATTEMPTS: '2' },
    spawnImpl: () => { throw new Error('spawn must not run') }, logger: m => lines.push(m),
  })
  assert.equal(await pm.notify(POINTER), false, lines.join('\n'))
})

test('reoffer: a no_pipe undelivered message goes back to queued like a failed one; the bounce note allows a stale record', () => {
  const m = { id: 'm1', state: 'undelivered', expires_at: 1e12, last_run: { at: 1, outcome: 'no_pipe' }, to_node: 'pc', to_session: 'dev', created_at: 1 }
  assert.equal(reoffer(m, 1000)?.state, 'queued')
  assert.equal(reoffer({ ...m, last_run: { at: 1, outcome: 'ok' } }, 1000), null)
  assert.doesNotMatch(receiptFor(m).note, /not an interactive/)
  assert.match(receiptFor(m).note, /stale or unreadable/)
})
