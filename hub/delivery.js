// Delivery state machine for MCP-mode sessions (pure functions, no I/O).
//
//   queued --postman ok--> notified --mesh_read--> read
//     |                      |  unread for renotify_ms: postman again (at most MAX_RENOTIFY times)
//     |                      '--> undelivered (sender is told once through its own postman)
//     |--4 postman runs, all failed (backoff 30 s, 60 s, 120 s)--> undelivered
//     '--(TTL)--> expired            (notified / undelivered expire the same way)
//   undelivered (every run failed) --the recipient registers / heartbeats / polls again--> queued, at most MAX_REOFFERS times per message,
//     at least REOFFER_MIN_GAP_MS apart (reoffer()); the sender is not told a second time.
// A failed run counts like a successful one: at most MAX_NOTIFY_RUNS runs per message in total.
//
// The hub decides WHEN a pointer is due; the session's MCP server runs the postman and reports
// back. Leases stop a pointer from being handed out twice while a postman is running.

export const MAX_RENOTIFY = 3                    // re-runs after the first postman run
export const MAX_NOTIFY_RUNS = 1 + MAX_RENOTIFY
export const DEFAULT_RENOTIFY_MS = 5 * 60_000
export const MIN_RENOTIFY_MS = 1000
export const MAX_RENOTIFY_MS = 24 * 3600_000
export const RATE_LIMIT = 20                     // pointers per receiving session ...
export const RATE_WINDOW_MS = 60_000             // ... per rolling minute
export const LEASE_MS = 180_000                  // > postman timeout in the MCP server
export const FAIL_BACKOFF_MS = 30_000            // after a failed postman run; doubles per failure
export const MAX_REOFFERS = 3                    // times an undelivered message goes back to queued
export const REOFFER_MIN_GAP_MS = 30_000         // between two re-offers of the same message
export const RECEIPT_TTL_MS = 7 * 24 * 3600_000  // keep read/expired/undelivered receipts this long

export const PENDING = new Set(['queued', 'notified', 'undelivered'])   // body still on the hub
export const FINAL = new Set(['read', 'expired'])

export const clampRenotify = v => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_RENOTIFY_MS, Math.max(MIN_RENOTIFY_MS, Math.round(n))) : DEFAULT_RENOTIFY_MS
}

// Every postman run counts toward MAX_NOTIFY_RUNS, failed or not: a failed run is retried after
// FAIL_BACKOFF_MS, 2x, 4x (retry_at); when the runs are used up, the message is undelivered.
export const failBackoff = failures => FAIL_BACKOFF_MS * 2 ** Math.max(0, failures - 1)

// Time-driven transitions. Returns the patch to apply (or null when nothing changes).
export function advance(m, t) {
  if (PENDING.has(m.state) && m.expires_at <= t) return { state: 'expired', final_at: t }
  const runsUsed = (m.notify_count ?? 0) >= MAX_NOTIFY_RUNS
  const undelivered = { state: 'undelivered', undelivered_at: t, sender_told: !m.from_session || !!m.sender_told }   // a re-offered message does not tell its sender twice
  if (m.state === 'queued' && runsUsed) return undelivered                    // every run failed
  if (m.state === 'notified' && runsUsed && t - m.notified_at >= (m.renotify_ms ?? DEFAULT_RENOTIFY_MS)) return undelivered
  return null
}

// Back-stop for `undelivered`: when the recipient shows up again (register, heartbeat, postman poll) the hub offers
// the message once more. Returns the patch (or null): a fresh run slate (notify_count 0, no backoff, no retry_at);
// last_run and sender_told stay as they are. Not before REOFFER_MIN_GAP_MS after the previous re-offer, never more than
// MAX_REOFFERS times, never for an expired message, and only when the postman never got through: last_run must be
// 'failed' or 'no_address'. A message that went undelivered after a successful run (woken, but unread) is not offered
// again: that session was already woken several times.
export function reoffer(m, t) {
  if (m.state !== 'undelivered' || m.expires_at <= t) return null
  if (m.ever_ok) return null                      // a run got through once (the session was woken): never again
  if (m.last_run?.outcome !== 'failed' && m.last_run?.outcome !== 'no_address' && m.last_run?.outcome !== 'no_pipe') return null
  const n = m.reoffers ?? 0
  if (n >= MAX_REOFFERS) return null
  if (m.reoffered_at && t - m.reoffered_at < REOFFER_MIN_GAP_MS) return null
  return { state: 'queued', notify_count: 0, failed_runs: 0, retry_at: 0, reoffers: n + 1, reoffered_at: t }
}

