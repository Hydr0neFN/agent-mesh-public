// Activity feed store: a bounded ring of compact events per session ("node/session"), fed by the
// session's own mesh MCP server (POST /v1/activity) and read by the phone UI. Events are already
// sanitized (lib/transcript.js sanitizeEvent) before they get here.
//
// Memory is the source of truth; an optional JSONL file in the state dir lets the feed survive a hub
// restart. The file is append-only and rewritten from the rings once it passes maxFileBytes, so it
// never grows without bound.
import fs from 'node:fs'

export const SEARCH_MS = 200                // one search request reads the feeds no longer than this (the hub runs on a Raspberry Pi 4)
export const MAX_TEXT_EVENTS = 2000         // per session: user + assistant text, the part of a long session people scroll back to
export const MAX_OTHER_EVENTS = 500          // per session: tool / error / agent / ctx events
export const MAX_ACTIVITY_EVENTS = MAX_TEXT_EVENTS + MAX_OTHER_EVENTS   // per session, all kinds
export const MAX_SUB_EVENTS = 100            // per subagent feed
export const MAX_AGENT_EVENTS = 300          // per session, the lifecycle events behind the agents list
const MAX_RINGS = 800                        // sessions + their agent rings
const STATUS_FRESH_MS = 3 * 60_000           // a status older than this is not shown (heartbeat is 60 s)
const FIRST_LOAD_TEXTS = 60                  // user + assistant texts the first load of a session feed goes back for

