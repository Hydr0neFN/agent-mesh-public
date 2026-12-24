// mesh doctor: precedence of crossSessionInbound across the four settings scopes, the problems it
// reports instead of crashing on, and the version/registry checks. Every HOME and cwd is a tmp dir:
// the suite never reads the real ~/.claude.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { INBOUND_KEY } from '../lib/install.js'
import { DIRECT_MIN_VERSION, DIRECT_MAX_VERSION_EXCLUSIVE } from '../lib/directsend.js'
import { settingsSources, effectiveInbound, diagnose, runningVersions, runDoctor } from '../lib/doctor.js'

// No CLAUDE_CONFIG_DIR: user settings live under the tmp HOME. The fallback is pinned on so the
// legacy runDoctor tests keep the old "Haiku postman is used" text; the new default (off) is
// covered by the diagnose tests below.
const ENV = { MESH_HAIKU_FALLBACK: '1' }
// Same helper as test/helpers.js, kept local: importing that file loads the whole hub.
const tmpDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

function writeJson(file, obj, { bom = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, (bom ? '\uFEFF' : '') + JSON.stringify(obj))
}

function sandbox() {
  const home = tmpDir('mesh-doctor-home-')
  const cwd = tmpDir('mesh-doctor-cwd-')
  const user = path.join(home, '.claude', 'settings.json')
  const project = path.join(cwd, '.claude', 'settings.json')
  const local = path.join(cwd, '.claude', 'settings.local.json')
  return { home, cwd, user, project, local }
}

const missing = () => { const e = new Error('missing'); e.code = 'ENOENT'; throw e }

test('sources: user, project, local, managed; managed is the platform file', () => {
  const { home, cwd } = sandbox()
  const scopes = p => settingsSources({ env: ENV, home, cwd, platform: p })
  assert.deepEqual(scopes('linux').map(s => s.scope), ['user', 'project', 'local', 'managed'])
  assert.equal(scopes('linux')[0].file, path.join(home, '.claude', 'settings.json'))
  assert.equal(scopes('linux')[1].file, path.join(cwd, '.claude', 'settings.json'))
  assert.equal(scopes('linux')[2].file, path.join(cwd, '.claude', 'settings.local.json'))
  assert.equal(scopes('linux')[3].file, '/etc/claude-code/managed-settings.json')
  assert.equal(scopes('darwin')[3].file, '/Library/Application Support/ClaudeCode/managed-settings.json')
  assert.equal(scopes('win32')[3].file, 'C:\\Program Files\\ClaudeCode\\managed-settings.json')
  // CLAUDE_CONFIG_DIR moves the user file, as in `mesh install`
  assert.equal(settingsSources({ env: { CLAUDE_CONFIG_DIR: 'X' }, home, cwd, platform: 'linux' })[0].file, path.join('X', 'settings.json'))
})

test('user accept only: effective accept from user, ok', () => {
  const { home, cwd, user } = sandbox()
  writeJson(user, { [INBOUND_KEY]: 'accept' })
  const inbound = effectiveInbound(settingsSources({ env: ENV, home, cwd, platform: 'linux' }))
  assert.equal(inbound.value, 'accept')
  assert.equal(inbound.from, 'user')
  assert.deepEqual(inbound.problems, [])
  const lines = diagnose({ inbound, claudeVersion: null, direct: { enabled: false, platform: 'linux' } })
  assert.ok(lines.some(l => l.level === 'ok' && l.text === 'crossSessionInbound is accept (from user)'))
})

test('user accept + local ask: local wins and is named', () => {
  const { home, cwd, user, local } = sandbox()
  writeJson(user, { [INBOUND_KEY]: 'accept' })
  writeJson(local, { [INBOUND_KEY]: 'ask' })
  const inbound = effectiveInbound(settingsSources({ env: ENV, home, cwd, platform: 'linux' }))
  assert.equal(inbound.value, 'ask')
  assert.equal(inbound.from, 'local')
  const lines = diagnose({ inbound, claudeVersion: null, direct: { enabled: false, platform: 'linux' } })
  const warn = lines.find(l => l.level === 'warn' && l.text.includes('"ask"'))
  assert.ok(warn && warn.text.includes('from local'))
  assert.ok(lines.some(l => l.level === 'warn' && l.text === 'local overrides crossSessionInbound accept from user'))
})

test('managed overrides user, even when the files are read through an injected reader', () => {
  const { home, cwd } = sandbox()
  const sources = settingsSources({ env: ENV, home, cwd, platform: 'win32' })
  const managed = sources.find(s => s.scope === 'managed').file
  const user = sources.find(s => s.scope === 'user').file
  const inbound = effectiveInbound(sources, file => {
    if (file === managed) return JSON.stringify({ [INBOUND_KEY]: 'ask' })
    if (file === user) return JSON.stringify({ [INBOUND_KEY]: 'accept' })
    return missing()
  })
  assert.equal(inbound.value, 'ask')
  assert.equal(inbound.from, 'managed')
  assert.equal(inbound.layers.find(l => l.scope === 'managed').present, true)
  assert.equal(inbound.layers.find(l => l.scope === 'project').present, false)
  assert.deepEqual(inbound.problems, [])
})

