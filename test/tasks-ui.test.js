// The Tasks strip of the phone session view: the hub's GET /v1/chat/tasks answer rendered above the composer.
// Same approach as mobile-agents-ui.test.js: the page's inline script runs in a vm against a DOM shim.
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
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() { ev.prevented = true }, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
}

function openPage({ url, node = 'phone', fetchHook, remote = false }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips', 'taskchips', 'ctxmeter', 'ctxtxt', 'ctxfill', 'ctxtick']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  els.taskchips.hidden = true
  els.ctxmeter.hidden = true
  const win = new El('window')
  win.isSecureContext = true
  win.matchMedia = () => ({ matches: false })
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, atob: globalThis.atob,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
    fetch: async (p, init = {}) => {
      calls.push({ method: init.method ?? 'GET', path: p, body: init.body })
      const hooked = fetchHook?.(p, init)
      if (hooked) return hooked
      return fetch(url + p, { ...init, headers: { ...init.headers, 'x-test-node': node } })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return {
    els, ctx, calls, run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
  }
}

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
const now = Date.now()
const item = (id, title, status, order, owner = null) => ({ id, title, status, order, owner, updated_at: now, completed_at: status === 'done' || status === 'cancelled' ? now : null })
const view = o => ({
  session: 'dev', project: 'proj', scope: '', revision: 1, updated_at: now, touched_at: now,
  active: true, stale: false, counts: { open: 1, total: 1 }, items: [item('i1', 'one task', 'todo', 1)], ...o,
})

test('page: the served page carries the tasks route, the panel element and its renderers', () => {
  const html = chatPage()
  assert.match(html, /\/v1\/chat\/tasks\?session=/)
  assert.match(html, /function tasksHtml\(t\)/)
  assert.match(html, /function renderTasks\(/)
  assert.match(html, /id="taskchips" hidden/)
  assert.match(html, /#agentchips\[hidden\],#ctxmeter\[hidden\],#taskchips\[hidden\]\{display:none\}/)
  assert.ok(html.indexOf('id="dock"') < html.indexOf('id="taskchips"') && html.indexOf('id="taskchips"') < html.indexOf('id="agentchips"') && html.indexOf('id="agentchips"') < html.indexOf('id="ctxmeter"'), 'inside the dock, with the other status strips')
  assert.match(html, /\.tkdiv\.stale[^{]*\{[^}]*var\(--warn\)/, 'the amber header')
  assert.match(html, /\.tk\.blocked\{color:var\(--bad\)\}/, 'blocked is red')
})

test('render: every hub string is escaped (title, scope, session, owner) and no markup goes through', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.run('typeof me') === 'string' && page.run('me'), 'registered')
    const evil = '<img src=x onerror=alert(1)>'
    const t = {
      peer: 'pc/dev', active: true, others: [],
      own: view({ session: evil, scope: evil, counts: { open: 1, total: 1 }, items: [item('i1', evil, 'todo', 1, evil)] }),
    }
    const out = page.run('tasksHtml(' + JSON.stringify(t) + ')')
    assert.doesNotMatch(out, /<img|<script/)
    assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/)
    assert.match(out, /class="towner">&lt;img src=x onerror=alert\(1\)&gt;<\/span>/)

    page.run("peer = 'pc/dev'; screen = 'feed'; tasks = " + JSON.stringify(t) + '; taskFold = Object.create(null); renderTasks()')
    assert.equal(page.els.taskchips.hidden, false)
    assert.doesNotMatch(page.els.taskchips.innerHTML, /<img/)
    assert.match(page.els.taskchips.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/)
  } finally { await h.stop() }
})

test('render: an idle peer (own null, others []) renders nothing: no panel, no placeholder', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.run('typeof me') === 'string' && page.run('me'), 'registered')
    for (const idle of [{ peer: 'pc/dev', active: false, own: null, others: [] }, null]) {
      assert.equal(page.run('tasksHtml(' + JSON.stringify(idle) + ')'), '')
      page.run("peer = 'pc/dev'; screen = 'feed'; tasks = " + JSON.stringify(idle) + '; renderTasks()')
      assert.equal(page.els.taskchips.hidden, true)
      assert.equal(page.els.taskchips.innerHTML, '')
    }
  } finally { await h.stop() }
})

