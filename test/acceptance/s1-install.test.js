// S1.1 (install/uninstall, idempotent), S1.12 (install adds no hooks).
// Drives `node bin/mesh.js install|uninstall --settings <p> --claude-config <p>` on temp files only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { run, tmpDir, MESH_CLI, MCP_SERVER, fs, path } from './helpers.js'

const SETTINGS0 = {
  model: 'opus',
  permissions: { allow: ['Bash(git status)'] },
  hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo existing' }] }] },
}
const CLAUDE0 = {
  numStartups: 5,
  mcpServers: { other: { type: 'stdio', command: 'other-server', args: [] } },
  projects: { 'C:/x': { allowedTools: [] } },
}

function setup({ settings = SETTINGS0, claude = CLAUDE0 } = {}) {
  const dir = tmpDir('mesh-acc-install-')
  const s = path.join(dir, 'settings.json')
  const c = path.join(dir, 'claude.json')
  if (settings !== null) fs.writeFileSync(s, JSON.stringify(settings, null, 2))
  if (claude !== null) fs.writeFileSync(c, JSON.stringify(claude, null, 2))
  const home = path.join(dir, 'home')
  fs.mkdirSync(home)
  const cli = (...args) => run([MESH_CLI, ...args, '--settings', s, '--claude-config', c], { env: { HOME: home } })
  return { dir, s, c, home, cli, read: p => JSON.parse(fs.readFileSync(p, 'utf8')), bytes: p => fs.readFileSync(p) }
}

test('S1.1 install registers user-scope MCP server "mesh" and sets crossSessionInbound=accept, preserving everything else', async () => {
  const t = setup()
  const r = await t.cli('install')
  assert.equal(r.code, 0, `install failed: ${r.stdout}\n${r.stderr}`)

  const claude = t.read(t.c)
  const mesh = claude.mcpServers?.mesh
  assert.ok(mesh, 'mcpServers.mesh missing in the claude config (user scope)')
  assert.ok(mesh.type === undefined || mesh.type === 'stdio', `type ${mesh.type}`)
  assert.match(path.basename(mesh.command), /^node(\.exe)?$/i, `command should be node, got ${mesh.command}`)
  const script = (mesh.args ?? []).find(a => /mesh-mcp\.js$/.test(a))
  assert.ok(script, `args must point at mcp/mesh-mcp.js: ${JSON.stringify(mesh.args)}`)
  assert.ok(path.isAbsolute(script), 'mesh-mcp.js path must be absolute')
  assert.equal(path.resolve(script).toLowerCase(), path.resolve(MCP_SERVER).toLowerCase())
  // Session identity must come from the session, never be baked into the user-scope config.
  for (const k of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET']) assert.equal(mesh.env?.[k], undefined, `${k} must not be hard-coded`)
  // everything else untouched
  assert.deepEqual(claude.mcpServers.other, CLAUDE0.mcpServers.other)
  assert.equal(claude.numStartups, 5)
  assert.deepEqual(claude.projects, CLAUDE0.projects)

  const settings = t.read(t.s)
  assert.equal(settings.crossSessionInbound, 'accept')
  assert.equal(settings.model, 'opus')
  assert.deepEqual(settings.permissions, SETTINGS0.permissions)
  // S1.12: no hooks added (existing ones kept verbatim)
  assert.deepEqual(settings.hooks, SETTINGS0.hooks)
  assert.ok(!JSON.stringify(settings).includes('mesh-mcp'), 'install must not add anything mesh-related to settings besides crossSessionInbound')

  // The real user files were not touched (HOME is sandboxed; nothing created there either).
  assert.ok(!fs.existsSync(path.join(t.home, '.claude')), 'must not write to ~/.claude when --settings is given')
  assert.ok(!fs.existsSync(path.join(t.home, '.claude.json')), 'must not write to ~/.claude.json when --claude-config is given')
})

test('S1.1 install is idempotent: a second run changes nothing (byte-identical files)', async () => {
  const t = setup()
  { const r0 = await t.cli('install'); assert.equal(r0.code, 0, `install failed: ${r0.stdout}${r0.stderr}`) }
  const s1 = t.bytes(t.s), c1 = t.bytes(t.c)
  const r = await t.cli('install')
  assert.equal(r.code, 0, r.stderr)
  assert.ok(t.bytes(t.s).equals(s1), 'settings changed on second install')
  assert.ok(t.bytes(t.c).equals(c1), 'claude config changed on second install')
})

test('S1.1 uninstall reverts both changes; uninstall twice is harmless', async () => {
  const t = setup()
  { const r0 = await t.cli('install'); assert.equal(r0.code, 0, `install failed: ${r0.stdout}${r0.stderr}`) }
  const r = await t.cli('uninstall')
  assert.equal(r.code, 0, `uninstall failed: ${r.stdout}\n${r.stderr}`)
  assert.deepEqual(t.read(t.s), SETTINGS0)
  assert.deepEqual(t.read(t.c), CLAUDE0)
  const s1 = t.bytes(t.s), c1 = t.bytes(t.c)
  assert.equal((await t.cli('uninstall')).code, 0)
  assert.ok(t.bytes(t.s).equals(s1) && t.bytes(t.c).equals(c1), 'second uninstall changed files')
})

test('S1.1 install creates missing settings / claude config files', async () => {
  const t = setup({ settings: null, claude: null })
  const r = await t.cli('install')
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`)
  assert.equal(t.read(t.s).crossSessionInbound, 'accept')
  assert.ok(t.read(t.c).mcpServers.mesh)
})

test('S1.1 install refuses to clobber a malformed settings file (exit != 0, file unchanged)', async () => {
  const t = setup()
  fs.writeFileSync(t.s, '{ "model": "opus", oops')
  const before = t.bytes(t.s), cBefore = t.bytes(t.c)
  const r = await t.cli('install')
  assert.notEqual(r.code, 0, 'install must fail on malformed JSON')
  assert.ok(t.bytes(t.s).equals(before), 'malformed settings must be left untouched')
  assert.ok(t.bytes(t.c).equals(cBefore), 'claude config must not be half-installed when settings are malformed')
})
