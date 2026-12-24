// Redacted Markdown export of a phone chat thread.
//
// The hub stores the thread and the activity ring as plain text; this module is the one place that turns
// them into a file the owner can keep. redact() from lib/transcript.js runs first, then the extra passes
// here: URL parameter secrets, long opaque tokens, secret values in assignments and command lines, sensitive file
// names, and the user's home directory.
// Everything is pure (no I/O, no Date.now()); the caller injects the export time.
import { redact } from './transcript.js'
import { isSensitive } from './repoview.js'

const REDACTED = '[redacted]'
const SENSITIVE_FILE = '[sensitive file]'

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const safeString = v => { try { return String(v) } catch { return '' } }
const decodeSafe = v => { try { return decodeURIComponent(v) } catch { return v } }

// ---- URL query / fragment secrets --------------------------------------------------------------

const URL_PARAM = /([?&#])([^=&#\s]+)=([^&#\s]*)/g
const URL_SECRET_KEY = /^(?:key|api[_-]?key|apikey|token|access[_-]?token|auth|sig|signature|secret|password|code|x-amz-.*)$/i

function redactUrlParams(s) {
  return s.replace(URL_PARAM, (all, sep, key, value) => (URL_SECRET_KEY.test(decodeSafe(key)) ? `${sep}${key}=${REDACTED}` : all))
}

// ---- long opaque strings -----------------------------------------------------------------------

const LONG_HEX = /\b[0-9a-fA-F]{32,}\b/g
const LONG_B64 = /[A-Za-z0-9+/=_-]{40,}/g
const LONG_ALNUM_MIXED = /(?<![A-Za-z0-9])[A-Za-z0-9]{32,}(?![A-Za-z0-9])/g      // threshold 32: upper, lower, digit
const longMixed = m => (/[A-Z]/u.test(m) && /[a-z]/u.test(m) && /[0-9]/u.test(m) ? REDACTED : m)

function redactOpaque(s) {
  return s
    .replace(LONG_HEX, REDACTED)
    .replace(LONG_ALNUM_MIXED, longMixed)
    .replace(LONG_B64, m => (/[A-Za-z]/.test(m) && /\d/.test(m) ? REDACTED : m))
}

// ---- secret values in assignments and command lines --------------------------------------------

// a name that ends in one of these, then a separator: DB_PASS=..., "signingKey": ..., MAILGUN: ..., passphrase=...
const SECRET_NAME = /(?<![A-Za-z0-9])(?:key|pass|passphrase|secret|token|password)$/i
const SECRET_PAIR = /(?<![A-Za-z0-9_.-])([A-Za-z_][\w.-]*)(\s*[:=]\s*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"'`,;&)]+))/g
// -p<value> glued to its value on a command line (mysql -uroot -pS3cretPw1), not the word "pass"
const SHORT_PASS_FLAG = /(?<![A-Za-z0-9_-])(-p)([^\s"'`]+)/g

function redactSecretValues(s) {
  s = s.replace(SHORT_PASS_FLAG, (all, flag, value) => (/^pass/i.test(value) ? all : `${flag}${REDACTED}`))
  return s.replace(SECRET_PAIR, (all, name, sep, dq, sq, bare) => {
    if (!SECRET_NAME.test(name)) return all
    if (dq !== undefined) return `${name}${sep}"${REDACTED}"`
    if (sq !== undefined) return `${name}${sep}'${REDACTED}'`
    if (!bare) return all
    return `${name}${sep}${REDACTED}`
  })
}

// ---- sensitive file names ----------------------------------------------------------------------

const TRAILING_PUNCT = /[.,;:!?)\]}"'`]+$/
const bareSensitive = name => isSensitive(name) && (
  /^\./i.test(name) ||
  /^id_/i.test(name) ||
  /\.(?:pem|key|p12|pfx|ppk|kdbx|jks|keystore|gpg)$/i.test(name) ||
  /^(?:credentials|\.npmrc|\.netrc|_netrc|\.pgpass|\.git-credentials|\.pypirc|\.htpasswd)$/i.test(name)
)

function redactSensitivePaths(s) {
  return s.replace(/[^\s"'`<>|]+/g, token => {
    const trail = (token.match(TRAILING_PUNCT) || [''])[0]
    const core = trail ? token.slice(0, -trail.length) : token
    if (!core) return token
    const sep = Math.max(core.lastIndexOf('/'), core.lastIndexOf('\\'))
    if (sep >= 0) {
      const name = core.slice(sep + 1)
      if (!name || !isSensitive(name)) return token
      return core.slice(0, sep + 1) + SENSITIVE_FILE + trail
    }
    if (!bareSensitive(core)) return token
    return SENSITIVE_FILE + trail
  })
}

// ---- home directory ----------------------------------------------------------------------------

const HOME_PATTERNS = [
  /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>|]+/gi,
  /\/c\/Users\/[^\\/\s"'`<>|]+/gi,
  /\/Users\/[^\\/\s"'`<>|]+/g,
  /\/home\/[^\\/\s"'`<>|]+/g,
]

function redactHomePaths(s, home) {
  let out = s
  if (typeof home === 'string' && home.trim()) {
    const h = home.trim().replace(/[\\/]+/g, '/')
    const parts = h.split('/').filter(Boolean)
    if (parts.length) {
      const drive = /^[A-Za-z]:$/.test(parts[0])
      const body = (drive ? '' : '[\\\\/]+') + parts.map(escapeRe).join('[\\\\/]+')
      const win = /^[A-Za-z]:/.test(h)
      out = out.replace(new RegExp(`(?<![A-Za-z0-9._-])${body}(?![A-Za-z0-9._-])`, win ? 'gi' : 'g'), '~')
    }
  }
  for (const re of HOME_PATTERNS) out = out.replace(re, '~')
  return out
}

// ---- the redactor ------------------------------------------------------------------------------

export function exportRedact(text, { home } = {}) {
  let s = text == null ? '' : typeof text === 'string' ? text : safeString(text)
  s = redact(s)                       // tokens, keys, URL credentials, NAME=value secrets
  s = redactUrlParams(s)              // ?api_key=..., #access_token=..., X-Amz-*
  s = redactOpaque(s)                 // 32+ hex, 32+ mixed alnum, 40+ mixed base64/url-safe
  s = redactSecretValues(s)           // DB_PASS=..., "signingKey": "...", mysql -p..., passphrase=...
  s = redactSensitivePaths(s)         // .env, id_rsa, *.pem, credentials, ...
  s = redactHomePaths(s, home)        // /home/<user>, /Users/<user>, C:\Users\<user> -> ~
  return s
}

// ---- Markdown ----------------------------------------------------------------------------------

function roleOf(item) {
  const r = item.role ?? item.k
  if (r === 'user' || r === 'assistant') return r
  if (item.dir === 'out') return 'user'
  if (item.dir === 'in') return 'assistant'
  return 'assistant'
}

const whenOf = item => item.at ?? item.t ?? item.time ?? item.timestamp

function msOf(v) {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : 0
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') { const p = Date.parse(v); return Number.isFinite(p) ? p : 0 }
  return 0
}

function timeLabel(v, home) {
  if (v == null) return ''
  if (v instanceof Date) return exportRedact(Number.isFinite(v.getTime()) ? v.toISOString() : '', { home })
  if (typeof v === 'number' && Number.isFinite(new Date(v).getTime())) return exportRedact(new Date(v).toISOString(), { home })
  return exportRedact(v, { home })
}

// A message body is quoted line by line, so it cannot fake a "**You** . <time>" header or an image, and blank lines
// stay inside the quote. Image syntax is escaped so nothing is fetched when the export is opened.
function quoteBody(text) {
  const lines = text.replace(/!\[/g, '!\\[').split('\n')
  return lines.map(line => (line ? `> ${line}` : '>')).join('\n')
}

function isoOf(now) {
  if (now instanceof Date) return Number.isFinite(now.getTime()) ? now.toISOString() : ''
  if (typeof now === 'string') return now
  if (typeof now === 'number' && Number.isFinite(new Date(now).getTime())) return new Date(now).toISOString()
  return ''
}

export function threadMarkdown({ peer, title, messages, events, home, now, maxBytes = 200000 } = {}) {
  const heading = `# ${exportRedact(title || peer || '', { home })}`
  const exportLine = `_Exported ${exportRedact(isoOf(now), { home })}_`
  const header = `${heading}\n\n${exportLine}`

  const items = []
  let seq = 0
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue
    items.push({ at: msOf(whenOf(m)), role: roleOf(m), text: m.text ?? m.body ?? '', when: whenOf(m), seq: seq++ })
  }
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || typeof e !== 'object' || (e.k !== 'user' && e.k !== 'assistant')) continue
    items.push({ at: msOf(e.t), role: e.k, text: e.text ?? '', when: e.t, seq: seq++ })
  }
  items.sort((a, b) => a.at - b.at || a.seq - b.seq)

  const blocks = items.map(it => `**${it.role === 'user' ? 'You' : 'Agent'}** · ${timeLabel(it.when, home)}\n${quoteBody(exportRedact(it.text, { home }))}`)
  const compose = (kept, note) => {
    const parts = [header]
    if (note) parts.push(note)
    if (kept.length) parts.push(kept.join('\n\n'))
    return parts.join('\n\n')
  }

  const bytesOf = s => Buffer.byteLength(s, 'utf8')
  const cap = typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : 200000
  const full = compose(blocks, '')
  if (blocks.length === 0 || bytesOf(full) <= cap) return { markdown: full, truncated: false, bytes: bytesOf(full) }

  let markdown = ''
  for (let kept = blocks.length - 1; kept >= 0; kept--) {
    const omitted = blocks.length - kept
    const candidate = compose(blocks.slice(blocks.length - kept), `_(older messages omitted: ${omitted})_`)
    if (bytesOf(candidate) <= cap) { markdown = candidate; break }
    if (kept === 0) markdown = candidate
  }
  return { markdown, truncated: true, bytes: bytesOf(markdown) }
}
