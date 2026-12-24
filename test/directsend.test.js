// Direct send: the model-free wake-up path (lib/directsend.js) and its place in the postman.
// The registry layout and the pipe handshake are the ones observed on Claude Code 2.1.310 / Windows;
// every server here is one this test created. Windows named pipes and unix socket paths are both
// covered by pipePath(), so the suite runs unchanged on either.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { tmpDir } from './helpers.js'
import { createPostman, postmanLine } from '../lib/postman.js'
import {
  DIRECT_MIN_VERSION, DIRECT_MAX_VERSION_EXCLUSIVE, versionInRange, sessionsDirOf,
  findTarget, buildFrames, sendDirect, directEnabled, deliverDirect, directTries,
} from '../lib/directsend.js'

const SID_A = '11111111-1111-4111-8111-111111111111'
const SID_B = '22222222-2222-4222-8222-222222222222'
const TOKEN = 'a'.repeat(32)
const KEY_HEX = 'b'.repeat(64)
const ENV = { MESH_DIRECT: '1' }        // the suite is explicit about the opt-in, so it runs anywhere

// A fresh pipe (Windows) or socket path (elsewhere) that nothing else uses.
function pipePath() {
  const id = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  return process.platform === 'win32' ? `\\\\.\\pipe\\mesh-test-${id}` : path.join(tmpDir('mesh-ds-sock-'), `${id}.sock`)
}

// The receiving side: auth first, then a user frame whose session_id must name this session.
// A bad frame closes at once, an accepted one is left open until the client ends.
function startServer(pipe, { token, expectSession } = {}) {
  const accepted = []
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let buf = ''
    let authed = false
    socket.on('data', chunk => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, i)
        buf = buf.slice(i + 1)
        if (!raw) continue
        let frame
        try { frame = JSON.parse(raw) } catch { socket.destroy(); return }
        if (!authed) {
          if (frame.type !== 'auth' || frame.token !== token) { socket.destroy(); return }
          authed = true
          continue
        }
        if (frame.type !== 'user') continue
        if (expectSession !== undefined && frame.session_id !== expectSession) { socket.destroy(); return }
        accepted.push(frame)
      }
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipe, () => resolve({
      server, accepted,
      close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()) }),
    }))
  })
}

// <sessionsDir>/<pid>.json + <sessionsDir>/<pid>.<64 hex>.key, with pid alive unless overridden.
function writeFixture(dir, opts = {}) {
  const { pipe, sessionId = SID_A, pid = process.pid, token = TOKEN, procStart = '1700000000.5', keyProcStart, registry = {} } = opts
  const version = 'version' in opts ? opts.version : '2.1.310'
  fs.mkdirSync(dir, { recursive: true })
  const record = { pid, sessionId, messagingSocketPath: pipe, procStart, pidDomain: 'windows', peerProtocol: 1, ...registry }
  if (version !== undefined) record.version = version
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify(record))
  const key = { peerToken: token, procStartFt: keyProcStart === undefined ? procStart : keyProcStart, pidDomain: 'windows' }
  fs.writeFileSync(path.join(dir, `${pid}.${KEY_HEX}.key`), JSON.stringify(key))
  return dir
}

const POINTER = { kind: 'message', msg_id: 'mvds0001', from: 'mac/src', trust: 'auto' }
const LINE = postmanLine(POINTER)
const wrap = line => `<cross-session-message from="uds:agent-mesh-postman" from-name="agent-mesh" from-mode="prompting">\n${line}\n</cross-session-message>`
const fast = { connectTimeoutMs: 1000, graceMs: 80, totalTimeoutMs: 4000, retryDelaysMs: [0, 0] }

// A stand-in for child_process.spawn, as in test/identity-b2-wake.test.js.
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

