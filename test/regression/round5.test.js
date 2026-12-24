// Regression tests for the Claude Code session name as the mesh session name (round 5):
//   MESH_SESSION > the session's own name (/rename) > the project directory name,
//   and a /rename after start moves the session, with what was queued for it, to the new name.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startMesh, startSession, peerList, until, tmpDir, randomUUID, REPO } from '../acceptance/helpers.js'
import { readSessionTitle } from '../../lib/claude-session.js'

const CWD_NAME = path.basename(REPO)   // startSession runs the MCP server in the repo checkout (a worktree folder is not named agent-mesh)

// A fake Claude Code config dir: the live session registry and/or the per-session custom-title.json.
function claudeDir() {
  const dir = tmpDir('mesh-r5-claude-')
  return {
    dir,
    registry(sessionId, name, nameSource = 'user') {
      fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'sessions', `${sessionId.slice(0, 8)}.json`), JSON.stringify({ pid: 4242, sessionId, cwd: process.cwd(), name, nameSource }))
    },
    customTitle(sessionId, title, cwd = process.cwd()) {
      const d = path.join(dir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), sessionId)
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, 'custom-title.json'), JSON.stringify({ customTitle: title }))
    },
  }
}

const online = async (viewer, address) => (await peerList(viewer)).find(p => p.address === address && p.online)
const names = async viewer => (await peerList(viewer)).filter(p => p.online).map(p => p.address)

test('R5 readSessionTitle: registry entry of a user-set name, custom-title.json, derived names ignored', () => {
  const sid = randomUUID()
  const c = claudeDir()
  const env = { CLAUDE_CONFIG_DIR: c.dir }
  assert.equal(readSessionTitle(sid, { env }), null, 'nothing on disk')
  c.customTitle(sid, 'FromTitleFile')
  assert.equal(readSessionTitle(sid, { env }), 'FromTitleFile')
  c.registry(sid, 'FromRegistry')
  assert.equal(readSessionTitle(sid, { env }), 'FromRegistry', 'the live registry wins')
  c.registry(sid, 'agent-mesh-d4', 'derived')
  assert.equal(readSessionTitle(sid, { env }), null, 'a derived name is not a title, even with an older custom-title.json')
  c.registry(sid, '---', 'user')
  assert.equal(readSessionTitle(sid, { env }), null, 'a title without letters or digits is unusable')
  assert.equal(readSessionTitle(`anon-${sid}`, { env }), null)
})

test('R5 the mesh name is the session title from the Claude Code registry', async () => {
  const m = await startMesh({ pages: false })
  const sid = randomUUID(), c = claudeDir()
  c.registry(sid, 'Agent Mesh Main2')
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), sessionId: sid, env: { CLAUDE_CONFIG_DIR: c.dir } })
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watch' })
  try {
    const p = await until(() => online(watcher, 'pc/Agent-Mesh-Main2'), 'session registered under its title', 20000)
    assert.equal(p.session_id, sid)
    assert.ok(!(await names(watcher)).includes(`pc/${CWD_NAME}`))
  } finally { await a.close(); await watcher.close(); await m.stop() }
})

test('R5 the mesh name is custom-title.json when the registry has no entry for the session', async () => {
  const m = await startMesh({ pages: false })
  const sid = randomUUID(), c = claudeDir()
  c.customTitle(sid, 'TitleFile')
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), sessionId: sid, env: { CLAUDE_CONFIG_DIR: c.dir } })
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watch' })
  try {
    await until(() => online(watcher, 'pc/TitleFile'), 'session registered under custom-title.json', 20000)
  } finally { await a.close(); await watcher.close(); await m.stop() }
})

