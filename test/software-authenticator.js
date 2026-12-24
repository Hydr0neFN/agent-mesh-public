// A software WebAuthn authenticator for tests: makes registration and assertion responses the way a
// browser hands them over (base64url fields), with knobs to produce each kind of bad response.
import crypto from 'node:crypto'

const b64u = b => Buffer.from(b).toString('base64url')
const sha256 = b => crypto.createHash('sha256').update(b).digest()

function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n])
  if (n < 256) return Buffer.from([(major << 5) | 24, n])
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b
}
export function cborEncode(v) {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v)
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v])
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]) }
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cborEncode)])
  const entries = v instanceof Map ? [...v] : Object.entries(v)
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cborEncode(k), cborEncode(x)])])
}

export function createAuthenticator({ alg = 'ES256', counter = 0, syncedCounter = false } = {}) {
  const rsa = alg === 'RS256'
  const { publicKey, privateKey } = rsa ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }) : crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  const credId = crypto.randomBytes(32)
  const cose = rsa
    ? new Map([[1, 3], [3, -257], [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]])
    : new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]])
  const auth = {
    id: b64u(credId), counter, privateKey,
    clientData(type, challenge, origin, extra = {}) {
      return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra }))
    },
    authData({ rpId, flags = 0x05, count = 0, attested = false }) {
      const parts = [sha256(Buffer.from(rpId)), Buffer.from([flags | (attested ? 0x40 : 0)]), Buffer.alloc(4)]
      parts[2].writeUInt32BE(count)
      if (attested) { const len = Buffer.alloc(2); len.writeUInt16BE(credId.length); parts.push(Buffer.alloc(16), len, credId, cborEncode(cose)) }
      return Buffer.concat(parts)
    },
    // -> { id, response: { clientDataJSON, attestationObject } }
    create({ challenge, origin, rpId, flags = 0x05, fmt = 'none', type = 'webauthn.create', count = 0 }) {
      const ad = auth.authData({ rpId, flags, count, attested: true })
      const att = cborEncode(new Map([['fmt', fmt], ['attStmt', new Map()], ['authData', ad]]))
      return { id: auth.id, response: { clientDataJSON: b64u(auth.clientData(type, challenge, origin)), attestationObject: b64u(att) } }
    },
    // -> { id, response: { clientDataJSON, authenticatorData, signature } }
    get({ challenge, origin, rpId, flags = 0x05, type = 'webauthn.get', count, tamper = false }) {
      const n = count ?? (syncedCounter ? 0 : ++auth.counter)
      const cd = auth.clientData(type, challenge, origin)
      const ad = auth.authData({ rpId, flags, count: n })
      const signed = Buffer.concat([ad, sha256(cd)])
      let sig = rsa ? crypto.sign('sha256', signed, privateKey) : crypto.sign('sha256', signed, privateKey)
      if (tamper) { sig = Buffer.from(sig); sig[sig.length - 1] ^= 1 }
      return { id: auth.id, response: { clientDataJSON: b64u(cd), authenticatorData: b64u(ad), signature: b64u(sig) } }
    },
  }
  return auth
}
