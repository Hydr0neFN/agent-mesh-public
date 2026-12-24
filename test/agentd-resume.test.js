// The passkey-gated `resume` action of lib/agentd.js: clears the stop mark of a stopped session, never spawns
// anything itself, and leaves the next `send` to continue the conversation with `claude -p --resume`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir } from './helpers.js'
import { createAgent } from '../lib/agentd.js'
import { writeLineage } from '../lib/lineage.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 8000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = await fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(50)
  }
}

function layout() {
  const root = fs.realpathSync.native(tmpDir('agentd-resume-'))
  const allowed = path.join(root, 'allowed')
  fs.mkdirSync(allowed, { recursive: true })
  return { root, allowed }
}

// A stand-in `claude` for -p runs: logs argv / stdin, answers with the JSON of --output-format json.
// SLOW in the prompt = lasts 60 s (until killed).
function fakeClaude() {
  const root = tmpDir('agentd-resume-fake-')
  const log = path.join(root, 'claude-calls.jsonl')
  const script = path.join(root, 'fake-claude.cjs')
  fs.writeFileSync(script, `
const fs = require('node:fs')
const args = process.argv.slice(2)
let input = ''
process.stdin.on('data', d => { input += d }).on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input, pid: process.pid }) + '\\n')
  const sid = args[args.indexOf('--session-id') + 1] || args[args.indexOf('--resume') + 1]
  const done = () => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo: ' + input.trim(), session_id: sid }))
  if (input.includes('SLOW')) setTimeout(done, 60000); else if (input.includes('MEDIUM')) setTimeout(done, 700); else done()
})
`)
  return { script, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []) }
}
function realAgent(L, { cfg: over = {}, extra = {}, env = {} } = {}) {
  const fc = fakeClaude()
  const meshHome = tmpDir('agentd-resume-meshhome-')
  const home = path.join(meshHome, 'agentd')
  const cfg = { dirs: [{ path: L.allowed, label: 'a' }], problems: [], max_sessions: 5, claude_bin: fc.script, terminal: 'auto', mode: 'headless', permission_mode: 'bypassPermissions', ...over }
  const registryDir = path.join(meshHome, 'registry')
  fs.mkdirSync(registryDir)
  const agent = createAgent({ home, loadConfigImpl: () => cfg, env: { ...process.env, ...env }, registryDir, stopGraceMs: 3000, ...extra })
  return { agent, fc, home, cfg, registryDir }
}
const statusOf = async (agent, id) => (await agent.handle('list_sessions')).result.sessions.find(s => s.id === id)
const stateOf = (home, id) => JSON.parse(fs.readFileSync(path.join(home, 'sessions', `${id}.state.json`), 'utf8'))
const stopPath = (home, id) => path.join(home, 'sessions', `${id}.stop`)

async function idleSession(x, L, prompt = 'quick') {
  const r = (await x.agent.handle('start', { dir: L.allowed, prompt })).result
  await until(async () => (await statusOf(x.agent, r.id)).status === 'idle', 'idle')
  return r
}

test('resume: a stopped headless session loses its stop mark and is idle; the next send runs claude -p --resume', async () => {
  const L = layout()
  const x = realAgent(L)
  const r = await idleSession(x, L)
  assert.equal((await x.agent.handle('stop', { id: r.id })).ok, true)
  assert.equal((await statusOf(x.agent, r.id)).status, 'stopped')
  assert.equal(fs.existsSync(stopPath(x.home, r.id)), true)
  assert.equal((await x.agent.handle('send', { id: r.id, text: 'too early' })).code, 'session_stopped')

  const res = await x.agent.handle('resume', { id: r.id })
  assert.deepEqual(res, { ok: true, result: { id: r.id, status: 'idle', resumed: true } })
  assert.equal(fs.existsSync(stopPath(x.home, r.id)), false, 'the stop file is gone')
  assert.equal(stateOf(x.home, r.id).status, 'idle')
  assert.equal((await statusOf(x.agent, r.id)).status, 'idle')

  const before = x.fc.calls().length
  const s = await x.agent.handle('send', { id: r.id, text: 'after resume' })
  assert.equal(s.ok, true, JSON.stringify(s))
  await until(() => x.fc.calls().length === before + 1, 'the -p run')
  const c = x.fc.calls()[before]
  assert.deepEqual(c.args.slice(0, 5), ['-p', '--output-format', 'json', '--resume', r.claude_session])
  assert.equal(c.args.includes('--session-id'), false)
  assert.equal(c.input, 'after resume')
  await x.agent.shutdown()
})

test('resume: a session that was never stopped is a no-op (resumed:false, state unchanged)', async () => {
  const L = layout()
  const x = realAgent(L)
  const r = await idleSession(x, L)
  const sf = path.join(x.home, 'sessions', `${r.id}.state.json`)
  const stateBefore = fs.readFileSync(sf, 'utf8')
  const res = await x.agent.handle('resume', { id: r.id })
  assert.deepEqual(res, { ok: true, result: { id: r.id, status: 'idle', resumed: false } })
  assert.equal(fs.readFileSync(sf, 'utf8'), stateBefore)
  assert.equal(fs.existsSync(stopPath(x.home, r.id)), false)
  await x.agent.shutdown()
})

