// The phone page: "New session" (machine -> preset or a folder from the browser -> optional prompt) and "Stop" on sessions an
// agentd started. The page script runs against a DOM shim; the /v1/agentd/* endpoints are a scripted fake
// (their hub side is test/control.test.js), everything else goes to a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { startHub } from './helpers.js'
import { chatPage, chatAppJs } from '../hub/chat.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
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

function json(status, body) { return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }) }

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
  return { els, ctx, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, hash: () => location.hash }
}

const DIRS = [
  { path: 'C:\\code\\app', label: 'app <b>x</b>', exists: true, has_prompt: true, permission_mode: 'bypassPermissions' },
  { path: 'C:\\code\\gone', label: 'gone', exists: false, has_prompt: false },
]
function fakeAgentd({ sessions = [], startReply, sendReply, renameReply, browseReply } = {}) {
  const state = { sessions, machines: [{ node: 'pc', online: true }, { node: 'sleepy', online: false }] }
  const fn = ({ method, path, body }) => {
    if (path === '/v1/agentd/machines') return json(200, { machines: state.machines })
    if (path.startsWith('/v1/agentd/sessions')) return json(200, { ok: true, sessions: state.sessions })
    if (path.startsWith('/v1/agentd/dirs')) return json(200, { ok: true, mode: 'headless', permission_mode: 'bypassPermissions', roots: ['*'], home: 'C:\\Users\\me', dirs: DIRS, problems: [] })
    if (path.startsWith('/v1/agentd/browse') && browseReply) return browseReply(new URLSearchParams(path.split('?')[1]).get('path'))
    if (path === '/v1/agentd/rename') return renameReply ? renameReply(body) : json(200, { ok: true, id: body.id, status: 'pending' })
    if (path === '/v1/agentd/send') return sendReply ? sendReply(body) : json(200, { ok: true, id: body.id, status: 'running' })
    if (path === '/v1/agentd/start') return startReply ? startReply(body) : json(200, { ok: true, id: '0123456789abcdef', status: 'running' })
    if (path === '/v1/agentd/stop') { state.sessions = state.sessions.map(s => (s.id === body.id ? { ...s, status: 'stopped' } : s)); return json(200, { ok: true, status: 'stopping' }) }
    return json(404, { error: 'not_found' })
  }
  fn.state = state
  return fn
}

test('plain (tailnet) page: no New session button, no control calls', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl, remote: false, agentd: fakeAgentd() })
    await until(() => page.text().includes('Online ('), 'list')
    assert.doesNotMatch(page.text(), /New session/)
    assert.deepEqual(page.calls, [])
  } finally { await h.stop() }
})

test('New session: machine -> directory -> prompt, then start; offline machines and missing directories are not offered', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const agentd = fakeAgentd()
    const page = openPage({ url: h.phoneUrl, agentd })
    await until(() => page.text().includes('data-new="1"'), 'new session button')
    page.els.view.fire('click', tap('data-new', '1'))
    assert.equal(page.hash(), '#/new')
    await until(() => page.text().includes('data-newnode="pc"'), 'machine list')
    assert.doesNotMatch(page.text(), /sleepy/, 'offline machine hidden')
    assert.equal(page.els.back.hidden, false)

    page.els.view.fire('click', tap('data-newnode', 'pc'))
    assert.equal(page.hash(), '#/new/pc')
    await until(() => page.text().includes('data-newdir="0"'), 'directories')
    assert.match(page.text(), /app &lt;b&gt;x&lt;\/b&gt;/, 'labels are escaped')
    assert.doesNotMatch(page.text(), /<b>x/)
    assert.match(page.text(), /data-newdir="1"[^>]*disabled/, 'a missing directory cannot be picked')

    page.els.view.fire('click', tap('data-newdir', '0'))
    assert.match(page.text(), /id="newprompt"/)
    assert.match(page.text(), /default prompt of this directory/)
    page.els.newprompt.value = '  run the tests  '
    page.els.newname.value = ' nightly '
    page.els.newmode.value = 'window'
    assert.match(page.text(), /Permission mode: bypassPermissions \(set on the machine\)/)
    assert.match(page.text(), /<option value="headless" selected>/, 'the machine default mode is preselected')
    page.els.view.fire('click', tap('data-start', '1'))
    await until(() => page.calls.some(c => c.path === '/v1/agentd/start'), 'start call')
    const start = page.calls.find(c => c.path === '/v1/agentd/start')
    assert.deepEqual(start.body, { node: 'pc', dir: 'C:\\code\\app', prompt: '  run the tests  ', name: 'nightly', mode: 'window' })
    await until(() => page.hash() === '', 'back to home')
    assert.equal(page.els.toast.textContent, 'Session started on pc')
  } finally { await h.stop() }
})

