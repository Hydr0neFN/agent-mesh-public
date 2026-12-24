// Regression tests for round 6: the Claude Code session is found by process ancestry, not by the
// session id in the MCP server's env. Claude Code can change a running session's id (/clear,
// /compact continuation, resume), and with it the name and inbox socket; the env keeps the id at
// spawn. The registry file <config dir>/sessions/<claude pid>.json is the live truth.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { startMesh, startSession, peerList, until, tmpDir, randomUUID, REPO } from '../acceptance/helpers.js'
import { readClaudeSession, readSessionTitle, parseProcessTable, walkAncestors, ancestorPids } from '../../lib/claude-session.js'
import { createPostman } from '../../lib/postman.js'

const CWD_NAME = path.basename(REPO)   // startSession runs the MCP server in the repo checkout (a worktree folder is not named agent-mesh)

// A fake Claude Code config dir. `claude(pid, ...)` writes <pid>.json like the registry of a running session.
function claudeDir() {
  const dir = tmpDir('mesh-r6-claude-')
  return {
    dir,
    claude(pid, sessionId, { name, nameSource = 'user', socket, cwd = process.cwd() } = {}) {
      fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'sessions', `${pid}.json`), JSON.stringify({
        pid, sessionId, cwd, ...(name ? { name, nameSource } : {}), ...(socket ? { messagingSocketPath: socket } : {}),
      }))
    },
  }
}

const online = async (viewer, address) => (await peerList(viewer)).find(p => p.address === address && p.online)
const names = async viewer => (await peerList(viewer)).filter(p => p.online).map(p => p.address)

test('R6 process table: parsed, and the parent chain is walked nearest first without looping', () => {
  const table = parseProcessTable('  10 1\r\n20 10\n30 20\nnot a line\n40 40\n')
  assert.deepEqual(walkAncestors(table, 30), [20, 10, 1], 'stops where the table ends (pid 1 has no row)')
  assert.deepEqual(walkAncestors(table, 40), [], 'a self-parent does not loop')
  assert.deepEqual(walkAncestors(table, 999), [])
})

test('R6 ancestorPids: one listing, this process\'s real parent chain', () => {
  const chain = ancestorPids()
  assert.ok(chain.length >= 1)
  assert.equal(chain[0], process.ppid)
  assert.equal(ancestorPids(), chain, 'cached')
  // a failing listing degrades to the parent alone
  const broken = ancestorPids({ pid: 77, ppid: 66, run: () => { throw new Error('no ps') } })
  assert.deepEqual(broken, [66])
})

test('R6 readClaudeSession: the ancestor\'s record beats the env session id and carries the live id, name and socket', () => {
  const c = claudeDir(), env = { CLAUDE_CONFIG_DIR: c.dir }
  const spawnId = randomUUID(), liveId = randomUUID()
  // the record the env id points at is the stale one (a former session of another process)
  c.claude(5001, spawnId, { name: 'Stale', socket: '\\\\.\\pipe\\LOCAL\\cc-msg-old' })
  c.claude(5002, liveId, { name: 'MainSuccessor', socket: '\\\\.\\pipe\\LOCAL\\cc-msg-new' })
  const r = readClaudeSession(spawnId, { env, ancestors: [5003, 5002, 5000] })
  assert.deepEqual({ ...r }, { sessionId: liveId, title: 'MainSuccessor', socket: '\\\\.\\pipe\\LOCAL\\cc-msg-new', pid: 5002, source: 'ancestry' })
  assert.equal(readSessionTitle(spawnId, { env, ancestors: [5002] }), 'MainSuccessor')
  // the same process, later: Claude Code rewrote the record
  c.claude(5002, randomUUID(), { name: 'AfterClear', socket: '\\\\.\\pipe\\LOCAL\\cc-msg-newer' })
  const later = readClaudeSession(spawnId, { env, ancestors: [5002] })
  assert.equal(later.title, 'AfterClear')
  assert.notEqual(later.sessionId, liveId)
  assert.equal(later.socket, '\\\\.\\pipe\\LOCAL\\cc-msg-newer')
})

