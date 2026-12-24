// Web Push for the phone UI (docs/MOBILE.md): VAPID keys, subscription store, RFC 8291 payload
// encryption (aes128gcm) and delivery, with node:crypto only (no npm dependency).
//
// Why no `web-push` package: the hub is dependency-free on purpose (it runs on a Pi and the whole
// supply chain of the repo is one SDK). What web push needs is small and fully specified: an ES256
// JWT (RFC 8292), ECDH P-256 + HKDF + AES-128-GCM (RFC 8291 / 8188). That is ~80 lines on node:crypto,
// verified in test/push.test.js against the RFC 8291 test vector and by decrypting as a push client.
//
// State dir: vapid.json (VAPID key pair, 0600) and push-subs.json (subscriptions, 0600; an endpoint
// URL is a capability to push to the phone, so it is kept like a secret).
import fs from 'node:fs'
import crypto from 'node:crypto'
import { redact } from '../lib/transcript.js'

const b64u = buf => Buffer.from(buf).toString('base64url')
const unb64u = s => Buffer.from(String(s), 'base64url')

export const MAX_SUBS_PER_PHONE = 5
export const MAX_PAYLOAD_BYTES = 1024
export const PREVIEW_CHARS = 100
const FAIL_LIMIT = 5                       // consecutive failed deliveries before a subscription is dropped
const SEND_TIMEOUT_MS = 10_000

// Push services whose endpoints are accepted (https only, host suffix match). The phone is a trusted
// tailnet node, but the hub would otherwise POST to any URL it is given.
export const DEFAULT_PUSH_HOSTS = ['googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com', 'push.microsoft.com']

// ---- crypto ------------------------------------------------------------------------------------

function writePrivate(file, data) {
  fs.writeFileSync(file, data, { mode: 0o600 })
  try { fs.chmodSync(file, 0o600) } catch { /* not supported on this filesystem */ }
}

// -> { publicKey: base64url uncompressed point (65 bytes), privateJwk }
export function loadOrCreateVapid(file, logger = () => {}) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (v?.publicKey && v?.privateJwk?.d) {
      try { fs.chmodSync(file, 0o600) } catch { /* ignore */ }
      return { publicKey: v.publicKey, privateJwk: v.privateJwk }
    }
  } catch { /* create */ }
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = privateKey.export({ format: 'jwk' })
  const publicKey = b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]))
  const vapid = { publicKey, privateJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d } }
  writePrivate(file, JSON.stringify(vapid, null, 2))
  logger('meshd', 'generated VAPID keys for web push')
  return vapid
}