// A lease ({ until, holder }) only counts for the session that holds it: when a new session takes
// over the name, pointers leased to the old one are due again immediately.
const leased = (lease, t, holder) => !!lease && lease.until > t && lease.holder === holder

// A message announced (a run got through) in an earlier epoch of the conversation, and not yet run in this one (run_epoch): the
// resumed tab was never told about it, so it is announced once more at once, with a run budget of its own (idempotency key = msg id + epoch).
// epoch undefined (caller without one) = no such rule.
const newEpoch = (m, epoch) => m.state === 'notified' && epoch !== undefined && m.notified_epoch !== undefined && m.notified_epoch !== epoch && m.run_epoch !== epoch

// Is a pointer for this message due for the receiving session (holder = its token hash, epoch = that record's epoch)?
// quiet: the session recorded no activity since the handoff (it ran no turn), so a renotify would only repeat the pointer.
// It holds back the renotify for QUIET_MAX_MS only: after that the normal renotify/undelivered path runs again, so a
// handoff that silently failed still ends as `undelivered` and the sender is told.
export const QUIET_MAX_MS = 30 * 60_000
export function messageDue(m, t, lease, holder, epoch, quiet = false) {
  if (leased(lease, t, holder)) return false
  const fresh = newEpoch(m, epoch)
  if (!fresh && (m.notify_count ?? 0) >= MAX_NOTIFY_RUNS) return false
  if (m.retry_at && t < m.retry_at) return false
  if (m.state === 'queued') return true
  if (m.state === 'notified') {
    if (quiet && !fresh && t - m.notified_at < QUIET_MAX_MS) return false
    return fresh || t - m.notified_at >= (m.renotify_ms ?? DEFAULT_RENOTIFY_MS)
  }
  return false
}

// Does the ack of a run in `epoch` start the run count of that epoch over?
export const startsEpoch = (m, epoch) => epoch !== undefined && m.run_epoch !== epoch && m.notified_epoch !== undefined && m.notified_epoch !== epoch

// Is the "your message was undelivered" pointer due for the sending session?
export function senderEventDue(m, t, lease, holder) {
  if (m.sender_retry_at && t < m.sender_retry_at) return false
  return m.state === 'undelivered' && !m.sender_told && !!m.from_session && !leased(lease, t, holder)
}

// How many pointers may still go out now, given the hand-out times of the last window.
export function rateBudget(times, t) {
  return Math.max(0, RATE_LIMIT - times.filter(x => t - x < RATE_WINDOW_MS).length)
}

export const addressOf = (node, session) => (session ? `${node}/${session}` : node)

// The pointer handed to the MCP server. Metadata only: never the text or the files.
export function pointerFor(m, kind, localAddress = null) {
  if (kind === 'undelivered') {
    return { kind, msg_id: m.id, to: addressOf(m.to_node, m.to_session), runs: m.notify_count ?? 0 }
  }
  return {
    kind: 'message', msg_id: m.id, from: addressOf(m.from_node, m.from_session), from_node: m.from_node,
    from_session: m.from_session, trust: m.trust, attempt: (m.notify_count ?? 0) + 1, reply_to: m.reply_to || '',
    ...(m.from_conv ? { from_conv: m.from_conv } : {}),
    ...(localAddress ? { local_address: localAddress } : {}),
  }
}

// The receipt the sender sees.
export function receiptFor(m) {
  return {
    msg_id: m.id, state: m.state, read_by_session_id: m.state === 'read' ? (m.read_by_session_id ?? null) : null,
    to: addressOf(m.to_node, m.to_session), notify_count: m.notify_count ?? 0,
    created_at: m.created_at, expires_at: m.expires_at, ...(m.read_at ? { read_at: m.read_at } : {}),
    ...(m.state === 'notified' ? { note: 'handed to the session inbox, not read yet' } : {}),
    // queued / notified are not final: the session reads the message after its current turn, so ask again later
    ...(m.state === 'queued' || m.state === 'notified' ? { pending: true } : {}),
    ...(m.state === 'undelivered' && m.last_run?.outcome === 'no_pipe' ? { note: 'no inbox pipe was found for the recipient (it may be a teammate or other non-interactive process, or its session record is stale or unreadable); it is offered again if the recipient polls again' } : {}),
    ...(m.last_run ? { last_run: m.last_run } : {}),
  }
}