// The fake claude answers with a SendMessage success addressed to whatever the prompt asked for,
// so parsePostmanOutput's expectTo matches on any pipe name.
function streamSuccess(to) {
  const use = { type: 'assistant', message: { model: 'claude-haiku-5-5', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_test', name: 'SendMessage', input: { to, message: 'pointer' } }] } }
  const res = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_test', content: [{ type: 'text', text: JSON.stringify({ success: true, message: 'ok', msg_id: 'x' }) }] }] } }
  return JSON.stringify(use) + '\n' + JSON.stringify(res)
}

test('direct: a good frame delivers the wrapped pointer once and is accepted silently', async t => {
  const pipe = pipePath()
  const srv = await startServer(pipe, { token: TOKEN, expectSession: SID_A })
  t.after(() => srv.close())
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe })
  const r = await deliverDirect({ pointer: POINTER, pipe, expectSessionId: SID_A, sessionsDir: dir, line: LINE, env: ENV, ...fast })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(srv.accepted.length, 1)
  const f = srv.accepted[0]
  assert.equal(f.session_id, SID_A)
  assert.equal(f.from, 'uds:agent-mesh-postman')
  assert.equal(f.priority, 'next')
  assert.equal(f.message.role, 'user')
  assert.equal(f.message.content, wrap(LINE))
})

test('direct: a wrong token or a missing auth frame makes the server close; the message is not delivered', async t => {
  const pipe = pipePath()
  const srv = await startServer(pipe, { token: 'c'.repeat(32), expectSession: SID_A })
  t.after(() => srv.close())
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe })
  const wrong = await deliverDirect({ pipe, expectSessionId: SID_A, sessionsDir: dir, line: LINE, env: ENV, ...fast })
  assert.equal(wrong.ok, false)
  assert.match(wrong.why, /server closed/, JSON.stringify(wrong))
  const noAuth = await sendDirect({ pipe, frames: buildFrames({ line: LINE, sessionId: SID_A, token: TOKEN, auth: false }), ...fast })
  assert.equal(noAuth.ok, false)
  assert.match(noAuth.why, /server closed/, JSON.stringify(noAuth))
  assert.equal(srv.accepted.length, 0)
})

test('direct: a session_id mismatch is refused before connecting, and a rejecting server reports it', async t => {
  const pipe = pipePath()
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe, sessionId: SID_A })
  const early = findTarget(dir, { pipe, expectSessionId: SID_B })
  assert.equal(early.ok, false)
  assert.match(early.why, /session_id mismatch/)
  const srv = await startServer(pipe, { token: TOKEN, expectSession: SID_B })
  t.after(() => srv.close())
  const r = await deliverDirect({ pipe, expectSessionId: SID_A, sessionsDir: dir, line: LINE, env: ENV, ...fast })
  assert.equal(r.ok, false)
  assert.match(r.why, /server closed/, JSON.stringify(r))
  assert.equal(srv.accepted.length, 0)
})

test('direct: nothing listening is a connect failure', async () => {
  const pipe = pipePath()
  const r = await sendDirect({ pipe, frames: buildFrames({ line: LINE, sessionId: SID_A, token: TOKEN }), ...fast })
  assert.equal(r.ok, false)
  assert.match(r.why, /^(connect ENOENT|connect ECONNREFUSED)/, JSON.stringify(r))
})

test('direct: a key whose peerToken is not 32 hex is rejected', () => {
  const pipe = pipePath()
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe, token: 'Z'.repeat(32) })
  const r = findTarget(dir, { pipe })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'bad key schema')
})

test('direct: a dead pid is refused', () => {
  const pipe = pipePath()
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe })
  const r = findTarget(dir, { pipe, isAlive: () => false })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'pid not alive')
})

