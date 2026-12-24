// agentd stop_terminal (lib/agentd.js): stopping a terminal-started Claude session by claude_session UUID.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { tmpDir } from './helpers.js'
import { createAgent, runElevatedKill, ELEVATION_KEY_GATE, ELEVATION_ADMIN_GATE } from '../lib/agentd.js'

const UUID_1 = '11111111-2222-3333-4444-555555555555'
const UUID_2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

function setup({ platform = 'win32', alivePids = new Set(), execFileImpl, killImpl, starts = new Map(), elevatedKillImpl, now } = {}) {
  const root = tmpDir('agentd-stop-term-')
  const home = path.join(root, 'agentd')
  const registryDir = path.join(root, 'claude-sessions')
  fs.mkdirSync(registryDir, { recursive: true })
  const kills = []
  const execs = []
  const agent = createAgent({
    home,
    registryDir,
    platform,
    alive: pid => alivePids.has(pid),
    processStart: async pid => starts.get(pid) ?? null,
    ...(elevatedKillImpl ? { elevatedKillImpl } : {}),
    ...(now ? { now } : {}),
    killImpl: killImpl ?? ((pid, sig) => { kills.push([pid, sig]) }),
    execFileImpl: execFileImpl ?? ((cmd, args, opts, cb) => {
      execs.push([cmd, args])
      if (cmd === 'taskkill') alivePids.delete(Number(args[1]))
      if (cmd === 'tasklist') return cb(null, '"claude.exe","4242","Console","1","50,000 K"\r\n', '')
      if (cmd === 'ps') return cb(null, 'claude\n', '')
      cb(null, '', '')
    }),
  })
  // a registry record with a matching process identity unless the record sets its own (win32: procStart, POSIX: startedAt)
  const writeReg = (file, rec) => {
    const id = platform === 'win32' ? { procStart: String(rec.pid) } : { startedAt: 1_000_000 }
    if (platform === 'win32') starts.set(rec.pid, String(rec.pid))
    else starts.set(rec.pid, 1_000_000)
    fs.writeFileSync(path.join(registryDir, file), JSON.stringify({ ...id, ...rec }))
  }
  const writeRaw = (file, rec) => fs.writeFileSync(path.join(registryDir, file), JSON.stringify(rec))
  return { root, home, registryDir, agent, kills, execs, writeReg, writeRaw, starts, alivePids }
}

test('stop_terminal: kills matching live pid via taskkill on win32 and writes no stop/state file', async () => {
  const { home, agent, execs, writeReg } = setup({ platform: 'win32', alivePids: new Set([4242]) })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1, name: 'work-term' })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, true)
  assert.deepEqual(r.result, { ok: true, pid: 4242, name: 'work-term' })
  assert.deepEqual(execs, [
    ['tasklist', ['/FI', 'PID eq 4242', '/FO', 'CSV', '/NH']],
    ['taskkill', ['/PID', '4242', '/T', '/F']],
  ])
  assert.deepEqual(fs.readdirSync(path.join(home, 'sessions')), [], 'no spec, state, or stop file written')
})

