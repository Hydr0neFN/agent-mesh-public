// The "Standing approvals" block of the phone Inbox (hub/chat.js, hub side hub/standing.js, docs/MOBILE.md): live records,
// the two-step Revoke, the collapsed create form with its two-step Approve (fresh passkey: 403 -> step-up -> retry), the
// Ended list and the minute countdown. The page script runs against a DOM shim and a scripted fake hub; nothing here talks
// to a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs, CHAT_SW } from '../hub/chat.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(10)
  }
}

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
}
const tap = (attr, value = '1') => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const field = (name, props) => ({ target: { getAttribute: a => (a === 'data-saf' ? name : null), ...props } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function openPage({ routes, hash = '#/asks', ctxExtra = {}, docExtra = {} }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const store = {}
  const ctx = vm.createContext({
    document: Object.assign(docExtra, { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) }),
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, atob, btoa,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {}, ...ctxExtra,
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  return { els, win, calls, run: code => vm.runInContext(code, ctx), text: () => els.view.innerHTML, toast: () => els.toast.textContent }
}

const rec = (o = {}) => ({ id: 'sa_1', project: 'C:/code/app', scope: ['merge', 'deploy'], created_at: 1790000000000, expires_at: 1790042000000, status: 'live', remaining_s: 42000, created_by: 'phone', ...o })

function hubOf(state = {}) {
  const s = { records: [rec()], projects: ['C:/code/app', 'C:/code/other'], standing404: false, createReply: null, revokeReply: null, ...state }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/standing/list':
        if (s.standing404) return json(404, { error: 'not_found' })
        return json(200, { ok: true, records: s.records, projects: s.projects, scopes: ['merge', 'deploy'], limits: { default_hours: 12, max_hours: 72 } })
      case '/v1/standing/create': {
        if (s.createReply) return s.createReply(c.body)
        const r = rec({ id: 'sa_new', project: c.body.project, scope: c.body.scope, remaining_s: c.body.hours * 3600 })
        s.records = [r, ...s.records]
        return json(200, { ok: true, record: r })
      }
      case '/v1/standing/revoke': {
        if (s.revokeReply) return s.revokeReply(c.body)
        s.records = s.records.map(r => (r.id === c.body.id ? { ...r, status: 'revoked', revoked_at: Date.now() } : r))
        return json(200, { ok: true })
      }
      default: return undefined
    }
  }
  return { s, routes }
}
const posts = (page, path) => page.calls.filter(c => c.method === 'POST' && c.path === path)
const lists = page => page.calls.filter(c => c.path === '/v1/standing/list').length
const block = page => page.text().slice(page.text().indexOf('Standing approvals'))

test('version strings: the page and the worker carry the same date version', () => {
  const app = /var APP_VERSION = '([^']+)'/.exec(chatPage())
  assert.match(app[1], /^\d{4}-\d{2}-\d{2}-\d+$/)
  assert.equal(/var SW_VERSION = '([^']+)'/.exec(CHAT_SW)[1], app[1])
})

test('a live record: project basename bold with the path small, scope chips, time left with the local expiry, Revoke; no inline handlers or styles', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('Standing approvals'), 'block')
  const v = page.text()
  assert.match(v, /<h2>Standing approvals \(1\)<\/h2>/)
  assert.match(v, /<b>app<\/b><div class="sub">C:\/code\/app<\/div>/)
  assert.match(v, /<span class="dgb">merge<\/span> <span class="dgb">deploy<\/span>/)
  assert.match(v, /expires in 11 h 40 min <span class="sub">\(\d{1,2}(\/\d{1,2} )?:?\d*/)
  assert.match(v, /data-sarevoke="sa_1"[^>]*>Revoke<\/button>/)
  assert.ok(v.indexOf('Standing approvals') < v.indexOf('New standing approval'))
  assert.doesNotMatch(v, /style=|onclick=|onchange=/)
  assert.doesNotMatch(v, /<option|data-standform/, 'the create form is collapsed')
  assert.doesNotMatch(v, /Ended \(/, 'nothing ended yet')
})