test('New session: model and effort selects; the body carries them only when chosen (Other uses the typed name)', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl, agentd: fakeAgentd() })
    page.go('#/new/pc')
    await until(() => page.text().includes('data-newdir="0"'), 'directories')
    page.els.view.fire('click', tap('data-newdir', '0'))
    const v = page.text()
    assert.match(v, /<select class="field" id="newmodel"><option value="" selected>Default model<\/option>/)
    for (const m of ['opus', 'sonnet', 'haiku', 'fable']) assert.ok(v.includes(`<option value="${m}">${m}</option>`), m)
    assert.match(v, /<option value="other">Other&hellip;<\/option>/)
    assert.match(v, /id="newmodelother"[^>]*hidden/)
    assert.match(v, /<select class="field" id="neweffort"><option value="" selected>Default effort<\/option>/)
    for (const e of ['low', 'medium', 'high', 'xhigh', 'max']) assert.ok(v.includes(`<option value="${e}">${e}</option>`), e)

    page.els.newmodel.value = 'opus'
    page.els.neweffort.value = 'xhigh'
    page.els.view.fire('click', tap('data-start', '1'))
    await until(() => page.calls.some(c => c.path === '/v1/agentd/start'), 'start call')
    assert.deepEqual(page.calls.find(c => c.path === '/v1/agentd/start').body, { node: 'pc', dir: 'C:\\code\\app', model: 'opus', effort: 'xhigh' })
    await until(() => page.hash() === '', 'back to home')

    const page2 = openPage({ url: h.phoneUrl, agentd: fakeAgentd() })
    page2.go('#/new/pc')
    await until(() => page2.text().includes('data-newdir="0"'), 'directories')
    page2.els.view.fire('click', tap('data-newdir', '0'))
    page2.els.newmodel.value = 'other'
    page2.els.newmodelother.value = ' claude-opus-5-5 '
    page2.els.view.fire('click', tap('data-start', '1'))
    await until(() => page2.calls.some(c => c.path === '/v1/agentd/start'), 'start call 2')
    assert.deepEqual(page2.calls.find(c => c.path === '/v1/agentd/start').body, { node: 'pc', dir: 'C:\\code\\app', model: 'claude-opus-5-5' })
  } finally { await h.stop() }
})

