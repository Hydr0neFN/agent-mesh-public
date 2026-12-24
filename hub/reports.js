// Reports store and routes (docs/MOBILE.md "Reports"): morning / final reports that agent sessions (or any job on an
// allowlisted node) put into the owner's phone Inbox. Memory is the source of truth; <state dir>/reports.jsonl is an
// append-only log of
//   {op:'report', report}      a new (or, after compaction, current) record
//   {op:'set', id, patch}      read_at / archived_at changed
// An edit by the poster (report_update) appends the whole changed record as {op:'report'} (an upsert: replay and compaction keep
// it, and a hub that does not know `updated_at` still loads the new title and body).
//   {op:'del', id}             hard delete
// replayed at start (a torn or unreadable line is skipped) and rewritten from the live records (compaction) at start and
// once it has grown by COMPACT_AFTER_OPS lines. The file sits in the data dir, so the rsync replica copies it unchanged;
// an absent file is an empty store, and code that does not know the file ignores it.
//
// Bounds: the newest MAX_REPORTS records and nothing older than MAX_AGE_MS (pruned at start, on every post and by the
// hub's sweep); a body is at most MAX_BODY_BYTES of UTF-8 (markdown or html); a sender may post MAX_PER_SENDER new reports
// per RATE_WINDOW_MS, and the whole hub MAX_GLOBAL.
// A report is markdown (rendered by the phone's allowlist renderer) or html (shown only in a sandboxed iframe). Nothing
// reads a report's content except to show it and to make the push preview.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { redact } from '../lib/transcript.js'
import { B64_RE, b64DecodedLength, sniffImage } from '../lib/util.js'
import { plainText } from './notify.js'
import { normalizeProject } from './asks.js'

export const MAX_REPORTS = 200
export const MAX_AGE_MS = 90 * 24 * 3600_000
export const BADGE_AGE_MS = 7 * 24 * 3600_000     // an older unread report no longer counts on the home-screen badge
export const MAX_BODY_BYTES = 262144
export const MAX_PER_SENDER = 30
export const MAX_GLOBAL = 120
export const RATE_WINDOW_MS = 60 * 60_000
export const DEDUPE_WINDOW_MS = 24 * 3600_000
export const MAX_POST_BYTES = 12 * 1024 * 1024    // the JSON request: a 256 KB body may grow several times when escaped, plus 8 MB of base64 for up to 6 MB of images
export const MAX_IMAGES = 10
export const MAX_IMAGE_BYTES = 1572864           // 1.5 MB
export const MAX_IMAGES_TOTAL = 6291456          // 6 MB
export const MAX_IMAGE_STORE_BYTES = 256 * 1024 * 1024    // all stored report images together
export const IMAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']   // sniffed from the bytes; no GIF, no SVG, ever
export const KINDS = ['morning', 'final', 'other']
export const FORMATS = ['markdown', 'html']
export const SOURCES = ['session', 'node']
export const LIMITS = { title: 200, project: 300, name: 60, dedupe: 100, via: 20, body: MAX_BODY_BYTES }
export const PREVIEW_CHARS = 160
const COMPACT_AFTER_OPS = 500
const GLOBAL = '*'                              // the rate key of the whole hub (a sender key is "node/name", never this)
const VIA_RE = /^[a-z0-9_-]+$/
const MAX_RATE_KEYS = 1000
export const MAX_UPDATES_PER_SENDER = 30        // edits (not new reports) per RATE_WINDOW_MS, counted apart from the post limit
export const MAX_GLOBAL_UPDATES = 120        // edits per RATE_WINDOW_MS of the whole hub (like MAX_GLOBAL for posts)
export const MAX_UPDATE_BYTES = 2 * 1024 * 1024  // the JSON request of an edit: no images, a 256 KB body may grow about six times when escaped
export const REPORT_ID_RE = /^rep_[a-z0-9]{8,40}$/

export class ReportError extends Error {
  constructor(status, code, message) { super(message ?? code); this.status = status; this.code = code }
}
const bad = (code, message) => new ReportError(400, code, message)

// control characters go (\n and \t stay in a body); a lone \r or \r\n is a newline
const cleanLine = v => String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ')
const oneLine = v => cleanLine(v).replace(/\s+/g, ' ').trim()
const cleanBody = v => String(v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')

// A short plain-text window around the earliest match of any token (tokens are lower case); an ellipsis marks a cut.
export function snippetOf(text, tokens, width = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= width) return s
  const low = s.toLowerCase()
  let at = -1
  for (const t of tokens ?? []) {
    const i = low.indexOf(String(t).toLowerCase())
    if (i >= 0 && (at < 0 || i < at)) at = i
  }
  const start = at < 0 ? 0 : Math.min(Math.max(0, at - Math.floor(width / 2)), s.length - width)
  return (start > 0 ? '…' : '') + s.slice(start, start + width) + (start + width < s.length ? '…' : '')
}