test('every dynamic value is escaped (project, scope, id, projects list, error text)', async () => {
  const evil = 'C:/x/<img src=x onerror=alert(1)>'
  const { routes } = hubOf({ records: [rec({ id: 'sa_"><b>', project: evil, scope: ['merge', '<i>deploy</i>'] })], projects: [evil] })
  const page = openPage({ routes })
  await until(() => page.text().includes('Standing approvals'), 'block')
  page.els.view.fire('click', tap('data-sanew'))
  const v = page.text()
  assert.doesNotMatch(v, /<img|<i>deploy|sa_"><b>/)
  assert.match(v, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(v, /data-sarevoke="sa_&quot;&gt;&lt;b&gt;"/)
})

test('a hub without the route (404): no block at all', async () => {
  const { s, routes } = hubOf({ standing404: true })
  const page = openPage({ routes })
  await until(() => lists(page) > 0, 'list call')
  await sleep(30)
  assert.doesNotMatch(page.text(), /Standing approvals|New standing approval/)
  assert.ok(s.standing404)
})

test('no live record: a quiet line and the New button; Ended (n) is collapsed until tapped', async () => {
  const { routes } = hubOf({ records: [rec({ id: 'sa_e', status: 'expired', remaining_s: 0, project: 'D:\\old\\proj' }), rec({ id: 'sa_r', status: 'revoked', remaining_s: 100 })] })
  const page = openPage({ routes })
  await until(() => page.text().includes('Standing approvals'), 'block')
  let v = page.text()
  assert.match(v, /<h2>Standing approvals<\/h2>/)
  assert.match(v, /No standing approval is active\./)
  assert.match(v, /Ended \(2\)/)
  assert.doesNotMatch(v, /D:\\old\\proj|data-sarevoke/)
  page.els.view.fire('click', tap('data-saended'))
  v = page.text()
  assert.match(v, /<b>proj<\/b><div class="sub">D:\\old\\proj<\/div>/, 'basename of a backslash path')
  assert.match(v, /<span class="dgb">expired<\/span>/)
  assert.match(v, /<span class="dgb">revoked<\/span>/)
  page.els.view.fire('click', tap('data-saended'))
  assert.doesNotMatch(page.text(), /D:\\old\\proj/)
})

test('Revoke is two steps: the first tap only arms it (no request), the second sends {id} and the record moves to Ended', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-sarevoke'), 'record')
  page.els.view.fire('click', tap('data-sarevoke', 'sa_1'))
  assert.match(page.text(), /Revoke\? Tap again/)
  assert.equal(posts(page, '/v1/standing/revoke').length, 0)
  const l0 = lists(page)
  page.els.view.fire('click', tap('data-sarevoke', 'sa_1'))
  await until(() => posts(page, '/v1/standing/revoke').length === 1, 'revoke call')
  assert.deepEqual(posts(page, '/v1/standing/revoke')[0].body, { id: 'sa_1' })
  await until(() => /Ended \(1\)/.test(page.text()), 'moved to Ended')
  assert.equal(page.toast(), 'Standing approval revoked')
  assert.ok(lists(page) > l0, 'reloaded after the action')
  assert.doesNotMatch(page.text(), /data-sarevoke/)
})

test('Revoke of a record that already ended (409 already_ended): toast and reload, no stuck button', async () => {
  const { s, routes } = hubOf({ revokeReply: () => json(409, { error: 'already_ended' }) })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-sarevoke'), 'record')
  s.records = [rec({ status: 'expired', remaining_s: 0 })]
  page.els.view.fire('click', tap('data-sarevoke', 'sa_1'))
  page.els.view.fire('click', tap('data-sarevoke', 'sa_1'))
  await until(() => page.toast() === 'Already ended', 'toast')
  await until(() => /Ended \(1\)/.test(page.text()), 'now ended')
})

test('New standing approval: collapsed by default, opens with both actions on, 12 h, the known projects plus Other, a summary sentence', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-sanew'), 'button')
  assert.match(page.text(), /aria-expanded="false"[^>]*><span class="rowmain"><div class="name">New standing approval/)
  page.els.view.fire('click', tap('data-sanew'))
  const v = block(page)
  assert.match(v, /aria-expanded="true"/)
  assert.match(v, /<option value="C:\/code\/app" selected>C:\/code\/app<\/option><option value="C:\/code\/other">/)
  assert.match(v, /<option value="__other">Other\.\.\.<\/option>/)
  assert.match(v, /data-saf="merge" checked> merge/)
  assert.match(v, /data-saf="deploy" checked> deploy/)
  assert.deepEqual([...v.matchAll(/<option value="(\d+)"( selected)?>/g)].map(m => [m[1], !!m[2]]), [['1', false], ['4', false], ['12', true], ['24', false], ['72', false]])
  assert.match(v, /Allows merge and deploy of <b>app<\/b> for 12 h, until /)
  assert.match(v, />Approve<\/button>/)
  assert.doesNotMatch(v, /data-saother/, 'the text field only shows for Other...')
  page.els.view.fire('click', tap('data-sanew'))
  assert.doesNotMatch(page.text(), /data-standform/)
})

