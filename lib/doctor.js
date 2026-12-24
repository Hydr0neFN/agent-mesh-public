// `mesh doctor`: read-only. Says whether this node's Claude Code will accept the postman's
// cross-session pointers, and whether the direct sender is usable. Nothing here writes a file.
//
// `mesh install` sets crossSessionInbound=accept in the user settings, but a project/local/managed
// file can tighten it (managed wins over everything). The effective value is the highest-precedence
// layer that sets one; a missing file is not a problem, an unparseable one is.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { INBOUND_KEY, defaultPaths } from './install.js'
import { DIRECT_MIN_VERSION, DIRECT_MAX_VERSION_EXCLUSIVE, versionInRange, sessionsDirOf, directEnabled } from './directsend.js'
import { deliveryMode, haikuFallbackEnabled, inlineMaxChars } from './inline.js'

const MANAGED = {
  win32: 'C:\\Program Files\\ClaudeCode\\managed-settings.json',
  darwin: '/Library/Application Support/ClaudeCode/managed-settings.json',
}
const MANAGED_ELSEWHERE = '/etc/claude-code/managed-settings.json'

// Lowest to highest precedence: a narrower scope can only tighten what `mesh install` set for the user.
export function settingsSources({ env = process.env, home = os.homedir(), cwd = process.cwd(), platform = process.platform, managedFile } = {}) {
  return [
    { scope: 'user', file: defaultPaths(env, home).settings },
    { scope: 'project', file: path.join(cwd, '.claude', 'settings.json') },
    { scope: 'local', file: path.join(cwd, '.claude', 'settings.local.json') },
    { scope: 'managed', file: managedFile ?? MANAGED[platform] ?? MANAGED_ELSEWHERE },
  ]
}

const shortReason = e => e?.code ?? e?.message ?? 'read failed'

export function effectiveInbound(sources, readFile = fs.readFileSync) {
  const layers = [], problems = []
  for (const { scope, file } of sources) {
    let raw
    try { raw = readFile(file, 'utf8') } catch (e) {
      if (e?.code !== 'ENOENT') problems.push(`${scope}: ${file} not readable (${shortReason(e)})`)
      layers.push({ scope, file, present: false, value: undefined })
      continue
    }
    let json
    try { json = JSON.parse(String(raw).replace(/^﻿/, '')) } catch (e) {
      problems.push(`${scope}: ${file} not readable (invalid JSON: ${e.message})`)
      layers.push({ scope, file, present: false, value: undefined })
      continue
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      problems.push(`${scope}: ${file} not readable (not a JSON object)`)
      layers.push({ scope, file, present: false, value: undefined })
      continue
    }
    layers.push({ scope, file, present: true, value: typeof json[INBOUND_KEY] === 'string' ? json[INBOUND_KEY] : undefined })
  }
  let value = 'default', from = null
  for (const l of layers) if (typeof l.value === 'string') { value = l.value; from = l.scope }
  return { value, from, layers, problems }
}