export function createActivityStore({ file = null, now = Date.now, ttlMs = () => 7 * 86_400_000, maxEvents = MAX_ACTIVITY_EVENTS, maxFileBytes = 4 * 1024 * 1024, logger = () => {} } = {}) {
  const rings = new Map()     // key -> { events: [], seq, ids: Set }
  const statuses = new Map()  // key -> { status, at, limit_resets_at }   (memory only)
  const owners = new WeakMap()   // event -> the conversation that posted it: a ring is keyed by name, and a name can change hands
  const lineOf = (key, ev) => JSON.stringify({ key, ...(owners.has(ev) ? { o: owners.get(ev) } : {}), ev }) + '\n'
  let fileBytes = 0
  let rewriteAt = maxFileBytes     // rewrite when the file passes this: the cap, or twice what the rings need if that is more

  const ring = key => {
    let r = rings.get(key)
    if (!r) {
      if (rings.size >= MAX_RINGS) return null
      // "<node>/<session>#a" = agent lifecycle events, "<node>/<session>#s:<id>" = one subagent's feed
      const side = key.endsWith('#a') || key.includes('#s:')      // agent and subagent rings stay plain FIFO
      r = { events: [], seq: 0, ids: new Set(), max: key.endsWith('#a') ? MAX_AGENT_EVENTS : key.includes('#s:') ? MAX_SUB_EVENTS : maxEvents, keepText: !side }
      rings.set(key, r)
    }
    return r
  }
  const isText = e => e.k === 'user' || e.k === 'assistant'
  // Over the cap, a session ring drops its oldest non-text event first (tool, error, agent, ctx), so a burst of
  // tool calls cannot push out user/assistant text. Non-text events keep a floor of a fifth of the cap; below it
  // the oldest event of any kind goes. Agent and subagent rings drop the oldest event.
  const trim = r => {
    if (r.events.length <= r.max) return
    let other = r.keepText ? r.events.reduce((n, e) => n + (isText(e) ? 0 : 1), 0) : 0
    const floor = Math.max(1, Math.floor(r.max / 5))
    while (r.events.length > r.max) {
      let i = 0
      if (other > floor) i = r.events.findIndex(e => !isText(e))
      const [old] = r.events.splice(i, 1)
      if (!isText(old)) other--
      if (old.id) r.ids.delete(old.id)
    }
  }
  // A ring keeps only the newest ctx (context meter) event: the phone only shows that one.
  const dropCtx = r => {
    const keep = r.events.filter(e => e.k !== 'ctx')
    if (keep.length === r.events.length) return
    // the dropped ids stay known (bounded), so a producer re-sending an older ctx id is still skipped
    r.ctxSeen ??= new Set()
    for (const e of r.events) if (e.k === 'ctx' && e.id) { r.ids.delete(e.id); r.ctxSeen.add(e.id) }
    while (r.ctxSeen.size > 50) r.ctxSeen.delete(r.ctxSeen.values().next().value)
    r.events = keep
  }

  function rewrite() {
    if (!file) return
    const lines = []
    for (const [key, r] of rings) {
      if (r.floor) lines.push(JSON.stringify({ key, floor: r.floor }) + '\n')
      for (const ev of r.events) lines.push(lineOf(key, ev))
    }
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, lines.join(''))
    fs.renameSync(tmp, file)
    fileBytes = lines.reduce((n, l) => n + l.length, 0)
    rewriteAt = Math.max(maxFileBytes, fileBytes * 2)
  }

  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const { key, ev, o, floor } = JSON.parse(line)
        if (typeof key === 'string' && Number.isInteger(floor)) { const r = ring(key); if (r) { r.floor = floor; r.seq = Math.max(r.seq, floor) } continue }
        if (typeof key !== 'string' || !ev || !Number.isInteger(ev.seq)) continue
        const r = ring(key)
        if (!r || ev.seq <= r.seq) continue
        if (ev.k === 'ctx') dropCtx(r)
        r.events.push(ev); r.seq = ev.seq
        if (typeof o === 'string') owners.set(ev, o)
        if (ev.id) r.ids.add(ev.id)
        trim(r)
      } catch { logger('meshd', 'skipping unreadable line in activity.jsonl') }
    }
    prune()
    try { rewrite() } catch (e) { logger('meshd', `activity compaction failed: ${e.message}`) }
  }

  function prune() {
    const cutoff = now() - ttlMs()
    let removed = 0
    for (const [key, r] of rings) {
      const keep = r.events.filter(e => e.t >= cutoff)
      removed += r.events.length - keep.length
      r.events = keep
      r.ids = new Set(keep.filter(e => e.id).map(e => e.id))
      if (!keep.length && !statuses.has(key) && !r.floor) rings.delete(key)
    }
    return removed
  }

  return {
    // events: sanitized; returns the stored ones (with seq). Events whose id is already in the ring are skipped.
    push(key, events, owner = null) {
      const r = ring(key)
      if (!r) return []
      const stored = []
      for (const e of events) {
        if (e.id && (r.ids.has(e.id) || (e.k === 'ctx' && r.ctxSeen?.has(e.id)))) continue
        if (e.k === 'ctx') dropCtx(r)
        const ev = { seq: ++r.seq, ...e }
        if (owner) owners.set(ev, owner)
        r.events.push(ev)
        if (ev.id) r.ids.add(ev.id)
        stored.push(ev)
      }
      trim(r)
      if (file && stored.length) {
        const data = stored.map(ev => lineOf(key, ev)).join('')
        try {
          fs.appendFileSync(file, data)
          fileBytes += data.length
          if (fileBytes > rewriteAt) rewrite()
        } catch (e) { logger('meshd', `activity log failed: ${e.message}`) }
      }
      return stored
    },
    // Events after `since` (a seq), oldest first. With since = 0 the newest `limit`; otherwise the first `limit` after it.
    // With `before` (a seq) the newest `limit` events older than it (paging back); has_more = the ring holds even older ones.
    list(key, since = 0, limit = 200, before = 0) {
      const r = rings.get(key)
      if (!r) return { events: [], last_seq: 0, head_seq: 0, oldest_seq: 0, has_more: false }
      const oldest_seq = r.events.length ? r.events[0].seq : 0
      if (before > 0) {
        const older = r.events.filter(e => e.seq < before)
        const evs = older.slice(-limit)
        return { events: evs, last_seq: since, head_seq: r.seq, oldest_seq, has_more: older.length > evs.length }
      }
      let evs = r.events.filter(e => e.seq > since)
      evs = since > 0 ? evs.slice(0, limit) : evs.slice(-limit)
      const has_more = evs.length > 0 && evs[0].seq > oldest_seq && since === 0
      return { events: evs, last_seq: evs.length ? evs[evs.length - 1].seq : since, head_seq: r.seq, oldest_seq, has_more }
    },
    // The first load of a session feed: `events` = the newest `limit`, as list() gives them; `older` = the user/assistant
    // text before them, so that both hold up to FIRST_LOAD_TEXTS texts (a busy session's newest events are nearly all tool
    // calls). full_from = the lowest seq of `events`: below it only text is given, and ?before=full_from pages the rest.
    first(key, limit) {
      const r = this.list(key, 0, limit)
      const full_from = r.events[0]?.seq ?? 0
      const want = FIRST_LOAD_TEXTS - r.events.filter(isText).length
      const older = full_from && want > 0 ? rings.get(key).events.filter(e => e.seq < full_from && isText(e)).slice(-want) : []
      return { ...r, older, full_from }
    },
    // Returns true when the status changed. `limit_resets_at` (epoch ms) goes with status 'limited': the
    // session's account is out of usage until then (lib/limit.js).
    setStatus(key, status, limitResetsAt = 0) {
      const prev = statuses.get(key)
      const limit = status === 'limited' && Number.isFinite(limitResetsAt) && limitResetsAt > 0 ? Math.round(limitResetsAt) : 0
      statuses.set(key, { status, at: now(), limit_resets_at: limit })
      return !prev || prev.status !== status || (prev.limit_resets_at ?? 0) !== limit
    },
    status(key) {
      const s = statuses.get(key)
      return s && now() - s.at <= STATUS_FRESH_MS ? s : null
    },
    meta(key) {
      const r = rings.get(key)
      const s = this.status(key)
      // by newest t, not by position: after a feed restart older text is backfilled behind newer (same t: the later one)
      let last = null, said = null, own = null
      for (const e of r?.events ?? []) {
        if (e.k !== 'ctx' && !(e.t < last?.t)) last = e
        if (!e.text || !isText(e)) continue
        if (!(e.t < said?.t)) said = e
        // what the session itself said last (last_text can be the prompt it was given)
        if (e.k === 'assistant' && !(e.t < own?.t)) own = e
      }
      const preview = e => (e ? e.text.replace(/\s+/g, ' ').slice(0, 120) : '')
      const last_text = preview(said), agent_text = preview(own)
      return { last_text, agent_text, count: r?.events.length ?? 0, head_seq: r?.seq ?? 0, oldest_seq: r?.events[0]?.seq ?? 0, activity_at: last?.t ?? 0, status: s?.status ?? null, status_at: s?.at ?? 0, ...(s?.status === 'limited' && s.limit_resets_at ? { limit_resets_at: s.limit_resets_at } : {}) }
    },
    last: key => { const r = rings.get(key); return r?.events[r.events.length - 1] ?? null },
    // User and assistant text of the session feeds (not agent or subagent rings) that holds every token, newest first.
    // It stops after `ms`: the feeds that were active last are read first, so what is left out is the quieter rest.
    search(tokens, limit, ms = SEARCH_MS) {
      const end = performance.now() + ms
      const hits = []
      const lastT = r => r.events[r.events.length - 1]?.t ?? 0
      let read = 0
      for (const [key, r] of [...rings].filter(([k]) => !k.includes('#')).sort((a, b) => lastT(b[1]) - lastT(a[1]))) {
        for (let i = r.events.length - 1; i >= 0; i--) {
          const e = r.events[i]
          if (hits.length === limit && e.t <= hits[limit - 1].at) break
          if (++read % 500 === 0 && performance.now() >= end) return { hits, partial: true }
          if (!isText(e) || !e.text) continue
          const low = e.text.toLowerCase()
          if (!tokens.every(t => low.includes(t))) continue
          const at = hits.findIndex(h => h.at < e.t)
          hits.splice(at < 0 ? hits.length : at, 0, { key, seq: e.seq, at: e.t, role: e.k, text: e.text })
          if (hits.length > limit) hits.pop()
        }
      }
      return { hits, partial: false }
    },
    // a reader holding a seq at or below this one (and above 0) has seen numbers that were given out again: it reloads
    floor: key => rings.get(key)?.floor ?? 0,
    // A session that had record key `from` is now `to`: its rings (main, "#a", "#s:<sub>") and status follow. Only the events of
    // conversation `fromConv` (or from before owners were recorded) move. A ring new under `to` keeps its seqs; else the two are
    // merged by time and numbered above both, with `floor` telling a reader of either to start over.
    move(from, to, fromConv = null, toConv = fromConv) {
      if (from === to) return 0
      let moved = 0
      for (const key of [...rings.keys()]) {
        if (key.split('#')[0] !== from) continue
        const src = rings.get(key)
        const take = src.events.filter(e => !fromConv || (owners.get(e) ?? fromConv) === fromConv)
        if (!take.length) continue
        const dstKey = to + key.slice(from.length)
        const dst = ring(dstKey)
        if (!dst) continue
        if (toConv) for (const e of take) owners.set(e, toConv)
        if (dst.seq === 0) Object.assign(dst, { events: take, seq: src.seq, floor: src.floor, ctxSeen: new Set(src.ctxSeen) })
        else {
          const known = new Set(dst.events.map(e => e.id).filter(Boolean))
          const all = [...take.filter(e => !e.id || !known.has(e.id)), ...dst.events].sort((a, b) => a.t - b.t || a.seq - b.seq)      // same time: lower seq first, else the history
          const ctx = all.findLast(e => e.k === 'ctx')
          dst.floor = Math.max(src.seq, dst.seq)
          let seq = dst.floor
          dst.events = all.filter(e => e.k !== 'ctx' || e === ctx).map(e => {
            const n = { ...e, seq: ++seq }
            if (owners.has(e)) owners.set(n, owners.get(e))
            return n
          })
          dst.seq = seq
        }
        dst.ids = new Set(dst.events.filter(e => e.id).map(e => e.id))
        trim(dst)
        const gone = new Set(take)
        src.events = src.events.filter(e => !gone.has(e))
        src.ids = new Set(src.events.filter(e => e.id).map(e => e.id))
        // the emptied ring keeps its numbers, so none is given out twice and a reader from before starts over
        if (!src.events.length) src.floor = src.seq
        moved += take.length
      }
      const s = statuses.get(from)
      if (!rings.get(from)?.events.length) {      // events of another conversation stayed: so does the status
        if (s && !(statuses.get(to)?.at > s.at)) statuses.set(to, s)
        statuses.delete(from)
      }
      if (moved) try { rewrite() } catch (e) { logger('meshd', `activity rewrite failed: ${e.message}`) }
      return moved
    },
    forget(key) { rings.delete(key); statuses.delete(key) },
    keys: () => [...rings.keys()],
    sweep(isLive) {
      let removed = 0
      for (const key of [...rings.keys()]) if (!isLive(key.split('#')[0], rings.get(key).events.map(e => owners.get(e)))) { removed += rings.get(key).events.length || 1; rings.delete(key); statuses.delete(key) }
      removed += prune()
      if (removed) try { rewrite() } catch { /* next time */ }
    },
  }
}