test('start answers an error: the message is shown, the form stays; empty prompt and name are not sent', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    let n = 0
    const agentd = fakeAgentd({ startReply: () => (++n === 1 ? json(403, { error: 'fresh_assertion_required', message: 'confirm with your passkey again for this action' }) : json(403, { error: 'denied', message: 'that directory is not on this machine\'s allowlist' })) })
    const page = openPage({ url: h.phoneUrl, agentd })
    page.go('#/new/pc')
    await until(() => page.text().includes('data-newdir="0"'), 'directories')
    page.els.view.fire('click', tap('data-newdir', '0'))
    page.els.view.fire('click', tap('data-start', '1'))
    await until(() => page.els.toast.textContent === 'Confirm with your passkey again to do this.', 'fresh_assertion_required hint')
    assert.deepEqual(page.calls.find(c => c.path === '/v1/agentd/start').body, { node: 'pc', dir: 'C:\\code\\app' })
    assert.match(page.text(), /id="newprompt"/, 'still on the form')
    page.els.view.fire('click', tap('data-start', '1'))
    await until(() => page.els.toast.textContent.includes('not on this machine'), 'denied message')
    assert.equal(page.hash(), '#/new/pc')

    // a page that can step up (the real auth delivers one) is asked, and the call is repeated
    let steps = 0
    page.run('var stepUp = function () { return Promise.resolve(true); }')
    n = 5
    const agentd2 = fakeAgentd({ startReply: () => (++steps === 1 ? json(403, { error: 'fresh_assertion_required', message: 'x' }) : json(200, { ok: true, status: 'starting' })) })
    const page2 = openPage({ url: h.phoneUrl, agentd: agentd2 })
    page2.run('var stepUp = function () { return Promise.resolve(true); }')
    page2.go('#/new/pc')
    await until(() => page2.text().includes('data-newdir="0"'), 'directories')
    page2.els.view.fire('click', tap('data-newdir', '0'))
    page2.els.view.fire('click', tap('data-start', '1'))
    await until(() => page2.hash() === '', 'started after step-up')
    assert.equal(page2.calls.filter(c => c.path === '/v1/agentd/start').length, 2)
  } finally { await h.stop() }
})

test('Stop: listed for running / starting sessions only; the first tap arms, the second stops', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const agentd = fakeAgentd({ sessions: [
      { id: '0123456789abcdef', dir: 'C:\\code\\app', name: 'nightly', status: 'running', mode: 'terminal', pid: 1 },
      { id: 'aaaaaaaaaaaaaaaa', dir: '/home/me/proj <i>', name: null, status: 'starting', mode: 'terminal' },
      { id: 'bbbbbbbbbbbbbbbb', dir: '/old', name: 'done', status: 'exited', mode: 'terminal' },
    ] })
    const page = openPage({ url: h.phoneUrl, agentd })
    await until(() => page.text().includes('Started from here (2)'), 'started list')
    const v = page.text()
    assert.match(v, /nightly/)
    assert.match(v, /proj &lt;i&gt;/, 'directory text is escaped')
    assert.doesNotMatch(v, /\/old/)
    assert.match(v, /data-stop="pc\|0123456789abcdef"/)

    page.els.view.fire('click', tap('data-stop', 'pc|0123456789abcdef'))
    assert.equal(page.calls.some(c => c.path === '/v1/agentd/stop'), false, 'one tap does nothing yet')
    assert.match(page.text(), /stopbtn arm" data-stop="pc\|0123456789abcdef"[^>]*>Tap to stop/)
    page.els.view.fire('click', tap('data-stop', 'pc|0123456789abcdef'))
    await until(() => page.calls.some(c => c.path === '/v1/agentd/stop'), 'stop call')
    assert.deepEqual(page.calls.find(c => c.path === '/v1/agentd/stop').body, { node: 'pc', id: '0123456789abcdef' })
    await until(() => page.els.toast.textContent === 'Stopping', 'toast')
  } finally { await h.stop() }
})

test('the agentd session itself never shows up as a chat partner', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    await h.call('pc', 'POST', '/v1/register', { session: 'agentd', session_id: 'agentd-1' })
    await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })
    const page = openPage({ url: h.phoneUrl, agentd: fakeAgentd() })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    assert.doesNotMatch(page.text(), /data-peer="pc\/agentd"/)
  } finally { await h.stop() }
})