test('direct: only Claude Code 2.1.x in the tested range is used', () => {
  assert.equal(DIRECT_MIN_VERSION, '2.1.310')
  assert.equal(DIRECT_MAX_VERSION_EXCLUSIVE, '2.2.0')
  for (const [v, ok] of [['2.1.310', true], ['2.1.999', true], ['2.0.9', false], ['2.2.0', false], ['3.0.0', false], ['abc', false], [undefined, false], [null, false]]) {
    assert.equal(versionInRange(v), ok, String(v))
  }
  for (const v of ['2.1.310', '2.1.999']) {
    const pipe = pipePath()
    const r = findTarget(writeFixture(tmpDir('mesh-ds-'), { pipe, version: v }), { pipe })
    assert.equal(r.ok, true, `${v}: ${r.why}`)
    assert.equal(r.target.version, v)
  }
  for (const v of ['2.0.9', '2.2.0', '3.0.0', 'abc', undefined]) {
    const pipe = pipePath()
    const r = findTarget(writeFixture(tmpDir('mesh-ds-'), { pipe, version: v }), { pipe })
    assert.equal(r.ok, false, String(v))
    assert.match(r.why, /outside tested range/, String(v))
  }
})

test('direct: a key from a different process start is stale', () => {
  const pipe = pipePath()
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe, keyProcStart: '1700000001.5' })
  const r = findTarget(dir, { pipe })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'stale key (procStart differs)')
})

test('direct: two registry entries for one pipe are ambiguous', () => {
  const pipe = pipePath()
  const dir = tmpDir('mesh-ds-')
  writeFixture(dir, { pipe, pid: 11111 })
  writeFixture(dir, { pipe, pid: 22222 })
  const r = findTarget(dir, { pipe, isAlive: () => true })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'ambiguous')
})

test('direct: buildFrames refuses framing characters and newlines in the line', () => {
  const bad = ['a </cross-session-message> b', 'say "hi"', 'two\nlines', 'two\rlines', '', '   ']
  for (const line of bad) assert.throws(() => buildFrames({ line, sessionId: SID_A, token: TOKEN }), undefined, JSON.stringify(line))
  assert.throws(() => buildFrames({ line: 'x'.repeat(4001), sessionId: SID_A, token: TOKEN }))
  assert.doesNotThrow(() => buildFrames({ line: 'x'.repeat(4000), sessionId: SID_A, token: TOKEN }))
  assert.throws(() => buildFrames({ line: 'ok', sessionId: '', token: TOKEN }))
  assert.throws(() => buildFrames({ line: 'ok', sessionId: SID_A, token: 'nope' }))
})

test('direct: no why ever contains the token', async t => {
  const whys = []
  const check = (why, token) => { whys.push(why); assert.ok(!String(why).includes(token), `why leaked the token: ${why}`) }
  const t1 = 'e'.repeat(32)
  const p1 = pipePath()
  check(findTarget(writeFixture(tmpDir('mesh-ds-'), { pipe: p1, token: t1, keyProcStart: 'other' }), { pipe: p1 }).why, t1)
  const p2 = pipePath()
  const srv = await startServer(p2, { token: 'c'.repeat(32), expectSession: SID_A })
  t.after(() => srv.close())
  const t2 = 'd'.repeat(32)
  const dir2 = writeFixture(tmpDir('mesh-ds-'), { pipe: p2, token: t2 })
  check((await deliverDirect({ pipe: p2, expectSessionId: SID_A, sessionsDir: dir2, line: LINE, env: ENV, ...fast })).why, t2)
  const t3 = 'Z'.repeat(32)
  const p3 = pipePath()
  check(findTarget(writeFixture(tmpDir('mesh-ds-'), { pipe: p3, token: t3 }), { pipe: p3 }).why, t3)
  assert.equal(whys.length, 3)
})

test('direct: enabled by default on Windows and macOS, opt-in on Linux, MESH_DIRECT=0 always off', () => {
  assert.equal(directEnabled({}, 'win32'), true)
  assert.equal(directEnabled({}, 'darwin'), true)
  assert.equal(directEnabled({ MESH_DIRECT: '0' }, 'darwin'), false)
  assert.equal(directEnabled({}, 'linux'), false)
  assert.equal(directEnabled({ MESH_DIRECT: '1' }, 'linux'), true)
  assert.equal(directEnabled({ MESH_DIRECT: '1' }, 'darwin'), true)
  assert.equal(directEnabled({ MESH_DIRECT: '0' }, 'win32'), false)
  assert.equal(directEnabled({ MESH_DIRECT: '0' }, 'linux'), false)
})

