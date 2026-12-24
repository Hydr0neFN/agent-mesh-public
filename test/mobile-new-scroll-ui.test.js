// The new-session wizard (#/new -> machine -> folder -> form) starts every step at the top of the page: after the machine is
// chosen, a folder is opened / left / used, a preset is picked, or Back goes a step. A redraw of the same step (a refresh, the
// folder list arriving for the first time) keeps the scroll position. The page script runs against a DOM shim whose scrollTop the
// test sets like a thumb would; the /v1/agentd/* endpoints are scripted, everything else goes to a real hub.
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

const DIRS = [{ path: '/code/app', label: 'app', exists: true, has_prompt: false, permission_mode: 'default' }]
const FOLDERS = {
  '/home/me': { path: '/home/me', parent: '/home', entries: [{ name: 'proj', path: '/home/me/proj' }, { name: 'docs', path: '/home/me/docs' }] },
  '/home/me/proj': { path: '/home/me/proj', parent: '/home/me', entries: [{ name: 'src', path: '/home/me/proj/src' }] },
  '/home/me/docs': { path: '/home/me/docs', parent: '/home/me', entries: [] },
}
// browse/dirs answers can be held back by the test (gate) to look at the page in between
function fakeAgentd({ gate } = {}) {
  return async p => {
    if (p === '/v1/agentd/machines') return json(200, { machines: [{ node: 'pc', online: true }] })
    if (p.startsWith('/v1/agentd/sessions')) return json(200, { ok: true, sessions: [] })
    if (gate && (p.startsWith('/v1/agentd/dirs') || p.startsWith('/v1/agentd/browse'))) await gate.promise
    if (p.startsWith('/v1/agentd/dirs')) return json(200, { ok: true, mode: 'headless', permission_mode: 'default', roots: ['*'], dirs: DIRS, problems: [] })
    if (p.startsWith('/v1/agentd/browse')) {
      const want = new URLSearchParams(p.split('?')[1]).get('path') || '/home/me'
      const f = FOLDERS[want]
      return f ? json(200, { ok: true, ...f }) : json(422, { error: 'not_found', message: 'no such folder' })
    }
    return json(404, { error: 'not_found' })
  }
}

test('wizard: every step change starts at the top; a redraw of the same step keeps the scroll', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage({ url: h.phoneUrl, agentd: fakeAgentd() })
    await until(() => page.text().includes('data-new="1"'), 'home')

    // home -> machines (the list was scrolled)
    page.scrolled()
    page.els.view.fire('click', tap('data-new', '1'))
    await until(() => page.text().includes('data-newnode="pc"'), 'machine list')
    assert.equal(page.top(), 0, 'machine list starts at the top')

    // a refresh of the machine list (the 10 s poll) is the same step
    page.scrolled(300)
    page.run('renderNew()')
    assert.equal(page.top(), 300, 'same step: scroll kept')

    // machine chosen -> folder step
    page.scrolled()
    page.els.view.fire('click', tap('data-newnode', 'pc'))
    assert.equal(page.top(), 0, 'folder step starts at the top')
    await until(() => page.text().includes('data-browse="0"'), 'folders')

    // the list arriving later / a redraw is not a step change
    page.scrolled(220)
    page.run('renderNew()')
    assert.equal(page.top(), 220, 'a redraw of the folder step keeps the scroll')

    // browse deeper
    page.scrolled()
    page.els.view.fire('click', tap('data-browse', '0'))
    await until(() => page.text().includes('/home/me/proj</div>'), 'proj listed')
    assert.equal(page.top(), 0, 'a deeper folder starts at the top')

    // the same folder again (typed path) and a refused folder are not a new page
    page.scrolled(410)
    page.els.newpath.value = '/home/me/proj'
    page.els.view.fire('click', tap('data-gopath', '1'))
    await until(() => page.calls.filter(c => c.path.startsWith('/v1/agentd/browse')).length === 3, 'browse repeated')
    await sleep(40)
    assert.equal(page.top(), 410, 'the same folder listed again keeps the scroll')
    page.els.newpath.value = '/nope'
    page.els.view.fire('click', tap('data-gopath', '1'))
    await until(() => page.els.toast.textContent.includes('no such folder'), 'refusal toast')
    assert.equal(page.top(), 410, 'a refused folder keeps the page where it was')

    // Up
    page.scrolled()
    page.els.view.fire('click', tap('data-browseup', '1'))
    await until(() => page.text().includes('data-browse="1"'), 'back at home')
    assert.equal(page.top(), 0, 'Up starts at the top')

    // a folder with no subfolders, then Use this folder -> form
    page.els.view.fire('click', tap('data-browse', '1'))
    await until(() => page.text().includes('No subfolders'), 'docs listed')
    page.scrolled()
    page.els.view.fire('click', tap('data-usedir', '1'))
    assert.match(page.text(), /id="newprompt"/)
    assert.equal(page.top(), 0, 'the form starts at the top')

    // the form redrawn while busy / refreshed keeps the scroll
    page.scrolled(200)
    page.run('renderNew()')
    assert.equal(page.top(), 200, 'same form: scroll kept')

    // Back from the form -> folder step
    page.scrolled()
    page.els.back.click()
    assert.match(page.text(), /data-usedir="1"/)
    assert.equal(page.top(), 0, 'back to the folders starts at the top')

    // a preset -> form
    page.scrolled()
    page.els.view.fire('click', tap('data-newdir', '0'))
    assert.match(page.text(), /id="newprompt"/)
    assert.equal(page.top(), 0, 'preset form starts at the top')

    // Back, Back -> machine list
    page.els.back.click()
    page.scrolled()
    page.els.back.click()
    assert.equal(page.hash(), '#/new')
    assert.match(page.text(), /data-newnode="pc"/)
    assert.equal(page.top(), 0, 'back to the machines starts at the top')

    // leaving and coming back from the home list (scrolled there) starts at the top too
    page.els.back.click()
    assert.equal(page.hash(), '')
    page.scrolled()
    page.go('#/new')
    assert.equal(page.top(), 0, 'a second visit starts at the top')
  } finally { await h.stop() }
})

test('wizard: the first listing of the folders, arriving while the page is scrolled, does not throw the reader to the top', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    let open
    const gate = { promise: new Promise(r => { open = r }) }
    const page = openPage({ url: h.phoneUrl, agentd: fakeAgentd({ gate }) })
    page.go('#/new/pc')
    await until(() => page.calls.some(c => c.path.startsWith('/v1/agentd/browse')), 'browse asked')
    assert.match(page.text(), /Loading folders/)
    page.scrolled(180)                                  // reading the form while the machine answers
    open()
    await until(() => page.text().includes('data-browse="0"'), 'folders arrived')
    assert.equal(page.top(), 180)
  } finally { await h.stop() }
})
