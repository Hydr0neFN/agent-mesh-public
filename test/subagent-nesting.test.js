// A teammate spawned from inside a subagent (meta: no toolUseId, parentAgentId = the parent's sub id) must come out of
// watcher -> sanitizeEvent -> foldAgents as a child of that subagent (the field the phone's agentTree reads: parent).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir } from './helpers.js'
import { createSubagentWatcher, sanitizeEvent } from '../lib/transcript.js'
import { foldAgents } from '../hub/agents.js'

test('teammate with parentAgentId folds into the agent list with parent = the parent subagent\'s aid', () => {
  const root = tmpDir('mesh-nest-fold-')
  const main = path.join(root, 'sess-1.jsonl')
  const dir = path.join(root, 'sess-1', 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  const at = new Date().toISOString()
  fs.writeFileSync(main, JSON.stringify({ type: 'assistant', uuid: 'm1', timestamp: at, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_P', name: 'Agent', input: { description: 'lead' } }] } }) + '\n')
  const put = (id, meta) => {
    fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify(meta))
    fs.writeFileSync(path.join(dir, `agent-${id}.jsonl`), JSON.stringify({ type: 'assistant', uuid: `u-${id}`, timestamp: at, isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n')
  }
  put('a87af9409990252fa', { agentType: 'general-purpose', name: 'lead', toolUseId: 'toolu_P' })
  put('abuild-phaseA-1346198d992139be', { agentType: 'general-purpose', name: 'ha-1', taskKind: 'in_process_teammate', spawnDepth: 1, parentAgentId: 'a87af9409990252fa' })

  const now = Date.now()
  const events = createSubagentWatcher({ locate: () => main }).poll().map((e, seq) => ({ ...sanitizeEvent(e, now), seq })).filter(e => e.k === 'agent')
  const list = foldAgents(events, () => null, now)
  const parent = list.find(a => a.sub === 'a87af9409990252fa')
  const child = list.find(a => a.sub === 'abuild-phaseA-1346198d992139be')
  assert.equal(parent.aid, 'toolu_P')
  assert.equal('parent' in parent, false)
  assert.equal(child.name, 'ha-1')
  assert.equal(child.parent, parent.aid)
})
