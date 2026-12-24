// WebAuthn (passkeys) on node:crypto: registration and assertion verification for the phone's remote
// ingress (docs/MOBILE.md). Own implementation instead of @simplewebauthn/server: the hub has no npm
// dependencies and runs on a Pi, and what this needs is small and fixed - attestation "none" (we never
// ask for or trust attestation), ES256 and RS256 credentials, user verification required, a sign counter.
// Tested against a software authenticator (test/webauthn.test.js), which also covers every rejection below.
//
// Spec references: W3C WebAuthn L2 7.1 (registration) and 7.2 (assertion), COSE (RFC 9053), CBOR (RFC 8949).
import crypto from 'node:crypto'

const sha256 = b => crypto.createHash('sha256').update(b).digest()
export const b64u = b => Buffer.from(b).toString('base64url')
export const unb64u = s => Buffer.from(String(s), 'base64url')

export class WebAuthnError extends Error {
  constructor(message) { super(message); this.name = 'WebAuthnError' }
}
const fail = m => { throw new WebAuthnError(m) }

// ---- CBOR (the subset WebAuthn uses: ints, byte/text strings, arrays, maps, bool, null) ----------

export function cborDecode(buf, offset = 0, depth = 0) {
  if (depth > 8) fail('cbor too deep')
  if (offset >= buf.length) fail('cbor truncated')
  const ib = buf[offset++], major = ib >> 5, info = ib & 31
  let n
  if (info < 24) n = info
  else if (info === 24) { n = buf[offset]; offset += 1 }
  else if (info === 25) { n = buf.readUInt16BE(offset); offset += 2 }
  else if (info === 26) { n = buf.readUInt32BE(offset); offset += 4 }
  else if (info === 27) { const v = buf.readBigUInt64BE(offset); if (v > 2n ** 32n) fail('cbor length'); n = Number(v); offset += 8 }
  else if (major === 7 && info >= 20 && info <= 22) n = 0
  else fail('cbor unsupported')
  if (n === undefined || Number.isNaN(n)) fail('cbor truncated')
  if (major === 7 && info >= 24) fail('cbor unsupported')        // floats, extended simple values
  switch (major) {
    case 0: return [n, offset]
    case 1: return [-1 - n, offset]
    case 2: case 3: {
      if (offset + n > buf.length) fail('cbor truncated')
      const b = buf.subarray(offset, offset + n)
      return [major === 2 ? Buffer.from(b) : b.toString('utf8'), offset + n]
    }
    case 4: {
      if (n > 64) fail('cbor array too long')
      const out = []
      for (let i = 0; i < n; i++) { const [v, o] = cborDecode(buf, offset, depth + 1); out.push(v); offset = o }
      return [out, offset]
    }
    case 5: {
      if (n > 64) fail('cbor map too long')
      const m = new Map()
      for (let i = 0; i < n; i++) {
        const [k, o1] = cborDecode(buf, offset, depth + 1)
        const [v, o2] = cborDecode(buf, o1, depth + 1)
        m.set(k, v); offset = o2
      }
      return [m, offset]
    }
    case 7: return [info === 21 ? true : info === 20 ? false : null, offset]
    default: return fail('cbor unsupported')
  }
}
const cborOne = buf => { const [v, end] = cborDecode(buf, 0); return [v, end] }

// ---- authenticator data --------------------------------------------------------------------------

export const FLAG_UP = 0x01, FLAG_UV = 0x04, FLAG_AT = 0x40

export function parseAuthData(ad) {
  if (ad.length < 37) fail('authenticator data too short')
  const out = { rpIdHash: ad.subarray(0, 32), flags: ad[32], signCount: ad.readUInt32BE(33), cred: null }
  if (out.flags & FLAG_AT) {
    if (ad.length < 55) fail('attested credential data truncated')
    const idLen = ad.readUInt16BE(53)
    if (idLen < 16 || idLen > 1023 || ad.length < 55 + idLen) fail('bad credential id length')
    const id = Buffer.from(ad.subarray(55, 55 + idLen))
    const [key] = cborDecode(ad, 55 + idLen)
    out.cred = { id, key }
  }
  return out
}

