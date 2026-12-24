// The node path written into launchers and configs: a stable link (/opt/homebrew/bin/node) when it is this node, so a
// Homebrew upgrade does not leave them on a removed Cellar directory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stableNodePath } from '../lib/util.js'
import { meshServerEntry } from '../lib/install.js'
import { defaultSys } from '../lib/agentd-ensure.js'
import { terminalCommand } from '../lib/agentd.js'

test('stableNodePath: the first listed link to this node, else the path itself', () => {
  const links = { '/b/node': '/c/Cellar/node', '/d/node': '/c/Cellar/node', '/e/node': '/other/node' }
  const realpath = p => { if (!(p in links)) throw new Error('ENOENT'); return links[p] }
  assert.equal(stableNodePath('/c/Cellar/node', ['/a/node', '/e/node', '/b/node', '/d/node'], realpath), '/b/node')
  assert.equal(stableNodePath('/c/Cellar/node', ['/a/node', '/e/node'], realpath), '/c/Cellar/node')
})

test('install, agentd-ensure and agentd all use it', () => {
  const node = stableNodePath()
  assert.equal(meshServerEntry().command, node)
  assert.equal(defaultSys().execPath, node)
  const t = terminalCommand({ id: '0123456789abcdef', dir: '/x', terminal: 'auto', platform: 'darwin' })
  assert.ok(t.args.at(-1).includes(`exec '${node}' `), t.args.at(-1))
})
