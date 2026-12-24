// HTTP client for the hub, shared by the channel and the CLI.
import fs from 'node:fs'
import path from 'node:path'
import { MAX_MESSAGE_BYTES, MAX_FILES, meshHome, sniffImage } from './util.js'

export class HubError extends Error {
  // `extra`: fields of the error body worth keeping; superseded_by (the session id now holding the name) is what tells a lost session name
  // from any other 409 stale_epoch (e.g. an ask of an earlier run).
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; if (typeof extra?.superseded_by === 'string') this.supersededBy = extra.superseded_by; if (Number.isInteger(extra?.current_revision)) this.currentRevision = extra.current_revision }
}

// Hub URL (the first one; no failover, see hubclient.js loadHubUrls/createHubClient for that):
// MESH_HUB_URL, else the first of MESH_HUB_URLS, else hub_url / the first of hub_urls in ~/.agent-mesh/config.json.
export function loadHubUrl(env = process.env) {
  let url = env.MESH_HUB_URL || String(env.MESH_HUB_URLS ?? '').split(',').map(s => s.trim()).find(Boolean)
  if (!url) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(meshHome(), 'config.json'), 'utf8'))
      url = cfg.hub_url || (Array.isArray(cfg.hub_urls) ? cfg.hub_urls.find(u => typeof u === 'string' && u.trim()) : undefined)
    } catch { /* fall through */ }
  }
  if (!url) throw Object.assign(new Error('no hub configured: set MESH_HUB_URL or "hub_url" / "hub_urls" in ~/.agent-mesh/config.json'), { code: 'NO_HUB_CONFIGURED' })
  return String(url).replace(/\/+$/, '')
}

