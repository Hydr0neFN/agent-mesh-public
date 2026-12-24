// The phone page: two-tap Stop button on online terminal-started peer rows (hub/chat.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { startHub } from './helpers.js'
import { chatPage, chatAppJs } from '../hub/chat.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const UUID_TERM = '11111111-2222-3333-4444-555555555555'
const UUID_MERGED = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(15)
  }
}

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
}
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function openPage({ url, remote = true, agentd }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'newprompt', 'newname', 'newmode', 'newmodel', 'newmodelother', 'neweffort', 'newpath', 'ctltext', 'ctlname']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  const win = new El('window')
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      if (p.startsWith('/v1/agentd/')) {
        const body = init.body ? JSON.parse(init.body) : undefined
        calls.push({ method: init.method ?? 'GET', path: p, body })
        return agentd({ method: init.method ?? 'GET', path: p, body })
      }
      return fetch(url + p, { ...init, headers: { ...init.headers, 'x-test-node': 'phone' } })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return { els, ctx, calls, go: h => { location.hash = h }, text: () => els.view.innerHTML }
}

function fakeAgentd({ sessions = [], machines = [{ node: 'pc', online: true }, { node: 'mac', online: false }], stopTerminalReply } = {}) {
  return ({ path, body }) => {
    if (path === '/v1/agentd/machines') return json(200, { machines })
    if (path.startsWith('/v1/agentd/sessions')) return json(200, { ok: true, sessions })
    if (path === '/v1/agentd/stop-terminal') return stopTerminalReply ? stopTerminalReply(body) : json(200, { ok: true, pid: 4242, name: 'dev' })
    return json(404, { error: 'not_found' })
  }
}

test('terminal Stop: shown for online peer with live agentd, hidden when no agentd or offline, not duplicated for merged peer', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const termReg = await h.call('pc', 'POST', '/v1/register', { session: 'term', session_id: UUID_TERM })
    await h.call('pc', 'POST', '/v1/register', { session: 'merged', session_id: UUID_MERGED })
    await h.call('mac', 'POST', '/v1/register', { session: 'mac-term', session_id: '22222222-2222-3333-4444-555555555555' })
    const agentd = fakeAgentd({
      sessions: [{ id: '0123456789abcdef', dir: '/work', name: 'merged', status: 'running', mode: 'headless', claude_session: UUID_MERGED }],
    })
    const page = openPage({ url: h.phoneUrl, agentd })
    await until(() => page.text().includes(`data-stop="t|pc|${UUID_TERM}"`), 'terminal stop button')

    const v = page.text()
    assert.match(v, new RegExp(`data-stop="t\\|pc\\|${UUID_TERM}"`), 'online terminal peer on node with agentd gets Stop')
    assert.doesNotMatch(v, /data-stop="t\|mac\|/, 'node without live agentd has no Stop')
    assert.doesNotMatch(v, new RegExp(`data-stop="t\\|pc\\|${UUID_MERGED}"`), 'merged peer does not get duplicate terminal Stop')
    assert.equal((v.match(/data-stop="pc\|0123456789abcdef"/g) || []).length, 1, 'merged peer still has its own Stop once')

    // two taps call /v1/agentd/stop-terminal with { node, claude_session }
    const key = `t|pc|${UUID_TERM}`
    page.els.view.fire('click', tap('data-stop', key))
    assert.equal(page.calls.some(c => c.path === '/v1/agentd/stop-terminal'), false, 'first tap only arms')
    assert.match(page.text(), new RegExp(`stopbtn arm" data-stop="t\\|pc\\|${UUID_TERM}"[^>]*>Tap to stop`))
    page.els.view.fire('click', tap('data-stop', key))
    await until(() => page.calls.some(c => c.path === '/v1/agentd/stop-terminal'), 'stop-terminal call')
    assert.deepEqual(page.calls.find(c => c.path === '/v1/agentd/stop-terminal').body, { node: 'pc', claude_session: UUID_TERM })
    await until(() => page.els.toast.textContent === 'Stopped term', 'stopped toast')

    // a peer that left the mesh gets no terminal Stop (the list renders: the merged row's own Stop is there)
    const left = await h.call('pc', 'POST', '/v1/unregister', { session: 'term' }, { 'x-mesh-token': termReg.body.token, 'x-mesh-session-id': UUID_TERM })
    assert.equal(left.status, 200, JSON.stringify(left.body))
    const page2 = openPage({ url: h.phoneUrl, agentd })
    await until(() => page2.text().includes('data-stop="pc|0123456789abcdef"'), 'list rendered')
    assert.doesNotMatch(page2.text(), new RegExp(`data-stop="t\\|pc\\|${UUID_TERM}"`), 'offline peer has no Stop')
  } finally { await h.stop() }
})

test('terminal Stop: an anon-<uuid> peer gets no Stop (not a Claude session id)', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    await h.call('pc', 'POST', '/v1/register', { session: 'term', session_id: UUID_TERM })
    await h.call('pc', 'POST', '/v1/register', { session: 'anonpeer', session_id: `anon-${UUID_MERGED}` })
    const page = openPage({ url: h.phoneUrl, agentd: fakeAgentd() })
    await until(() => page.text().includes(`data-stop="t|pc|${UUID_TERM}"`), 'terminal stop button')
    assert.doesNotMatch(page.text(), /data-stop="t\|pc\|anon-/, 'anon peer has no Stop')
    assert.match(page.text(), /anonpeer/, 'the anon row itself is listed')
  } finally { await h.stop() }
})

test('terminal Stop: a node named "t" keeps its agentd key t|<id> on /v1/agentd/stop', async () => {
  const h = await startHub({ nodes: { phone: { trust: 'auto' }, t: { trust: 'auto' } } })
  try {
    await h.call('t', 'POST', '/v1/register', { session: 'merged', session_id: UUID_MERGED })
    const agentd = fakeAgentd({
      machines: [{ node: 't', online: true }],
      sessions: [{ id: '0123456789abcdef', dir: '/work', name: 'merged', status: 'running', mode: 'headless', claude_session: UUID_MERGED }],
    })
    const page = openPage({ url: h.phoneUrl, agentd })
    await until(() => page.text().includes('data-stop="t|0123456789abcdef"'), 'merged row Stop')
    const key = 't|0123456789abcdef'
    page.els.view.fire('click', tap('data-stop', key))
    page.els.view.fire('click', tap('data-stop', key))
    await until(() => page.calls.some(c => c.path === '/v1/agentd/stop'), 'stop call')
    assert.equal(page.calls.some(c => c.path === '/v1/agentd/stop-terminal'), false)
    assert.deepEqual(page.calls.find(c => c.path === '/v1/agentd/stop').body, { node: 't', id: '0123456789abcdef' })
  } finally { await h.stop() }
})