test('direct: sessionsDirOf honours CLAUDE_CONFIG_DIR', () => {
  assert.equal(sessionsDirOf({ CLAUDE_CONFIG_DIR: path.join('cfg', 'claude') }, path.join('home', 'u')), path.join('cfg', 'claude', 'sessions'))
  assert.equal(sessionsDirOf({}, path.join('home', 'u')), path.join('home', 'u', '.claude', 'sessions'))
})

test('postman: a good direct send resolves true and never runs claude', async t => {
  const pipe = pipePath()
  const srv = await startServer(pipe, { token: TOKEN, expectSession: SID_A })
  t.after(() => srv.close())
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe, sessionId: SID_A })
  const lines = []
  const spawns = []
  const pm = createPostman({
    bin: 'no-such-claude-bin', socket: () => pipe, sessionId: () => SID_A, dir: tmpDir('mesh-ds-pm-'),
    direct: { sessionsDir: dir, enabled: true, ...fast }, env: ENV,
    spawnImpl: (...args) => { spawns.push(args); throw new Error('spawn must not run') },
    logger: m => lines.push(m),
  })
  const v = await pm.notify(POINTER)
  assert.equal(v, true, lines.join('\n'))
  assert.equal(spawns.length, 0, 'no Haiku postman was spawned')
  assert.ok(lines.some(l => /delivered via direct/.test(l)), lines.join('\n'))
  assert.equal(srv.accepted.length, 1)
  assert.equal(srv.accepted[0].message.content, wrap(LINE))
})

test('postman: a rejected direct send falls back to the Haiku postman', async t => {
  const pipe = pipePath()
  const srv = await startServer(pipe, { token: 'c'.repeat(32), expectSession: SID_A })
  t.after(() => srv.close())
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe, sessionId: SID_A })
  const lines = []
  const sp = fakeSpawn((args, input) => {
    if (args[0] === 'agents') return { code: 0, stdout: '[]' }
    const m = /written as a JSON string literal, is exactly: (.+)$/m.exec(input)
    const to = m ? JSON.parse(m[1]) : ''
    return { code: 0, stdout: streamSuccess(to) }
  })
  const pm = createPostman({
    bin: 'no-such-claude-bin', socket: () => pipe, sessionId: () => SID_A, dir: tmpDir('mesh-ds-pm-'),
    direct: { sessionsDir: dir, enabled: true, ...fast }, env: ENV, haikuFallback: true,
    spawnImpl: sp.impl, logger: m => lines.push(m),
  })
  const v = await pm.notify(POINTER)
  assert.equal(v, true, lines.join('\n'))
  const direct = lines.findIndex(l => /direct not used/.test(l))
  const uds = lines.findIndex(l => /delivered via uds/.test(l))
  assert.ok(direct >= 0, lines.join('\n'))
  assert.ok(uds > direct, lines.join('\n'))
  assert.equal(sp.calls.filter(c => c.args.includes('haiku')).length, 1)
})

test('postman: a rejected direct send with the default (fallback off) returns false, spawns nothing and stays queued', async t => {
  const pipe = pipePath()
  const srv = await startServer(pipe, { token: 'c'.repeat(32), expectSession: SID_A })
  t.after(() => srv.close())
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe, sessionId: SID_A })
  const lines = []
  let spawns = 0
  const pm = createPostman({
    bin: 'no-such-claude-bin', socket: () => pipe, sessionId: () => SID_A, dir: tmpDir('mesh-ds-pm-'),
    direct: { sessionsDir: dir, enabled: true, ...fast }, env: ENV,     // no haikuFallback: the default is off
    spawnImpl: () => { spawns++; throw new Error('spawn must not run') },
    logger: m => lines.push(m),
  })
  assert.equal(await pm.notify(POINTER), false, lines.join('\n'))
  assert.equal(spawns, 0, 'no Haiku postman was spawned')
  assert.ok(lines.includes(`postman: message ${POINTER.msg_id} direct failed after 3 tries; left queued (haiku fallback off)`), lines.join('\n'))
})

