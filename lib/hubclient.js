// Hub client with an ordered list of hub URLs (primary first, then standbys).
// A network failure (connection refused/reset, timeout) moves on to the next URL; an HTTP error
// from a reachable hub does not. While a later URL is active, the earlier ones are tried again
// every `failbackMs` so clients return to the primary after a failback.
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { meshHome } from './util.js'
import { HubError } from './client.js'

export { HubError }

export class HubUnreachable extends Error {}

// MESH_HUB_URLS (comma-separated, ordered), else MESH_HUB_URL, else hub_urls / hub_url in
// $MESH_HOME/config.json.
export function loadHubUrls(env = process.env) {
  let list = []
  if (env.MESH_HUB_URLS) list = String(env.MESH_HUB_URLS).split(',')
  else if (env.MESH_HUB_URL) list = [env.MESH_HUB_URL]
  else {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(meshHome(), 'config.json'), 'utf8'))
      list = Array.isArray(cfg.hub_urls) ? cfg.hub_urls : cfg.hub_url ? [cfg.hub_url] : []
    } catch { /* no config */ }
  }
  list = list.map(u => String(u).trim().replace(/\/+$/, '')).filter(Boolean)
  for (const u of list) {
    let p
    try { p = new URL(u) } catch { throw Object.assign(new Error(`invalid hub URL "${u}"`), { code: 'BAD_HUB_URL' }) }
    if (p.protocol !== 'http:' && p.protocol !== 'https:') throw Object.assign(new Error(`hub URL must be http(s): "${u}"`), { code: 'BAD_HUB_URL' })
  }
  return list
}

export function createHubClient(urls, { failbackMs = 30_000, now = Date.now, logger = () => {} } = {}) {
  if (!urls.length) throw Object.assign(new Error('no hub configured: set MESH_HUB_URL or MESH_HUB_URLS (or hub_url / hub_urls in ~/.agent-mesh/config.json)'), { code: 'NO_HUB_CONFIGURED' })
  let active = 0
  let lastProbe = now()

  function order() {
    const rest = urls.map((_, i) => i).filter(i => i !== active)
    if (active > 0 && now() - lastProbe >= failbackMs) {
      lastProbe = now()
      return urls.map((_, i) => i)                    // primary first again (failback)
    }
    return [active, ...rest]
  }

  // opts.raw: send this Blob / Buffer as the body (application/octet-stream) instead of JSON, e.g. a
  // file upload (a Blob from fs.openAsBlob is streamed from disk).
  // opts.saveTo: stream a successful response body into this file instead of parsing JSON; returns { size }.
  async function call(method, pathAndQuery, body, { timeoutMs = 15_000, headers = {}, signal, raw, saveTo } = {}) {
    let lastErr = null
    for (const i of order()) {
      let res
      try {
        const signals = [AbortSignal.timeout(Math.ceil(timeoutMs)), ...(signal ? [signal] : [])]
        res = await fetch(urls[i] + pathAndQuery, {
          method,
          headers: { ...(raw !== undefined ? { 'content-type': 'application/octet-stream' } : body === undefined && method === 'GET' ? {} : { 'content-type': 'application/json' }), ...headers },
          body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
          signal: signals.length > 1 ? anySignal(signals) : signals[0],
        })
      } catch (e) {
        if (signal?.aborted) throw e
        lastErr = e
        continue                                      // unreachable: try the next hub
      }
      if (i !== active) { logger(`switching hub ${urls[active]} -> ${urls[i]}`); active = i; lastProbe = now() }
      if (saveTo && res.ok && res.body) {
        await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(saveTo))
        return { size: fs.statSync(saveTo).size }
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON body */ }
      if (!res.ok) throw new HubError(res.status, data?.error ?? 'http_error', (data?.message ?? `hub returned HTTP ${res.status}`) + candidatesText(data), data ?? {})
      return data
    }
    throw new HubUnreachable(`no hub reachable (${urls.join(', ')}): ${lastErr?.cause?.code ?? lastErr?.message ?? 'unknown error'}`)
  }

  return { call, get url() { return urls[active] }, urls }
}

// A 409 ambiguous names the live conversations that answer to the address (identity B2): the caller needs their ids
// (to retry as "<node>/@<conversation_id>") and where each runs.
function candidatesText(data) {
  const c = data?.candidates
  if (data?.error === 'unknown_recipient') return ''      // its message already carries the "did you mean" names
  if (!Array.isArray(c) || !c.length) return ''
  const one = x => {
    const parts = [x?.cwd && `cwd ${x.cwd}`, x?.display_name && `name ${x.display_name}`, x?.started_at != null && `started ${x.started_at}`].filter(Boolean)
    return `${x?.conversation_id}${parts.length ? ` (${parts.join(', ')})` : ''}`
  }
  return ` Candidates (address one as "<node>/@<conversation_id>"): ${c.slice(0, 10).map(one).join('; ')}`
}

// AbortSignal.any is Node 20.3+; this works on every Node 20.
function anySignal(signals) {
  const ac = new AbortController()
  for (const s of signals) {
    if (s.aborted) { ac.abort(s.reason); break }
    s.addEventListener('abort', () => ac.abort(s.reason), { once: true })
  }
  return ac.signal
}