// transcript.js redact() (tokens, passwords, credentials in URLs) plus whole -----BEGIN ...----- ... -----END ...----- blocks (a
// PEM key or certificate pasted into a report); a private key block that is cut off loses everything after its header
const PEM_HEADER = /-----BEGIN [A-Z0-9 ]{1,60}-----/y
const PEM_END = /-----END [A-Z0-9 ]{1,60}-----/g
// linear scan: a sticky header match at each indexOf hit, then a global END search (a lazy regex is quadratic on repeated BEGIN headers)
function redactPemBlocks(s) {
  let out = '', pos = 0, at = 0
  for (;;) {
    const i = s.indexOf('-----BEGIN ', at)
    if (i < 0) break
    PEM_HEADER.lastIndex = i
    const h = PEM_HEADER.exec(s)
    if (!h) { at = i + 1; continue }
    PEM_END.lastIndex = i + h[0].length
    const e = PEM_END.exec(s)
    if (!e) break
    out += s.slice(pos, i) + '[redacted]'
    pos = at = e.index + e[0].length
  }
  return out + s.slice(pos)
}
const PEM_OPEN_KEY = /-----BEGIN [A-Z0-9 ]{0,60}PRIVATE KEY-----[\s\S]*$/
const scrub = v => redact(redactPemBlocks(String(v)).replace(PEM_OPEN_KEY, '[redacted]'))

function optionalName(v, what) {
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string') throw bad(`bad_${what}`, `${what} must be a string`)
  return oneLine(v).slice(0, LIMITS.name) || null
}

// images: [{ name, data }] with plain base64 data. The type comes from the bytes only (the name and any claimed type are
// ignored); the size is checked from the base64 length before anything is decoded. -> [{ name, type, size, buf }]
function parseImages(v) {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > MAX_IMAGES) throw bad('bad_images', `images must be an array of at most ${MAX_IMAGES}`)
  const out = [], seen = new Set()
  let total = 0
  for (const im of v) {
    if (!im || typeof im !== 'object' || Array.isArray(im)) throw bad('bad_images', 'each image must be an object with name and data')
    const { name, data } = im
    if (typeof name !== 'string' || !IMAGE_NAME_RE.test(name)) throw bad('bad_images', 'image name must be 1 to 60 characters of A-Z a-z 0-9 . _ -')
    const lower = name.toLowerCase()
    if (seen.has(lower)) throw bad('bad_images', `duplicate image name "${name}"`)
    seen.add(lower)
    if (typeof data !== 'string' || !data || !B64_RE.test(data)) throw bad('bad_images', `image "${name}" is not base64`)
    const size = b64DecodedLength(data)
    if (size > MAX_IMAGE_BYTES) throw bad('bad_images', `image "${name}" is larger than ${MAX_IMAGE_BYTES} bytes`)
    total += size
    if (total > MAX_IMAGES_TOTAL) throw bad('bad_images', `images are larger than ${MAX_IMAGES_TOTAL} bytes in all`)
    const buf = Buffer.from(data, 'base64')
    // b64DecodedLength can undershoot by up to 2 bytes on unpadded input: check the real length too
    if (buf.length > MAX_IMAGE_BYTES) throw bad('bad_images', `image "${name}" is larger than ${MAX_IMAGE_BYTES} bytes`)
    total += buf.length - size
    if (total > MAX_IMAGES_TOTAL) throw bad('bad_images', `images are larger than ${MAX_IMAGES_TOTAL} bytes in all`)
    const type = sniffImage(buf)
    if (!IMAGE_TYPES.includes(type)) throw bad('bad_images', `image "${name}" is not a PNG, JPEG or WebP`)
    out.push({ name, type, size: buf.length, buf })
  }
  return out
}

// Validates a POST /v1/reports body -> the fields of a record. Title and body pass scrub() (tokens, keys, passwords, PEM blocks).
export function parseReport(b) {
  if (typeof b.title !== 'string' || !b.title.trim()) throw bad('bad_title', 'title is required')
  if (typeof b.body !== 'string' || !b.body.trim()) throw bad('bad_body', 'body is required')
  if (Buffer.byteLength(b.body) > MAX_BODY_BYTES) throw bad('bad_body', `body is larger than ${MAX_BODY_BYTES} bytes`)
  if (b.title.length > 4 * LIMITS.title) throw bad('bad_title', `title is longer than ${LIMITS.title} characters`)
  const title = oneLine(scrub(oneLine(b.title)))
  if (!title) throw bad('bad_title', 'title is required')
  if (title.length > LIMITS.title) throw bad('bad_title', `title is longer than ${LIMITS.title} characters`)
  const body = scrub(cleanBody(b.body))
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw bad('bad_body', `body is larger than ${MAX_BODY_BYTES} bytes`)
  const format = b.format === undefined || b.format === null || b.format === '' ? 'markdown' : b.format
  if (!FORMATS.includes(format)) throw bad('bad_format', `format must be one of ${FORMATS.join(', ')}`)
  const kind = b.kind === undefined || b.kind === null || b.kind === '' ? 'other' : b.kind
  if (!KINDS.includes(kind)) throw bad('bad_kind', `kind must be one of ${KINDS.join(', ')}`)
  let key = null
  if (b.dedupe_key !== undefined && b.dedupe_key !== null && b.dedupe_key !== '') {
    key = typeof b.dedupe_key === 'string' ? oneLine(b.dedupe_key) : ''
    if (!key || key.length > LIMITS.dedupe) throw bad('bad_dedupe_key', `dedupe_key is at most ${LIMITS.dedupe} characters`)
  }
  let via = null
  if (b.via !== undefined && b.via !== null && b.via !== '') {
    via = typeof b.via === 'string' ? b.via : ''
    if (via.length > LIMITS.via || !VIA_RE.test(via)) throw bad('bad_via', `via is at most ${LIMITS.via} characters of a-z 0-9 _ -`)
  }
  return {
    title, body, kind, format, via, dedupe_key: key, project: normalizeProject(b.project), from_name: optionalName(b.from_name, 'from_name'),
    from_agent: optionalName(b.from_agent, 'from_agent'), images: parseImages(b.images),
  }
}

