// approval_check through the real MCP server: listed, read-only (no state), marked standing: true, project = the MCP's own
// project, scope checked, not approved without a record, approved with one, gone after the hub drops it.
// The record is placed in the hub's data dir (standing.jsonl) before the hub starts: the MCP has no way to create one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startMesh, startSession, tmpDir } from './acceptance/helpers.js'
import { projectRoot } from '../lib/asks.js'

const PROJECT = projectRoot(process.cwd())
const H = 3600_000

function seed(dataDir, over = {}) {
  const t = Date.now()
  const rec = { id: 'sa_mcptest00001', project: PROJECT, scope: ['merge'], created_at: t, expires_at: t + 2 * H, created_by: 'phone', created_by_node: 'phone', ...over }
  fs.writeFileSync(path.join(dataDir, 'standing.jsonl'), JSON.stringify({ op: 'create', rec }) + '\n')
  return rec
}

test('approval_check is listed with an optional merge|deploy scope and no project parameter; the instructions mention it', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const tool = (await s.client.listTools()).tools.find(t => t.name === 'approval_check')
    assert.ok(tool, 'listed')
    assert.deepEqual(tool.inputSchema.properties.scope.enum, ['merge', 'deploy'])
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['scope', 'sha', 'consume'], 'the project is never a parameter')
    assert.equal(tool.inputSchema.required, undefined)
    assert.match(tool.description, /Read-only/)
    assert.match(tool.description, /credentials, destructive data operations and security settings/)
    assert.match(s.client.getInstructions() ?? '', /live approval/i)
  } finally { await s.close(); await m.stop() }
})

test('approval_check: no record -> approved false (still marked standing), asks to ask normally; nothing is created on the hub', async () => {
  const dataDir = tmpDir('mcp-standing-hub-')
  const m = await startMesh({ pages: false, dataDir })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const r = await s.ok('approval_check', {})
    assert.equal(r.standing, true)
    assert.equal(r.approved, false)
    assert.equal(r.record, null)
    assert.deepEqual(r.records, [])
    assert.equal(r.project, PROJECT)
    assert.match(r.note, /ask the owner normally/)
    const bad = await s.call('approval_check', { scope: 'rm' })
    assert.equal(bad.isError, true)
    assert.match(bad.text, /scope must be/)
    const bad2 = await s.call('approval_check', { scope: 5 })
    assert.equal(bad2.isError, true)
    assert.equal(fs.existsSync(path.join(dataDir, 'standing.jsonl')), false, 'read-only: no record, no file')
    assert.deepEqual(m.hub.audit.list(50).map(e => e.action).filter(a => a.startsWith('standing.')), ['standing.check'])
    const asks = await s.ok('ask_list', {})
    assert.deepEqual(asks.asks, [], 'no ask state either')
  } finally { await s.close(); await m.stop() }
})

test('approval_check: a live record of this project -> approved true with the id, scope filter, audit use row; another project is not covered', async () => {
  const dataDir = tmpDir('mcp-standing-hub-')
  const rec = seed(dataDir)
  const m = await startMesh({ pages: false, dataDir })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const r = await s.ok('approval_check', {})
    assert.equal(r.standing, true)
    assert.equal(r.approved, true)
    assert.equal(r.record.id, rec.id)
    assert.equal(r.record.standing, true)
    assert.deepEqual(r.record.scope, ['merge'])
    assert.ok(r.record.remaining_s > 0 && r.record.remaining_s <= 2 * 3600)
    assert.match(r.note, new RegExp(rec.id))
    assert.match(r.note, /never credentials, destructive data operations or security settings/)
    assert.equal((await s.ok('approval_check', { scope: 'merge' })).approved, true)
    const dep = await s.ok('approval_check', { scope: 'deploy' })
    assert.equal(dep.approved, false, 'the record does not cover deploy')
    assert.equal(dep.scope, 'deploy')
    const use = m.hub.audit.list(50).filter(e => e.action === 'standing.use')
    assert.equal(use.length, 2)
    assert.ok(use.every(e => e.target === rec.id && e.who === 'pc/dev'))
  } finally { await s.close(); await m.stop() }
})

test('approval_check: a record of another project, or an expired one, does not approve', async () => {
  const dataDir = tmpDir('mcp-standing-hub-')
  seed(dataDir, { project: path.posix.join(PROJECT, 'sub') })      // a subfolder does not cover the parent
  const m = await startMesh({ pages: false, dataDir })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    assert.equal((await s.ok('approval_check', {})).approved, false)
  } finally { await s.close(); await m.stop() }
  const dir2 = tmpDir('mcp-standing-hub-')
  seed(dir2, { created_at: Date.now() - 5 * H, expires_at: Date.now() - H })
  const m2 = await startMesh({ pages: false, dataDir: dir2 })
  const s2 = await startSession({ hubUrls: m2.nodeUrl('pc'), session: 'dev' })
  try {
    assert.equal((await s2.ok('approval_check', {})).approved, false, 'expired')
  } finally { await s2.close(); await m2.stop() }
})