test('render: done and cancelled items are not listed; the step header counts them', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.run('typeof me') === 'string' && page.run('me'), 'registered')
    const t = {
      peer: 'pc/dev', active: true, others: [],
      own: view({
        counts: { open: 1, total: 4 },
        items: [item('i2', 'still open', 'doing', 2), item('i1', 'finished A', 'done', 1), item('i3', 'finished B', 'done', 3), item('i4', 'dropped', 'cancelled', 4)],
      }),
    }
    const out = page.run('tasksHtml(' + JSON.stringify(t) + ')')
    assert.match(out, /still open/)
    assert.doesNotMatch(out, /finished A|finished B|dropped|tkdone|cancelled/, 'finished items are gone, no fold')
    assert.match(out, /class="tknum">step 4\/4<\/span>/)

    // a list with nothing left open is its header only
    const all = { ...t, own: { ...t.own, counts: { open: 0, total: 3 }, items: t.own.items.slice(1) } }
    const empty = page.run('tasksHtml(' + JSON.stringify(all) + ')')
    assert.match(empty, /class="tknum">step 3\/3<\/span>/)
    assert.doesNotMatch(empty, /tkbody|tkitem/)
  } finally { await h.stop() }
})

test('render: a stale other session is amber and says how long it has been quiet; a closed other shows its first open item only', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.run('typeof me') === 'string' && page.run('me'), 'registered')
    const other = view({
      key: 'o1', session: 'peer-session', scope: 'proj / scope', project: 'proj', revision: 2,
      touched_at: now - 5 * 60000, stale: true, counts: { open: 2, total: 3 },
      items: [item('a', 'first open', 'blocked', 1), item('b', 'second open', 'todo', 2), item('c', 'done one', 'done', 3)],
    })
    const out = page.run('tasksHtml(' + JSON.stringify({ peer: 'pc/dev', active: true, own: null, others: [other] }) + ')')
    assert.match(out, /<div class="tkdiv stale">/)
    assert.match(out, /class="tkstale">no update for 5 min<\/span>/)
    assert.match(out, /class="tkname">peer-session<\/span>/)
    assert.match(out, /class="tknum">step 1\/3<\/span>/)
    assert.match(out, /class="tkscope">proj \/ scope<\/div>/)
    assert.match(out, /first open/)
    assert.doesNotMatch(out, /second open|done one/, 'closed: header and the first open item only')

    page.run("taskFold['o:o1'] = true")
    const expanded = page.run('tasksHtml(' + JSON.stringify({ peer: 'pc/dev', active: true, own: null, others: [other] }) + ')')
    assert.match(expanded, /second open/)
    assert.doesNotMatch(expanded, /done one/)
  } finally { await h.stop() }
})

test('poll: the session chat reads /v1/chat/tasks with the agents poll and shows the panel; own first, then others', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const r = await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-pc-dev' })
    const headers = { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id }
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [{ id: 'm1', t: Date.now(), k: 'assistant', text: 'hello' }] }, headers)

    const data = {
      peer: 'pc/dev', active: true,
      own: view({ session: 'dev', counts: { open: 1, total: 2 }, items: [item('i1', 'my open item', 'todo', 1), item('i2', 'my done item', 'done', 2)] }),
      others: [view({ key: 'o2', session: 'sibling', project: 'proj', counts: { open: 1, total: 1 }, items: [item('j1', 'their open item', 'blocked', 1)] })],
    }
    const page = openPage({ url: h.phoneUrl, fetchHook: p => (p.startsWith('/v1/chat/tasks') ? json(data) : null) })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    page.go('#/peer/pc%2Fdev')
    await until(() => page.els.taskchips.hidden === false, 'tasks panel')
    assert.ok(page.calls.some(c => c.method === 'GET' && c.path.indexOf('/v1/chat/tasks?session=mobile&peer=pc%2Fdev') === 0), 'the tasks route is polled for the open peer')
    const html = page.els.taskchips.innerHTML
    assert.ok(html.indexOf('my open item') < html.indexOf('their open item'), 'own division first')
    assert.doesNotMatch(html, /1 done|tkdone/, 'own done item has no line of its own')
    assert.doesNotMatch(html, /my done item/)

    // idle: the answer replaces the view with nothing
    page.run("tasks = { peer: 'pc/dev', active: false, own: null, others: [] }; renderTasks()")
    assert.equal(page.els.taskchips.hidden, true)
    assert.equal(page.els.taskchips.innerHTML, '')
  } finally { await h.stop() }
})