test('stop_terminal: kills matching live pid via SIGTERM on non-win32', async () => {
  const alivePids = new Set([5150])
  const { agent, kills, execs, writeReg } = setup({
    platform: 'linux',
    alivePids,
    killImpl: (pid, sig) => { kills.push([pid, sig]); alivePids.delete(pid) },
  })
  writeReg('5150.json', { pid: 5150, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, true)
  assert.deepEqual(r.result, { ok: true, pid: 5150, name: null })
  assert.deepEqual(execs, [['ps', ['-o', 'comm=', '-p', '5150']]])
  assert.deepEqual(kills, [[5150, 'SIGTERM']])
})

test('stop_terminal: bad UUID -> denied bad_request', async () => {
  const { agent } = setup()
  for (const bad of ['', 'not-a-uuid', '11111111-2222-3333-4444-55555555555', 123, null, undefined]) {
    const r = await agent.handle('stop_terminal', { claude_session: bad })
    assert.equal(r.ok, false)
    assert.equal(r.denied, true)
    assert.equal(r.code, 'bad_request')
  }
})

test('stop_terminal: no record or dead pid -> denied not_found', async () => {
  const { agent, writeReg } = setup({ alivePids: new Set() })
  const missing = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(missing.ok, false)
  assert.equal(missing.denied, true)
  assert.equal(missing.code, 'not_found')

  writeReg('9999.json', { pid: 9999, sessionId: UUID_1 })
  const dead = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(dead.ok, false)
  assert.equal(dead.denied, true)
  assert.equal(dead.code, 'not_found')
})

test('stop_terminal: two live records -> denied ambiguous', async () => {
  const { agent, writeReg } = setup({ alivePids: new Set([1001, 1002]) })
  writeReg('1001.json', { pid: 1001, sessionId: UUID_1 })
  writeReg('1002.json', { pid: 1002, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, false)
  assert.equal(r.denied, true)
  assert.equal(r.code, 'ambiguous')
})

test('stop_terminal: non-claude image name (python.exe) -> denied not_claude', async () => {
  const { agent, execs, writeReg } = setup({
    platform: 'win32',
    alivePids: new Set([7777]),
    execFileImpl: (cmd, args, opts, cb) => {
      execs.push([cmd, args])
      cb(null, '"python.exe","7777","Console","1","10,000 K"\r\n', '')
    },
  })
  writeReg('7777.json', { pid: 7777, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, false)
  assert.equal(r.denied, true)
  assert.equal(r.code, 'not_claude')
  assert.equal(execs.length, 1, 'taskkill was not called')
})

test('stop_terminal: agentd-owned spec with that claude_session goes through stop()', async () => {
  const { home, agent, execs } = setup({ platform: 'win32', alivePids: new Set([8888]) })
  const id = '0123456789abcdef'
  fs.writeFileSync(path.join(home, 'sessions', `${id}.json`), JSON.stringify({
    id, dir: 'C:\\code\\app', mode: 'window', created_at: 1000, claude_session: UUID_2,
  }))
  fs.writeFileSync(path.join(home, 'sessions', `${id}.state.json`), JSON.stringify({
    status: 'running', runner_pid: 8888, claude_pid: 8889,
  }))
  const r = await agent.handle('stop_terminal', { claude_session: UUID_2 })
  assert.equal(r.ok, true)
  assert.deepEqual(r.result, { id, status: 'stopping', pid: 8889 })
  assert.equal(fs.existsSync(path.join(home, 'sessions', `${id}.stop`)), true, 'stop() wrote the stop file')
  assert.deepEqual(execs, [['taskkill', ['/PID', '8889', '/T', '/F']]])
})

test('stop_terminal: a stale record (procStart mismatch) is ignored; the live session is still stopped, not ambiguous', async () => {
  const { agent, execs, writeReg, writeRaw, starts } = setup({ platform: 'win32', alivePids: new Set([4242, 280]) })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1, name: 'live' })
  writeRaw('280.json', { pid: 280, sessionId: UUID_1, startedAt: 1796507362494, procStart: '134409373955662358' })
  starts.set(280, '134385213268363242')
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.result.pid, 4242)
  assert.deepEqual(execs.filter(e => e[0] === 'taskkill'), [['taskkill', ['/PID', '4242', '/T', '/F']]], 'the stale pid is never killed')
})

test('stop_terminal: only a stale record -> not_found and no kill', async () => {
  const { agent, execs, writeRaw, starts } = setup({ platform: 'win32', alivePids: new Set([280]) })
  writeRaw('280.json', { pid: 280, sessionId: UUID_1, procStart: '134409373955662358' })
  starts.set(280, '134385213268363242')
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, false)
  assert.equal(r.denied, true)
  assert.equal(r.code, 'not_found')
  assert.deepEqual(execs, [], 'no tasklist, no taskkill')
})

