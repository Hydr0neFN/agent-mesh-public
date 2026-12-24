// A reply to a session must wake it whatever its Claude display name looks like, and the hub and the postman log
// must be able to tell "no usable address" from a failed run (docs/DESIGN.md, 2026-10-23 "Diagnosability").
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { startHub, tmpDir } from './helpers.js'
import { startMesh, startSession, peerList, makeFakeClaude, until, randomUUID } from './acceptance/helpers.js'
import { createPostman, sessionNameFromAgents } from '../lib/postman.js'

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'regression', 'fixtures')
const H = 3600_000
const MIN = 60_000
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

// A stand-in for child_process.spawn: `script(args, input)` -> { code, stdout }.
function fakeSpawn(script) {
  const calls = []
  const impl = (cmd, args) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {}
    let input = ''
    child.stdin.on('data', d => { input += d })
    child.stdin.on('finish', () => setImmediate(() => {
      const r = script(args, input)
      calls.push({ args, input, ...r })
      child.stdout.end(r.stdout ?? '')
      setImmediate(() => child.emit('close', r.code ?? 0))
    }))
    return child
  }
  return { impl, calls }
}

test('late answer a: a session whose display name is "📱 AgentMesh6" on a Windows pipe is woken via uds; the name stays the fallback only', async () => {
  const sessionId = '0f0e0d0c-0b0a-4908-8706-050403020100'
  const agents = JSON.stringify([{ sessionId, name: '📱 AgentMesh6' }])
  assert.equal(sessionNameFromAgents(agents, sessionId), null, 'a name outside the safe set is never an address')
  // postman-ok-pipe.jsonl is a SendMessage success to uds://./pipe/LOCAL/cc-msg-1
  const ok = fs.readFileSync(path.join(FIX, 'postman-ok-pipe.jsonl'), 'utf8')
  const sp = fakeSpawn(args => (args[0] === 'agents' ? { code: 0, stdout: agents } : { code: 0, stdout: ok }))
  const lines = []
  const pm = createPostman({ direct: false, haikuFallback: true, bin: 'no-such-claude-bin', socket: () => '\\\\.\\pipe\\LOCAL\\cc-msg-1', sessionId: () => sessionId, dir: tmpDir('mesh-late-pm-'), spawnImpl: sp.impl, logger: m => lines.push(m) })
  const verdict = await pm.notify({ kind: 'message', msg_id: 'mvlate001', from: 'phone/mobile', trust: 'auto' })
  assert.equal(verdict, true, lines.join('\n'))
  assert.ok(lines.some(l => /delivered via uds/.test(l)), lines.join('\n'))
  assert.ok(!lines.some(l => /no usable address|no_address/.test(l)), lines.join('\n'))
  const sent = sp.calls.filter(c => c.args.includes('haiku'))
  assert.equal(sent.length, 1)
  assert.ok(sent[0].input.includes('uds://./pipe/LOCAL/cc-msg-1'), 'the forward-slash pipe address was asked for')
})

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}

test('late answer b: the ack records last_run (ok / failed / no_address) and the receipt shows it; counting is unchanged', async () => {
  let t = Date.parse('2026-10-23T10:00:00Z')
  const h = await startHub({ nodes: NODES, now: () => t })
  try {
    const dev = await reg(h, 'pc', 'dev')
    const src = await reg(h, 'mac', 'src')
    const receipt = id => h.call('mac', 'GET', `/v1/status?session=src&msg_id=${id}`, undefined, hdr(src)).then(r => r.body)
    for (const [ack, outcome, state, failed] of [[{ ok: true }, 'ok', 'notified', 0], [{ ok: false }, 'failed', 'queued', 1], [{ ok: false, outcome: 'no_address' }, 'no_address', 'queued', 1]]) {
      const sent = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', from_session: 'src' }, hdr(src))).body
      assert.equal((await receipt(sent.msg_id)).last_run, undefined, 'no run yet: no last_run')
      const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev))).body.pointers
      assert.ok(ptr.some(p => p.msg_id === sent.msg_id))
      const r = await h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: sent.msg_id, kind: 'message', ...ack }, hdr(dev))
      assert.equal(r.status, 200, JSON.stringify(r.body))
      const rc = await receipt(sent.msg_id)
      assert.deepEqual(rc.last_run, { at: t, outcome }, outcome)
      assert.deepEqual([rc.state, rc.notify_count], [state, 1], 'counting as before')
    }
  } finally { await h.stop() }
})

