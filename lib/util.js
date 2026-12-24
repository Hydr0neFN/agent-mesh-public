// Shared constants and helpers for the hub, the channel and the CLI.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MAX_MESSAGE_BYTES = 1024 * 1024        // text + decoded files, per message
export const MAX_FILES = 10
export const DEFAULT_TTL_SECONDS = 7 * 24 * 3600    // 7 days
export const DEFAULT_PORT = 7710
export const TRUST_LEVELS = ['read-only', 'ask-human', 'auto']
export const DEFAULT_TRUST = 'ask-human'

export const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

// Root of all per-user state (~/.agent-mesh). MESH_HOME exists so tests never touch the real one.
export const meshHome = () => process.env.MESH_HOME || path.join(os.homedir(), '.agent-mesh')

export function normalizeTrust(value) {
  return TRUST_LEVELS.includes(value) ? value : DEFAULT_TRUST
}

// Turn an arbitrary string into a valid session name.
export function sanitizeSessionName(raw) {
  const s = String(raw ?? '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64)
  return s || 'session'
}

// Session name candidates when MESH_SESSION is not set: the project directory name (stable across
// restarts, so queued messages find the next session there), then the same name with a session-id
// suffix for when another live session already holds it.
export function deriveSessionNames(cwd, sessionId) {
  return namesFromBase(path.basename(String(cwd ?? '')), sessionId)
}

// The same pair for any base string (a directory name, the Claude Code session title).
export function namesFromBase(raw, sessionId) {
  const base = sanitizeSessionName(raw || 'session').slice(0, 50).replace(/[._-]+$/, '') || 'session'
  const suffix = String(sessionId ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || Math.random().toString(36).slice(2, 10)
  return [base, `${base}-${suffix}`]
}

export function parseAddress(addr) {
  if (typeof addr !== 'string') return null
  const i = addr.indexOf('/')
  if (i < 1) return null
  const node = addr.slice(0, i).toLowerCase()
  const session = addr.slice(i + 1)
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(node) || !SESSION_RE.test(session)) return null
  return { node, session }
}

// Reduce a sender-supplied file name to a safe single path component (Windows rules included).
export function sanitizeFilename(name, fallback = 'file') {
  let s = String(name ?? '').split(/[\\/]/).pop()
  s = s.normalize('NFC')
    .replace(/[\u202a-\u202e\u2066-\u2069\u200e\u200f]/g, '')    // bidi overrides
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(s)) s = `_${s}`
  if (s.length > 100) {
    const ext = path.extname(s).slice(0, 16)
    s = s.slice(0, 100 - ext.length) + ext
  }
  return s || fallback
}

// Sanitize and make unique within one message (a.txt, a-1.txt, ...).
export function sanitizeFilenames(names) {
  const used = new Set()
  return names.map(n => {
    const clean = sanitizeFilename(n)
    const ext = path.extname(clean)
    const base = clean.slice(0, clean.length - ext.length)
    let out = clean
    for (let i = 1; used.has(out.toLowerCase()); i++) out = `${base}-${i}${ext}`
    used.add(out.toLowerCase())
    return out
  })
}

export const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/

// ---- attachments ----
// MAX_MESSAGE_BYTES (1 MiB) caps the text plus any file sent inline as base64 in the JSON body. Larger
// attachments are uploaded raw to /v1/upload, stored on disk by the hub and referenced from the
// message; they have their own per-message cap and a disk quota for all of them.
export const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
export const DEFAULT_BLOB_QUOTA_BYTES = 2 * 1024 * 1024 * 1024
export const BLOB_ID_RE = /^[a-f0-9]{32}$/

// Image type by the leading bytes, never by the file name or a claimed content type.

// -> 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | null
export function sniffImage(buf) {
  if (!buf || buf.length < 4) return null
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.length >= 6 && (buf.toString('latin1', 0, 6) === 'GIF87a' || buf.toString('latin1', 0, 6) === 'GIF89a')) return 'image/gif'
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

// Same, from the first characters of a (validated) base64 string.
export const sniffImageB64 = b64 => sniffImage(Buffer.from(String(b64).slice(0, 24), 'base64'))

export function b64DecodedLength(b64) {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  return Math.floor(b64.length / 4) * 3 - pad
}

export function log(tag, ...args) {
  console.error(`[${tag}]`, ...args)   // stderr only: stdout is the MCP transport in the channel
}

// ---- running .cmd/.bat shims on Windows ---------------------------------------------------------

// A command line for `spawn(line, { shell: true })` that runs a .cmd/.bat file (npm-installed CLIs
// are such shims) with `args` arriving unchanged. Each argument is quoted for the MSVC argv parser,
// then every cmd.exe metacharacter (including the quotes themselves, so cmd.exe never toggles
// quote state) is caret-escaped. The shim passes its arguments on with %*, which cmd.exe parses a
// second time, so the escaping is applied twice (the approach of the cross-spawn package).
const CMD_META_RE = /([()\][%!^"`<>&|;, *?])/g
const caret = s => s.replace(CMD_META_RE, '^$1')
export function cmdShimLine(command, args) {
  const msvc = a => `"${String(a).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`
  return [caret(String(command)), ...args.map(a => caret(caret(msvc(a))))].join(' ')
}

// process.execPath is the resolved file (/opt/homebrew/Cellar/node/26.x/bin/node), which a Homebrew upgrade removes:
// what we write into launchers and configs is the first listed link that resolves to this node.
const NODE_LINKS = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']
export function stableNodePath(execPath = process.execPath, links = NODE_LINKS, realpath = fs.realpathSync) {
  for (const link of links) {
    try { if (realpath(link) === execPath) return link } catch { /* not there */ }
  }
  return execPath
}