test('stop_terminal: a record without identity fields, or a failed lookup -> refused, no kill', async () => {
  const { agent, execs, writeRaw, starts } = setup({ platform: 'win32', alivePids: new Set([4242, 4243]) })
  writeRaw('4242.json', { pid: 4242, sessionId: UUID_1 })
  starts.set(4242, '1')
  const none = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(none.code, 'not_found')
  writeRaw('4243.json', { pid: 4243, sessionId: UUID_2, procStart: '5' })      // lookup returns null (starts has no entry)
  const failed = await agent.handle('stop_terminal', { claude_session: UUID_2 })
  assert.equal(failed.code, 'not_found')
  assert.deepEqual(execs, [], 'no kill')
})

test('stop_terminal: POSIX compares startedAt with the process start within 5 s', async () => {
  const alivePids = new Set([5150, 5151])
  const kills = []
  const { agent, writeRaw, starts } = setup({ platform: 'linux', alivePids, killImpl: (pid, sig) => { kills.push([pid, sig]); alivePids.delete(pid) } })
  writeRaw('5150.json', { pid: 5150, sessionId: UUID_1, startedAt: 1_000_000 })
  starts.set(5150, 1_000_000 + 60_000)
  assert.equal((await agent.handle('stop_terminal', { claude_session: UUID_1 })).code, 'not_found', 'a minute apart: stale')
  writeRaw('5151.json', { pid: 5151, sessionId: UUID_2, startedAt: 1_000_000 })
  starts.set(5151, 1_000_000 + 3_000)
  const ok = await agent.handle('stop_terminal', { claude_session: UUID_2 })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.deepEqual(kills, [[5151, 'SIGTERM']], 'only the matching pid is killed')
})

test('stop_terminal: a spec that is not running (stop() not_running) falls through to the registry kill', async () => {
  const { home, agent, execs, writeReg } = setup({ platform: 'win32', alivePids: new Set([4242]) })
  const id = '0123456789abcdef'
  fs.writeFileSync(path.join(home, 'sessions', `${id}.json`), JSON.stringify({ id, dir: 'C:\\code\\app', mode: 'headless', created_at: 1000, claude_session: UUID_1 }))
  fs.writeFileSync(path.join(home, 'sessions', `${id}.state.json`), JSON.stringify({ status: 'stopped' }))
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1, name: 'resumed' })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(r.result, { ok: true, pid: 4242, name: 'resumed' })
  assert.deepEqual(execs.filter(e => e[0] === 'taskkill'), [['taskkill', ['/PID', '4242', '/T', '/F']]])
})

test('stop_terminal: a spec that is not running and no holder -> not_running from stop()', async () => {
  const { home, agent, execs } = setup({ platform: 'win32' })
  const id = '0123456789abcdef'
  fs.writeFileSync(path.join(home, 'sessions', `${id}.json`), JSON.stringify({ id, dir: 'C:\\code\\app', mode: 'headless', created_at: 1000, claude_session: UUID_1 }))
  fs.writeFileSync(path.join(home, 'sessions', `${id}.state.json`), JSON.stringify({ status: 'stopped' }))
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'not_running')
  assert.deepEqual(execs, [])
})

test('stop_terminal: the process is still alive after the kill -> still_running', async () => {
  const { agent, execs, writeReg } = setup({
    platform: 'win32',
    alivePids: new Set([4242]),
    execFileImpl: (cmd, args, opts, cb) => {
      execs.push([cmd, args])
      cb(null, cmd === 'tasklist' ? '"claude.exe","4242","Console","1","50,000 K"\r\n' : '', '')   // taskkill does nothing
    },
  })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'still_running')
  assert.equal(execs.some(e => e[0] === 'taskkill'), true)
})

test('stop_terminal: a request past its deadline never kills (expired)', async () => {
  const { agent, execs, writeReg } = setup({ platform: 'win32', alivePids: new Set([4242]) })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 }, { deadline: Date.now() - 1 })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'expired')
  assert.deepEqual(execs, [])
})

// ---- a High-integrity (elevated terminal) process: taskkill from the Medium agentd is refused ----