// Validates a POST /v1/reports/update body -> { title?, body?, format? } (only what was sent; at least one). The same scrub, limits
// and format whitelist as parseReport. Images, kind, project and the dedupe key are not editable.
export function parseReportUpdate(b) {
  const out = {}
  const given = k => b[k] !== undefined && b[k] !== null
  if (given('title')) {
    if (typeof b.title !== 'string' || !b.title.trim()) throw bad('bad_title', 'title must be a non-empty string')
    if (b.title.length > 4 * LIMITS.title) throw bad('bad_title', `title is longer than ${LIMITS.title} characters`)
    const title = oneLine(scrub(oneLine(b.title)))
    if (!title) throw bad('bad_title', 'title must be a non-empty string')
    if (title.length > LIMITS.title) throw bad('bad_title', `title is longer than ${LIMITS.title} characters`)
    out.title = title
  }
  if (given('body')) {
    if (typeof b.body !== 'string' || !b.body.trim()) throw bad('bad_body', 'body must be a non-empty string')
    if (Buffer.byteLength(b.body) > MAX_BODY_BYTES) throw bad('bad_body', `body is larger than ${MAX_BODY_BYTES} bytes`)
    const body = scrub(cleanBody(b.body))
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw bad('bad_body', `body is larger than ${MAX_BODY_BYTES} bytes`)
    out.body = body
  }
  if (given('format')) {
    if (!FORMATS.includes(b.format)) throw bad('bad_format', `format must be one of ${FORMATS.join(', ')}`)
    out.format = b.format
  }
  if (!Object.keys(out).length) throw bad('nothing_to_update', 'give at least one of title, body, format')
  return out
}

const isTime = v => v === null || (typeof v === 'number' && Number.isFinite(v))
const PATCH_KEYS = ['read_at', 'archived_at', 'snoozed_until']
// the image list of a record: metadata only, every entry known-good; anything else is no list at all
const saneImages = v => (Array.isArray(v) && v.length <= MAX_IMAGES
  ? v.filter(im => im && typeof im === 'object' && typeof im.name === 'string' && IMAGE_NAME_RE.test(im.name) && IMAGE_TYPES.includes(im.type) && Number.isFinite(im.size) && im.size >= 0)
    .map(im => ({ name: im.name, type: im.type, size: im.size }))
  : [])

// a record from reports.jsonl; anything that does not look right is dropped (the file is only ever written by this store)
function sane(r) {
  if (!r || typeof r !== 'object' || typeof r.report_id !== 'string' || !REPORT_ID_RE.test(r.report_id)) return null
  if (typeof r.title !== 'string' || typeof r.body !== 'string' || typeof r.from_node !== 'string' || !Number.isFinite(r.created_at)) return null
  const str = (v, d = '') => (typeof v === 'string' ? v : d)
  return {
    report_id: r.report_id, from_node: r.from_node, from_session: typeof r.from_session === 'string' ? r.from_session : null,
    from_name: str(r.from_name, r.from_node), from_agent: typeof r.from_agent === 'string' ? r.from_agent : null,
    project: str(r.project), title: r.title, body: r.body, kind: KINDS.includes(r.kind) ? r.kind : 'other',
    format: FORMATS.includes(r.format) ? r.format : 'markdown', via: typeof r.via === 'string' && r.via.length <= LIMITS.via && VIA_RE.test(r.via) ? r.via : null,
    source: SOURCES.includes(r.source) ? r.source : typeof r.from_session === 'string' ? 'session' : 'node',
    dedupe_key: typeof r.dedupe_key === 'string' ? r.dedupe_key : null, created_at: r.created_at,
    read_at: isTime(r.read_at) ? r.read_at ?? null : null, archived_at: isTime(r.archived_at) ? r.archived_at ?? null : null,
    snoozed_until: isTime(r.snoozed_until) ? r.snoozed_until ?? null : null,
    images: saneImages(r.images),
    ...(Number.isFinite(r.updated_at) ? { updated_at: r.updated_at } : {}),
    ...(typeof r.from_conv === 'string' && r.from_conv ? { from_conv: r.from_conv } : {}),
  }
}
// when a report last changed, for the list order: its post, or the poster's last edit if later
const activeAt = r => Math.max(r.created_at, r.updated_at ?? 0)

// the poster check of an edit: same node and (same session, or both projects non-empty and equal); a node-level report
// (source "node": a job or the CLI, no session) is never edited through a session. On a shared display name (B2) the report
// also belongs to the conversation that posted it: a caller with the same session name but another conversation id (both
// known) is refused outright, project match or not. Another session NAME of the same project is a different conversation by
// nature, so the project branch does not compare conversations (it would end the sibling edit).
export function mayEdit(r, who) {
  if (r.source !== 'session' || !r.from_session || r.from_node !== who.node) return false
  if (typeof who.session !== 'string' || !who.session) return false
  if (r.from_session === who.session) return !(typeof r.from_conv === 'string' && typeof who.conv === 'string' && r.from_conv !== who.conv)
  const mine = normalizeProject(who.project)
  return !!mine && !!r.project && normalizeProject(r.project) === mine
}

