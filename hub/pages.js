// mesh pages: self-hosted HTML artifacts.
//
// Two halves, deliberately separate:
// - createPageStore(dir): publish / list / unpublish / resolve. Only the hub API (tailnet, whois +
//   allowlist) calls the mutating functions.
// - createPagesHandler(store): the PUBLIC read-only HTTP handler (behind the Cloudflare tunnel).
//   GET/HEAD only, a fixed set of URL shapes matched on the RAW request path (nothing is decoded,
//   so `..`, `%2e`, `%2f`, `%5c`, `%00` and drive letters can never reach the file system), and
//   security headers on every response.
//
// Layout under <dataDir>/pages/<page_id>/:
//   page.json                 { page_id, title, created_at, updated_at, created_by, updated_by, latest, versions: [n...] }
//   v/<n>/index.html          the page
//   v/<n>/a/<asset name>      its assets
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const PAGES_PUBLIC_BASE = 'https://pages.example.net'
export const MAX_PAGE_BYTES = 10_000_000          // html + decoded assets, per version
export const MAX_PAGE_FILES = 100
export const KEEP_VERSIONS = 20
export const MAX_TITLE_CHARS = 200

export const PAGE_ID_RE = /^[A-Za-z0-9_-]{22}$/   // 16 random bytes, base64url
export const ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const VERSION_RE = /^[1-9][0-9]{0,8}$/

export class PageError extends Error {
  constructor(status, code, message) { super(message ?? code); this.status = status; this.code = code }
}

// ---- pure helpers ---------------------------------------------------------------------------

export function newPageId() {
  return crypto.randomBytes(16).toString('base64url')   // 128 bits, URL-safe
}

export const pageUrl = (base, id) => `${String(base).replace(/\/+$/, '')}/p/${id}/`

const CDNS = ['https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net', 'https://unpkg.com']
const FONT_CDNS = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com']

// No wildcard and no bare scheme anywhere: a page can load code from itself and three CDNs, but
// cannot send data anywhere except its own origin (connect-src 'self', form-action 'none').
export const CSP = [
  "default-src 'none'",
  `script-src 'self' 'unsafe-inline' ${CDNS.join(' ')}`,
  `style-src 'self' 'unsafe-inline' ${[...CDNS, FONT_CDNS[0]].join(' ')}`,
  `font-src 'self' data: ${[...CDNS, ...FONT_CDNS].join(' ')}`,
  `img-src 'self' data: blob: ${CDNS.join(' ')}`,
  "media-src 'self' data: blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

export const SECURITY_HEADERS = Object.freeze({
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow, noarchive',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
})

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
}
export const contentType = name => TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream'

// Map a RAW request target to { id, version|null, asset|null }, or null for anything else.
// Only these shapes exist:
//   /p/<id>/   /p/<id>/<asset>   /p/<id>/v/<n>/   /p/<id>/v/<n>/<asset>
export function routePagePath(rawUrl) {
  const p = String(rawUrl ?? '').split(/[?#]/, 1)[0]
  if (!/^[A-Za-z0-9/._-]+$/.test(p)) return null       // no %, \, :, NUL, spaces, ...
  const m = /^\/p\/([A-Za-z0-9_-]{22})\/(?:v\/([^/]+)\/)?([^/]*)$/.exec(p)
  if (!m) return null
  const [, id, version, asset] = m
  if (version !== undefined && !VERSION_RE.test(version)) return null
  if (asset !== '' && (!ASSET_RE.test(asset) || asset.includes('..'))) return null
  return { id, version: version === undefined ? null : Number(version), asset: asset || null }
}

// Validate publish input; returns { html, title, files: [{ name, data: Buffer }] , bytes }.
export function validatePublish(body) {
  const { html, title = '', files = [] } = body ?? {}
  if (typeof html !== 'string' || !html) throw new PageError(400, 'bad_html', 'html must be a non-empty string')
  if (typeof title !== 'string') throw new PageError(400, 'bad_title', 'title must be a string')
  if (!Array.isArray(files) || files.length > MAX_PAGE_FILES) throw new PageError(400, 'bad_files', `files must be an array of at most ${MAX_PAGE_FILES}`)
  const seen = new Set()
  let bytes = Buffer.byteLength(html, 'utf8')
  const out = []
  for (const f of files) {
    if (!f || typeof f.name !== 'string' || typeof f.b64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.b64) || f.b64.length % 4 !== 0) {
      throw new PageError(400, 'bad_files', 'each file needs { name, b64 }')
    }
    // Asset names are refused, not rewritten: a hostile name never reaches path.join.
    if (!ASSET_RE.test(f.name) || f.name.includes('..')) {
      throw new PageError(400, 'bad_asset_name', `asset name "${f.name.slice(0, 120)}" is not allowed (use [A-Za-z0-9._-], no paths)`)
    }
    if (seen.has(f.name.toLowerCase())) throw new PageError(400, 'bad_files', `duplicate asset name "${f.name}"`)
    seen.add(f.name.toLowerCase())
    const data = Buffer.from(f.b64, 'base64')
    bytes += data.length
    if (bytes > MAX_PAGE_BYTES) throw new PageError(413, 'too_large', `page version exceeds ${MAX_PAGE_BYTES} bytes`)
    out.push({ name: f.name, data })
  }
  if (bytes > MAX_PAGE_BYTES) throw new PageError(413, 'too_large', `page version exceeds ${MAX_PAGE_BYTES} bytes`)
  const cleanTitle = title.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, MAX_TITLE_CHARS)
  return { html, title: cleanTitle, files: out, bytes }
}

// ---- store ----------------------------------------------------------------------------------