test('R6 readClaudeSession: a record that is no ancestor is ignored, even for the same cwd; then the env session id, then custom-title.json', () => {
  const c = claudeDir(), env = { CLAUDE_CONFIG_DIR: c.dir }
  const sid = randomUUID()
  c.claude(6001, randomUUID(), { name: 'Impostor', cwd: process.cwd() })
  let r = readClaudeSession(sid, { env, ancestors: [6002, 6003] })
  assert.deepEqual({ ...r }, { sessionId: sid, title: null, socket: null, pid: null, source: 'none' })
  // the env id finds its record when no ancestor has one
  c.claude(6004, sid, { name: 'ByEnvId', socket: 'sock-by-id' })
  r = readClaudeSession(sid, { env, ancestors: [6002] })
  assert.equal(r.title, 'ByEnvId'); assert.equal(r.source, 'session-id'); assert.equal(r.socket, 'sock-by-id')
  // a record whose file name and pid disagree is not trusted as the ancestor's
  fs.writeFileSync(path.join(c.dir, 'sessions', '6005.json'), JSON.stringify({ pid: 1, sessionId: randomUUID(), name: 'Liar', nameSource: 'user' }))
  assert.notEqual(readClaudeSession(sid, { env, ancestors: [6005] }).title, 'Liar')
  // custom-title.json when there is no registry entry at all
  const c2 = claudeDir(), sid2 = randomUUID()
  const d = path.join(c2.dir, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'), sid2)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, 'custom-title.json'), JSON.stringify({ customTitle: 'FromFile' }))
  r = readClaudeSession(sid2, { env: { CLAUDE_CONFIG_DIR: c2.dir }, ancestors: [1] })
  assert.equal(r.title, 'FromFile'); assert.equal(r.source, 'title-file'); assert.equal(r.sessionId, sid2)
  // an ancestor's derived name is not a title
  c.claude(6006, randomUUID(), { name: 'claudes-guess', nameSource: 'derived' })
  assert.equal(readClaudeSession(sid, { env, ancestors: [6006] }).title, null)
})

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

test('R6 the postman reads the socket and session id live: a changed id and socket are the wake-up target', async () => {
  const bin = path.join(os.tmpdir(), 'no-such-claude-bin')
  const oldId = randomUUID(), newId = randomUUID()
  const state = { socket: '/tmp/claude/cc-msg-old.sock', sessionId: oldId }
  const agents = JSON.stringify([{ sessionId: oldId, name: 'OldName' }, { sessionId: newId, name: 'MainSuccessor' }])
  const sp = fakeSpawn(args => (args[0] === 'agents' ? { code: 0, stdout: agents } : { code: 0, stdout: '' }))
  const pm = createPostman({ direct: false, haikuFallback: true, bin, socket: () => state.socket, sessionId: () => state.sessionId, dir: tmpDir('mesh-r6-pm-'), spawnImpl: sp.impl })
  const sent = () => sp.calls.filter(c => c.args.includes('haiku')).map(c => c.input)
  await pm.notify({ kind: 'message', msg_id: 'mvr60001', from: 'mac/x', trust: 'auto' })
  assert.ok(sent().length >= 1 && sent().every(i => i.includes('/tmp/claude/cc-msg-old.sock') || i.includes('OldName')), sent().join('\n---\n'))
  sp.calls.length = 0
  state.socket = '/tmp/claude/cc-msg-new.sock'; state.sessionId = newId
  await pm.notify({ kind: 'message', msg_id: 'mvr60002', from: 'mac/x', trust: 'auto' })
  const after = sent()
  assert.ok(after.length >= 2, 'uds first, then the name')
  assert.ok(after[0].includes('uds:/tmp/claude/cc-msg-new.sock') && !after[0].includes('cc-msg-old'), after[0])
  assert.ok(after[1].includes('MainSuccessor') && !after.some(i => i.includes('OldName')), after[1])
})

test('R6 the MCP server takes id and name from the ancestor\'s registry record, not from the env id', { timeout: 90000 }, async () => {
  const m = await startMesh({ pages: false })
  const c = claudeDir(), envId = randomUUID(), liveId = randomUUID()
  // this test process is the MCP server's parent: its pid is the "claude process"
  c.claude(process.pid, liveId, { name: 'MainSuccessor' })
  c.claude(999999, envId, { name: 'Impostor' })   // same cwd, same id as the env, but no ancestor
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), sessionId: envId, env: { CLAUDE_CONFIG_DIR: c.dir } })
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watch' })
  try {
    const p = await until(() => online(watcher, 'pc/MainSuccessor'), 'registered under the /rename title', 40000, 500)
    assert.equal(p.session_id, liveId)
    const all = await names(watcher)
    assert.ok(!all.includes('pc/Impostor') && !all.includes(`pc/${CWD_NAME}`), all.join(','))
  } finally { await a.close(); await watcher.close(); await m.stop() }
})