// COSE_Key -> { alg, jwk }. ES256 (P-256) and RS256 (>= 2048 bit) only.
export function coseToPublicKey(key) {
  if (!(key instanceof Map)) fail('bad public key')
  const kty = key.get(1), alg = key.get(3)
  if (kty === 2 && alg === -7 && key.get(-1) === 1) {
    const x = key.get(-2), y = key.get(-3)
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) fail('bad EC key')
    const jwk = { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) }
    try { crypto.createPublicKey({ key: jwk, format: 'jwk' }) } catch { fail('bad EC key') }        // not on the curve
    return { alg: -7, jwk }
  }
  if (kty === 3 && alg === -257) {
    const n = key.get(-1), e = key.get(-2)
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256 || n.length > 1024 || e.length < 1 || e.length > 8) fail('bad RSA key')
    const jwk = { kty: 'RSA', n: b64u(n), e: b64u(e) }
    try { crypto.createPublicKey({ key: jwk, format: 'jwk' }) } catch { fail('bad RSA key') }
    return { alg: -257, jwk }
  }
  return fail('unsupported credential algorithm (need ES256 or RS256)')
}

function checkClientData(clientDataJSON, type, expected) {
  let cd
  try { cd = JSON.parse(Buffer.from(clientDataJSON).toString('utf8')) } catch { return fail('bad clientDataJSON') }
  if (cd.type !== type) fail('wrong ceremony type')
  if (typeof cd.challenge !== 'string' || !timingEq(cd.challenge, expected.challenge)) fail('challenge mismatch')
  if (cd.origin !== expected.origin) fail('origin mismatch')
  if (cd.crossOrigin === true) fail('cross-origin ceremony')
  return cd
}
function timingEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}
function checkAuthData(ad, rpId) {
  if (!timingEq(ad.rpIdHash.toString('hex'), sha256(Buffer.from(rpId)).toString('hex'))) fail('rpId mismatch')
  if (!(ad.flags & FLAG_UP)) fail('user presence missing')
  if (!(ad.flags & FLAG_UV)) fail('user verification missing')
}

// expected: { challenge (base64url), origin, rpId }. response: { clientDataJSON, attestationObject } (base64url).
// -> { id (base64url), alg, jwk, signCount }
export function verifyRegistration(response, expected) {
  const cdj = unb64u(response?.clientDataJSON)
  checkClientData(cdj, 'webauthn.create', expected)
  const [att] = cborOne(unb64u(response?.attestationObject))
  if (!(att instanceof Map)) fail('bad attestation object')
  const fmt = att.get('fmt')
  if (fmt !== 'none') fail('only attestation "none" is accepted')      // we asked for none; anything else is not trusted anyway
  const ad = parseAuthData(att.get('authData'))
  checkAuthData(ad, expected.rpId)
  if (!ad.cred) fail('no credential in the response')
  const { alg, jwk } = coseToPublicKey(ad.cred.key)
  return { id: b64u(ad.cred.id), alg, jwk, signCount: ad.signCount }
}

// cred: { jwk, alg, signCount }. response: { clientDataJSON, authenticatorData, signature } (base64url).
// -> { signCount } (the new one). Throws on anything wrong, including a counter that did not advance.
export function verifyAssertion(response, expected, cred) {
  const cdj = unb64u(response?.clientDataJSON)
  checkClientData(cdj, 'webauthn.get', expected)
  const adBuf = unb64u(response?.authenticatorData)
  const ad = parseAuthData(adBuf)
  checkAuthData(ad, expected.rpId)
  const signed = Buffer.concat([adBuf, sha256(cdj)])
  const key = crypto.createPublicKey({ key: cred.jwk, format: 'jwk' })
  const sig = unb64u(response?.signature)
  let ok = false
  try { ok = crypto.verify('sha256', signed, key, sig) } catch { ok = false }       // ES256: DER (ECDSA-Sig-Value); RS256: PKCS#1 v1.5
  if (!ok) fail('bad signature')
  // Sign counter: if either side is non-zero it must increase (a clone or a replayed assertion goes backwards or stays).
  // Passkeys synced through iCloud / Google keep it at 0; that stays acceptable.
  if ((ad.signCount !== 0 || cred.signCount !== 0) && ad.signCount <= cred.signCount) fail('sign counter did not advance')
  return { signCount: ad.signCount }
}

// ---- option builders (what the browser's navigator.credentials.* gets) ---------------------------

export function creationOptions({ rpId, rpName, userId, userName, challenge, exclude = [] }) {
  return {
    rp: { id: rpId, name: rpName },
    user: { id: b64u(userId), name: userName, displayName: userName },
    challenge,
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    timeout: 120_000,
    attestation: 'none',
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    excludeCredentials: exclude.map(id => ({ type: 'public-key', id })),
  }
}
export function requestOptions({ rpId, challenge }) {
  // no allowCredentials: discoverable credentials, so the ids of registered passkeys are not handed to the internet
  return { rpId, challenge, timeout: 120_000, userVerification: 'required', allowCredentials: [] }
}