export function createPageStore(dir, { now = Date.now, publicBase = PAGES_PUBLIC_BASE } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const pageDir = id => path.join(dir, id)                      // id is PAGE_ID_RE-checked by callers
  const metaFile = id => path.join(pageDir(id), 'page.json')

  function readMeta(id) {
    if (!PAGE_ID_RE.test(String(id))) return null
    try { return JSON.parse(fs.readFileSync(metaFile(id), 'utf8')) } catch { return null }
  }
  function writeMeta(meta) {
    const file = metaFile(meta.page_id)
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2))
    fs.renameSync(tmp, file)
  }
  const summary = meta => ({
    page_id: meta.page_id, title: meta.title, version: meta.latest, versions: meta.versions,
    url: pageUrl(publicBase, meta.page_id), created_at: meta.created_at, updated_at: meta.updated_at,
    created_by: meta.created_by, updated_by: meta.updated_by,
  })

  return {
    // publish({ html, title, files, page_id? }, by) -> { page_id, version, url }
    publish(body, by = '') {
      const input = validatePublish(body)
      let meta
      if (body.page_id !== undefined && body.page_id !== null && body.page_id !== '') {
        meta = readMeta(body.page_id)   // clients can never choose an id: unknown or deleted -> 404
        if (!meta) throw new PageError(404, 'unknown_page', 'no such page')
      } else {
        let id
        do { id = newPageId() } while (fs.existsSync(pageDir(id)))
        fs.mkdirSync(path.join(pageDir(id), 'v'), { recursive: true })
        meta = { page_id: id, title: '', created_at: now(), created_by: by, latest: 0, next: 1, versions: [] }
      }
      const n = meta.next ?? meta.latest + 1
      const vRoot = path.join(pageDir(meta.page_id), 'v')
      const staging = path.join(vRoot, `.tmp-${n}-${crypto.randomBytes(4).toString('hex')}`)
      fs.mkdirSync(path.join(staging, 'a'), { recursive: true })
      fs.writeFileSync(path.join(staging, 'index.html'), input.html)
      for (const f of input.files) fs.writeFileSync(path.join(staging, 'a', f.name), f.data)
      fs.renameSync(staging, path.join(vRoot, String(n)))

      const versions = [...meta.versions, n]
      const pruned = versions.slice(0, Math.max(0, versions.length - KEEP_VERSIONS))
      Object.assign(meta, {
        title: input.title || meta.title, latest: n, next: n + 1,
        versions: versions.slice(-KEEP_VERSIONS), updated_at: now(), updated_by: by,
      })
      writeMeta(meta)
      for (const old of pruned) fs.rmSync(path.join(vRoot, String(old)), { recursive: true, force: true })
      return { page_id: meta.page_id, version: n, url: pageUrl(publicBase, meta.page_id), title: meta.title }
    },

    list() {
      let ids = []
      try { ids = fs.readdirSync(dir).filter(n => PAGE_ID_RE.test(n)) } catch { /* empty */ }
      return ids.map(readMeta).filter(Boolean).map(summary).sort((a, b) => b.updated_at - a.updated_at)
    },

    unpublish(id) {
      const meta = readMeta(id)
      if (!meta) throw new PageError(404, 'unknown_page', 'no such page')
      fs.rmSync(pageDir(meta.page_id), { recursive: true, force: true })
      return { page_id: meta.page_id, deleted: true, versions: meta.versions.length }
    },

    // resolve({ id, version, asset }) -> absolute file path or null. Inputs come from routePagePath.
    resolve({ id, version, asset }) {
      const meta = readMeta(id)
      if (!meta) return null
      const n = version ?? meta.latest
      if (!meta.versions.includes(n)) return null
      const vDir = path.join(pageDir(meta.page_id), 'v', String(n))
      const file = asset ? path.join(vDir, 'a', asset) : path.join(vDir, 'index.html')
      // Defence in depth: the resolved file must sit directly in this version's directory.
      const expectedParent = asset ? path.join(vDir, 'a') : vDir
      if (path.dirname(path.resolve(file)) !== path.resolve(expectedParent)) return null
      return file
    },
  }
}

// ---- public read-only handler ---------------------------------------------------------------

export function createPagesHandler(store) {
  function send(req, res, status, headers, body) {
    const buf = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body)
    res.writeHead(status, { ...SECURITY_HEADERS, 'content-length': buf.length, ...headers })
    res.end(req.method === 'HEAD' ? undefined : buf)
  }
  const notFound = (req, res) => send(req, res, 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, 'not found\n')

  return async function handle(req, res) {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        req.resume()
        return send(req, res, 405, { allow: 'GET, HEAD', connection: 'close', 'content-type': 'text/plain; charset=utf-8' }, 'method not allowed\n')
      }
      const route = routePagePath(req.url)
      if (!route) return notFound(req, res)
      const file = store.resolve(route)
      if (!file) return notFound(req, res)
      let data
      try {
        const st = await fs.promises.lstat(file)
        if (!st.isFile()) return notFound(req, res)
        data = await fs.promises.readFile(file)
      } catch { return notFound(req, res) }
      const headers = {
        'content-type': contentType(route.asset ?? 'index.html'),
        // versions are immutable; "latest" URLs must revalidate
        'cache-control': route.version ? 'public, max-age=86400, immutable' : 'no-cache',
      }
      return send(req, res, 200, headers, data)
    } catch {
      if (!res.headersSent) send(req, res, 500, { 'content-type': 'text/plain; charset=utf-8' }, 'error\n')
      else res.destroy()
    }
  }
}

// Only loopback binds are allowed for the public server (the tunnel connects to localhost).
export function assertLoopbackHost(host) {
  const h = String(host ?? '').trim().toLowerCase()
  const ok = h === 'localhost' || h === '::1' || h === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
  if (!ok) throw new Error(`pages server must bind a loopback address (127.0.0.1 or ::1), refusing "${host}"`)
}
