// WebAuthn verification (hub/webauthn.js) against a software authenticator: ES256 and RS256 round trips and
// every refusal (origin, rpId, challenge, ceremony type, user presence / verification, signature, counter,
// attestation format, malformed CBOR / keys).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { verifyRegistration, verifyAssertion, cborDecode, creationOptions, requestOptions, WebAuthnError } from '../hub/webauthn.js'
import { createAuthenticator, cborEncode } from './software-authenticator.js'

const ORIGIN = 'https://remote.example.org', RP = 'remote.example.org'
const challenge = () => crypto.randomBytes(32).toString('base64url')
const exp = (c, extra = {}) => ({ challenge: c, origin: ORIGIN, rpId: RP, ...extra })
const refuses = (fn, re) => assert.throws(fn, e => e instanceof WebAuthnError && (!re || re.test(e.message)))

test('cbor: round trips what WebAuthn uses, refuses truncation and absurd sizes', () => {
  const v = new Map([['a', 1], ['b', -7], ['c', Buffer.from([1, 2, 3])], ['d', ['x', 300, 70000]], ['e', new Map([[1, 'q']])]])
  const [out] = cborDecode(cborEncode(v))
  assert.deepEqual([...out.keys()], ['a', 'b', 'c', 'd', 'e'])
  assert.equal(out.get('b'), -7)
  assert.deepEqual(out.get('d'), ['x', 300, 70000])
  assert.deepEqual(out.get('c'), Buffer.from([1, 2, 3]))
  refuses(() => cborDecode(cborEncode(v).subarray(0, 6)), /truncated/)
  refuses(() => cborDecode(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff])), /truncated/)
  refuses(() => cborDecode(Buffer.from([0x99, 0xff, 0xff])), /too long/)
  refuses(() => cborDecode(Buffer.from([0xfa, 0, 0, 0, 0])), /unsupported/)
})

for (const alg of ['ES256', 'RS256']) {
  test(`${alg}: register then sign in, counter advances`, () => {
    const a = createAuthenticator({ alg })
    const c1 = challenge()
    const reg = verifyRegistration(a.create({ challenge: c1, origin: ORIGIN, rpId: RP }).response, exp(c1))
    assert.equal(reg.id, a.id)
    assert.equal(reg.alg, alg === 'ES256' ? -7 : -257)
    assert.equal(reg.signCount, 0)
    const cred = { jwk: reg.jwk, alg: reg.alg, signCount: reg.signCount }
    for (let i = 1; i <= 3; i++) {
      const c = challenge()
      const r = verifyAssertion(a.get({ challenge: c, origin: ORIGIN, rpId: RP }).response, exp(c), cred)
      assert.equal(r.signCount, i)
      cred.signCount = r.signCount
    }
  })
}

test('registration refusals', () => {
  const a = createAuthenticator()
  const c = challenge()
  const ok = over => a.create({ challenge: c, origin: ORIGIN, rpId: RP, ...over }).response
  verifyRegistration(ok(), exp(c))
  refuses(() => verifyRegistration(ok(), exp(challenge())), /challenge/)
  refuses(() => verifyRegistration(ok({ origin: 'https://evil.example.org' }), exp(c)), /origin/)
  refuses(() => verifyRegistration(ok({ origin: 'http://remote.example.org' }), exp(c)), /origin/)
  refuses(() => verifyRegistration(ok({ rpId: 'evil.example.org' }), exp(c)), /rpId/)
  refuses(() => verifyRegistration(ok({ type: 'webauthn.get' }), exp(c)), /ceremony/)
  refuses(() => verifyRegistration(ok({ flags: 0x01 }), exp(c)), /verification/)          // UP only
  refuses(() => verifyRegistration(ok({ flags: 0x04 }), exp(c)), /presence/)              // UV only
  refuses(() => verifyRegistration(ok({ fmt: 'packed' }), exp(c)), /none/)
  refuses(() => verifyRegistration({ clientDataJSON: 'AAAA', attestationObject: 'AAAA' }, exp(c)))
  refuses(() => verifyRegistration(undefined, exp(c)))
  // a response of an assertion is not a registration
  refuses(() => verifyRegistration({ ...ok(), attestationObject: ok().clientDataJSON }, exp(c)))
})