export function diagnose({ inbound, claudeVersion, direct, delivery }) {
  const out = []
  const value = inbound?.value ?? 'default'
  const from = inbound?.from ?? null
  const layers = inbound?.layers ?? []
  if (value === 'accept') {
    out.push({ level: 'ok', text: `crossSessionInbound is accept (from ${from})` })
  } else if (value === 'default') {
    out.push({ level: 'warn', text: 'crossSessionInbound is not set: Claude Code holds every mesh pointer for the owner\'s approval; run "mesh install"' })
  } else {
    out.push({ level: 'warn', text: `crossSessionInbound is "${value}" (from ${from}): every mesh pointer is held for approval; the mesh postman cannot wake this session unattended` })
  }
  if (from && value !== 'accept') {
    let eff = -1
    for (let i = 0; i < layers.length; i++) if (typeof layers[i].value === 'string') eff = i
    const lower = layers.slice(0, Math.max(eff, 0)).find(l => l.value === 'accept')
    if (lower) out.push({ level: 'warn', text: `${from} overrides crossSessionInbound accept from ${lower.scope}` })
  }
  if (delivery) {
    const mode = delivery.mode === 'pointer' ? 'pointer' : 'inline'
    const carries = mode === 'inline' ? ` messages carry their text and attachment paths, up to ${delivery.inlineMax} chars` : ''
    out.push({ level: 'info', text: `delivery mode is ${mode} (MESH_DELIVERY)${carries}` })
    out.push({ level: 'info', text: `Haiku postman fallback is ${delivery.haikuFallback ? 'on' : 'off'} (MESH_HAIKU_FALLBACK)` })
  }
  // with the fallback off (the default) a failed direct send leaves the message queued, not handed to a postman
  const fallbackOff = delivery ? delivery.haikuFallback === false : false
  const directHint = direct?.platform === 'win32' || direct?.platform === 'darwin' ? 'MESH_DIRECT=0 is set; unset it to turn direct on' : 'set MESH_DIRECT=1 to try direct on this platform (untested)'
  if (direct?.enabled) out.push({ level: 'info', text: 'direct pipe sender is on' })
  else if (fallbackOff) out.push({ level: 'warn', text: `direct pipe sender is off and the Haiku fallback is off: nothing delivers live; messages wait for mesh_read (${directHint})` })
  else out.push({ level: 'info', text: `direct pipe sender is off: the Haiku postman is used (${directHint})` })
  if (typeof claudeVersion !== 'string' || !claudeVersion) {
    out.push({ level: 'info', text: 'claude version unknown (no running session registry found)' })
  } else if (!versionInRange(claudeVersion)) {
    const tail = fallbackOff ? 'direct sends may fail; messages then stay queued' : 'the direct sender will fall back to the Haiku postman'
    out.push({ level: 'warn', text: `claude ${claudeVersion} is outside the tested direct range ${DIRECT_MIN_VERSION} to ${DIRECT_MAX_VERSION_EXCLUSIVE} exclusive; ${tail}` })
  } else {
    out.push({ level: 'ok', text: `claude ${claudeVersion} is inside the tested direct range ${DIRECT_MIN_VERSION} to ${DIRECT_MAX_VERSION_EXCLUSIVE} exclusive` })
  }
  return out
}

// <sessionsDir>/<pid>.json is Claude Code's own registry; its `version` is the running claude.
// Third arg is an optional readFile, for callers that inject a readdir function positionally.
export function runningVersions(sessionsDir, opts = {}, maybeReadFile) {
  const { readdir, readFile } = typeof opts === 'function'
    ? { readdir: opts, readFile: maybeReadFile ?? fs.readFileSync }
    : { readdir: opts?.readdir ?? opts?.readdirSync ?? fs.readdirSync, readFile: opts?.readFile ?? opts?.readFileSync ?? fs.readFileSync }
  let names = []
  try { names = readdir(sessionsDir) } catch { return [] }
  const versions = new Set()
  for (const name of names) {
    if (!/^\d+\.json$/.test(String(name))) continue
    try {
      const rec = JSON.parse(String(readFile(path.join(sessionsDir, String(name)), 'utf8')))
      if (rec && typeof rec === 'object' && typeof rec.version === 'string' && rec.version) versions.add(rec.version)
    } catch { /* an unreadable registry entry is not this check's problem */ }
  }
  return [...versions].sort()
}

const parts = v => String(v).split('.').map(n => parseInt(n, 10) || 0)
const cmpVersion = (a, b) => {
  const x = parts(a), y = parts(b)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

// The findings of one doctor run, without printing: { inbound, lines: [{level, text}], warnings }.
export function collectDoctor({ env = process.env, home = os.homedir(), cwd = process.cwd(), platform = process.platform, managedFile } = {}) {
  const inbound = effectiveInbound(settingsSources({ env, home, cwd, platform, managedFile }))
  // each target is checked against its own registry version, so one out-of-range session is enough to warn
  const versions = runningVersions(sessionsDirOf(env, home))
  const claudeVersion = versions.find(v => !versionInRange(v)) ?? versions.reduce((a, v) => (a === null || cmpVersion(v, a) > 0 ? v : a), null)
  const lines = diagnose({
    inbound,
    claudeVersion,
    direct: { enabled: directEnabled(env, platform), platform },
    delivery: { mode: deliveryMode(env), haikuFallback: haikuFallbackEnabled(env), inlineMax: inlineMaxChars(env) },
  })
  return { inbound, lines, warnings: lines.filter(l => l.level === 'warn').length + inbound.problems.length }
}

export function runDoctor({ log = console.log, ...opts } = {}) {
  const { inbound, lines, warnings } = collectDoctor(opts)
  for (const p of inbound.problems) log(`warn: ${p}`)
  for (const l of lines) log(`${l.level}: ${l.text}`)
  log('layers:')
  for (const l of inbound.layers) log(`  ${l.scope}: ${l.file} present=${l.present} value=${l.value === undefined ? '-' : l.value}`)
  return warnings
}