// Retries before the Haiku fallback. A fake claude that succeeds, a spawn counter, and a directory
// the test can fix between attempts through the injected sleep.
function haikuOk() {
  return fakeSpawn((args, input) => {
    if (args[0] === 'agents') return { code: 0, stdout: '[]' }
    const m = /written as a JSON string literal, is exactly: (.+)$/m.exec(input)
    return { code: 0, stdout: streamSuccess(m ? JSON.parse(m[1]) : '') }
  })
}
const haikuRuns = sp => sp.calls.filter(c => c.args.includes('haiku')).length

test('postman: direct succeeds on the 2nd attempt after findTarget is re-run; Haiku never runs', async t => {
  const pipe = pipePath()
  const srv = await startServer(pipe, { token: TOKEN, expectSession: SID_A })
  t.after(() => srv.close())
  const dir = tmpDir('mesh-ds-')            // no registry entry yet
  const lines = [], sleeps = []
  const sp = haikuOk()
  const pm = createPostman({
    bin: 'no-such-claude-bin', socket: () => pipe, sessionId: () => SID_A, dir: tmpDir('mesh-ds-pm-'),
    direct: { sessionsDir: dir, enabled: true, ...fast, retryDelaysMs: [5, 7], sleep: async ms => { sleeps.push(ms); writeFixture(dir, { pipe, sessionId: SID_A }) } },
    env: ENV, spawnImpl: sp.impl, logger: m => lines.push(m),
  })
  assert.equal(await pm.notify(POINTER), true, lines.join('\n'))
  assert.deepEqual(sleeps, [5])
  assert.ok(lines.some(l => /direct attempt 1\/3 failed: no registry entry/.test(l)), lines.join('\n'))
  assert.ok(lines.some(l => /delivered via direct \(attempt 2\/3\)/.test(l)), lines.join('\n'))
  assert.ok(!lines.some(l => /direct not used/.test(l)))
  assert.equal(sp.calls.length, 0)
  assert.equal(srv.accepted.length, 1)
})

test('postman: every direct attempt failing logs each one, then Haiku runs exactly once', async t => {
  const pipe = pipePath()
  const dir = tmpDir('mesh-ds-')
  const lines = [], sleeps = []
  const sp = haikuOk()
  const pm = createPostman({
    bin: 'no-such-claude-bin', socket: () => pipe, sessionId: () => SID_A, dir: tmpDir('mesh-ds-pm-'),
    direct: { sessionsDir: dir, enabled: true, ...fast, retryDelaysMs: [1, 3], sleep: async ms => { sleeps.push(ms) } },
    env: ENV, haikuFallback: true, spawnImpl: sp.impl, logger: m => lines.push(m),
  })
  assert.equal(await pm.notify(POINTER), true, lines.join('\n'))
  assert.deepEqual(sleeps, [1, 3])
  assert.equal(lines.filter(l => /direct attempt \d\/3 failed/.test(l)).length, 2, lines.join('\n'))
  assert.equal(lines.filter(l => /direct not used: .* \(after 3 tries\)/.test(l)).length, 1, lines.join('\n'))
  assert.equal(haikuRuns(sp), 1)
})