test('resume: while the stopped run is still ending the answer is session_busy and the session stays stopped', async () => {
  const L = layout()
  const x = realAgent(L)
  const r = (await x.agent.handle('start', { dir: L.allowed, prompt: 'SLOW run' })).result
  await until(async () => (await statusOf(x.agent, r.id)).status === 'running', 'running')
  await until(() => x.fc.calls().length === 1, 'the run to have read its prompt')
  // the run is live and the session is marked stopped: what a stop leaves for the moment before the run has ended
  fs.writeFileSync(stopPath(x.home, r.id), String(Date.now()))
  const sf = path.join(x.home, 'sessions', `${r.id}.state.json`)
  fs.writeFileSync(sf, JSON.stringify({ ...JSON.parse(fs.readFileSync(sf, 'utf8')), status: 'stopped' }))
  const res = await x.agent.handle('resume', { id: r.id })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'session_busy')
  assert.equal(fs.existsSync(stopPath(x.home, r.id)), true, 'the stop file stays')
  assert.equal(stateOf(x.home, r.id).status, 'stopped')
  await x.agent.shutdown()
})

test('resume: sessions this agentd did not start, malformed ids, expired requests and failed sessions are refused with exact codes', async () => {
  const L = layout()
  const x = realAgent(L)
  assert.equal((await x.agent.handle('resume', { id: '0123456789abcdef' })).code, 'not_ours')
  for (const id of [undefined, 5, '../x', 'ABCDEFABCDEFABCD', '']) assert.equal((await x.agent.handle('resume', { id })).code, 'bad_id', String(id))
  assert.equal((await x.agent.handle('resume')).code, 'bad_id')

  const r = await idleSession(x, L)
  const sf = path.join(x.home, 'sessions', `${r.id}.state.json`)
  fs.writeFileSync(sf, JSON.stringify({ ...stateOf(x.home, r.id), status: 'failed' }))
  assert.equal((await x.agent.handle('resume', { id: r.id })).code, 'session_failed')
  assert.equal(stateOf(x.home, r.id).status, 'failed', 'unchanged')

  const late = await x.agent.handle('resume', { id: r.id }, { deadline: Date.now() - 1000 })
  assert.equal(late.code, 'expired')
  await x.agent.shutdown()
})

test('resume: a stopped window session only loses its stop file; its state is untouched', async () => {
  const L = layout()
  const spawnImpl = () => ({ on() {}, once() {}, unref() {}, pid: 1, stdin: { end() {}, on() {} }, stdout: { on() {} }, stderr: { on() {} } })
  const x = realAgent(L, { cfg: { mode: 'window', terminal: 'cmd' }, extra: { platform: 'win32', startWaitMs: 0, spawnImpl } })
  const r = (await x.agent.handle('start', { dir: L.allowed, prompt: 'hi', name: 'win' })).result
  assert.equal(r.mode, 'window')
  const sf = path.join(x.home, 'sessions', `${r.id}.state.json`)
  fs.writeFileSync(sf, JSON.stringify({ runner_pid: 2 ** 22 + 77, claude_pid: null, status: 'exited', exit_code: 0 }))
  fs.writeFileSync(stopPath(x.home, r.id), String(Date.now()))
  const stateBefore = fs.readFileSync(sf, 'utf8')
  const res = await x.agent.handle('resume', { id: r.id })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.result.id, r.id)
  assert.equal(res.result.resumed, true)
  assert.equal(fs.existsSync(stopPath(x.home, r.id)), false)
  assert.equal(fs.readFileSync(sf, 'utf8'), stateBefore, 'state untouched')
})

test('resume: spawns nothing by itself', async () => {
  const L = layout()
  const x = realAgent(L)
  const r = await idleSession(x, L)
  await x.agent.handle('stop', { id: r.id })
  const before = x.fc.calls().length
  assert.equal((await x.agent.handle('resume', { id: r.id })).result.resumed, true)
  assert.equal((await x.agent.handle('resume', { id: r.id })).result.resumed, false)
  await sleep(300)
  assert.equal(x.fc.calls().length, before, 'no claude process was started')
  await x.agent.shutdown()
})

// ---- review fixes: first_done after a stop in the first run, and the busy checks ----

const transcriptFor = (cfgDir, r) => path.join(cfgDir, 'projects', String(r.dir).replace(/[^A-Za-z0-9]/g, '-'), `${r.claude_session}.jsonl`)
// what a stop during the very first run leaves: stop file, status stopped, first_done still false
function stopInFirstRun(x, r) {
  const sf = path.join(x.home, 'sessions', `${r.id}.state.json`)
  fs.writeFileSync(sf, JSON.stringify({ ...stateOf(x.home, r.id), status: 'stopped', first_done: false }))
  fs.writeFileSync(stopPath(x.home, r.id), String(Date.now()))
}