test('Approve is two steps; the create goes through the step-up (403 fresh_assertion_required -> passkey -> retry) and the new record shows', async () => {
  let n = 0
  const { s, routes } = hubOf()
  const wrapped = (p, c) => {
    if (p === '/v1/standing/create' && ++n === 1) return json(403, { error: 'fresh_assertion_required', message: 'confirm with your passkey again' })
    if (p === '/chat/reauth') return json(200, { ok: true })
    return routes(p, c)
  }
  const reauth = (p, c) => (p === '/chat/reauth' && !c.body.challenge_id ? json(200, { challenge_id: 'c1', options: { challenge: 'AAAA', rpId: 'x', timeout: 1000 } }) : wrapped(p, c))
  const buf = new Uint8Array([1, 2, 3]).buffer
  const navigator = { credentials: { get: async () => ({ id: 'cred', response: { clientDataJSON: buf, authenticatorData: buf, signature: buf } }) } }
  const page = openPage({ routes: reauth, ctxExtra: { navigator, PublicKeyCredential: class {} } })
  await until(() => page.text().includes('data-sanew'), 'button')
  page.els.view.fire('click', tap('data-sanew'))
  page.els.view.fire('change', field('project', { value: 'C:/code/other' }))
  page.els.view.fire('change', field('hours', { value: '4' }))
  page.els.view.fire('change', field('deploy', { checked: false }))
  assert.match(block(page), /Allows merge of <b>other<\/b> for 4 h, until /)
  page.els.view.fire('click', tap('data-saapprove'))
  assert.match(page.text(), /Tap again to approve/)
  assert.equal(posts(page, '/v1/standing/create').length, 0, 'the first tap sends nothing')
  page.els.view.fire('click', tap('data-saapprove'))
  await until(() => page.toast() === 'Standing approval created', 'created')
  const cs = posts(page, '/v1/standing/create')
  assert.equal(cs.length, 2, '403 then the retry')
  assert.deepEqual(cs[1].body, { project: 'C:/code/other', scope: ['merge'], hours: 4 })
  assert.equal(posts(page, '/chat/reauth').length, 2, 'options, then the assertion')
  await until(() => page.text().includes('data-sarevoke="sa_new"'), 'new record listed')
  assert.match(page.text(), /expires in 4 h/)
  assert.doesNotMatch(page.text(), /data-standform/, 'the form closes after success')
  assert.equal(s.records.length, 2)
})

test('create refused (no passkey, or a hub error): the message stays in the block and the form stays open', async () => {
  const { routes } = hubOf({ createReply: () => json(403, { error: 'fresh_assertion_required', message: 'confirm with your passkey again' }) })
  const page = openPage({ routes })      // no navigator: the step-up cannot run
  await until(() => page.text().includes('data-sanew'), 'button')
  page.els.view.fire('click', tap('data-sanew'))
  page.els.view.fire('click', tap('data-saapprove'))
  page.els.view.fire('click', tap('data-saapprove'))
  await until(() => /Confirm with your passkey again to do this\./.test(block(page)), 'message')
  assert.match(page.text(), /data-standform/)
  assert.equal(posts(page, '/v1/standing/create').length, 1)

  const hub2 = hubOf({ createReply: () => json(409, { error: 'too_many_standing', message: 'too many standing approvals' }) })
  const p2 = openPage({ routes: hub2.routes })
  await until(() => p2.text().includes('data-sanew'), 'button')
  p2.els.view.fire('click', tap('data-sanew'))
  p2.els.view.fire('click', tap('data-saapprove'))
  p2.els.view.fire('click', tap('data-saapprove'))
  await until(() => /too many standing approvals/.test(p2.text()), 'hub message')
  assert.equal(p2.toast(), 'too many standing approvals')
})