export function createReportStore({
  file = null, now = Date.now, maxReports = MAX_REPORTS, maxAgeMs = MAX_AGE_MS, logger = () => {},
  imagesDir = null, maxImageStoreBytes = MAX_IMAGE_STORE_BYTES,
  hidden = () => false,       // (report) -> true: posted by a hidden (debug-only) node; kept, but not in the phone's list / search / counts / get
} = {}) {
  const reports = new Map()       // report_id -> record
  const sizes = new Map()         // report_id -> { preview, size } (derived, not persisted)
  const rate = new Map()          // sender key -> times of its recent new reports; GLOBAL -> the same for the whole hub
  const urate = new Map()         // sender key -> times of its recent edits (apart from the post limit)
  let ops = 0
  let imageBytes = 0              // every stored report image together (bytes on disk, tracked in memory)

  function rewrite() {
    if (!file) return
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, [...reports.values()].map(report => JSON.stringify({ op: 'report', report }) + '\n').join(''))
    fs.renameSync(tmp, file)
    ops = 0
  }
  function append(rec) {
    if (!file) return
    try {
      fs.appendFileSync(file, JSON.stringify(rec) + '\n')
      if (++ops >= COMPACT_AFTER_OPS) rewrite()
    } catch (e) { logger('meshd', `reports log failed: ${e.message}`) }
  }
  function removeImages(id) {
    if (!imagesDir) return
    try { fs.rmSync(path.join(imagesDir, id), { recursive: true, force: true }) } catch (e) { logger('meshd', `report images removal failed: ${e.message}`) }
  }
  function drop(id) {
    const r = reports.get(id)
    if (r) for (const im of r.images ?? []) imageBytes -= im.size
    reports.delete(id); sizes.delete(id)
    removeImages(id)
  }

  // the images kept by the records now, and the removal of image directories a crash left behind
  function startImages() {
    let total = 0
    for (const r of reports.values()) for (const im of r.images ?? []) total += im.size
    imageBytes = total
    if (!imagesDir) return
    let dirs = []
    try { dirs = fs.readdirSync(imagesDir, { withFileTypes: true }) } catch { return }     // no directory yet
    for (const d of dirs) {
      if (!d.isDirectory() || reports.has(d.name)) continue
      try { fs.rmSync(path.join(imagesDir, d.name), { recursive: true, force: true }) } catch (e) { logger('meshd', `orphan report images removal failed: ${e.message}`) }
    }
  }

  // too old leaves; the newest maxReports stay (any state: an archived report is a record like another)
  function prune(t) {
    let dropped = 0
    for (const [id, r] of reports) if (t - r.created_at > maxAgeMs) { drop(id); dropped++ }
    if (reports.size > maxReports) {
      const oldest = [...reports.values()].sort((a, b) => a.created_at - b.created_at || (a.report_id < b.report_id ? -1 : 1))
      for (const r of oldest) { if (reports.size <= maxReports) break; drop(r.report_id); dropped++ }
    }
    return dropped
  }

  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const rec = JSON.parse(line)
        if (rec.op === 'report') { const r = sane(rec.report); if (r) reports.set(r.report_id, r) }
        else if (rec.op === 'set') {
          const r = reports.get(rec.id)
          if (r && rec.patch && typeof rec.patch === 'object') for (const k of PATCH_KEYS) if (k in rec.patch && isTime(rec.patch[k])) r[k] = rec.patch[k]
        } else if (rec.op === 'del') reports.delete(rec.id)
      } catch { logger('meshd', 'skipping unreadable line in reports.jsonl') }
    }
    prune(now())
    try { rewrite() } catch (e) { logger('meshd', `reports compaction failed: ${e.message}`) }     // also ends a torn last line
  }
  // after the load and the prune: the byte total from the records that stayed, and no directory without a record (a crash)
  startImages()

  function set(r, patch) {
    Object.assign(r, patch)
    append({ op: 'set', id: r.report_id, patch })
    return r
  }

  // true when `key` may take one more new report now (and records it)
  function allow(key, limit, t) {
    const recent = (rate.get(key) ?? []).filter(at => t - at < RATE_WINDOW_MS)
    if (recent.length >= limit) { rate.set(key, recent); return false }
    return true
  }
  function note(key, t) {
    rate.set(key, [...(rate.get(key) ?? []).filter(at => t - at < RATE_WINDOW_MS), t])
    if (rate.size > MAX_RATE_KEYS) for (const [k, v] of rate) { if (!v.some(at => t - at < RATE_WINDOW_MS)) rate.delete(k) }
    while (rate.size > MAX_RATE_KEYS) rate.delete(rate.keys().next().value)
  }

  const newestFirst = (a, b) => activeAt(b) - activeAt(a) || (a.report_id < b.report_id ? 1 : -1)

  return {
    // who: { node, session|null, label, conv? } (conv: the poster's conversation id, kept as from_conv, never shown; label: the sender name shown on the phone); fields: parseReport output.
    // -> { report, existing }. The same node + project + dedupe_key within DEDUPE_WINDOW_MS of the first report returns it
    // (existing: true). Without a dedupe_key one is derived: sha256(sender + format + title + UTC date), so a job that posts
    // the same title again the same day does not stack twins.
    post(who, fields) {
      const t = now()
      const senderKey = `${who.node}/${who.session ?? who.label}`
      const rateKey = who.session ? senderKey : `${who.node}/*`
      const dedupe = fields.dedupe_key ?? crypto.createHash('sha256').update(`${senderKey}\n${fields.format}\n${fields.title}\n${new Date(t).toISOString().slice(0, 10)}`).digest('hex').slice(0, 24)
      for (const r of reports.values()) {
        if (r.from_node === who.node && r.project === fields.project && r.dedupe_key === dedupe && t - r.created_at < DEDUPE_WINDOW_MS) return { report: r, existing: true }
      }
      if (!allow(rateKey, MAX_PER_SENDER, t) || !allow(GLOBAL, MAX_GLOBAL, t)) {
        throw new ReportError(429, 'rate_limited', `at most ${MAX_PER_SENDER} new reports per hour per sender (${MAX_GLOBAL} in all)`)
      }
      const reportId = `rep_${t.toString(36)}${crypto.randomBytes(6).toString('hex')}`
      const images = fields.images ?? []
      if (images.length) {
        if (!imagesDir) throw bad('bad_images', 'images are not stored')
        const bytes = images.reduce((n, im) => n + im.size, 0)
        if (imageBytes + bytes > maxImageStoreBytes) throw new ReportError(413, 'images_full', `report images are limited to ${maxImageStoreBytes} bytes in all`)
        const dir = path.join(imagesDir, reportId)
        try {
          fs.mkdirSync(dir, { recursive: true })
          images.forEach((im, i) => fs.writeFileSync(path.join(dir, String(i)), im.buf))
        } catch (e) {
          try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* the partial files stay, the dir is orphaned and swept at start */ }
          throw new ReportError(500, 'store_failed', `report images could not be stored: ${e.message}`)
        }
        imageBytes += bytes
      }
      note(rateKey, t); note(GLOBAL, t)      // only once the images (and everything else) are in
      const report = {
        report_id: reportId,
        from_node: who.node, from_session: who.session ?? null, ...(who.session && typeof who.conv === 'string' && who.conv ? { from_conv: who.conv } : {}), from_name: who.label, from_agent: fields.from_agent,
        project: fields.project, title: fields.title, body: fields.body, kind: fields.kind, format: fields.format,
        source: who.session ? 'session' : 'node', via: fields.via, dedupe_key: dedupe,
        created_at: t, read_at: null, archived_at: null, snoozed_until: null,
        ...(images.length ? { images: images.map(({ name, type, size }) => ({ name, type, size })) } : {}),
      }
      reports.set(report.report_id, report)
      append({ op: 'report', report })
      prune(t)
      return { report, existing: false }
    },
    // The poster edits its own report. who: { node, session, project, conv? } (the caller's session, the project it registered
    // with and its conversation id); see mayEdit. fields: parseReportUpdate output. -> { report, changed }. 404 not_found (also for
    // a report that is not the caller's: no way to probe which ids exist), 429 rate_limited.
    // An edit that changes nothing is not an edit. A real one sets updated_at and makes the report unread again; it is never
    // a new report (no post rate, no push), and has its own per-sender limit.
    update(who, id, fields) {
      const r = reports.get(id)
      if (!r) throw new ReportError(404, 'not_found', 'no such report')
      if (!mayEdit(r, who)) throw new ReportError(404, 'not_found', 'no such report')
      const patch = {}
      for (const k of ['title', 'body', 'format']) if (fields[k] !== undefined && fields[k] !== r[k]) patch[k] = fields[k]
      if (!Object.keys(patch).length) return { report: r, changed: false }
      const t = now()
      const key = `${who.node}/${who.session}`
      const recent = (urate.get(key) ?? []).filter(at => t - at < RATE_WINDOW_MS)
      const recentAll = (urate.get(GLOBAL) ?? []).filter(at => t - at < RATE_WINDOW_MS)
      if (recent.length >= MAX_UPDATES_PER_SENDER || recentAll.length >= MAX_GLOBAL_UPDATES) {
        if (recent.length) urate.set(key, recent)
        urate.set(GLOBAL, recentAll)
        throw new ReportError(429, 'rate_limited', `at most ${MAX_UPDATES_PER_SENDER} report edits per hour per sender (${MAX_GLOBAL_UPDATES} in all)`)
      }
      urate.set(key, [...recent, t])
      urate.delete(GLOBAL); urate.set(GLOBAL, [...recentAll, t])      // last in the map: the size cap below drops old senders first
      if (urate.size > MAX_RATE_KEYS) for (const [k, v] of urate) { if (k !== GLOBAL && !v.some(at => t - at < RATE_WINDOW_MS)) urate.delete(k) }
      while (urate.size > MAX_RATE_KEYS) { const k = urate.keys().next().value; if (k === GLOBAL) break; urate.delete(k) }
      Object.assign(r, patch, { updated_at: t, read_at: null, snoozed_until: null })
      sizes.delete(id)
      append({ op: 'report', report: r })
      return { report: r, changed: true }
    },
    get: id => reports.get(id) ?? null,
    getPhone: id => { const r = reports.get(id); return r && !hidden(r) ? r : null },
    // The phone list, newest first, at most `limit`: archived false = the not archived ones, true = the archived ones.
    // `want`: this report is listed too, whatever its state and the cap (the tap of a push names its report).
    list({ archived = false, want = '', source = '', limit = MAX_REPORTS } = {}) {
      const all = [...reports.values()].filter(r => !hidden(r)).sort(newestFirst)
      const out = all.filter(r => (r.archived_at !== null) === archived && (!source || r.source === source)).slice(0, limit)
      if (want && !out.some(r => r.report_id === want)) { const w = reports.get(want); if (w && !hidden(w)) out.push(w) }
      return out
    },
    // Full-text search over every report, archived ones too, newest first (like list): every token must be a substring
    // of the title, the project or the body (case-insensitive).
    search(tokens, limit = MAX_REPORTS) {
      const out = []
      for (const r of [...reports.values()].filter(r => !hidden(r)).sort(newestFirst)) {
        const hay = `${r.title ?? ''}\n${r.project ?? ''}\n${typeof r.body === 'string' ? r.body : ''}`.toLowerCase()
        if (!tokens.every(t => hay.includes(t))) continue
        out.push(r)
        if (out.length >= limit) break
      }
      return out
    },
    // unread / total count the not archived reports; one snoozed until later is hidden from both until then
    counts() {
      let unread = 0, total = 0, archived = 0, snoozed = 0
      const t = now()
      for (const r of reports.values()) {
        if (hidden(r)) continue
        if (r.archived_at !== null) archived++
        else if (r.snoozed_until !== null && r.snoozed_until > t) snoozed++
        else { total++; if (r.read_at === null) unread++ }
      }
      return { unread, total, archived, ...(snoozed ? { snoozed } : {}) }
    },
    // the unread reports the home-screen badge counts (askCounts): from a session, posted or updated in the last 7 days
    badgeCount() {
      const t = now()
      let n = 0
      for (const r of reports.values()) {
        if (!hidden(r) && r.archived_at === null && !(r.snoozed_until !== null && r.snoozed_until > t) && r.read_at === null &&
          r.source !== 'node' && t - (r.updated_at ?? r.created_at) < BADGE_AGE_MS) n++
      }
      return n
    },
    // -> the reports that changed (an unknown id or one already at that time is skipped); read_at and archived_at stay
    snooze(ids, until) {
      const out = []
      for (const id of ids) {
        const r = reports.get(id)
        if (!r || r.snoozed_until === until) continue
        out.push(set(r, { snoozed_until: until }))
      }
      return out
    },
    // mark read every not archived report that is unread (only `source` when given); a snoozed one too -> the reports that changed
    readAll(source = '') {
      const t = now(), out = []
      for (const r of reports.values()) {
        if (r.archived_at !== null || r.read_at !== null) continue
        if (source && r.source !== source) continue
        out.push(set(r, { read_at: t }))
      }
      return out
    },
    // -> the reports that changed (an unknown id or one already in that state is skipped)
    markRead(ids, read) {
      const t = now(), out = []
      for (const id of ids) {
        const r = reports.get(id)
        if (!r || (r.read_at !== null) === read) continue
        out.push(set(r, { read_at: read ? t : null }))
      }
      return out
    },
    // -> the report, and whether it changed
    archive(id, archived) {
      const r = reports.get(id)
      if (!r) throw new ReportError(404, 'not_found', 'no such report')
      if ((r.archived_at !== null) === archived) return { report: r, changed: false }
      return { report: set(r, { archived_at: archived ? now() : null }), changed: true }
    },
    delete(id) {
      const r = reports.get(id)
      if (!r) throw new ReportError(404, 'not_found', 'no such report')
      drop(id)
      append({ op: 'del', id })
      return r
    },
    // the fields of the list rows: everything but the body, plus a plain-text preview and the body size;
    // `images` only when there are any (their bytes are on disk and fetched by name)
    meta(r) {
      let d = sizes.get(r.report_id)
      if (!d) { d = { preview: plainText(r.body.slice(0, 4000)).slice(0, PREVIEW_CHARS), size: Buffer.byteLength(r.body) }; if (reports.has(r.report_id)) sizes.set(r.report_id, d) }
      return {
        report_id: r.report_id, title: r.title, from_name: r.from_name, from_node: r.from_node, from_session: r.from_session, from_agent: r.from_agent,
        project: r.project, kind: r.kind, format: r.format, source: r.source, via: r.via, created_at: r.created_at, updated_at: r.updated_at ?? null, read_at: r.read_at, archived_at: r.archived_at, snoozed_until: r.snoozed_until ?? null, preview: d.preview, size: d.size,
        ...(r.images?.length ? { images: r.images.map(({ name, type, size }) => ({ name, type, size })) } : {}),
      }
    },
    // one stored image of a report: { file, type, size, name } or null (the name is exact, case-sensitive)
    imageFile(id, name) {
      if (!imagesDir || typeof id !== 'string' || typeof name !== 'string') return null
      const r = reports.get(id)
      if (!r) return null
      const i = (r.images ?? []).findIndex(im => im.name === name)
      if (i < 0) return null
      return { file: path.join(imagesDir, id, String(i)), type: r.images[i].type, size: r.images[i].size, name: r.images[i].name }
    },
    sweep(t = now()) {
      const dropped = prune(t)
      if (dropped) try { rewrite() } catch (e) { logger('meshd', `reports compaction failed: ${e.message}`) }
      return dropped
    },
    size: () => reports.size,
    compact: rewrite,
  }
}

