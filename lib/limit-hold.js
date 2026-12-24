// Holds the postman while the session's account is out of usage.
//
// A wake-up prompt to a session that cannot answer only produces the limit error again, and the hub's
// renotify would repeat it. So while `getLimit().limited` is true, message pointers are NOT notified and
// NOT acknowledged: they are kept here (and the hub, told through the session status, stops handing them
// out). At reset + LIMIT_GRACE_MS (+ a little jitter) everything that waits is announced with ONE
// pointer ("N messages arrived while the usage limit was reached: ..."), then normal operation resumes.
// If the session is still limited after that (a new limit entry), the hold starts again until the new reset.
//
// createLimitHold({ getLimit, notify, settle }) -> { receive(pointers), poke(), pending() }
//   getLimit()          -> { limited, resets_at? }   (lib/limit.js tracker state)
//   notify(pointer)     -> Promise<true | false | 'no_address' | null>   (the postman)
//   settle(pointers, r) -> Promise: ack the hub / note what could not be announced
import { LIMIT_GRACE_MS } from './limit.js'
import { MAX_DIGEST_ITEMS } from './postman.js'

export function createLimitHold({
  getLimit, notify, settle, logger = () => {}, graceMs = LIMIT_GRACE_MS, jitterMs = 5000,
  now = () => Date.now(), random = () => Math.random(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = h => clearTimeout(h),
}) {
  const held = new Map()          // msg_id -> message pointer
  const inFlight = new Set()      // msg_ids being announced right now (a duplicate hand-out is dropped)
  let timer = null, timerAt = 0, releasePending = false

  const digestOf = batch => ({
    kind: 'digest', msg_id: batch[0].msg_id, msg_ids: batch.map(p => p.msg_id),
    items: batch.map(p => ({ msg_id: p.msg_id, from: p.from, trust: p.trust })),
  })

  function arm(lim) {
    if (!held.size || !lim.limited) return
    const at = lim.resets_at + graceMs + Math.floor(random() * jitterMs)
    if (timer && timerAt === at) return
    if (timer) clearTimer(timer)
    timerAt = at
    timer = setTimer(() => { timer = null; timerAt = 0; flush().catch(e => logger(`limit hold: ${e.message}`)) }, Math.max(0, at - now()))
    timer.unref?.()
  }

  // Announce everything that waits, as one pointer when it is more than one message.
  async function flush() {
    const lim = getLimit()
    if (lim.limited) { arm(lim); return }       // limited again (or still): wait for the new reset
    const batch = [...held.values()].slice(0, MAX_DIGEST_ITEMS)
    if (!batch.length) return                    // nothing waits here yet: the next hand-out is still the release
    releasePending = false
    for (const p of batch) held.delete(p.msg_id)
    batch.forEach(p => inFlight.add(p.msg_id))
    try {
      const r = await notify(batch.length === 1 ? batch[0] : digestOf(batch))
      if (r !== null) await settle(batch, r)
      logger(`limit hold: ${batch.length} waiting message(s) announced after the usage reset (${r})`)
    } finally {
      batch.forEach(p => inFlight.delete(p.msg_id))
      if (held.size) await flush()               // more than one digest's worth was waiting
    }
  }

  return {
    // The pointers of one hub poll.
    async receive(pointers) {
      if (!pointers.length) return
      const msgs = pointers.filter(p => p.kind === 'message')
      const lim = getLimit()
      if (lim.limited) {
        releasePending = true
        for (const p of msgs) if (!inFlight.has(p.msg_id)) held.set(p.msg_id, p)
        arm(lim)
        if (msgs.length < pointers.length) logger('limit hold: sender notices wait for the usage reset')
        return
      }
      const others = pointers.filter(p => p.kind !== 'message')
      if (releasePending || held.size) {
        for (const p of msgs) if (!inFlight.has(p.msg_id)) held.set(p.msg_id, p)
        await Promise.all([flush(), ...others.map(p => notify(p).then(r => (r === null ? null : settle([p], r))))])
        return
      }
      await Promise.all(pointers.map(p => notify(p).then(r => (r === null ? null : settle([p], r)))))
    },
    // The limit state changed (a new limit entry, or it ended early: an answer): while limited
    // mark that the next announcement is a release and re-aim the timer; when it is over, announce what waits now.
    poke() {
      const lim = getLimit()
      if (lim.limited) { releasePending = true; arm(lim) }
      else if (held.size) flush().catch(e => logger(`limit hold: ${e.message}`))
    },
    pending: () => held.size,
  }
}