test('changing anything after the first Approve tap disarms it: the next tap arms again, nothing is sent', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-sanew'), 'button')
  page.els.view.fire('click', tap('data-sanew'))
  page.els.view.fire('click', tap('data-saapprove'))
  assert.match(page.text(), /Tap again to approve/)
  page.els.view.fire('change', field('hours', { value: '24' }))
  assert.doesNotMatch(page.text(), /Tap again to approve/)
  page.els.view.fire('click', tap('data-saapprove'))
  await sleep(30)
  assert.equal(posts(page, '/v1/standing/create').length, 0)
  assert.match(page.text(), /Tap again to approve/)
})

test('both actions off: the summary asks for one and Approve is disabled', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-sanew'), 'button')
  page.els.view.fire('click', tap('data-sanew'))
  page.els.view.fire('change', field('merge', { checked: false }))
  page.els.view.fire('change', field('deploy', { checked: false }))
  assert.match(block(page), /Pick at least one action\./)
  assert.match(block(page), /data-saapprove="1" disabled/)
  page.els.view.fire('click', tap('data-saapprove'))
  page.els.view.fire('click', tap('data-saapprove'))
  await sleep(30)
  assert.equal(posts(page, '/v1/standing/create').length, 0)
})

test('Other...: a text field for a folder (kept across redraws, no redraw while typing), trimmed in the request; empty = Approve disabled', async () => {
  const { routes } = hubOf({ projects: [] })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-sanew'), 'button')
  page.els.view.fire('click', tap('data-sanew'))
  assert.match(block(page), /<option value="__other" selected>Other\.\.\.<\/option>/, 'no known project: Other is the choice')
  assert.match(block(page), /data-saf="other" data-saother="1" value=""/)
  assert.match(block(page), /Pick a project\./)
  assert.match(block(page), /data-saapprove="1" disabled/)
  const before = page.text()
  page.els.view.fire('input', field('other', { value: '  C:/code/<new>  ' }))
  assert.equal(page.text(), before, 'typing does not redraw the Inbox (the summary node is not in the shim)')
  page.els.view.fire('change', field('hours', { value: '1' }))      // any redraw keeps the typed text
  assert.match(block(page), /value="  C:\/code\/&lt;new&gt;  "/)
  assert.match(block(page), /Allows merge and deploy of <b>&lt;new&gt;<\/b> for 1 h/)
  page.els.view.fire('click', tap('data-saapprove'))
  page.els.view.fire('click', tap('data-saapprove'))
  await until(() => posts(page, '/v1/standing/create').length === 1, 'create')
  assert.deepEqual(posts(page, '/v1/standing/create')[0].body, { project: 'C:/code/<new>', scope: ['merge', 'deploy'], hours: 1 })
})

test('the poll counts the time down without a request, and does not redraw while the Other field has the keyboard', async () => {
  const doc = { activeElement: null }
  const { routes } = hubOf()
  const page = openPage({ routes, docExtra: doc })
  await until(() => page.text().includes('expires in 11 h 40 min'), 'record')
  const l0 = lists(page)
  doc.activeElement = { getAttribute: a => (a === 'data-saother' ? '1' : null) }
  page.run('stand.at -= 61000')
  await page.run('tickAsks()')
  assert.match(page.text(), /expires in 11 h 40 min/, 'typing: no redraw')
  doc.activeElement = null
  await page.run('tickAsks()')
  assert.match(page.text(), /expires in 11 h 39 min/)
  assert.equal(lists(page), l0, 'no standing request from the countdown')
  page.run('stand.at -= 42000 * 1000')
  await page.run('tickAsks()')
  assert.doesNotMatch(page.text(), /data-sarevoke/, 'a record whose time ran out leaves the live list')
  assert.match(page.text(), /Ended \(1\)/)
})