test('session detail: title, status, last answer (escaped); Send runs through the fresh-checked route; stopped sessions cannot be messaged', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const sessions = [
      { id: '0123456789abcdef', dir: 'C:\code\app', name: 'nightly', title: '\u{1F4F1} nightly', status: 'idle', mode: 'headless', runs: 1, queued: 0, last_result: 'All done <b>now</b>' },
      { id: 'bbbbbbbbbbbbbbbb', dir: '/old', title: '\u{1F4F1} old', status: 'stopped', mode: 'headless', runs: 2, queued: 0 },
    ]
    let n = 0
    const agentd = fakeAgentd({ sessions, sendReply: () => (++n === 1 ? json(200, { ok: true, status: 'queued', queued: 1 }) : json(422, { error: 'session_busy', message: 'an interactive claude holds that session and it is offline' })) })
    const page = openPage({ url: h.phoneUrl, agentd })
    await until(() => page.text().includes('data-ctl="pc|0123456789abcdef"'), 'row')
    assert.match(page.text(), /\u{1F4F1} nightly<span class="chip">idle</u)
    assert.match(page.text(), /All done &lt;b&gt;now&lt;\/b&gt;/)
    assert.doesNotMatch(page.text(), /bbbbbbbbbbbbbbbb/, 'stopped sessions are not listed on the home screen')
    page.els.view.fire('click', tap('data-ctl', 'pc|0123456789abcdef'))
    assert.equal(page.hash(), '#/ctl/pc/0123456789abcdef')
    await until(() => page.text().includes('data-ctlsend'), 'detail')
    assert.match(page.text(), /headless \(claude -p\)/)
    assert.match(page.text(), /All done &lt;b&gt;now&lt;\/b&gt;/)
    assert.equal(page.els.title.textContent, '\u{1F4F1} nightly')

    page.els.ctltext.value = 'please continue'
    page.els.view.fire('click', tap('data-ctlsend', '1'))
    await until(() => page.calls.some(c => c.path === '/v1/agentd/send'), 'send call')
    assert.deepEqual(page.calls.find(c => c.path === '/v1/agentd/send').body, { node: 'pc', id: '0123456789abcdef', text: 'please continue' })
    await until(() => page.els.toast.textContent === 'Queued', 'queued toast')
    page.els.ctltext.value = 'again'
    page.els.view.fire('click', tap('data-ctlsend', '1'))
    await until(() => page.els.toast.textContent.includes('interactive claude'), 'refusal shown')
    page.els.back.click()
    assert.equal(page.hash(), '')

    page.go('#/ctl/pc/bbbbbbbbbbbbbbbb')
    await until(() => page.text().includes('was stopped'), 'stopped note')
    assert.doesNotMatch(page.text(), /data-ctlsend/)
  } finally { await h.stop() }
})

test('rename: offered for headless sessions only, sends the new name, says when it applies; a refusal is shown', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const sessions = [
      { id: '0123456789abcdef', dir: '/a', title: '\u{1F4F1} one', status: 'idle', mode: 'headless', runs: 1, queued: 0 },
      { id: 'cccccccccccccccc', dir: '/w', title: '\u{1F4F1} win', status: 'running', mode: 'window', runs: 0, queued: 0 },
      { id: 'dddddddddddddddd', dir: '/p', title: '\u{1F4F1} pend', status: 'idle', mode: 'headless', title_pending: true, runs: 1, queued: 0 },
    ]
    let n = 0
    const agentd = fakeAgentd({ sessions, renameReply: () => (++n === 1 ? json(200, { ok: true, status: 'pending' }) : json(422, { error: 'rename_unavailable', message: 'an interactive claude holds that session; rename it there (/rename)' })) })
    const page = openPage({ url: h.phoneUrl, agentd })
    await until(() => page.text().includes('data-ctl="pc|0123456789abcdef"'), 'row')
    page.go('#/ctl/pc/cccccccccccccccc')
    await until(() => page.text().includes('data-ctlsend'), 'window detail')
    assert.doesNotMatch(page.text(), /data-ctlrename/, 'a window session cannot be renamed from the phone')
    page.go('#/ctl/pc/dddddddddddddddd')
    await until(() => page.text().includes('data-ctlsend'), 'pending detail')
    assert.match(page.text(), /applies with the next message/)
    page.go('#/ctl/pc/0123456789abcdef')
    await until(() => page.text().includes('data-ctlrename'), 'headless detail')
    assert.doesNotMatch(page.text(), /applies with the next message/)
    page.els.ctlname.value = '  Fancy name '
    page.els.view.fire('click', tap('data-ctlrename', '1'))
    await until(() => page.calls.some(c => c.path === '/v1/agentd/rename'), 'rename call')
    assert.deepEqual(page.calls.find(c => c.path === '/v1/agentd/rename').body, { node: 'pc', id: '0123456789abcdef', name: 'Fancy name' })
    await until(() => page.els.toast.textContent.startsWith('Renamed'), 'toast')
    page.els.ctlname.value = 'Again'
    page.els.view.fire('click', tap('data-ctlrename', '1'))
    await until(() => page.els.toast.textContent.includes('interactive claude holds'), 'refusal')
  } finally { await h.stop() }
})

