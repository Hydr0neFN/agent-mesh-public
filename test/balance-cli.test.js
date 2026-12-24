// `mesh balance` exit codes (lib/balance-cli.js) and the CLI itself: a usage error, and a machine whose agentd
// home holds no balance cache. The CLI runs as a child process with MESH_HOME (what agentdHome() builds on),
// HOME and USERPROFILE pointed at a fresh temp directory, so no real state is read.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { balanceExitCode } from '../lib/balance-cli.js'

const MESH = fileURLToPath(new URL('../bin/mesh.js', import.meta.url))

// ---- balanceExitCode ----

const CASES = [
  ['null', null, 1],
  ['undefined', undefined, 1],
  ['ok report', { report: { ok: true } }, 0],
  ['failed report', { report: { ok: false } }, 1],
  ['no report', {}, 1],
]

for (const [name, cache, want] of CASES) {
  test(`balanceExitCode: ${name} -> ${want}`, () => {
    assert.equal(balanceExitCode(cache), want)
  })
}

// ---- the CLI ----

function runMesh(args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-balance-cli-'))
  try {
    return spawnSync(process.execPath, [MESH, ...args], {
      encoding: 'utf8',
      env: { ...process.env, MESH_HOME: home, HOME: home, USERPROFILE: home },
    })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

test('mesh balance extra is a usage error', () => {
  const r = runMesh(['balance', 'extra'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /unexpected argument/)
})

test('mesh balance without a cache exits 1 and reports no reporter', () => {
  const r = runMesh(['balance'])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /no reporter on this machine/)
})