// Returns parsed JSON; throws HubError on non-2xx and a plain Error on network failure.
export async function hubCall(hubUrl, method, pathAndQuery, body, { timeoutMs = 15_000 } = {}) {
  const res = await fetch(hubUrl + pathAndQuery, {
    method,
    headers: body === undefined && method === 'GET' ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  let data = null
  try { data = await res.json() } catch { /* non-JSON error body */ }
  if (!res.ok) throw new HubError(res.status, data?.error ?? 'http_error', data?.message ?? `hub returned HTTP ${res.status}`, data ?? {})
  return data
}

// Read local files for sending: [{ name, b64 }]. Enforces the size cap before reading.
export function readLocalFiles(paths = []) {
  if (paths.length > MAX_FILES) throw new Error(`at most ${MAX_FILES} files per message`)
  let total = 0
  const sized = paths.map(p => {
    const st = fs.statSync(p)
    if (!st.isFile()) throw new Error(`not a file: ${p}`)
    total += st.size
    return p
  })
  if (total > MAX_MESSAGE_BYTES) throw new Error(`files total ${total} bytes, limit is ${MAX_MESSAGE_BYTES} per message`)
  return sized.map(p => ({ name: path.basename(p), b64: fs.readFileSync(p).toString('base64') }))
}

// Report images (the hub's limits, kept identical here so a client refuses before the upload):
// a PNG, JPEG or WebP per item, up to 1.5 MB each and 6 MB in all.
export const MAX_REPORT_IMAGES = 10
export const MAX_REPORT_IMAGE_BYTES = 1572864
export const MAX_REPORT_IMAGES_TOTAL = 6291456
export const REPORT_IMAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/
const REPORT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const MAX_IMAGE_NAME_CHARS = 60

// A file name reduced to a valid image name: [A-Za-z0-9._-], a leading [A-Za-z0-9], at most 60.
function imageNameFromPath(p) {
  const base = path.basename(p), ext = path.extname(base).replace(/[^A-Za-z0-9.]/g, '').slice(0, 10)
  // the stem is cleaned apart from the extension, so a non-ASCII file name keeps its .png
  const stem = base.slice(0, base.length - path.extname(base).length).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[^A-Za-z0-9]+/, '')
  return ((stem || 'image') + ext).slice(0, MAX_IMAGE_NAME_CHARS)
}

// `base`, or base-2, base-3 ... before the extension, until it is not in `used` (lower case).
function uniqueImageName(base, used) {
  const ext = path.extname(base)
  const stem = base.slice(0, base.length - ext.length)
  let name = base
  for (let i = 2; used.has(name.toLowerCase()); i++) {
    const suffix = `-${i}`
    const room = MAX_IMAGE_NAME_CHARS - suffix.length
    const keepExt = ext.length < room ? ext : ''
    name = `${stem.slice(0, room - keepExt.length)}${suffix}${keepExt}`
  }
  used.add(name.toLowerCase())
  return name
}

// Local image files for a report: [{ path, name? }] -> [{ name, data }] with data plain base64.
// Every limit is checked before any file is read; the type comes from the bytes (no GIF, no SVG).
export function loadReportImages(items = []) {
  if (!Array.isArray(items) || items.length > MAX_REPORT_IMAGES) throw new Error(`at most ${MAX_REPORT_IMAGES} images`)
  let total = 0
  const sized = items.map(it => {
    const p = it?.path
    if (typeof p !== 'string' || !p) throw new Error('each image needs a path')
    let st
    try { st = fs.statSync(p) } catch (e) { throw new Error(`${p}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`) }
    if (!st.isFile()) throw new Error(`${p}: not a regular file`)
    if (st.size > MAX_REPORT_IMAGE_BYTES) throw new Error(`${p}: larger than ${MAX_REPORT_IMAGE_BYTES} bytes`)
    total += st.size
    if (total > MAX_REPORT_IMAGES_TOTAL) throw new Error(`images total ${total} bytes, limit is ${MAX_REPORT_IMAGES_TOTAL}`)
    return { p, name: it.name }
  })
  const used = new Set()
  return sized.map(({ p, name }) => {
    if (name !== undefined && name !== null) {
      if (typeof name !== 'string' || !REPORT_IMAGE_NAME_RE.test(name)) throw new Error(`${p}: image name must be 1 to 60 characters of A-Z a-z 0-9 . _ -`)
    }
    const buf = fs.readFileSync(p)
    const type = sniffImage(buf)
    if (!REPORT_IMAGE_TYPES.includes(type)) throw new Error(`${p}: not a PNG, JPEG or WebP image`)
    if (name != null && used.has(name.toLowerCase())) throw new Error(`${p}: duplicate image name "${name}"`)
    return { name: uniqueImageName(name ?? imageNameFromPath(p), used), data: buf.toString('base64') }
  })
}

export function sendMessage(hubUrl, { to, text, files, reply_to, from_session, notify }) {
  return hubCall(hubUrl, 'POST', '/v1/send', { to, text, files, reply_to, from_session, notify })
}

// A report for the owner's phone Inbox (node-level: the hub knows the calling machine from its tailnet address, no session).
// { title, body, kind, format, dedupe_key, project, from_name, via, images } -> { ok, report_id, existing }
// images ({ name, data } from loadReportImages) make the upload up to 8 MB of base64: a longer timeout.
export function postReport(hubUrl, { title, body, kind, format, dedupe_key, project, from_name, via, images }) {
  const hasImages = Array.isArray(images) && images.length > 0
  return hubCall(hubUrl, 'POST', '/v1/reports',
    { title, body, kind, format, dedupe_key, project, from_name, via, ...(hasImages ? { images } : {}) },
    { timeoutMs: hasImages ? 60_000 : 30_000 })
}

export function formatPeers(data) {
  const t = Date.now()
  const lines = data.peers.map(p => {
    const ago = Math.max(0, Math.round((t - p.last_seen) / 1000))
    return `${p.address}  ${p.online ? 'online' : 'offline'}  last seen ${ago}s ago${p.self ? '  (this node)' : ''}`
  })
  return [`you are ${data.you.node} (${data.you.user || 'no user'})`, ...(lines.length ? lines : ['no sessions registered'])].join('\n')
}