test('R6 a non-ancestor registry entry with the same cwd is ignored: the cwd name is used', { timeout: 90000 }, async () => {
  const m = await startMesh({ pages: false })
  const c = claudeDir()
  c.claude(999999, randomUUID(), { name: 'Impostor' })
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), env: { CLAUDE_CONFIG_DIR: c.dir } })
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watch' })
  try {
    await until(() => online(watcher, `pc/${CWD_NAME}`), 'cwd name', 40000, 500)
    assert.ok(!(await names(watcher)).includes('pc/Impostor'))
  } finally { await a.close(); await watcher.close(); await m.stop() }
})

test('R6 the session id changes mid-run: the name stays the /rename title, the id follows, queued messages survive; a rename together with the id moves them too', { timeout: 180000 }, async () => {
  const m = await startMesh({ pages: false })
  const c = claudeDir(), envId = randomUUID(), id2 = randomUUID(), id3 = randomUUID()
  c.claude(process.pid, envId, { name: 'MainSuccessor', socket: '\\\\.\\pipe\\LOCAL\\cc-msg-before' })
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), sessionId: envId, env: { CLAUDE_CONFIG_DIR: c.dir } })
  const sender = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'sender' })
  try {
    const first = await until(() => online(sender, 'pc/MainSuccessor'), 'registered', 40000, 500)
    assert.equal(first.session_id, envId)
    const { msg_id } = await sender.ok('mesh_send', { to: 'pc/MainSuccessor', text: 'queued under the old id' })

    // /clear: same process, new id, same name
    c.claude(process.pid, id2, { name: 'MainSuccessor', socket: '\\\\.\\pipe\\LOCAL\\cc-msg-after' })
    const second = await until(async () => { const p = await online(sender, 'pc/MainSuccessor'); return p?.session_id === id2 && p }, 'name re-registered under the new id', 60000, 500)
    assert.equal(second.session_id, id2)
    assert.ok(!(await names(sender)).some(n => n !== 'pc/MainSuccessor' && n.startsWith('pc/') && n !== 'mac/sender'), (await names(sender)).join(','))
    const read = await a.ok('mesh_read', { msg_id })
    assert.equal(read.message?.text ?? read.text, 'queued under the old id')
    assert.equal((await a.ok('mesh_peers')).you.session_id, id2)
    const viaNew = await sender.ok('mesh_send', { to: 'pc/MainSuccessor', text: 'after the id change' })
    await until(async () => (await a.call('mesh_read', { msg_id: viaNew.msg_id })).json, 'message to the new id arrives', 30000)

    // resume into a differently named session: new id and new name at once
    const pending = await sender.ok('mesh_send', { to: 'pc/MainSuccessor', text: 'queued before id and name change' })
    c.claude(process.pid, id3, { name: 'Renamed Too' })
    const third = await until(async () => { const p = await online(sender, 'pc/Renamed-Too'); return p?.session_id === id3 && p }, 'moved to the new name under the new id', 80000, 500)
    assert.equal(third.session_id, id3)
    assert.ok(!(await names(sender)).includes('pc/MainSuccessor'), 'the old name is gone')
    const moved = await until(async () => (await a.call('mesh_read', { msg_id: pending.msg_id })).json, 'queued message followed', 30000)
    assert.equal(moved.message?.text ?? moved.text, 'queued before id and name change')
  } finally { await a.close(); await sender.close(); await m.stop() }
})