test('late answer c: an ask answered 30 minutes later is queued for the asking session, due at once, and a successful ack marks it notified', async () => {
  const clock = { t: Date.parse('2026-10-23T10:00:00Z') }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  try {
    const dev = await reg(h, 'pc', 'dev')
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const posted = await h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Which branch?', dedupe_key: 'late', options: ['main', 'next'], project: '/work/a' }, hdr(dev))
    assert.equal(posted.status, 200, JSON.stringify(posted.body))
    const id = posted.body.ask_id
    clock.t += 30 * MIN
    assert.equal((await h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev))).body.pointers.length, 0, 'nothing before the answer')
    const ans = await h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id, option: 0 }, hdr(p))
    assert.equal(ans.status, 200, JSON.stringify(ans.body))
    const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev))).body.pointers
    assert.equal(ptr.length, 1, 'the pointer is due immediately')
    assert.equal(ptr[0].from, 'phone/mobile')
    const ack = await h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: ptr[0].msg_id, kind: 'message', ok: true }, hdr(dev))
    assert.equal(ack.body.state, 'notified')
    const rec = await h.call('phone', 'GET', `/v1/status?session=mobile&msg_id=${ptr[0].msg_id}`, undefined, hdr(p))
    assert.deepEqual([rec.body.state, rec.body.notify_count, rec.body.last_run.outcome], ['notified', 1, 'ok'])
    assert.ok(clock.t - Date.parse('2026-10-23T10:00:00Z') < H, 'the answer was a late one, well inside the ask TTL')
  } finally { await h.stop() }
})

test('late answer d: the MCP server appends the postman verdicts to <meshHome>/postman.log (ISO time, session name, text)', { timeout: 90000 }, async () => {
  const m = await startMesh({ pages: false })
  const claude = makeFakeClaude()
  claude.setExitCode(1)           // the uds run fails, the name cannot be resolved
  const bob = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'bob', claude, socket: `\\\\.\\pipe\\LOCAL\\cc-msg-${randomUUID().replace(/-/g, '')}` })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  try {
    await until(async () => (await peerList(alice)).find(p => p.address === 'pc/bob' && p.online), 'bob online', 20000)
    const { msg_id } = await alice.ok('mesh_send', { to: 'pc/bob', text: 'x' })
    const file = path.join(bob.home, 'postman.log')
    await until(() => fs.existsSync(file) && /not delivered via uds/.test(fs.readFileSync(file, 'utf8')), 'postman.log written', 30000)
    const line = fs.readFileSync(file, 'utf8').split('\n').find(l => /not delivered via uds/.test(l))
    assert.match(line, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z bob postman: message ${msg_id} not delivered via uds`), line)
  } finally { await alice.close(); await bob.close(); await m.stop() }
})

test('late answer e: mesh_status (MCP tool) passes last_run from the hub receipt through', { timeout: 90000 }, async () => {
  const m = await startMesh({ pages: false })
  const claude = makeFakeClaude()
  claude.setExitCode(1)           // the uds run fails, the name cannot be resolved
  const bob = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'bob', claude, socket: `\\.\pipe\LOCAL\cc-msg-${randomUUID().replace(/-/g, '')}` })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  try {
    await until(async () => (await peerList(alice)).find(p => p.address === 'pc/bob' && p.online), 'bob online', 20000)
    const { msg_id } = await alice.ok('mesh_send', { to: 'pc/bob', text: 'x' })
    const rc = await until(async () => { const r = await alice.ok('mesh_status', { msg_id }); return r.last_run ? r : null }, 'last_run in mesh_status', 30000)
    assert.equal(rc.last_run.outcome, 'failed', JSON.stringify(rc))
    assert.equal(typeof rc.last_run.at, 'number')
    assert.ok(rc.notify_count >= 1)
  } finally { await alice.close(); await bob.close(); await m.stop() }
})

test('late answer f: a message that ran out of postman runs is offered again when its session heartbeats (the details: test/undelivered-backstop.test.js)', async () => {
  const clock = { t: Date.parse('2026-10-23T10:00:00Z') }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  try {
    const dev = await reg(h, 'pc', 'dev')
    const src = await reg(h, 'mac', 'src')
    const sent = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', from_session: 'src' }, hdr(src))).body
    for (let i = 0; i < 4; i++) {
      clock.t += 130_000
      await h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev))
      await h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: sent.msg_id, kind: 'message', ok: false }, hdr(dev))
    }
    const receipt = () => h.call('mac', 'GET', `/v1/status?session=src&msg_id=${sent.msg_id}`, undefined, hdr(src)).then(r => r.body)
    assert.equal((await receipt()).state, 'undelivered')
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [] }, hdr(dev))
    assert.deepEqual([(await receipt()).state, (await receipt()).notify_count], ['queued', 0])
    const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev))).body.pointers
    assert.deepEqual(ptr.map(p => p.msg_id), [sent.msg_id])
    await h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: sent.msg_id, kind: 'message', ok: true }, hdr(dev))
    assert.equal((await receipt()).state, 'notified')
  } finally { await h.stop() }
})
