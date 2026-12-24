// `mesh install` / `mesh uninstall`: register the mesh MCP server at user scope and let the
// session accept cross-session messages (the postman's pointers). Nothing else: no hooks, no
// per-project files, no session identity baked into the config (Claude Code passes
// CLAUDE_CODE_SESSION_ID / CLAUDE_CODE_MESSAGING_SOCKET to the server at launch).
//
// planInstall / planUninstall are pure; applyInstall does the file I/O. The previous values of the
// two keys we touch are kept in $MESH_HOME/install-state.json so uninstall restores them exactly.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { meshHome, stableNodePath } from './util.js'

export const MCP_SERVER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'mesh-mcp.js')
export const SERVER_NAME = 'mesh'
export const INBOUND_KEY = 'crossSessionInbound'

export function defaultPaths(env = process.env, home = os.homedir()) {
  const dir = env.CLAUDE_CONFIG_DIR
  return {
    settings: dir ? path.join(dir, 'settings.json') : path.join(home, '.claude', 'settings.json'),
    claudeConfig: dir ? path.join(dir, '.claude.json') : path.join(home, '.claude.json'),
  }
}

export function meshServerEntry(nodePath = stableNodePath(), serverPath = MCP_SERVER_PATH) {
  return { type: 'stdio', command: nodePath, args: [serverPath] }
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
const isMeshEntry = e => !!e && Array.isArray(e.args) && e.args.some(a => /mesh-mcp\.js$/.test(String(a)))
const stateKey = p => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))

// state: { [stateKey(file)]: { had: bool, value, hadContainer?: bool } }
export function planInstall({ settings, claude, state, settingsPath, claudePath, entry }) {
  const s = clone(settings), c = clone(claude), st = clone(state)
  const sk = stateKey(settingsPath), ck = stateKey(claudePath)
  if (!(st[sk] && s[INBOUND_KEY] === 'accept')) st[sk] = { had: has(s, INBOUND_KEY), value: s[INBOUND_KEY] }
  s[INBOUND_KEY] = 'accept'
  const servers = c.mcpServers && typeof c.mcpServers === 'object' ? c.mcpServers : null
  if (!(st[ck] && servers && isMeshEntry(servers[SERVER_NAME]))) {
    st[ck] = { had: !!servers && has(servers, SERVER_NAME), value: servers?.[SERVER_NAME], hadContainer: !!servers }
  }
  c.mcpServers = { ...(servers ?? {}), [SERVER_NAME]: entry }
  return { settings: s, claude: c, state: st }
}

export function planUninstall({ settings, claude, state, settingsPath, claudePath }) {
  const s = clone(settings), c = clone(claude), st = clone(state)
  const sk = stateKey(settingsPath), ck = stateKey(claudePath)
  const sRec = st[sk]
  if (sRec) {
    if (sRec.had) s[INBOUND_KEY] = sRec.value; else delete s[INBOUND_KEY]
    delete st[sk]
  } else if (s[INBOUND_KEY] === 'accept') delete s[INBOUND_KEY]
  const cRec = st[ck]
  const servers = c.mcpServers && typeof c.mcpServers === 'object' ? c.mcpServers : null
  if (cRec) {
    if (cRec.had) c.mcpServers = { ...(servers ?? {}), [SERVER_NAME]: cRec.value }
    else if (servers) {
      delete servers[SERVER_NAME]
      if (!cRec.hadContainer && !Object.keys(servers).length) delete c.mcpServers
    }
    delete st[ck]
  } else if (servers && isMeshEntry(servers[SERVER_NAME])) delete servers[SERVER_NAME]
  return { settings: s, claude: c, state: st }
}

// ---- I/O --------------------------------------------------------------------------------------

// { exists, raw, json }. Malformed or non-object JSON throws: we never clobber a file we cannot read.
function readJsonFile(file) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch (e) {
    if (e.code === 'ENOENT') return { exists: false, raw: null, json: {} }
    throw e
  }
  if (!raw.trim()) return { exists: true, raw, json: {} }
  let json
  try { json = JSON.parse(raw.replace(/^﻿/, '')) } catch (e) { throw new Error(`${file} is not valid JSON (${e.message}); fix it first, nothing was changed`) }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`${file} does not hold a JSON object; nothing was changed`)
  return { exists: true, raw, json }
}

function writeIfChanged(file, before, after) {
  if (before.exists && JSON.stringify(before.json) === JSON.stringify(after)) return false
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(after, null, 2) + '\n')
  fs.renameSync(tmp, file)
  return true
}

// applyInstall('install'|'uninstall', { settingsPath, claudePath, statePath?, entry? }) -> report
export function applyInstall(mode, { settingsPath, claudePath, statePath = path.join(meshHome(), 'install-state.json'), entry = meshServerEntry() }) {
  // Read (and validate) everything before writing anything.
  const sFile = readJsonFile(settingsPath)
  const cFile = readJsonFile(claudePath)
  const stFile = readJsonFile(statePath)
  const input = { settings: sFile.json, claude: cFile.json, state: stFile.json, settingsPath, claudePath, entry }
  const out = mode === 'install' ? planInstall(input) : planUninstall(input)
  if (mode === 'uninstall' && !sFile.exists && !cFile.exists) return { settings: false, claude: false }
  const changed = {
    claude: (mode === 'install' || cFile.exists) ? writeIfChanged(claudePath, cFile, out.claude) : false,
    settings: (mode === 'install' || sFile.exists) ? writeIfChanged(settingsPath, sFile, out.settings) : false,
  }
  if (JSON.stringify(stFile.json) !== JSON.stringify(out.state)) writeIfChanged(statePath, { exists: false }, out.state)
  return changed
}
