// Conversations (Identity Phase B1): the durable identity a session name points to.
//
// A conversation outlives the process (session id) that runs it: a resumed or restarted session continues it by proving
// succession at /v1/register (hub/meshd.js handleRegister). The table is <dataDir>/conversations.json:
//   { schema: 2, conversations: { <id>: { id, node, name, created_at, token_hash, token_issued, epoch,
//                                         prev_token_hash, lease: { session_id, local_address }, lease_ended_at, cwd, started_at,
//                                         forgotten_at? } } }
// - id: UUIDv7 from the hub clock. epoch: starts at 1, +1 on every takeover (the fencing counter).
// - token_hash: sha-256 of the resume token (the token itself is only ever in the register response). null + token_issued
//   false = a conversation that was never issued a token (migrated from v1, or registered by a client from before B1).
// - prev_token_hash: the token hash a takeover replaced (null: none; '' = the conversation had no token). It is the credential of the
//   lost-takeover-response retry (the session id that took the lease re-registers with the old token it sent: handleRegister) and the
//   token a crash recovery gives back when it moves the lease back (restoreToken). Cleared by the next token rotation or takeover.
// - followed_by (optional): the id of the conversation an ordinary re-registration of the name replaced this one with (the name's queued
//   messages follow it; set with the new conversation, cleared when this one is claimed again). It lets the start re-address those
//   messages if their log patches were lost, and only those: the messages of an orphan whose claim was refused stay where they are.
// - cwd, started_at (B2, optional): the working directory and the start time (ms) the FIRST registration reported; a takeover keeps
//   them (absent = null: a conversation from before B2 gets them from its next registration). They only tell duplicates of a
//   display name apart (candidates of an ambiguous send, /v1/peers).
// - forgotten_at (optional): the lease_ended_at the stale-session sweep removed the registry record at (no unregister): a send to the
//   name no longer reaches this dormant conversation. Ignored once the lease ended again at another time; cleared when the lease is taken again.
// - lease: the session id that currently runs it (and where, for display). lease_ended_at: set when the lease ended
//   (unregister, or the session left the registry), null while it runs; a conversation whose lease ended more than
//   DORMANT_CONVERSATION_MS ago is dropped (dropDormant).
// The file is written atomically (tmp + rename) and BEFORE sessions.json, so a crash between the two leaves a session record
// whose conversation exists (never the other way round); a record without one gets a tokenless conversation on start.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex')
export function sameHash(a, b) {
  const x = Buffer.from(String(a), 'hex'), y = Buffer.from(String(b), 'hex')
  return x.length === 32 && y.length === 32 && crypto.timingSafeEqual(x, y)
}
export const newToken = () => crypto.randomBytes(32).toString('base64url')