test('postman: skipped (MESH_DIRECT=0 via enabled override) and permanent reasons are not retried', async t => {
  const pipe = pipePath()
  // permanent: a claude outside the tested range
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe, sessionId: SID_A, version: '3.0.0' })
  for (const [env, label] of [[{ MESH_DIRECT: '0' }, 'disabled'], [ENV, 'version']]) {
    const lines = [], sleeps = []
    const sp = haikuOk()
    const pm = createPostman({
      bin: 'no-such-claude-bin', socket: () => pipe, sessionId: () => SID_A, dir: tmpDir('mesh-ds-pm-'),
      direct: { sessionsDir: dir, enabled: true, ...fast, sleep: async ms => { sleeps.push(ms) } },   // enabled forced: deliverDirect itself reports skipped
      env, haikuFallback: true, spawnImpl: sp.impl, logger: m => lines.push(m),
    })
    assert.equal(await pm.notify(POINTER), true, `${label}: ${lines.join('\n')}`)
    assert.deepEqual(sleeps, [], label)
    assert.ok(!lines.some(l => /direct attempt/.test(l)), `${label}: ${lines.join('\n')}`)
    assert.equal(lines.filter(l => /direct not used/.test(l)).length, 1, label)
    assert.ok(!lines.some(l => /after \d tries/.test(l)), label)
    assert.equal(haikuRuns(sp), 1, label)
  }
})

test('direct: MESH_DIRECT_TRIES and direct.attempts are clamped to 1..6, default 3', () => {
  assert.equal(directTries({}), 3)
  assert.equal(directTries({ MESH_DIRECT_TRIES: '1' }), 1)
  assert.equal(directTries({ MESH_DIRECT_TRIES: '0' }), 1)
  assert.equal(directTries({ MESH_DIRECT_TRIES: '-4' }), 1)
  assert.equal(directTries({ MESH_DIRECT_TRIES: '99' }), 6)
  assert.equal(directTries({ MESH_DIRECT_TRIES: '4' }), 4)
  assert.equal(directTries({ MESH_DIRECT_TRIES: 'abc' }), 3)
  assert.equal(directTries({ MESH_DIRECT_TRIES: '' }), 3)
  assert.equal(directTries({ MESH_DIRECT_TRIES: '  ' }), 3)
  assert.equal(directTries({ MESH_DIRECT_TRIES: '5' }, 2), 2, 'the option wins over the env')
  assert.equal(directTries({}, 50), 6)
})

test('postman: MESH_DIRECT_TRIES=2 makes exactly two attempts', async () => {
  const lines = []
  const sp = haikuOk()
  const pm = createPostman({
    bin: 'no-such-claude-bin', socket: () => pipePath(), sessionId: () => SID_A, dir: tmpDir('mesh-ds-pm-'),
    direct: { sessionsDir: tmpDir('mesh-ds-'), enabled: true, ...fast },
    env: { ...ENV, MESH_DIRECT_TRIES: '2' }, haikuFallback: true, spawnImpl: sp.impl, logger: m => lines.push(m),
  })
  assert.equal(await pm.notify(POINTER), true, lines.join('\n'))
  assert.equal(lines.filter(l => /direct attempt \d\/2 failed/.test(l)).length, 1, lines.join('\n'))
  assert.ok(lines.some(l => /\(after 2 tries\)/.test(l)))
})

test('postman: the pipe and session id are re-read for every direct attempt', async t => {
  const pipeOld = pipePath(), pipeNew = pipePath()
  const srv = await startServer(pipeNew, { token: TOKEN, expectSession: SID_B })
  t.after(() => srv.close())
  const dir = writeFixture(tmpDir('mesh-ds-'), { pipe: pipeNew, sessionId: SID_B })   // only the new pipe is registered
  const state = { socket: pipeOld, sid: SID_A }
  const lines = []
  const sp = haikuOk()
  const pm = createPostman({
    bin: 'no-such-claude-bin', socket: () => state.socket, sessionId: () => state.sid, dir: tmpDir('mesh-ds-pm-'),
    direct: { sessionsDir: dir, enabled: true, ...fast, retryDelaysMs: [1, 1], sleep: async () => { state.socket = pipeNew; state.sid = SID_B } },
    env: ENV, spawnImpl: sp.impl, logger: m => lines.push(m),
  })
  assert.equal(await pm.notify(POINTER), true, lines.join('\n'))
  assert.ok(lines.some(l => /delivered via direct \(attempt 2\/3\)/.test(l)), lines.join('\n'))
  assert.equal(sp.calls.length, 0)
  assert.equal(srv.accepted.length, 1)
})