// RFC 8292 VAPID: `Authorization: vapid t=<jwt>, k=<public key>`
export function vapidHeader(vapid, endpoint, subject, nowMs = Date.now()) {
  const aud = new URL(endpoint).origin
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))
  const claims = b64u(JSON.stringify({ aud, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: subject }))
  const key = crypto.createPrivateKey({ key: vapid.privateJwk, format: 'jwk' })
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${vapid.publicKey}`
}

// RFC 8291 aes128gcm, a single record. `fixed` ({ salt, privateKey }) is for the test vector only.
export function encryptPayload(plain, p256dh, auth, fixed = null) {
  const uaPub = unb64u(p256dh), authSecret = unb64u(auth)
  if (uaPub.length !== 65 || uaPub[0] !== 4) throw new Error('bad p256dh')
  if (authSecret.length !== 16) throw new Error('bad auth')
  const ecdh = crypto.createECDH('prime256v1')
  if (fixed?.privateKey) ecdh.setPrivateKey(fixed.privateKey); else ecdh.generateKeys()
  const asPub = ecdh.getPublicKey()
  const shared = ecdh.computeSecret(uaPub)      // throws on a point that is not on the curve
  const salt = fixed?.salt ?? crypto.randomBytes(16)
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32))
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce)
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plain), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096)
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, body])
}

// The client side of RFC 8291 (tests, and a self-check of encryptPayload).
export function decryptPayload(body, uaPrivate, uaPublic, auth) {
  const salt = body.subarray(0, 16), idlen = body[20]
  const asPub = body.subarray(21, 21 + idlen), data = body.subarray(21 + idlen)
  const ecdh = crypto.createECDH('prime256v1'); ecdh.setPrivateKey(uaPrivate)
  const shared = ecdh.computeSecret(asPub)
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, unb64u(auth), Buffer.concat([Buffer.from('WebPush: info\0'), unb64u(uaPublic), asPub]), 32))
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce)
  d.setAuthTag(data.subarray(data.length - 16))
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()])
  let end = plain.length
  while (end > 0 && plain[end - 1] === 0) end--
  return plain.subarray(0, end - 1)      // drop the delimiter byte (0x02)
}

// ---- subscription validation -------------------------------------------------------------------

export function validateSubscription(sub, { hosts = DEFAULT_PUSH_HOSTS, allowInsecure = false } = {}) {
  if (!sub || typeof sub !== 'object') return 'subscription is missing'
  const { endpoint } = sub
  const p256dh = sub.keys?.p256dh, auth = sub.keys?.auth
  if (typeof endpoint !== 'string' || endpoint.length > 1024) return 'endpoint is missing or too long'
  let u
  try { u = new URL(endpoint) } catch { return 'endpoint is not a URL' }
  if (!allowInsecure) {
    if (u.protocol !== 'https:') return 'endpoint must be https'
    if (u.username || u.password) return 'endpoint must not carry credentials'
    const h = u.hostname.toLowerCase()
    if (!hosts.some(s => h === s || h.endsWith(`.${s}`))) return 'endpoint host is not a known push service'
  }
  try {
    const ua = unb64u(p256dh), a = unb64u(auth)
    if (ua.length !== 65 || ua[0] !== 4 || a.length !== 16) return 'keys are malformed'
    const probe = crypto.createECDH('prime256v1'); probe.generateKeys()
    probe.computeSecret(ua)        // throws unless it is a point on the curve
  } catch { return 'keys are malformed' }
  return null
}

// ---- the push service --------------------------------------------------------------------------

// createPush({ dir, now, logger, subject, hosts, allowInsecure, fetchImpl })
//   .publicKey, .subscribe(phone, sub), .unsubscribe(phone, endpoint), .count(phone), .notify(phone, msg)
// msg: { title, body, tag, url, badge? }. Deliveries are rate limited per subscription (6 a minute, 60 an hour).
export function createPush({ dir, now = Date.now, logger = () => {}, subject = 'mailto:mesh-hub@example.com', hosts = DEFAULT_PUSH_HOSTS, allowInsecure = false, fetchImpl = globalThis.fetch, perMinute = 6, perHour = 60 }) {
  fs.mkdirSync(dir, { recursive: true })
  const vapid = loadOrCreateVapid(`${dir}/vapid.json`, logger)
  const subsFile = `${dir}/push-subs.json`
  let subs = []       // { id, phone, endpoint, p256dh, auth, created, fails }
  try { subs = JSON.parse(fs.readFileSync(subsFile, 'utf8')).subs.filter(s => s && s.endpoint && s.p256dh && s.auth) } catch { subs = [] }
  const sent = new Map()      // sub id -> timestamps of recent deliveries (memory only)
  const idOf = endpoint => crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 16)

  const save = () => { try { writePrivate(subsFile, JSON.stringify({ subs }, null, 2)) } catch (e) { logger('meshd', `push subscriptions not saved: ${e.message}`) } }

  function limited(id) {
    const t = now()
    const list = (sent.get(id) ?? []).filter(x => t - x < 3600_000)
    sent.set(id, list)
    return list.filter(x => t - x < 60_000).length >= perMinute || list.length >= perHour
  }

  async function deliver(sub, payload, topic) {
    const body = encryptPayload(payload, sub.p256dh, sub.auth)
    const res = await fetchImpl(sub.endpoint, {
      method: 'POST',
      headers: {
        authorization: vapidHeader(vapid, sub.endpoint, subject, now()),
        'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '3600', urgency: 'normal',
        ...(topic ? { topic } : {}),
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    await res.arrayBuffer().catch(() => {})
    return res.status
  }

  return {
    publicKey: vapid.publicKey,
    count: phone => subs.filter(s => s.phone === phone).length,
    list: () => subs.map(s => ({ id: s.id, phone: s.phone, created: s.created, fails: s.fails })),
    subscribe(phone, sub) {
      const bad = validateSubscription(sub, { hosts, allowInsecure })
      if (bad) return { ok: false, error: bad }
      const id = idOf(sub.endpoint)
      subs = subs.filter(s => s.id !== id)
      const mine = subs.filter(s => s.phone === phone)
      if (mine.length >= MAX_SUBS_PER_PHONE) subs = subs.filter(s => s !== mine[0])      // the oldest goes
      subs.push({ id, phone, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, created: now(), fails: 0 })
      save()
      return { ok: true, id }
    },
    unsubscribe(phone, endpoint) {
      const before = subs.length
      subs = subs.filter(s => !(s.phone === phone && s.endpoint === endpoint))
      if (subs.length !== before) save()
      return subs.length !== before
    },
    forgetPhone(phone) { subs = subs.filter(s => s.phone !== phone); save() },
    // msg: { title, body, tag?, url?, badge? } -> { sent, skipped, dropped }. Never throws.
    async notify(phone, msg) {
      const out = { sent: 0, skipped: 0, dropped: 0 }
      const mine = subs.filter(s => s.phone === phone)
      if (!mine.length) return out
      const clip = (s, n) => redact(String(s ?? '')).replace(/\s+/g, ' ').trim().slice(0, n)
      const badge = Number.isInteger(msg.badge) && msg.badge >= 0 ? Math.min(msg.badge, 999) : null
      const withBadge = o => (badge === null ? o : { ...o, badge })
      let payload = JSON.stringify(withBadge({ title: clip(msg.title, 60), body: clip(msg.body, PREVIEW_CHARS), tag: clip(msg.tag, 64), url: String(msg.url ?? '/chat').slice(0, 300), ts: now() }))
      if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) payload = JSON.stringify(withBadge({ title: clip(msg.title, 60), body: '', url: '/chat', ts: now() }))
      const topic = msg.tag ? b64u(crypto.createHash('sha256').update(String(msg.tag)).digest()).slice(0, 32) : ''
      await Promise.all(mine.map(async sub => {
        if (limited(sub.id)) { out.skipped++; return }
        sent.get(sub.id).push(now())
        try {
          const status = await deliver(sub, payload, topic)
          if (status >= 200 && status < 300) { sub.fails = 0; out.sent++; return }
          if (status === 404 || status === 410) { subs = subs.filter(s => s !== sub); out.dropped++; logger('meshd', `push: subscription ${sub.id} is gone (${status}), removed`); return }
          sub.fails = (sub.fails ?? 0) + 1
          logger('meshd', `push: ${sub.id} answered ${status}`)
        } catch (e) {
          sub.fails = (sub.fails ?? 0) + 1
          logger('meshd', `push: delivery to ${sub.id} failed: ${e.message}`)
        }
        if (sub.fails >= FAIL_LIMIT) { subs = subs.filter(s => s !== sub); out.dropped++ }
      }))
      if (out.dropped || out.sent) save()
      return out
    },
  }
}
