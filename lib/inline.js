// Inline delivery: put the message itself inside the cross-session-message wrapper.
//
// Pointer mode only names a msg_id; inline mode carries the whole (multi-line, untrusted) body.
// The wrapper is framing, so anything in the body that could close or reopen it is defanged before
// the text is assembled. This module must not import directsend.js: directsend.js imports it.
import { ID_RE, TRUST_LEVELS } from './util.js'

// Re-declared (lib/postman.js keeps its own private copy): node[/session], lower-case node.
const ADDRESS_RE = /^[a-z0-9][a-z0-9._-]{0,62}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/
const WRAPPER_TAG_RE = /<(\s*\/?\s*cross-session-message)/gi

export const INLINE_MAX_DEFAULT = 32768
const INLINE_MAX_MIN = 1000
const INLINE_MAX_MAX = 190000   // below directsend's INLINE_FRAME_MAX (200000): room for header and attachment lines

export function deliveryMode(env = process.env) {
  return String(env?.MESH_DELIVERY ?? '').trim().toLowerCase() === 'pointer' ? 'pointer' : 'inline'
}

export function haikuFallbackEnabled(env = process.env) {
  const v = String(env?.MESH_HAIKU_FALLBACK ?? '').trim().toLowerCase()
  return v === '1' || v === 'true'
}

export function inlineMaxChars(env = process.env) {
  const raw = env?.MESH_INLINE_MAX
  if (raw === undefined || raw === null) return INLINE_MAX_DEFAULT
  const n = Math.floor(Number(raw))
  if (!Number.isFinite(n)) return INLINE_MAX_DEFAULT
  return Math.min(INLINE_MAX_MAX, Math.max(INLINE_MAX_MIN, n))
}

// Replace the `<` of the wrapper's own tag names with `&lt;`. Replacing only the bracket leaves
// normal prose intact and is stable if already-neutralized text is passed through again.
export function neutralizeWrapper(s) {
  return String(s ?? '').replace(/\u0000/g, '').replace(WRAPPER_TAG_RE, '&lt;$1')
}

const attachmentName = name => String(name ?? '').replace(/[^A-Za-z0-9._ -]/g, '').slice(0, 60)

export function formatInline({ msgId, from, trust, replyTo, text, files, max, chat = false } = {}) {
  if (typeof msgId !== 'string' || !ID_RE.test(msgId)) throw new Error('msgId is not valid')
  const fromText = typeof from === 'string' && ADDRESS_RE.test(from) ? from : 'an unknown sender'
  const trustText = TRUST_LEVELS.includes(trust) ? trust : 'ask-human'
  const reply = typeof replyTo === 'string' && ID_RE.test(replyTo) ? ` in reply to ${replyTo}` : ''
  const rawMax = max === undefined || max === null ? NaN : Number(max)
  const limit = Number.isFinite(rawMax) ? Math.floor(rawMax) : inlineMaxChars()

  const lines = [`[agent-mesh] Message ${msgId} from ${fromText}${reply} (trust: ${trustText})`]
  let truncated = false
  if (typeof text === 'string' && text !== '') {
    let body = text
    if (body.length > limit) {
      body = body.slice(0, limit)
      if (/[\uD800-\uDBFF]$/.test(body)) body = body.slice(0, -1)   // never split a surrogate pair
      truncated = true
    }
    // Every body line is quoted with "> ", so peer text can never pass for the header, an
    // [imageN]/[fileN] attachment line or the truncation note.
    lines.push(body.split('\n').map(l => `> ${l}`).join('\n'))
    if (truncated) lines.push(`… (truncated; full text: mesh_read ${msgId})`)
  }
  const counts = { image: 0, file: 0 }
  for (const f of Array.isArray(files) ? files : []) {
    if (!f || typeof f !== 'object') continue
    const kind = f.image ? 'image' : 'file'
    const n = ++counts[kind]
    if (f.failed) lines.push(`[${kind}${n}] (download failed: ${attachmentName(f.name)}; mesh_read ${msgId} retries)`)
    else lines.push(`[${kind}${n}] ${String(f.path ?? '')}`)
  }
  return { text: neutralizeWrapper(lines.join('\n')), truncated }
}