test('resume: a stop in the first run with the transcript on disk sets first_done, so the next send is --resume, not --session-id', async () => {
  const L = layout()
  const cfgDir = tmpDir('agentd-resume-claudecfg-')
  const x = realAgent(L, { env: { CLAUDE_CONFIG_DIR: cfgDir } })
  const r = await idleSession(x, L)
  stopInFirstRun(x, r)
  fs.mkdirSync(path.dirname(transcriptFor(cfgDir, r)), { recursive: true })
  fs.writeFileSync(transcriptFor(cfgDir, r), '{}\n')
  assert.equal((await x.agent.handle('resume', { id: r.id })).result.resumed, true)
  assert.equal(stateOf(x.home, r.id).first_done, true)
  const before = x.fc.calls().length
  assert.equal((await x.agent.handle('send', { id: r.id, text: 'after resume' })).ok, true)
  await until(() => x.fc.calls().length === before + 1, 'the -p run')
  const c = x.fc.calls()[before]
  assert.equal(c.args.includes('--resume'), true)
  assert.equal(c.args.includes('--session-id'), false)
  await x.agent.shutdown()
})

test('resume: a stop in the first run without a transcript leaves first_done false (the next run creates the session)', async () => {
  const L = layout()
  const cfgDir = tmpDir('agentd-resume-claudecfg-')
  const x = realAgent(L, { env: { CLAUDE_CONFIG_DIR: cfgDir } })
  const r = await idleSession(x, L)
  stopInFirstRun(x, r)
  assert.equal((await x.agent.handle('resume', { id: r.id })).result.resumed, true)
  assert.equal(stateOf(x.home, r.id).first_done, false)
  await x.agent.shutdown()
})

test('resume: while the finished run is still settling its phone answers the answer is session_busy', async () => {
  const L = layout()
  let release
  const gate = new Promise(r => { release = r })
  const x = realAgent(L, { extra: { askStatus: () => gate } })
  const r = (await x.agent.handle('start', { dir: L.allowed, prompt: 'MEDIUM run' })).result
  await until(async () => (await statusOf(x.agent, r.id)).status === 'running', 'running')
  writeLineage(path.dirname(x.home), 'dev', { session_id: r.claude_session, pid: process.pid, cwd: '/x' })
  const d = await x.agent.handle('deliver_answer', { claude_session: r.claude_session, mesh_session: 'dev', text: 'the answer', ask_id: 'ask_0123456789abcdef' })
  assert.equal(d.ok, true, JSON.stringify(d))
  await until(() => stateOf(x.home, r.id).runs === 1, 'the run to end')   // askStatus now holds settleAnswers open
  fs.writeFileSync(stopPath(x.home, r.id), String(Date.now()))
  const sf = path.join(x.home, 'sessions', `${r.id}.state.json`)
  fs.writeFileSync(sf, JSON.stringify({ ...stateOf(x.home, r.id), status: 'stopped' }))
  const res = await x.agent.handle('resume', { id: r.id })
  assert.equal(res.code, 'session_busy', JSON.stringify(res))
  assert.equal(fs.existsSync(stopPath(x.home, r.id)), true)
  release('consumed')
  await x.agent.shutdown()
})

test('resume: a run left by a previous agentd that is still alive (run_pid) is session_busy', async () => {
  const L = layout()
  const x = realAgent(L)
  const r = await idleSession(x, L)
  const sf = path.join(x.home, 'sessions', `${r.id}.state.json`)
  fs.writeFileSync(sf, JSON.stringify({ ...stateOf(x.home, r.id), status: 'stopped', run_pid: process.pid }))
  fs.writeFileSync(stopPath(x.home, r.id), String(Date.now()))
  const res = await x.agent.handle('resume', { id: r.id })
  assert.equal(res.code, 'session_busy', JSON.stringify(res))
  assert.equal(fs.existsSync(stopPath(x.home, r.id)), true)
  assert.equal(stateOf(x.home, r.id).status, 'stopped')
  await x.agent.shutdown()
})

test('resume: a window session whose runner is still alive and running is session_busy', async () => {
  const L = layout()
  const spawnImpl = () => ({ on() {}, once() {}, unref() {}, pid: 1, stdin: { end() {}, on() {} }, stdout: { on() {} }, stderr: { on() {} } })
  const x = realAgent(L, { cfg: { mode: 'window', terminal: 'cmd' }, extra: { platform: 'win32', startWaitMs: 0, spawnImpl } })
  const r = (await x.agent.handle('start', { dir: L.allowed, prompt: 'hi', name: 'win' })).result
  const sf = path.join(x.home, 'sessions', `${r.id}.state.json`)
  fs.writeFileSync(sf, JSON.stringify({ runner_pid: process.pid, claude_pid: null, status: 'running' }))
  fs.writeFileSync(stopPath(x.home, r.id), String(Date.now()))
  const res = await x.agent.handle('resume', { id: r.id })
  assert.equal(res.code, 'session_busy', JSON.stringify(res))
  assert.equal(fs.existsSync(stopPath(x.home, r.id)), true)
})