// taskkill exits 1 (access denied) and the process stays; tasklist names claude.exe
const deniedExec = (execs) => (cmd, args, opts, cb) => {
  execs.push([cmd, args])
  if (cmd === 'taskkill') return cb(Object.assign(new Error('denied'), { code: 1 }), '', '')
  cb(null, cmd === 'tasklist' ? '"claude.exe","4242","Console","1","50,000 K"\r\n' : '', '')
}

test('stop_terminal: taskkill refused (exit 1) -> one elevated kill, then ok when the process is gone', async () => {
  const execs = [], calls = []
  const alivePids = new Set([4242])
  const { agent, writeReg } = setup({
    alivePids, execFileImpl: deniedExec(execs),
    elevatedKillImpl: async pid => { calls.push(pid); alivePids.delete(pid); return 'ok' },
  })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1, name: 'elev' })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, true)
  assert.deepEqual(r.result, { ok: true, pid: 4242, name: 'elev' })
  assert.deepEqual(calls, [4242])
})

test('stop_terminal: taskkill refused and the policy prompts -> access_denied, no prompt raised', async () => {
  const execs = [], calls = []
  const { agent, writeReg } = setup({
    alivePids: new Set([4242]), execFileImpl: deniedExec(execs),
    elevatedKillImpl: async pid => { calls.push(pid); return 'prompt' },
  })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'access_denied')
  assert.match(r.message, /administrator/)
  assert.deepEqual(calls, [4242])
})

// taskkill exits 0 but the process lingers a moment (it is ending): the elevated kill must not run
test('stop_terminal: taskkill exit 0 and the pid ends a moment later -> ok, no elevated kill', async () => {
  const calls = []
  const alivePids = new Set([4242])
  const { agent, writeReg } = setup({
    alivePids,
    execFileImpl: (cmd, args, opts, cb) => {
      if (cmd === 'taskkill') { setTimeout(() => alivePids.delete(4242), 200); return cb(null, '', '') }
      cb(null, cmd === 'tasklist' ? '"claude.exe","4242","Console","1","50,000 K"\r\n' : '', '')
    },
    elevatedKillImpl: async pid => { calls.push(pid); return 'ok' },
  })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, true)
  assert.deepEqual(calls, [])
})

test('stop_terminal: taskkill exit 1 but the pid is already gone -> ok, no elevated kill', async () => {
  const calls = []
  const alivePids = new Set([4242])
  const { agent, writeReg } = setup({
    alivePids,
    execFileImpl: (cmd, args, opts, cb) => {
      if (cmd === 'taskkill') { alivePids.delete(4242); return cb(Object.assign(new Error('not found'), { code: 1 }), '', '') }
      cb(null, cmd === 'tasklist' ? '"claude.exe","4242","Console","1","50,000 K"\r\n' : '', '')
    },
    elevatedKillImpl: async pid => { calls.push(pid); return 'ok' },
  })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, true)
  assert.deepEqual(calls, [])
})

test('stop_terminal: a non-win32 platform never runs the elevated kill', async () => {
  const calls = []
  const alivePids = new Set([4242])
  const { agent, writeReg } = setup({
    platform: 'linux', alivePids, killImpl: pid => { alivePids.delete(pid) },
    execFileImpl: (cmd, args, opts, cb) => cb(null, cmd === 'ps' ? 'claude\n' : '', ''),
    elevatedKillImpl: async pid => { calls.push(pid); return 'ok' },
  })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, true)
  assert.deepEqual(calls, [])
})

test('stop_terminal: the deadline passes while taskkill runs -> expired, no elevated kill', async () => {
  const calls = []
  let t = 1000
  const { agent, writeReg } = setup({
    alivePids: new Set([4242]), now: () => t,
    execFileImpl: (cmd, args, opts, cb) => {
      if (cmd === 'taskkill') { t = 6000; return cb(Object.assign(new Error('denied'), { code: 1 }), '', '') }
      cb(null, cmd === 'tasklist' ? '"claude.exe","4242","Console","1","50,000 K"\r\n' : '', '')
    },
    elevatedKillImpl: async pid => { calls.push(pid); return 'ok' },
  })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 }, { deadline: 5000 })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'expired')
  assert.deepEqual(calls, [])
})