// ---- routes ------------------------------------------------------------------------------------

// The HTTP side, wired by hub/meshd.js. deps:
//   store, HttpError, readJson(req, limit), audit, now
//   authSession(who, session, req, stale)   the MCP-mode token check (agent side, with a `session`)
//   authChat(who, url, req) / authSessionChat(who, session, req)   the phone's chat token (GET / POST)
//   emit(event, data)                       one SSE event on the phone's asks stream
//   askCounts()                             the Inbox counts that go with every event
//   notifyPhones(report, sender)            push the arrival (sender: { key, explicit })
// -> { post, update, list, get, read, snooze, readAll, archive, remove, image }
export function createReportRoutes({ store, HttpError, readJson, audit, authSession, authChat, authSessionChat, emit, askCounts, notifyPhones, now = Date.now }) {
  const call = fn => {
    try { return fn() } catch (e) {
      if (e instanceof ReportError) throw new HttpError(e.status, e.code, e.message)
      throw e
    }
  }
  const idOf = v => {
    if (typeof v !== 'string' || !REPORT_ID_RE.test(v)) throw new HttpError(400, 'bad_report_id', 'report_id is missing or invalid')
    return v
  }
  const found = id => {
    const r = (store.getPhone ?? store.get)(id)
    if (!r) throw new HttpError(404, 'not_found', 'no such report')
    return r
  }
  const announce = (event, r) => emit('report', { event, report: store.meta(r), counts: askCounts() })

  return {
    // POST /v1/reports { title, body, kind?, format?, dedupe_key?, via?, project?, from_name?, from_agent?, session? }
    // With `session` (+ x-mesh-token): that MCP session posts. Without: the calling node posts (the tailnet allowlist already
    // identified it), shown under from_name or the node name.
    async post(who, req) {
      const body = await readJson(req, MAX_POST_BYTES)
      let session = null
      let conv = null
      if (body.session !== undefined && body.session !== null && body.session !== '') { conv = authSession(who, body.session, req, true).s?.conversation_id ?? null; session = body.session }
      const fields = call(() => parseReport(body))
      const label = session ? (fields.from_name ?? fields.from_agent ?? session) : (fields.from_name ?? who.node)
      const r = call(() => store.post({ node: who.node, session, label, ...(typeof conv === 'string' && conv ? { conv } : {}) }, fields))
      if (!r.existing) {
        audit.record({ who: session ? `${who.node}/${session}` : who.node, action: 'report.post', target: r.report.report_id, result: r.report.kind })
        announce('posted', r.report)
        notifyPhones(r.report, { key: session ? `${who.node}/${session}` : `${who.node}/${label}`, explicit: !!session })
      }
      return { status: 200, body: { ok: true, report_id: r.report.report_id, existing: r.existing } }
    },

    // POST /v1/reports/update { session, report_id, title?, body?, format?, project? }: the posting session edits its own report
    // (same node and session, or the same project). The project is the one the session REGISTERED with (authSession's record),
    // never a client `project` field (an MCP tool may still send one; it is ignored), and the session's conversation id keeps
    // a shared display name apart. No push, no new report; the phone is told 'updated'. Never for a scoped token.
    async update(who, req) {
      const body = await readJson(req, MAX_UPDATE_BYTES)
      if (req.scopeGrant) throw new HttpError(403, 'scope_denied', 'this route is not available to a scoped token')
      const { s } = authSession(who, body.session, req, true)
      const id = idOf(body.report_id)
      const fields = call(() => parseReportUpdate(body))
      const { report, changed } = call(() => store.update({ node: who.node, session: body.session, project: normalizeProject(s.project), ...(typeof s.conversation_id === 'string' ? { conv: s.conversation_id } : {}) }, id, fields))
      if (changed) {
        audit.record({ who: `${who.node}/${body.session}`, action: 'report.update', target: report.report_id, result: Object.keys(fields).join(',') })
        announce('updated', report)
      }
      return { status: 200, body: { ok: true, report_id: report.report_id, changed, updated_at: report.updated_at ?? null } }
    },

    // GET /v1/chat/reports?session=mobile&archived=0|1[&source=session|node][&report=<id>] -> { reports: [meta], counts }
    list(who, url, req) {
      authChat(who, url, req)
      const want = url.searchParams.get('report') ?? ''
      const archived = url.searchParams.get('archived') === '1'
      const source = url.searchParams.get('source') ?? ''
      if (source && !SOURCES.includes(source)) throw new HttpError(400, 'bad_source', 'source must be session or node')
      const list = store.list({ archived, want: REPORT_ID_RE.test(want) ? want : '', source })
      return { status: 200, body: { reports: list.map(r => store.meta(r)), counts: store.counts() } }
    },
    // GET /v1/chat/reports/get?session=mobile&report_id= -> { report: meta (with format) + body } (does not mark it read)
    get(who, url, req) {
      authChat(who, url, req)
      const r = found(idOf(url.searchParams.get('report_id')))
      return { status: 200, body: { report: { ...store.meta(r), body: r.body } } }
    },
    // POST /v1/chat/reports/read { session, report_id | report_ids[<=50], read: true|false }
    async read(who, req) {
      const body = await readJson(req, 16 * 1024)
      authSessionChat(who, body.session, req)
      if (typeof body.read !== 'boolean') throw new HttpError(400, 'bad_read', 'read must be true or false')
      const many = Array.isArray(body.report_ids)
      const ids = many ? body.report_ids : [body.report_id]
      if (!ids.length || ids.length > 50) throw new HttpError(400, 'bad_report_id', 'report_id or report_ids (at most 50) is required')
      ids.forEach(idOf)
      if (!many) found(ids[0])
      const changed = store.markRead(ids, body.read)
      for (const r of changed) announce('read', r)
      const reports = [...new Set(ids)].map(id => (store.getPhone ?? store.get)(id)).filter(Boolean).map(r => store.meta(r))
      return { status: 200, body: { ok: true, reports, counts: store.counts() } }
    },
    // POST /v1/chat/reports/snooze { session, report_id | report_ids[<=50], until }: until null (un-snooze) or a ms time
    // within the next 31 days. A snoozed report leaves the unread/total counts until then; its read and archive state stay.
    async snooze(who, req) {
      const body = await readJson(req, 16 * 1024)
      authSessionChat(who, body.session, req)
      const t = now()
      if (body.until !== null && !(typeof body.until === 'number' && Number.isFinite(body.until) && body.until > t && body.until <= t + 31 * 24 * 3600_000)) {
        throw new HttpError(400, 'bad_until', 'until must be null or a time within the next 31 days')
      }
      const many = Array.isArray(body.report_ids)
      const ids = many ? body.report_ids : [body.report_id]
      if (!ids.length || ids.length > 50) throw new HttpError(400, 'bad_report_id', 'report_id or report_ids (at most 50) is required')
      ids.forEach(idOf)
      if (!many) found(ids[0])
      const changed = store.snooze(ids, body.until)
      for (const r of changed) announce('snoozed', r)
      const reports = [...new Set(ids)].map(id => (store.getPhone ?? store.get)(id)).filter(Boolean).map(r => store.meta(r))
      return { status: 200, body: { ok: true, reports, counts: store.counts() } }
    },
    // POST /v1/chat/reports/readall { session, source? }: every not archived, unread report is marked read
    // (only the given source when one is sent); a snoozed one too.
    async readAll(who, req) {
      const body = await readJson(req, 16 * 1024)
      authSessionChat(who, body.session, req)
      const source = body.source ?? ''
      if (source !== '' && !SOURCES.includes(source)) throw new HttpError(400, 'bad_source', 'source must be session or node')
      const changed = store.readAll(source)
      for (const r of changed) announce('read', r)
      return { status: 200, body: { ok: true, changed: changed.length, reports: changed.slice(0, 50).map(r => store.meta(r)), counts: store.counts() } }
    },
    // POST /v1/chat/reports/archive { session, report_id, archived: true|false }
    async archive(who, req) {
      const body = await readJson(req, 16 * 1024)
      authSessionChat(who, body.session, req)
      if (typeof body.archived !== 'boolean') throw new HttpError(400, 'bad_archived', 'archived must be true or false')
      const { report, changed } = call(() => store.archive(idOf(body.report_id), body.archived))
      if (changed) announce('archived', report)
      return { status: 200, body: { ok: true, report: store.meta(report), counts: store.counts() } }
    },
    // GET /v1/chat/reports/image?session=mobile&report_id=&name= : one image of a report, inline. The bytes are sniffed
    // again before they go out, so only a PNG, JPEG or WebP is ever served.
    image(who, url, req, res) {
      authChat(who, url, req)
      const id = idOf(url.searchParams.get('report_id'))
      const name = url.searchParams.get('name') ?? ''
      if (!IMAGE_NAME_RE.test(name)) throw new HttpError(400, 'bad_image_name', 'name is missing or invalid')
      const r = found(id)
      const f = store.imageFile(r.report_id, name)
      if (!f) throw new HttpError(404, 'not_found', 'no such image')
      let buf
      try { buf = fs.readFileSync(f.file) } catch { throw new HttpError(404, 'not_found', 'no such image') }
      const type = buf.length <= MAX_IMAGE_BYTES ? sniffImage(buf) : null
      if (!IMAGE_TYPES.includes(type)) throw new HttpError(404, 'not_found', 'no such image')
      res.writeHead(200, {
        'content-type': type,
        'content-length': buf.length,
        'content-disposition': `inline; filename="${name}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        'content-security-policy': "default-src 'none'; sandbox",
      })
      res.end(buf)
      return null
    },
    // POST /v1/chat/reports/delete { session, report_id }: a hard delete
    async remove(who, req) {
      const body = await readJson(req, 16 * 1024)
      authSessionChat(who, body.session, req)
      const r = call(() => store.delete(idOf(body.report_id)))
      audit.record({ who: `phone:${who.node}`, action: 'report.delete', target: r.report_id, result: r.kind })
      announce('deleted', r)
      return { status: 200, body: { ok: true, counts: store.counts() } }
    },
  }
}