test('nothing set: default, warn pointing at mesh install', () => {
  const { home, cwd } = sandbox()
  const inbound = effectiveInbound(settingsSources({ env: ENV, home, cwd, platform: 'linux' }))
  assert.equal(inbound.value, 'default')
  assert.equal(inbound.from, null)
  const lines = diagnose({ inbound, claudeVersion: null, direct: { enabled: false, platform: 'linux' } })
  const warn = lines.find(l => l.level === 'warn')
  assert.ok(warn.text.includes('not set') && warn.text.includes('mesh install'))
})

test('malformed project JSON: a problem, not a crash; lower scopes still apply', () => {
  const { home, cwd, user, project } = sandbox()
  writeJson(user, { [INBOUND_KEY]: 'accept' })
  fs.mkdirSync(path.dirname(project), { recursive: true })
  fs.writeFileSync(project, '{ not json')
  const inbound = effectiveInbound(settingsSources({ env: ENV, home, cwd, platform: 'linux' }))
  assert.equal(inbound.value, 'accept')
  assert.equal(inbound.from, 'user')
  assert.equal(inbound.layers.find(l => l.scope === 'project').present, false)
  assert.equal(inbound.problems.length, 1)
  assert.match(inbound.problems[0], new RegExp(`^project: .*not readable`))
  assert.match(inbound.problems[0], /invalid JSON/)
})

test('a leading BOM is stripped, as in mesh install', () => {
  const { home, cwd, user } = sandbox()
  writeJson(user, { [INBOUND_KEY]: 'accept' }, { bom: true })
  const inbound = effectiveInbound(settingsSources({ env: ENV, home, cwd, platform: 'linux' }))
  assert.equal(inbound.value, 'accept')
  assert.equal(inbound.from, 'user')
  assert.deepEqual(inbound.problems, [])
})

test('runningVersions: only <digits>.json, versions sorted and unique, junk ignored', () => {
  const dir = tmpDir('mesh-doctor-sessions-')
  fs.writeFileSync(path.join(dir, '111.json'), JSON.stringify({ version: '2.1.310' }))
  fs.writeFileSync(path.join(dir, '222.json'), JSON.stringify({ version: '2.2.0' }))
  fs.writeFileSync(path.join(dir, '333.json'), JSON.stringify({ version: '2.1.310' }))
  fs.writeFileSync(path.join(dir, '444.json'), 'junk{')
  fs.writeFileSync(path.join(dir, '555.json'), JSON.stringify({ version: 42 }))
  fs.writeFileSync(path.join(dir, '111.abc.key'), JSON.stringify({ version: '9.9.9' }))
  assert.deepEqual(runningVersions(dir), ['2.1.310', '2.2.0'])
  assert.deepEqual(runningVersions(path.join(dir, 'nope')), [])
})

test('diagnose: a direct-version verdict for unknown, in range and out of range', () => {
  const inbound = { value: 'accept', from: 'user', layers: [] }
  const lines = (v, enabled = false) => diagnose({ inbound, claudeVersion: v, direct: { enabled, platform: 'linux' } })
  assert.ok(lines(null).some(l => l.level === 'info' && l.text === 'claude version unknown (no running session registry found)'))
  assert.ok(lines(DIRECT_MIN_VERSION).some(l => l.level === 'ok' && l.text.includes(DIRECT_MIN_VERSION)))
  const out = lines('9.9.9').find(l => l.level === 'warn')
  assert.ok(out.text.includes('9.9.9') && out.text.includes(DIRECT_MIN_VERSION) && out.text.includes(DIRECT_MAX_VERSION_EXCLUSIVE))
  assert.ok(out.text.includes('outside the tested direct range') && out.text.includes('Haiku postman'))
  assert.ok(lines(null, true).some(l => l.level === 'info' && l.text === 'direct pipe sender is on'))
})

test('diagnose: inline delivery, fallback off, direct on adds info and no warn', () => {
  const inbound = { value: 'accept', from: 'user', layers: [] }
  const lines = diagnose({
    inbound,
    claudeVersion: null,
    direct: { enabled: true, platform: 'linux' },
    delivery: { mode: 'inline', haikuFallback: false, inlineMax: 32768 },
  })
  assert.ok(lines.some(l => l.level === 'info' && l.text === 'delivery mode is inline (MESH_DELIVERY) messages carry their text and attachment paths, up to 32768 chars'))
  assert.ok(lines.some(l => l.level === 'info' && l.text === 'Haiku postman fallback is off (MESH_HAIKU_FALLBACK)'))
  assert.equal(lines.filter(l => l.level === 'warn').length, 0)
})