// UUIDv7: 48-bit unix ms, version 7, variant 10, 74 random bits.
export function uuidv7(ms) {
  const b = Buffer.alloc(16)
  b.writeUIntBE(Math.max(0, Math.floor(ms)), 0, 6)
  crypto.randomBytes(10).copy(b, 6)
  b[6] = (b[6] & 0x0f) | 0x70
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export function createConversations({ dir, now = Date.now, logger = () => {} }) {
  const file = path.join(dir, 'conversations.json')
  const table = new Map()     // id -> conversation
  let dirty = false

  function load() {
    let raw = null
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* absent or unreadable: start empty */ }
    for (const [id, c] of Object.entries(raw?.conversations ?? {})) {
      if (!c || typeof c !== 'object') continue
      table.set(id, {
        id, node: c.node, name: c.name, created_at: c.created_at ?? now(),
        token_hash: c.token_hash ?? null, token_issued: c.token_issued === true,
        prev_token_hash: typeof c.prev_token_hash === 'string' ? c.prev_token_hash : null,
        epoch: Number.isInteger(c.epoch) && c.epoch > 0 ? c.epoch : 1,
        lease: { session_id: c.lease?.session_id ?? null, local_address: c.lease?.local_address ?? null },
        lease_ended_at: c.lease_ended_at ?? null,
        cwd: typeof c.cwd === 'string' ? c.cwd : null,
        started_at: Number.isFinite(c.started_at) ? c.started_at : null,
        ...(typeof c.followed_by === 'string' ? { followed_by: c.followed_by } : {}),
        ...(Number.isFinite(c.forgotten_at) ? { forgotten_at: c.forgotten_at } : {}),
        ...(typeof c.display_name === 'string' ? { display_name: c.display_name } : {}),
      })
    }
  }
  load()

  function save() {
    if (!dirty) return
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ schema: 2, conversations: Object.fromEntries(table) }, null, 2))
    fs.renameSync(tmp, file)
    dirty = false
  }
  const touch = c => { dirty = true; return c }
  function freshId() {
    for (;;) { const id = uuidv7(now()); if (!table.has(id)) return id }
  }

  return {
    file,
    get: id => (typeof id === 'string' ? table.get(id) : undefined),
    all: () => table.values(),
    size: () => table.size,
    // A new conversation led by `sid`. -> { conv, token } (token = the secret to hand out once, or null: tokenless)
    create({ node, name, sid, localAddress = null, issueToken, id = null, cwd = null, startedAt = null }) {
      const token = issueToken ? newToken() : null
      const conv = {
        id: id ?? freshId(), node, name, created_at: now(),
        token_hash: token ? sha256(token) : null, token_issued: !!token, prev_token_hash: null,
        epoch: 1, lease: { session_id: sid, local_address: localAddress }, lease_ended_at: null,
        cwd, started_at: startedAt,
      }
      table.set(conv.id, conv)
      touch(conv)
      return { conv, token }
    },
    // A takeover: the conversation continues under `sid` with the next epoch and a fresh token (the old token stops working).
    takeLease(conv, { name, sid, localAddress = null }) {
      const token = newToken()
      conv.epoch += 1
      conv.prev_token_hash = conv.token_hash ?? ''
      conv.token_hash = sha256(token)
      conv.token_issued = true
      conv.name = name
      conv.lease = { session_id: sid, local_address: localAddress }
      conv.lease_ended_at = null
      delete conv.followed_by
      delete conv.forgotten_at
      touch(conv)
      return token
    },
    // The token rotates, the lease and the epoch stay (the same session id registers again and never saw the token it was last given).
    // The previous-token credential is spent.
    rotateToken(conv) {
      const token = newToken()
      conv.token_hash = sha256(token)
      conv.token_issued = true
      conv.prev_token_hash = null
      touch(conv)
      return token
    },
    // Crash recovery moved the lease back to the session the record names: the token the takeover replaced is the conversation's token
    // again (the takeover's own token was never handed to anyone). No-op without a previous token.
    restoreToken(conv) {
      if (typeof conv.prev_token_hash !== 'string') return false
      conv.token_hash = conv.prev_token_hash === '' ? null : conv.prev_token_hash
      conv.token_issued = conv.token_hash !== null
      conv.prev_token_hash = null
      touch(conv)
      return true
    },
    // The same session id registers again (after the record left the registry): same lease, same epoch, same token.
    renewLease(conv, { name, localAddress }) {
      conv.name = name
      if (localAddress !== undefined) conv.lease.local_address = localAddress
      conv.lease_ended_at = null
      delete conv.followed_by
      delete conv.forgotten_at
      touch(conv)
    },
    // An ordinary registration of the name replaced `conv` with the conversation `id` (see followed_by above).
    setFollowedBy(conv, id) { if (conv.followed_by !== id) { conv.followed_by = id; touch(conv) } },
    // cwd / started_at: the first registration wins (only an unset value is filled in).
    setMeta(conv, { cwd = null, startedAt = null }) {
      if (conv.cwd == null && cwd != null) { conv.cwd = cwd; touch(conv) }
      if (conv.started_at == null && startedAt != null) { conv.started_at = startedAt; touch(conv) }
    },
    // The phone's display name for this conversation ('' clears it). Addresses never use it.
    setDisplayName(conv, name) {
      if ((conv.display_name ?? '') === name) return
      if (name) conv.display_name = name
      else delete conv.display_name
      touch(conv)
    },
    setAddress(conv, localAddress) {
      if (localAddress !== undefined && conv.lease.local_address !== localAddress) { conv.lease.local_address = localAddress; touch(conv) }
    },
    // The session left the registry without an unregister (stale sweep): nobody can send to the name any more. The marker is the lease end
    // it belongs to, so a later lease (and its end) is not covered by it.
    setForgotten(conv) { if (conv.lease_ended_at !== null && conv.forgotten_at !== conv.lease_ended_at) { conv.forgotten_at = conv.lease_ended_at; touch(conv) } },
    endLease(conv, t = now()) { if (conv.lease_ended_at === null) { conv.lease_ended_at = t; touch(conv) } },
    remove(id) { if (table.delete(id)) dirty = true },
    // Conversations whose lease ended more than `ms` ago leave the table. -> the dropped ones.
    dropDormant(t, ms) {
      const out = []
      for (const c of [...table.values()]) if (c.lease_ended_at !== null && t - c.lease_ended_at > ms) { table.delete(c.id); out.push(c) }
      if (out.length) dirty = true
      return out
    },
    markDirty() { dirty = true },
    save,
  }
}
