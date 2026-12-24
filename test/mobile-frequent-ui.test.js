// The directory picker of the new-session wizard: a "Frequent" group of the (at most 3) most used directories of the machine, as the
// hub reports them with the dirs list, above the presets and the folder browser, which still hold the full list. No group without history.
// The page script runs against a DOM shim; the /v1/agentd/* endpoints are scripted, everything else goes to a real hub.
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
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function openPage({ url, agentd }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'newprompt', 'newname', 'newmode', 'newpath', 'ctltext', 'ctlname', 'jump', 'jumpn']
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
        calls.push({ method: init.method ?? 'GET', path: p })
        return agentd(p)
      }
      return fetch(url + p, { ...init, headers: { ...init.headers, 'x-test-node': 'phone' } })
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  return {
    els, ctx, calls, run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
    hash: () => location.hash,
    // the user has scrolled the page down; the next step must bring it back
    scrolled: (px = 640) => { els.view.scrollTop = px },
    top: () => els.view.scrollTop,
  }
}


const DIRS = [
  { path: '/code/app', label: 'app', exists: true, has_prompt: false, permission_mode: 'default' },
  { path: '/code/lib', label: 'lib', exists: true, has_prompt: false, permission_mode: 'default' },
]
const FOLDERS = {
  '/home/me': { path: '/home/me', parent: '/home', entries: [{ name: 'proj', path: '/home/me/proj' }, { name: 'docs', path: '/home/me/docs' }] },
}
function fakeAgentd({ frequent } = {}) {
  return async p => {
    if (p === '/v1/agentd/machines') return json(200, { machines: [{ node: 'pc', online: true }] })
    if (p.startsWith('/v1/agentd/sessions')) return json(200, { ok: true, sessions: [] })
    if (p.startsWith('/v1/agentd/dirs')) return json(200, { ok: true, mode: 'headless', permission_mode: 'default', roots: ['*'], dirs: DIRS, problems: [], ...(frequent ? { frequent } : {}) })
    if (p.startsWith('/v1/agentd/browse')) return json(200, { ok: true, ...FOLDERS['/home/me'] })
    return json(404, { error: 'not_found' })
  }
}
const FREQ = [{ dir: '/home/me/proj', count: 7 }, { dir: '/code/app', count: 4 }, { dir: '/code/lib', count: 1 }]
const group = html => html.slice(html.indexOf('<h2>Frequent</h2>'), html.indexOf('<h2>Presets'))

test('picker: the Frequent group lists the top 3 in the order the hub gave, with their counts, above the presets', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl, agentd: fakeAgentd({ frequent: FREQ.concat([{ dir: '/x/fourth', count: 1 }]) }) })
    page.go('#/new/pc')
    await until(() => page.text().includes('data-browse="0"'), 'folders')
    const html = page.text()
    assert.ok(html.indexOf('<h2>Frequent</h2>') >= 0 && html.indexOf('<h2>Frequent</h2>') < html.indexOf('<h2>Presets'), 'Frequent comes first')
    const g = group(html)
    assert.equal((g.match(/data-newfreq="/g) || []).length, 3, 'three rows, the fourth entry is dropped')
    assert.ok(g.indexOf('data-newfreq="0"') < g.indexOf('data-newfreq="1"') && g.indexOf('data-newfreq="1"') < g.indexOf('data-newfreq="2"'))
    assert.match(g, /data-newfreq="0"[^]*title="\/home\/me\/proj"[^]*>proj<[^]*>me\/proj &middot; 7 sessions/)
    assert.match(g, /data-newfreq="1"[^]*>app<[^]*[/]code[/]app &middot; 4 sessions/, 'a preset shows its label')
    assert.match(g, /data-newfreq="2"[^]*[/]code[/]lib &middot; 1 session</)
    assert.ok(!html.includes('/x/fourth'))
  } finally { await h.stop() }
})

test('picker: the full list below still holds the frequent directories', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl, agentd: fakeAgentd({ frequent: FREQ }) })
    page.go('#/new/pc')
    await until(() => page.text().includes('data-browse="0"'), 'folders')
    const rest = page.text().slice(page.text().indexOf('<h2>Presets'))
    assert.match(rest, /data-newdir="0"[^]*[/]code[/]app/, 'preset app is in the preset list')
    assert.match(rest, /data-newdir="1"[^]*[/]code[/]lib/, 'preset lib is in the preset list')
    assert.match(rest, /data-browse="0"[^]*proj/, "the browsed folder is in the folder list")
  } finally { await h.stop() }
})

test('picker: no Frequent group without history (absent, empty, or malformed)', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    for (const frequent of [undefined, [], 'x', [{ dir: '', count: 3 }, { dir: '/a', count: 0 }, null, { dir: 5, count: 1 }]]) {
      const page = openPage({ url: h.phoneUrl, agentd: fakeAgentd({ frequent }) })
      page.go('#/new/pc')
      await until(() => page.text().includes('data-browse="0"'), 'folders')
      assert.ok(!page.text().includes('Frequent'), 'no heading for ' + JSON.stringify(frequent))
      assert.ok(!page.text().includes('data-newfreq'))
      assert.match(page.text(), /data-newdir="0"/, 'the presets are still there')
    }
  } finally { await h.stop() }
})

test('picker: a frequent row opens the form of that directory (a preset keeps its settings)', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl, agentd: fakeAgentd({ frequent: FREQ }) })
    page.go('#/new/pc')
    await until(() => page.text().includes('data-newfreq="0"'), 'frequent')
    page.els.view.fire('click', tap('data-newfreq', '1'))
    assert.match(page.text(), /id="newprompt"/)
    assert.equal(page.run('newDir.path'), '/code/app')
    assert.equal(page.run('newDir.label'), 'app')
    page.els.back.click()
    page.els.view.fire('click', tap('data-newfreq', '0'))
    assert.equal(page.run('newDir.path'), '/home/me/proj', 'a folder without a preset is taken as it is')
    assert.equal(page.run('newDir.label'), 'proj')
  } finally { await h.stop() }
})