// A machine with folders: C:\Users\me { code { app, <img ...> }, .config } and no access elsewhere.
const TREE = {
  'C:\\Users\\me': { parent: 'C:\\Users', names: ['code', '.config'] },
  'C:\\Users\\me\\code': { parent: 'C:\\Users\\me', names: ['app', '<img src=x onerror=alert(1)>'] },
  'C:\\Users\\me\\code\\app': { parent: 'C:\\Users\\me\\code', names: [] },
  'D:\\big': { parent: null, names: ['x'], truncated: true },
}
function browseTree(p) {
  const at = p ?? 'C:\\Users\\me'
  const n = TREE[at]
  if (!n) return json(403, { error: 'denied', message: 'that directory is not allowed on this machine' })
  return json(200, { ok: true, path: at, parent: n.parent, home: 'C:\\Users\\me', entries: n.names.map(name => ({ name, path: `${at}\\${name}` })), ...(n.truncated ? { truncated: true } : {}) })
}

test('New session: presets first, then a folder browser that starts at home: enter, Up, typed path, Use this folder; names escaped', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const agentd = fakeAgentd({ browseReply: browseTree })
    const page = openPage({ url: h.phoneUrl, agentd })
    page.go('#/new/pc')
    await until(() => page.text().includes('data-browse="0"') && page.text().includes('data-newdir="0"'), 'presets and folders')
    const v = page.text()
    assert.ok(v.indexOf('data-newdir="0"') < v.indexOf('data-browse="0"'), 'presets come first')
    assert.deepEqual(page.calls.filter(c => c.path.startsWith('/v1/agentd/browse')).map(c => c.path), ['/v1/agentd/browse?node=pc'], 'home: no path')
    assert.match(v, /C:\\Users\\me<\/div>/)
    assert.match(v, /data-browseup="1"/)
    assert.ok(v.indexOf('>&#128193; code<') < v.indexOf('>&#128193; .config<'), 'in the order the machine sent')

    page.els.view.fire('click', tap('data-browse', '0'))
    await until(() => page.text().includes('onerror'), 'code folder')
    assert.equal(page.calls.at(-1).path, `/v1/agentd/browse?node=pc&path=${encodeURIComponent('C:\\Users\\me\\code')}`)
    assert.match(page.text(), /&lt;img src=x onerror=alert\(1\)&gt;/, 'a folder name is text, never markup')
    assert.doesNotMatch(page.text(), /<img/)

    page.els.view.fire('click', tap('data-browseup', '1'))
    await until(() => page.calls.at(-1).path === `/v1/agentd/browse?node=pc&path=${encodeURIComponent('C:\\Users\\me')}`, 'up')
    await until(() => page.text().includes('.config'), 'home again')

    // a typed path the machine refuses: the message, the listing stays; a good one opens
    page.els.newpath.value = '  E:\\secret  '
    page.els.view.fire('click', tap('data-gopath', '1'))
    await until(() => page.els.toast.textContent.includes('not allowed'), 'refusal')
    assert.equal(page.calls.at(-1).path, `/v1/agentd/browse?node=pc&path=${encodeURIComponent('E:\\secret')}`)
    assert.match(page.text(), /\.config/)
    page.els.newpath.value = 'C:\\Users\\me\\code\\app'
    page.els.view.fire('click', tap('data-gopath', '1'))
    await until(() => page.text().includes('No subfolders.'), 'app folder')

    page.els.view.fire('click', tap('data-usedir', '1'))
    assert.match(page.text(), /id="newprompt"/)
    assert.equal(page.els.title.textContent, 'app')
    assert.match(page.text(), /Permission mode: bypassPermissions \(set on the machine\)/)
    page.els.newprompt.value = 'go'
    page.els.view.fire('click', tap('data-start', '1'))
    await until(() => page.calls.some(c => c.path === '/v1/agentd/start'), 'start call')
    assert.deepEqual(page.calls.find(c => c.path === '/v1/agentd/start').body, { node: 'pc', dir: 'C:\\Users\\me\\code\\app', prompt: 'go' })
  } finally { await h.stop() }
})