test('R5 without a session title (none set, or only a derived name) the cwd name is used', async () => {
  const m = await startMesh({ pages: false })
  const c = claudeDir()
  const sidDerived = randomUUID()
  c.registry(sidDerived, 'claudes-own-guess', 'derived')
  const none = await startSession({ hubUrls: m.nodeUrl('pc'), env: { CLAUDE_CONFIG_DIR: c.dir } })
  const derived = await startSession({ hubUrls: m.nodeUrl('mac'), sessionId: sidDerived, env: { CLAUDE_CONFIG_DIR: c.dir } })
  try {
    await until(() => online(derived, `pc/${CWD_NAME}`), 'no title: cwd name', 20000)
    await until(() => online(none, `mac/${CWD_NAME}`), 'derived-only: cwd name', 20000)
    assert.ok(!(await names(none)).some(n => n.includes('claudes-own-guess')))
  } finally { await none.close(); await derived.close(); await m.stop() }
})

test('R5 MESH_SESSION wins over the session title', async () => {
  const m = await startMesh({ pages: false })
  const sid = randomUUID(), c = claudeDir()
  c.registry(sid, 'TheTitle')
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'explicit', sessionId: sid, env: { CLAUDE_CONFIG_DIR: c.dir } })
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watch' })
  try {
    await until(() => online(watcher, 'pc/explicit'), 'explicit name', 20000)
    assert.ok(!(await names(watcher)).includes('pc/TheTitle'))
  } finally { await a.close(); await watcher.close(); await m.stop() }
})

test('R5 a live holder of a title name is not taken from: a second session with the same title keeps its fallback', async () => {
  const m = await startMesh({ pages: false })
  const home = tmpDir('mesh-r5-home-')
  const s1 = randomUUID(), s2 = randomUUID()
  const c1 = claudeDir(), c2 = claudeDir()
  c1.registry(s1, 'Shared')
  c2.registry(s2, 'Shared')
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId: s1, env: { CLAUDE_CONFIG_DIR: c1.dir } })
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watch' })
  let b
  try {
    await until(() => online(watcher, 'pc/Shared'), 'first holder', 20000)
    b = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId: s2, env: { CLAUDE_CONFIG_DIR: c2.dir } })
    const fallback = `pc/Shared-${s2.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`
    await until(() => online(watcher, fallback), 'second session on its fallback name', 20000)
    assert.equal((await online(watcher, 'pc/Shared')).session_id, s1)
  } finally { await a.close(); await b?.close(); await watcher.close(); await m.stop() }
})

test('R5 a /rename after start moves the session and its queued messages to the new name', { timeout: 90000 }, async () => {
  const m = await startMesh({ pages: false })
  const sid = randomUUID(), c = claudeDir()
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), sessionId: sid, env: { CLAUDE_CONFIG_DIR: c.dir } })
  const sender = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'sender' })
  try {
    await until(() => online(sender, `pc/${CWD_NAME}`), 'registered under the cwd name', 20000)
    const { msg_id } = await sender.ok('mesh_send', { to: `pc/${CWD_NAME}`, text: 'queued before the rename' })
    c.registry(sid, 'RenamedLater')
    const p = await until(() => online(sender, 'pc/RenamedLater'), 'session moved to the new name', 40000, 500)
    assert.equal(p.session_id, sid)
    assert.ok(!(await names(sender)).includes(`pc/${CWD_NAME}`), 'the old name is gone from the hub')
    const read = await a.ok('mesh_read', { msg_id })
    assert.equal(read.message?.text ?? read.text, 'queued before the rename')
    const second = await sender.ok('mesh_send', { to: 'pc/RenamedLater', text: 'after the rename' })
    await until(async () => (await a.call('mesh_read', { msg_id: second.msg_id })).json, 'message to the new name arrives', 20000)
    // the old project name is free again for a newcomer (its lineage record was dropped)
    const other = await startSession({ hubUrls: m.nodeUrl('pc'), home: a.home })
    try { await until(() => online(sender, `pc/${CWD_NAME}`), 'newcomer takes the freed cwd name', 20000) } finally { await other.close() }
  } finally { await a.close(); await sender.close(); await m.stop() }
})
