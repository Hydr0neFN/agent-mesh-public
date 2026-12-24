import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }

async function withHub(fn) {
  const h = await startHub({ nodes: NODES })
  try { await fn(h) } finally { await h.stop() }
}

const post = (h, headers, body = JSON.stringify({ to: 'pc/dev', text: 'x' }), method = 'POST', p = '/v1/send') =>
  fetch(h.url + p, { method, headers: { 'x-test-node': 'phone', ...headers }, body })

test('state-changing requests need Content-Type: application/json', async () => {
  await withHub(async h => {
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const res = await post(h, { 'content-type': ct })
      assert.equal(res.status, 415, ct)
      assert.equal((await res.json()).error, 'unsupported_media_type')
    }
    assert.equal((await post(h, {})).status, 415, 'no content type')
    assert.equal((await post(h, {}, undefined, 'DELETE', '/v1/pages/abc')).status, 415)
    assert.equal((await post(h, { 'content-type': 'application/json; charset=utf-8' }, '{}', 'POST', '/v1/send')).status, 400, 'charset suffix passes the guard')
  })
})

test('foreign Origin and cross-site Sec-Fetch-Site are refused, same-origin passes', async () => {
  await withHub(async h => {
    const json = { 'content-type': 'application/json' }
    const host = new URL(h.url).host
    for (const origin of ['https://evil.example', 'null', 'http://evil.example:1234']) {
      assert.equal((await post(h, { ...json, origin })).status, 403, origin)
    }
    for (const site of ['cross-site', 'same-site']) {
      assert.equal((await post(h, { ...json, 'sec-fetch-site': site })).status, 403, site)
    }
    assert.equal((await post(h, { ...json, origin: 'http://' + host })).status, 404, 'own origin reaches routing (no such peer)')
    assert.equal((await post(h, { ...json, origin: 'http://' + host, 'sec-fetch-site': 'same-origin' })).status, 404)
    assert.equal((await post(h, { ...json, 'sec-fetch-site': 'none' })).status, 404)
    assert.equal((await post(h, json)).status, 404, 'Node client: no Origin, no Sec-Fetch-Site')
  })
})

test('GET requests are not affected by the guard', async () => {
  await withHub(async h => {
    const res = await fetch(h.url + '/v1/peers', { headers: { 'x-test-node': 'phone', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } })
    assert.equal(res.status, 200)
  })
})

test('same-origin JSON flow (a browser-style client on the tailnet listener) works; the chat registration is not served there', async () => {
  await withHub(async h => {
    const host = new URL(h.url).host
    const browser = { 'content-type': 'application/json', origin: 'http://' + host, 'sec-fetch-site': 'same-origin' }
    const chat = await post(h, browser, JSON.stringify({ session: 'mobile', session_id: 'web-1', chat: true, poll_wait_s: 0 }), 'POST', '/v1/register')
    assert.equal(chat.status, 403, 'the phone chat session exists only on the public passkey origin')
    const reg = await post(h, browser, JSON.stringify({ session: 'laptop', session_id: 'web-1', poll_wait_s: 0 }), 'POST', '/v1/register')
    assert.equal(reg.status, 200)
    const r = await reg.json()
    const auth = { ...browser, 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id }
    const pc = await h.call('pc', 'POST', '/v1/register', { session: 'dev' })
    assert.equal(pc.status, 200)
    const sent = await post(h, auth, JSON.stringify({ to: 'pc/dev', text: 'hi', from_session: 'laptop' }))
    assert.equal(sent.status, 200, JSON.stringify(await sent.clone().json()))
  })
})