test('diagnose: direct off with the fallback off warns that nothing delivers live', () => {
  const inbound = { value: 'accept', from: 'user', layers: [] }
  const lines = diagnose({
    inbound,
    claudeVersion: null,
    direct: { enabled: false, platform: 'linux' },
    delivery: { mode: 'inline', haikuFallback: false, inlineMax: 32768 },
  })
  const warn = lines.find(l => l.level === 'warn')
  assert.ok(warn && warn.text.startsWith('direct pipe sender is off and the Haiku fallback is off: nothing delivers live; messages wait for mesh_read'))
  assert.ok(warn.text.includes('MESH_DIRECT=1'))
})

test('diagnose: fallback on with direct off keeps the old Haiku postman info text', () => {
  const inbound = { value: 'accept', from: 'user', layers: [] }
  const lines = diagnose({
    inbound,
    claudeVersion: null,
    direct: { enabled: false, platform: 'linux' },
    delivery: { mode: 'inline', haikuFallback: true, inlineMax: 32768 },
  })
  assert.ok(lines.some(l => l.level === 'info' && l.text.startsWith('direct pipe sender is off: the Haiku postman is used')))
  assert.equal(lines.filter(l => l.level === 'warn').length, 0)
})

test('diagnose: pointer mode names the mode without the inline hint', () => {
  const inbound = { value: 'accept', from: 'user', layers: [] }
  const lines = diagnose({
    inbound,
    claudeVersion: null,
    direct: { enabled: true, platform: 'linux' },
    delivery: { mode: 'pointer', haikuFallback: false, inlineMax: 32768 },
  })
  const info = lines.find(l => l.level === 'info' && l.text.startsWith('delivery mode is '))
  assert.equal(info.text, 'delivery mode is pointer (MESH_DELIVERY)')
})

test('diagnose: an out-of-range version says queued when the fallback is off', () => {
  const inbound = { value: 'accept', from: 'user', layers: [] }
  const lines = diagnose({
    inbound,
    claudeVersion: '9.9.9',
    direct: { enabled: true, platform: 'linux' },
    delivery: { mode: 'inline', haikuFallback: false, inlineMax: 32768 },
  })
  const warn = lines.find(l => l.level === 'warn')
  assert.ok(warn && warn.text.includes('direct sends may fail; messages then stay queued'))
})

test('runDoctor: passes the delivery toggles through to diagnose', () => {
  const { home, cwd, user } = sandbox()
  writeJson(user, { [INBOUND_KEY]: 'accept' })
  const lines = []
  runDoctor({
    env: { ...ENV, MESH_DELIVERY: 'pointer', MESH_HAIKU_FALLBACK: '0', MESH_INLINE_MAX: '4096' },
    home, cwd, platform: 'linux', managedFile: path.join(home, 'no-managed.json'), log: l => lines.push(l),
  })
  assert.ok(lines.includes('info: delivery mode is pointer (MESH_DELIVERY)'))
  assert.ok(lines.includes('info: Haiku postman fallback is off (MESH_HAIKU_FALLBACK)'))
})

test('runDoctor: warning count and every line goes through the injected log', () => {
  const { home, cwd, user, local } = sandbox()
  writeJson(user, { [INBOUND_KEY]: 'accept' })
  writeJson(local, { [INBOUND_KEY]: 'ask' })
  const lines = []
  const warnings = runDoctor({ env: ENV, home, cwd, platform: 'linux', managedFile: path.join(home, 'no-managed.json'), log: l => lines.push(l) })
  assert.equal(warnings, 2)                     // ask + "local overrides accept from user"
  assert.ok(lines.some(l => l.startsWith('warn: ') && l.includes('"ask"')))
  assert.ok(lines.some(l => l.startsWith('info: ') && l.includes('direct pipe sender')))
  assert.equal(lines[lines.length - 5], 'layers:')
  const layer = lines.find(l => l.startsWith('  user: '))
  assert.ok(layer.includes(user) && layer.includes('present=true') && layer.includes('value=accept'))
  assert.ok(lines.find(l => l.startsWith('  project: ')).includes('present=false'))
})

test('runDoctor: a malformed file is a warning and does not throw', () => {
  const { home, cwd, user, project } = sandbox()
  writeJson(user, { [INBOUND_KEY]: 'accept' })
  fs.mkdirSync(path.dirname(project), { recursive: true })
  fs.writeFileSync(project, 'nope')
  const lines = []
  const warnings = runDoctor({ env: ENV, home, cwd, platform: 'linux', managedFile: path.join(home, 'no-managed.json'), log: l => lines.push(l) })
  assert.equal(warnings, 1)
  assert.ok(lines.some(l => l.startsWith('warn: project: ') && l.includes('not readable')))
})