test('stop_terminal: the elevated kill gets the time left before the deadline (minus the confirm wait), at most 15 s', async () => {
  const run = async (deadline) => {
    const execs = [], seen = []
    const alivePids = new Set([4242])
    const { agent, writeReg } = setup({
      alivePids, now: () => 1000, execFileImpl: deniedExec(execs),
      elevatedKillImpl: async (pid, procStart, opts) => { seen.push([pid, procStart, opts.timeoutMs]); alivePids.delete(pid); return 'ok' },
    })
    writeReg('4242.json', { pid: 4242, sessionId: UUID_1 })
    const r = await agent.handle('stop_terminal', { claude_session: UUID_1 }, deadline === undefined ? {} : { deadline })
    return { r, seen }
  }
  assert.deepEqual((await run(undefined)).seen, [[4242, '4242', 15000]])
  assert.deepEqual((await run(1000 + 2000 + 60000)).seen, [[4242, '4242', 15000]])
  assert.deepEqual((await run(1000 + 2000 + 5000)).seen, [[4242, '4242', 5000]])
  assert.deepEqual((await run(1000 + 2000 + 1000)).seen, [[4242, '4242', 1000]])
  const low = await run(1000 + 2000 + 999)
  assert.equal(low.r.code, 'expired')
  assert.deepEqual(low.seen, [])
})

test('stop_terminal: the elevated child says the pid is not the recorded process -> not_found', async () => {
  const execs = []
  const { agent, writeReg } = setup({
    alivePids: new Set([4242]), execFileImpl: deniedExec(execs),
    elevatedKillImpl: async () => 'mismatch',
  })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, false)
  assert.equal(r.denied, true)
  assert.equal(r.code, 'not_found')
})

test('stop_terminal: elevated kill failed and the process stays -> still_running', async () => {
  const execs = [], calls = []
  const { agent, writeReg } = setup({
    alivePids: new Set([4242]), execFileImpl: deniedExec(execs),
    elevatedKillImpl: async pid => { calls.push(pid); return 'failed' },
  })
  writeReg('4242.json', { pid: 4242, sessionId: UUID_1 })
  const r = await agent.handle('stop_terminal', { claude_session: UUID_1 })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'still_running')
  assert.deepEqual(calls, [4242])
})

const fakeExec = (stdout, err = null, seen = []) => (cmd, args, opts, cb) => { seen.push([cmd, args, opts]); cb(err, stdout, '') }

test('runElevatedKill: the outer script gates the RunAs; the elevated child checks the identity and kills', async () => {
  const seen = []
  assert.equal(await runElevatedKill(4242, '133000000000000000', { execFileImpl: fakeExec('exit:0', null, seen) }), 'ok')
  const [cmd, args, opts] = seen[0]
  assert.equal(cmd, 'powershell')
  assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command'])
  const outer = args[3]
  assert.match(outer, /EnableLUA -eq 1/)
  assert.match(outer, /ConsentPromptBehaviorAdmin -ne 0/)
  assert.match(outer, /S-1-5-32-544/)
  assert.match(outer, /-Verb RunAs/)
  assert.match(outer, /System32\/WindowsPowerShell\/v1\.0\/powershell\.exe/)
  assert.ok(outer.indexOf('EnableLUA') < outer.indexOf('Start-Process'), 'the gate comes before Start-Process')
  assert.ok(outer.indexOf('S-1-5-32-544') < outer.indexOf('Start-Process'))
  assert.equal(outer.indexOf('-Verb RunAs'), outer.lastIndexOf('-Verb RunAs'))
  assert.match(outer, /'-NoProfile','-NonInteractive','-EncodedCommand'/)
  assert.doesNotMatch(outer, /taskkill/, 'taskkill only runs in the encoded inner script')
  const b64 = outer.match(/'-EncodedCommand','([A-Za-z0-9+/=]+)'/)[1]
  const inner = Buffer.from(b64, 'base64').toString('utf16le')
  assert.match(inner, /Get-Process -Id 4242 -ErrorAction Stop/)
  assert.match(inner, /\$p\.Handle/)
  assert.match(inner, /ToFileTimeUtc\(\) -ne 133000000000000000/)
  assert.match(inner, /exit 3/)
  assert.match(inner, /System32\/taskkill\.exe/)
  assert.match(inner, /\/PID 4242 \/T \/F/)
  assert.ok(inner.indexOf('exit 3') < inner.indexOf('taskkill'), 'the identity check comes before the kill')
  assert.equal(opts.timeout, 15000)
  assert.equal(opts.windowsHide, true)
})