test('assertion refusals: bad signature, other key, wrong origin / rpId / challenge / type, UV missing', () => {
  const a = createAuthenticator()
  const other = createAuthenticator()
  const c0 = challenge()
  const reg = verifyRegistration(a.create({ challenge: c0, origin: ORIGIN, rpId: RP }).response, exp(c0))
  const cred = () => ({ jwk: reg.jwk, alg: reg.alg, signCount: 0 })
  const c = challenge()
  const get = (over, who = a) => who.get({ challenge: c, origin: ORIGIN, rpId: RP, ...over }).response
  verifyAssertion(get({}), exp(c), cred())
  refuses(() => verifyAssertion(get({ tamper: true }), exp(c), cred()), /signature/)
  refuses(() => verifyAssertion(get({}, other), exp(c), cred()), /signature/)
  refuses(() => verifyAssertion(get({}), exp(challenge()), cred()), /challenge/)
  refuses(() => verifyAssertion(get({ origin: 'https://evil.example.org' }), exp(c), cred()), /origin/)
  refuses(() => verifyAssertion(get({ rpId: 'evil.example.org' }), exp(c), cred()), /rpId/)
  refuses(() => verifyAssertion(get({ type: 'webauthn.create' }), exp(c), cred()), /ceremony/)
  refuses(() => verifyAssertion(get({ flags: 0x01 }), exp(c), cred()), /verification/)
  refuses(() => verifyAssertion(get({ flags: 0x00 }), exp(c), cred()), /presence/)
  refuses(() => verifyAssertion({ ...get({}), signature: '' }, exp(c), cred()), /signature/)
  refuses(() => verifyAssertion({}, exp(c), cred()))
})

test('sign counter: a replay or a clone (counter not advancing) is refused; synced passkeys that stay at 0 are fine', () => {
  const a = createAuthenticator({ counter: 10 })
  const c0 = challenge()
  const reg = verifyRegistration(a.create({ challenge: c0, origin: ORIGIN, rpId: RP, count: 10 }).response, exp(c0))
  assert.equal(reg.signCount, 10)
  const cred = { jwk: reg.jwk, alg: reg.alg, signCount: 10 }
  const c = challenge()
  const first = a.get({ challenge: c, origin: ORIGIN, rpId: RP })            // counter 11
  const r = verifyAssertion(first.response, exp(c), cred)
  assert.equal(r.signCount, 11)
  cred.signCount = 11
  refuses(() => verifyAssertion(first.response, exp(c), cred), /counter/)      // the same assertion again
  refuses(() => verifyAssertion(a.get({ challenge: c, origin: ORIGIN, rpId: RP, count: 5 }).response, exp(c), cred), /counter/)
  refuses(() => verifyAssertion(a.get({ challenge: c, origin: ORIGIN, rpId: RP, count: 11 }).response, exp(c), cred), /counter/)
  verifyAssertion(a.get({ challenge: c, origin: ORIGIN, rpId: RP, count: 12 }).response, exp(c), cred)

  const synced = createAuthenticator({ syncedCounter: true })
  const reg2 = verifyRegistration(synced.create({ challenge: c0, origin: ORIGIN, rpId: RP }).response, exp(c0))
  const cr2 = { jwk: reg2.jwk, alg: reg2.alg, signCount: 0 }
  verifyAssertion(synced.get({ challenge: c, origin: ORIGIN, rpId: RP }).response, exp(c), cr2)
  verifyAssertion(synced.get({ challenge: c, origin: ORIGIN, rpId: RP }).response, exp(c), cr2)
})

test('keys: unsupported algorithms, short RSA keys and points off the curve are refused', () => {
  const a = createAuthenticator()
  const c = challenge()
  const good = a.create({ challenge: c, origin: ORIGIN, rpId: RP }).response
  const att = cborDecode(Buffer.from(good.attestationObject, 'base64url'))[0]
  const ad = att.get('authData')
  const withKey = key => {
    const head = ad.subarray(0, 55 + 32)                       // up to and including the credential id
    const authData = Buffer.concat([head, cborEncode(key)])
    return { ...good, attestationObject: cborEncode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]])).toString('base64url') }
  }
  const x = Buffer.alloc(32, 1), y = Buffer.alloc(32, 2)
  refuses(() => verifyRegistration(withKey(new Map([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, y]])), exp(c)), /key/i)          // off the curve
  refuses(() => verifyRegistration(withKey(new Map([[1, 2], [3, -8], [-1, 6], [-2, x], [-3, y]])), exp(c)), /unsupported/)  // EdDSA
  refuses(() => verifyRegistration(withKey(new Map([[1, 3], [3, -257], [-1, Buffer.alloc(128, 3)], [-2, Buffer.from([1, 0, 1])]])), exp(c)), /RSA/)
  refuses(() => verifyRegistration(withKey(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.alloc(31)], [-3, y]])), exp(c)), /EC key/)
})

test('option builders: discoverable, user verification required, attestation none, no allowCredentials leak', () => {
  const c = creationOptions({ rpId: RP, rpName: 'x', userId: Buffer.from('my-phone'), userName: 'my-phone', challenge: 'abc', exclude: ['id1'] })
  assert.equal(c.attestation, 'none')
  assert.equal(c.authenticatorSelection.userVerification, 'required')
  assert.equal(c.authenticatorSelection.residentKey, 'required')
  assert.deepEqual(c.pubKeyCredParams.map(p => p.alg), [-7, -257])
  assert.deepEqual(c.excludeCredentials, [{ type: 'public-key', id: 'id1' }])
  const r = requestOptions({ rpId: RP, challenge: 'abc' })
  assert.deepEqual([r.rpId, r.userVerification, r.allowCredentials], [RP, 'required', []])
})