test('folder browser: a folder that is a preset brings the preset along; a cut list says so; a machine that cannot list shows why', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const presetTree = p => (p === 'C:\\code\\app' ? json(200, { ok: true, path: 'C:\\code\\app', parent: 'C:\\code', home: 'C:\\Users\\me', entries: [] }) : browseTree(p))
    const page = openPage({ url: h.phoneUrl, agentd: fakeAgentd({ browseReply: presetTree }) })
    page.go('#/new/pc')
    await until(() => page.text().includes('data-browse="0"'), 'folders')
    page.els.newpath.value = 'C:\\code\\app'
    page.els.view.fire('click', tap('data-gopath', '1'))
    await until(() => page.text().includes('No subfolders.'), 'preset folder')
    page.els.view.fire('click', tap('data-usedir', '1'))
    assert.match(page.text(), /default prompt of this directory/, 'the preset\'s default prompt applies')
    page.els.back.click()
    assert.match(page.text(), /data-usedir="1"/, 'back to the browser where it was')

    page.els.newpath.value = 'D:\\big'
    page.els.view.fire('click', tap('data-gopath', '1'))
    await until(() => page.text().includes('Only the first 1 folders are shown'), 'truncated note')
    assert.doesNotMatch(page.text(), /data-browseup/, 'no parent, no Up')

    const off = openPage({ url: h.phoneUrl, agentd: fakeAgentd({ browseReply: () => json(403, { error: 'denied', message: 'that directory is not allowed on this machine' }) }) })
    off.go('#/new/pc')
    await until(() => off.text().includes('that directory is not allowed on this machine'), 'error banner')
    assert.doesNotMatch(off.text(), /data-usedir/)
    assert.match(off.text(), /data-gopath/, 'a typed path can still be tried')
  } finally { await h.stop() }
})

test('loadCtl runs sessions and balance in parallel with ctl.machines set early', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    let releaseSessions
    const seen = []
    let machinesOnBal = null
    const agentd = ({ path }) => {
      seen.push(path)
      if (path === '/v1/agentd/machines') return json(200, { machines: [{ node: 'pc', online: true }] })
      if (path.startsWith('/v1/agentd/sessions')) return new Promise(res => { releaseSessions = () => res(json(200, { ok: true, sessions: [] })) })
      if (path === '/v1/agentd/balance') {
        machinesOnBal = page.run('ctl.machines.map(function (m) { return m.node; })')
        return json(200, { balances: [], now: Date.now() })
      }
      return json(404, { error: 'not_found' })
    }
    const page = openPage({ url: h.phoneUrl, agentd })
    await until(() => seen.includes('/v1/agentd/balance'), 'balance started before sessions resolved')
    assert.equal(typeof releaseSessions, 'function', 'sessions call is still pending')
    assert.deepEqual([...machinesOnBal], ['pc'], 'ctl.machines was set before loadBal ran')
    releaseSessions()
    await sleep(30)
  } finally { await h.stop() }
})