test('runElevatedKill: the timeout option reaches execFile; the output maps to the result', async () => {
  const run = async (stdout, err = null) => runElevatedKill(4242, '5', { execFileImpl: fakeExec(stdout, err), timeoutMs: 3000 })
  assert.equal(await run('prompt'), 'prompt')
  assert.equal(await run('nolua'), 'failed')
  assert.equal(await run('exit:0'), 'ok')
  assert.equal(await run('exit:3'), 'mismatch')
  assert.equal(await run('exit:1'), 'failed')
  assert.equal(await run('error'), 'failed')
  assert.equal(await run(''), 'failed')
  assert.equal(await run('', new Error('boom')), 'failed')
  const seen = []
  await runElevatedKill(4242, '5', { execFileImpl: fakeExec('exit:0', null, seen), timeoutMs: 3000 })
  assert.equal(seen[0][2].timeout, 3000)
})

test('runElevatedKill: a bad pid or procStart never reaches powershell', async () => {
  const bad = [[0, '5'], [-1, '5'], [1.5, '5'], ['4242', '5'], [null, '5'], [undefined, '5'], [NaN, '5'],
    [4242, undefined], [4242, null], [4242, ''], [4242, 'abc'], [4242, '5; calc'], [4242, "5'"], [4242, 5], [4242, '-1'], [4242, '1.5']]
  for (const [pid, procStart] of bad) {
    let called = false
    assert.equal(await runElevatedKill(pid, procStart, { execFileImpl: () => { called = true } }), 'failed', `${pid} ${procStart}`)
    assert.equal(called, false, `${pid} ${procStart}`)
  }
})

// the real gate lines in a real powershell against fake registry objects (no RunAs involved)
test('elevation gate (win32 powershell): fails closed on every unknown, passes only LUA 1 + prompt level 0', { skip: process.platform !== 'win32' }, () => {
  const run = (k) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$k = ${k}; ${ELEVATION_KEY_GATE}; 'pass'`], { encoding: 'utf8', windowsHide: true }).trim()
  assert.equal(run('$null'), 'nolua')
  assert.equal(run('[pscustomobject]@{}'), 'nolua')
  assert.equal(run('[pscustomobject]@{ ConsentPromptBehaviorAdmin = 0 }'), 'nolua')
  assert.equal(run('[pscustomobject]@{ EnableLUA = 0; ConsentPromptBehaviorAdmin = 0 }'), 'nolua')
  assert.equal(run('[pscustomobject]@{ EnableLUA = 1; ConsentPromptBehaviorAdmin = 5 }'), 'prompt')
  assert.equal(run('[pscustomobject]@{ EnableLUA = 1; ConsentPromptBehaviorAdmin = 2 }'), 'prompt')
  assert.equal(run('[pscustomobject]@{ EnableLUA = 1 }'), 'prompt')
  assert.equal(run('[pscustomobject]@{ EnableLUA = 1; ConsentPromptBehaviorAdmin = 0 }'), 'pass')
})

test('elevation gate (win32 powershell): the admin line parses and answers pass or prompt', { skip: process.platform !== 'win32' }, () => {
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `${ELEVATION_ADMIN_GATE}; 'pass'`], { encoding: 'utf8', windowsHide: true }).trim()
  assert.ok(out === 'pass' || out === 'prompt', out)
  assert.match(ELEVATION_ADMIN_GATE, /S-1-5-32-544/)
})
