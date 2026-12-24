// The phone page: a peer's behavior-digest/v1 block as a checklist card (parse / fallback, parts merge, grouping,
// selection), the behavior-select/v1 reply, "Save + review on PC" through the start route (step-up stubbed), and
// the saved status found again in the thread. The page script runs against a DOM shim and a scripted fake hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { chatPage, chatAppJs, mdHtml } from '../hub/chat.js'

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
  requestSubmit() { this.fire('submit') }
}
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function openPage({ remote = true, routes }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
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
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return { els, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML }
}

const PEER = 'my-desktop/behavior'
function hubOf(state = {}) {
  const s = { thread: [], startReply: () => json(200, { ok: true, id: '0123456789abcdef', status: 'running' }), ...state }
  let n = 0
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [{ address: PEER, node: 'my-desktop', session: 'behavior', online: true, last_seen: Date.now() }] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/thread': return json(200, { entries: s.thread })
      case '/v1/chat/activity': return json(200, { events: [], status: null })
      case '/v1/chat/agents': return json(200, { agents: [] })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/send': {
        if (s.sendReply) return s.sendReply(c.body)
        s.thread = [...s.thread, { id: `out${++n}`, dir: 'out', peer: c.body.to, text: c.body.text, at: Date.now(), state: 'queued' }]      // what the hub's chat log keeps
        return json(200, { msg_id: `m${n}` })
      }
      case '/v1/agentd/start': return s.startReply(c.body)
      default: return undefined
    }
  }
  return { s, routes }
}
let at = Date.now() - 60_000
const msgIn = (id, text) => ({ id, dir: 'in', peer: PEER, text, at: at++ })
const block = obj => 'Behavior digest\n```behavior-digest/v1\n' + (typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n```'
const item = (id, over = {}) => ({ id, title: `title ${id}`, type: 'correction', severity: 'high', count: 2, sessions: 1, target_hint: 'hook', ...over })
const digest = (items, over = {}) => ({ digest_id: 'bd-1', night: '2026-10-22', source: 'my-desktop qwen3.6', items, ...over })

// the fixture: one file holding the sender's two messages and the reply it expects
const FIX = fs.readFileSync(new URL('./fixtures/behavior-digest-2part.txt', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const cut = FIX.indexOf('\nPart 2 of 2:')
const FIX_MSG1 = FIX.slice(0, cut).trim()
const FIX_MSG2 = FIX.slice(cut, FIX.indexOf('\nExpected reply')).trim()
const FIX_REPLY = /```behavior-select\/v1\n(.*)\n```/.exec(FIX)[1]

async function openThread(state, opts = {}) {
  const hub = hubOf(state)
  const page = openPage({ routes: hub.routes, ...opts })
  page.go('#/peer/' + encodeURIComponent(PEER))
  return { ...hub, page }
}
const card = page => { const t = page.text(), i = t.indexOf('<div class="dgcard">'); return i < 0 ? '' : t.slice(i) }
const rows = page => [...page.text().matchAll(/data-dgitem="([^"|]+)\|([^"]+)"/g)].map(m => m[2])
const disabled = (page, attr) => new RegExp(`${attr}="[^"]*" disabled`).test(page.text())

test('fixture: the two parts merge into one card with 7 items in the sender\'s order; the unknown type and the title markup are escaped; selecting the first two sends exactly the expected reply', async () => {
  const { page, s } = await openThread({ thread: [msgIn('a', FIX_MSG1)] })
  await until(() => card(page), 'card')
  assert.match(card(page), /<div class="dghead">Behavior digest &middot; 2026-10-23<\/div><div class="dgsub">my-desktop &middot; 3 items &middot; part 1\/2 received<\/div>/)
  assert.equal(rows(page).length, 3, 'what has arrived is shown')
  assert.match(page.text(), /<div class="bubble md"><div class="md-p">Behavior digest 2026-10-23 \(synthetic fixture/, 'the header text stays a normal bubble')
  assert.doesNotMatch(page.text(), /md-pre/, 'no raw code block')

  s.thread = [...s.thread, msgIn('b', FIX_MSG2)]
  await page.run('lastSig = ""; tick()')
  await until(() => rows(page).length === 7, 'merged')
  assert.deepEqual(rows(page), ['bd-2026-10-23-01', 'bd-2026-10-23-02', 'bd-2026-10-23-03', 'bd-2026-10-23-04', 'bd-2026-10-23-05', 'bd-2026-10-23-06', 'bd_unknown-enum'])
  assert.match(card(page), /my-desktop &middot; 7 items<\/div>/)
  assert.doesNotMatch(card(page), /received/)
  assert.equal((page.text().match(/class="dgcard"/g) || []).length, 1, 'one card per digest')
  assert.match(page.text(), /Behavior digest bd-2026-10-23, part 2\/2: merged into its card/)
  const odd = card(page).slice(card(page).indexOf('bd_unknown-enum'))
  assert.match(odd, /<span class="dgt">Edge case: an unknown type value &lt;b&gt;with markup&lt;\/b&gt; &amp; ampersand<\/span>/)
  assert.match(odd, /<span class="dgb">wasted_turns_v2<\/span><span class="dgb sev-med">med<\/span>/)
  assert.doesNotMatch(card(page), /<b>with/)

  page.els.view.fire('click', tap('data-dgitem', 'bd-2026-10-23|bd-2026-10-23-01'))
  page.els.view.fire('click', tap('data-dgitem', 'bd-2026-10-23|bd-2026-10-23-02'))
  page.els.view.fire('click', tap('data-dgsend', 'bd-2026-10-23'))
  await until(() => page.calls.some(c => c.path === '/v1/send'), 'send')
  const sent = page.calls.find(c => c.path === '/v1/send').body
  assert.deepEqual(sent, { to: PEER, text: 'Behavior review selection\n```behavior-select/v1\n' + FIX_REPLY + '\n```', from_session: 'mobile' })
})

test('parse: invalid JSON, a missing digest_id or items, or another info string stay exactly today\'s code block (no card, no popup)', async () => {
  const texts = [
    block('{"digest_id":"bd-1","items":[{"id":"a"'),
    block({ night: 'x', items: [item('a')] }),
    block({ digest_id: 'bd-1', items: 'nope' }),
    block({ digest_id: 'bad id with spaces', items: [item('a')] }),
    'x\n```behavior-digest/v2\n' + JSON.stringify(digest([item('a')])) + '\n```',
    'x\n```\n' + JSON.stringify(digest([item('a')])) + '\n```',
  ]
  const { page } = await openThread({ thread: texts.map((t, i) => msgIn(`f${i}`, t)) })
  await until(() => page.text().includes('md-pre'), 'thread')
  assert.doesNotMatch(page.text(), /dgcard/)
  for (const t of texts) assert.ok(page.text().includes('<div class="bubble md">' + mdHtml(t) + '</div>'), t.slice(0, 60))
  assert.equal(page.els.toast.textContent, '')
})

test('digest_id: ".." , a leading "-" or ".", ":" and "." inside are refused (it goes into a command line): a plain code block, no card', async () => {
  const texts = ['..', '-rf', '.hidden', 'a..b', 'bd:1', 'a'.repeat(81)].map(id => block(digest([item('a')], { digest_id: id })))
  const { page } = await openThread({ thread: texts.map((t, i) => msgIn(`d${i}`, t)) })
  await until(() => page.text().includes('md-pre'), 'thread')
  assert.doesNotMatch(page.text(), /dgcard/)
  for (const t of texts) assert.ok(page.text().includes('<div class="bubble md">' + mdHtml(t) + '</div>'), t.slice(0, 60))
  const ok = await openThread({ thread: ['a', 'bd-2026_10-22', 'a'.repeat(80)].map((id, i) => msgIn(`k${i}`, block(digest([item('a')], { digest_id: id })))) })
  await until(() => card(ok.page), 'card')
  assert.equal((ok.page.text().match(/class="dgcard"/g) || []).length, 3, 'letters, digits, _ and - inside, up to 80 chars')
})

test('part / parts: anything but an integer part in 1..parts of a positive integer parts is a plain code block, never stored as part 1; absent means 1/1', async () => {
  const bad = [{ part: 0, parts: 2 }, { part: 3, parts: 2 }, { part: 1.5, parts: 2 }, { part: '1', parts: 2 }, { part: null, parts: 2 }, { part: 1, parts: 0 }, { part: 1, parts: -1 }, { part: 1, parts: 'x' }, { part: 1, parts: 2.5 }, { part: 2, parts: null }, { part: 2 }]
  const texts = bad.map((o, i) => block(digest([item('x' + i)], { digest_id: 'bd-' + i, ...o })))
  const { page } = await openThread({ thread: texts.map((t, i) => msgIn(`p${i}`, t)) })
  await until(() => page.text().includes('md-pre'), 'thread')
  assert.doesNotMatch(page.text(), /dgcard/)
  for (const t of texts) assert.ok(page.text().includes('<div class="bubble md">' + mdHtml(t) + '</div>'), t.slice(0, 80))
  // a bad part of a digest does not poison the good ones
  const mixed = await openThread({ thread: [msgIn('g', block(digest([item('a')], { part: 1, parts: 2 }))), msgIn('b', block(digest([item('zz')], { part: 5, parts: 2 })))] })
  await until(() => card(mixed.page), 'card')
  assert.deepEqual(rows(mixed.page), ['a'])
  assert.match(card(mixed.page), /part 1\/2 received/)
  const absent = await openThread({ thread: [msgIn('n', block(digest([item('a')])))] })
  await until(() => card(absent.page), 'card')
  assert.doesNotMatch(card(absent.page), /received/)
})

test('items: an unknown enum value is shown as is (escaped), bad and repeated ids are skipped with a note, titles are cut at 200, counts shown, order kept', async () => {
  const long = 'L'.repeat(300)
  const items = [
    item('i01', { type: 'brand_new<type>', severity: 'urgent&', count: 4, sessions: 2 }),
    item('bad id'), item('x'.repeat(41)), item(''), { title: 'no id' }, null, 'str',
    item('i02', { title: long, severity: 'low', sessions: 3 }),
    item('i01', { title: 'repeat' }),
    item('__proto__', { title: 'proto' }),
  ]
  const { page } = await openThread({ thread: [msgIn('a', block(digest(items)))] })
  await until(() => card(page), 'card')
  assert.deepEqual(rows(page), ['i01', 'i02', '__proto__'])
  assert.match(card(page), /<div class="dgsub">7 items skipped<\/div>/)
  assert.match(card(page), /<span class="dgb">brand_new&lt;type&gt;<\/span><span class="dgb sev-unknown">urgent&amp;<\/span><span>&times;4 &middot; 2 sessions<\/span>/)
  assert.match(card(page), /&times;2 &middot; 3 sessions/)
  const t = /data-dgitem="bd-1\|i02".*?<span class="dgt">([^<]*)<\/span>/.exec(card(page))[1]
  assert.equal(t.length, 200)
  assert.ok(t.endsWith('…'))
  assert.doesNotMatch(card(page), /repeat/)
  assert.match(card(page), /&times;2 &middot; 1 session</, 'one session')
})

test('parts: merged by digest_id in part order whatever the arrival order; a repeated part is not counted twice; "parts k of n received" until all are in', async () => {
  const p = (part, ids) => block(digest(ids.map(i => item(i)), { part, parts: 3 }))
  const { page, s } = await openThread({ thread: [msgIn('m3', p(3, ['c1'])), msgIn('m1', p(1, ['a1', 'a2'])), msgIn('m1b', p(1, ['a1', 'a2']))] })
  await until(() => card(page), 'card')
  assert.match(card(page), /3 items &middot; parts 1, 3 of 3 received/)
  assert.deepEqual(rows(page), ['a1', 'a2', 'c1'])
  assert.doesNotMatch(card(page), /skipped/, 'a resent part is not a duplicate item')
  assert.ok(page.text().indexOf('dgcard') > page.text().indexOf('Behavior digest'), 'the card sits at the first message that carried the digest')
  s.thread = [...s.thread, msgIn('m2', p(2, ['b1']))]
  await page.run('lastSig = ""; tick()')
  await until(() => rows(page).length === 4, 'all parts')
  assert.deepEqual(rows(page), ['a1', 'a2', 'b1', 'c1'])
  assert.doesNotMatch(card(page), /received/)
  // another digest in the same thread is its own card
  s.thread = [...s.thread, msgIn('o', block(digest([item('z')], { digest_id: 'bd-2' })))]
  await page.run('lastSig = ""; tick()')
  await until(() => (page.text().match(/class="dgcard"/g) || []).length === 2, 'two cards')
})

test('grouping: none / type / severity with counts; severity goes high, med, low, then unknown; select all / none; buttons disabled while nothing is selected', async () => {
  const items = [item('a', { severity: 'low', type: 'praise' }), item('b', { severity: 'weird', type: 'override' }), item('c', { severity: 'high', type: 'praise' }), item('d', { severity: 'med', type: 'override' }), item('e', { severity: 'low', type: 'hook_friction' })]
  const { page } = await openThread({ thread: [msgIn('a', block(digest(items)))] })
  await until(() => card(page), 'card')
  assert.doesNotMatch(card(page), /dggrp/)
  assert.match(card(page), /<button type="button" class="on" aria-pressed="true" data-dggroup="bd-1\|none">none<\/button>/)
  page.els.view.fire('click', tap('data-dggroup', 'bd-1|severity'))
  const groups = () => [...card(page).matchAll(/<div class="dggrp">([^<]*)<\/div>/g)].map(m => m[1])
  assert.deepEqual(groups(), ['high (1)', 'med (1)', 'low (2)', 'weird (1)'])
  assert.deepEqual(rows(page), ['c', 'd', 'a', 'e', 'b'])
  page.els.view.fire('click', tap('data-dggroup', 'bd-1|type'))
  assert.deepEqual(groups(), ['praise (2)', 'override (2)', 'hook_friction (1)'])
  assert.deepEqual(rows(page), ['a', 'c', 'b', 'd', 'e'])
  assert.match(card(page), /class="on" aria-pressed="true" data-dggroup="bd-1\|type"/)

  assert.ok(disabled(page, 'data-dgsend') && disabled(page, 'data-dgreview'), 'nothing selected')
  page.els.view.fire('click', tap('data-dgall', 'bd-1'))
  assert.equal((card(page).match(/aria-checked="true"/g) || []).length, 5)
  assert.ok(!disabled(page, 'data-dgsend') && !disabled(page, 'data-dgreview'))
  page.els.view.fire('click', tap('data-dgnone', 'bd-1'))
  assert.equal((card(page).match(/aria-checked="true"/g) || []).length, 0)
  assert.ok(disabled(page, 'data-dgsend'))
  page.els.view.fire('click', tap('data-dgitem', 'bd-1|d'))
  assert.match(card(page), /<button class="dgrow on" type="button" role="checkbox" aria-checked="true" data-dgitem="bd-1\|d"><span class="dgbox">&#10003;<\/span>/)
  page.els.view.fire('click', tap('data-dgitem', 'bd-1|d'))
  assert.ok(disabled(page, 'data-dgsend'), 'unticked again')
})

test('Save: one line + behavior-select/v1 with the selection in digest order (not tap order) and the note; then "Selection saved — the poller collects it within 5 min (N selected)", and our message is a compact summary', async () => {
  const items = ['i01', 'i02', 'i03', 'i07'].map(i => item(i))
  const { page } = await openThread({ thread: [msgIn('a', block(digest(items)))] })
  await until(() => card(page), 'card')
  page.els.view.fire('click', tap('data-dgitem', 'bd-1|i07'))
  page.els.view.fire('click', tap('data-dgitem', 'bd-1|i01'))
  page.els.view.fire('input', { target: { getAttribute: a => (a === 'data-dgnote' ? 'bd-1' : null), value: 'keep <the> hook\n' + 'x'.repeat(2100) } })
  page.run('renderPeer()')
  assert.match(card(page), /<textarea class="dgnote" data-dgnote="bd-1" maxlength="2000" placeholder="Note \(optional\)">keep &lt;the&gt; hook\nx+<\/textarea>/, 'the note survives a re-render, escaped')
  page.els.view.fire('click', tap('data-dgsend', 'bd-1'))
  await until(() => page.text().includes('Selection saved: 2 items'), 'own message summarized')
  const body = page.calls.find(c => c.path === '/v1/send').body
  const [line, open, payload, close] = body.text.split('\n')
  assert.deepEqual([line, open, close, body.to, body.from_session], ['Behavior review selection', '```behavior-select/v1', '```', PEER, 'mobile'])
  const sel = JSON.parse(payload)
  assert.deepEqual(Object.keys(sel), ['digest_id', 'selected', 'note'])
  assert.deepEqual([sel.digest_id, sel.selected], ['bd-1', ['i01', 'i07']])
  assert.equal(sel.note, ('keep <the> hook\n' + 'x'.repeat(2100)).slice(0, 2000))
  assert.match(card(page), /<div class="dgmsg">Selection saved — the poller collects it within 5 min \(2 selected\)<\/div>/)
  assert.match(page.text(), /<div class="bubble out">Selection saved: 2 items<\/div>/)
  assert.doesNotMatch(page.text(), /behavior-select\/v1|&quot;digest_id/, 'no raw JSON')
  assert.equal(page.calls.some(c => c.path === '/v1/agentd/start'), false, 'Save alone starts nothing')
})

test('Save: the selection is cleared on success so both buttons are off (no duplicate behavior-select on a double tap); selecting again enables Save + review on PC', async () => {
  const { page } = await openThread({ thread: [msgIn('a', block(digest([item('i01'), item('i02')])))], startReply: () => json(200, { ok: true, id: 'feedfacecafebeef', status: 'running', model: 'opus' }) })
  await until(() => card(page), 'card')
  page.els.view.fire('click', tap('data-dgitem', 'bd-1|i01'))
  page.els.view.fire('click', tap('data-dgsend', 'bd-1'))
  await until(() => /Selection saved — the poller collects it within 5 min \(1 selected\)/.test(card(page)), 'sent')
  assert.equal((card(page).match(/aria-checked="true"/g) || []).length, 0, 'nothing selected any more')
  assert.ok(disabled(page, 'data-dgsend') && disabled(page, 'data-dgreview'), 'both buttons off')
  page.els.view.fire('click', tap('data-dgsend', 'bd-1'))
  page.els.view.fire('click', tap('data-dgreview', 'bd-1'))
  await sleep(50)
  assert.equal(page.calls.filter(c => c.path === '/v1/send').length, 1, 'a second tap sends nothing')
  assert.equal(page.calls.some(c => c.path === '/v1/agentd/start'), false)

  page.els.view.fire('click', tap('data-dgitem', 'bd-1|i02'))
  assert.ok(!disabled(page, 'data-dgsend') && !disabled(page, 'data-dgreview'))
  page.els.view.fire('click', tap('data-dgreview', 'bd-1'))
  await until(() => card(page).includes('Review started'), 'started')
  assert.equal(page.calls.filter(c => c.path === '/v1/send').length, 2)
  assert.equal(JSON.parse(page.calls.filter(c => c.path === '/v1/send')[1].body.text.split('\n')[2]).selected.join(), 'i02')
  assert.deepEqual(page.calls.filter(c => c.path === '/v1/agentd/start').map(c => c.body.prompt), ['/behavior-review bd-1 i02'])
  assert.ok(disabled(page, 'data-dgsend') && disabled(page, 'data-dgreview'), 'cleared after the review started as well')
})

test('The saved status is found again after a reload from our own outgoing behavior-select/v1 in the thread (no localStorage); a failed send says why and keeps the selection', async () => {
  const sel = 'Behavior review selection\n```behavior-select/v1\n{"digest_id":"bd-1","selected":["a","b","c"],"note":""}\n```'
  const other = 'Behavior review selection\n```behavior-select/v1\n{"digest_id":"bd-9","selected":["a"],"note":""}\n```'
  const { page } = await openThread({ thread: [msgIn('a', block(digest([item('a'), item('b'), item('c')]))), { id: 'o1', dir: 'out', peer: PEER, text: sel, at: at++, state: 'read' }, { id: 'o2', dir: 'out', peer: PEER, text: other, at: at++, state: 'read' }] })
  await until(() => card(page), 'card')
  assert.match(card(page), /Selection saved — the poller collects it within 5 min \(3 selected\)/)
  assert.match(page.text(), /Selection saved: 3 items<\/div>.*Selection saved: 1 item<\/div>/s)
  assert.doesNotMatch(page.run("String(localStorage.getItem('agentMeshChat.v1'))"), /bd-1/, 'nothing about the digest is stored on the phone')

  const fresh = await openThread({ thread: [msgIn('a', block(digest([item('a')])))], sendReply: () => json(413, { error: 'too_large', message: 'message too large' }) })
  await until(() => card(fresh.page), 'card')
  assert.doesNotMatch(card(fresh.page), /Selection saved —/)
  fresh.page.els.view.fire('click', tap('data-dgitem', 'bd-1|a'))
  fresh.page.els.view.fire('click', tap('data-dgsend', 'bd-1'))
  await until(() => card(fresh.page).includes('Not sent: message too large'), 'error inline')
  assert.match(card(fresh.page), /<div class="dgmsg bad">Not sent: message too large<\/div>/)
  assert.doesNotMatch(card(fresh.page), /Selection saved —/)
  assert.match(card(fresh.page), /aria-checked="true" data-dgitem="bd-1\|a"/)
})

test('Save + review on PC: the same message, then POST /v1/agentd/start with DIGEST_REVIEW and /behavior-review <digest> <ids>, through the step-up on fresh_assertion_required; the session id shows in the card', async () => {
  let n = 0
  const { page } = await openThread({
    thread: [msgIn('a', block(digest([item('i01'), item('i02'), item('i03')])))],
    startReply: () => (++n === 1 ? json(403, { error: 'fresh_assertion_required', message: 'confirm' }) : json(200, { ok: true, id: 'feedfacecafebeef', status: 'running', model: 'opus' })),
  })
  await until(() => card(page), 'card')
  page.run('var stepped = 0; stepUp = function () { stepped++; return Promise.resolve(true); }')
  page.els.view.fire('click', tap('data-dgitem', 'bd-1|i03'))
  page.els.view.fire('click', tap('data-dgitem', 'bd-1|i01'))
  page.els.view.fire('click', tap('data-dgreview', 'bd-1'))
  await until(() => card(page).includes('Review started'), 'started')
  const order = page.calls.filter(c => c.method === 'POST').map(c => c.path)
  assert.deepEqual(order.filter(p => p !== '/v1/register'), ['/v1/send', '/v1/agentd/start', '/v1/agentd/start'], 'send first, then start, repeated once after the step-up')
  assert.equal(page.run('stepped'), 1)
  const starts = page.calls.filter(c => c.path === '/v1/agentd/start').map(c => c.body)
  const want = { node: 'my-desktop', dir: 'C:\\Users\\me\\.claude', model: 'opus', mode: 'headless', prompt: '/behavior-review bd-1 i01 i03' }
  assert.deepEqual(starts, [want, want])
  assert.deepEqual(page.run('JSON.stringify(DIGEST_REVIEW)'), JSON.stringify({ node: want.node, dir: want.dir, model: want.model }), 'one config object')
  assert.equal(JSON.parse(page.calls.find(c => c.path === '/v1/send').body.text.split('\n')[2]).selected.join(), 'i01,i03')
  assert.match(card(page), /<div class="dgmsg">Review started on my-desktop: session feedfacecafebeef<\/div>/)
  assert.match(card(page), /Selection saved — the poller collects it within 5 min \(2 selected\)/)
})

test('Save + review on PC: a failed start or a refused passkey is said inline (the selection was sent); a failed send starts nothing; the tailnet page has no review button', async () => {
  const one = await openThread({ thread: [msgIn('a', block(digest([item('a')])))], startReply: () => json(422, { error: 'not_allowed', message: 'that directory is not allowed on this machine' }) })
  await until(() => card(one.page), 'card')
  one.page.els.view.fire('click', tap('data-dgitem', 'bd-1|a'))
  one.page.els.view.fire('click', tap('data-dgreview', 'bd-1'))
  await until(() => card(one.page).includes('did not start'), 'error')
  assert.match(card(one.page), /<div class="dgmsg bad">Sent, but the review did not start: that directory is not allowed on this machine<\/div>/)
  assert.match(card(one.page), /Selection saved — the poller collects it within 5 min \(1 selected\)/)
  assert.ok(!disabled(one.page, 'data-dgreview'), 'usable again')

  const two = await openThread({ thread: [msgIn('a', block(digest([item('a')])))], startReply: () => json(403, { error: 'fresh_assertion_required', message: 'confirm' }) })
  await until(() => card(two.page), 'card')
  two.page.run('stepUp = function () { return Promise.resolve(false); }')
  two.page.els.view.fire('click', tap('data-dgitem', 'bd-1|a'))
  two.page.els.view.fire('click', tap('data-dgreview', 'bd-1'))
  await until(() => card(two.page).includes('did not start'), 'passkey')
  assert.match(card(two.page), /review did not start: confirm with your passkey again\./)

  const three = await openThread({ thread: [msgIn('a', block(digest([item('a')])))], sendReply: () => json(500, {}) })
  await until(() => card(three.page), 'card')
  three.page.els.view.fire('click', tap('data-dgitem', 'bd-1|a'))
  three.page.els.view.fire('click', tap('data-dgreview', 'bd-1'))
  await until(() => card(three.page).includes('Not sent'), 'send failed')
  assert.equal(three.page.calls.some(c => c.path === '/v1/agentd/start'), false)

  const plain = await openThread({ thread: [msgIn('a', block(digest([item('a')])))] }, { remote: false })
  await until(() => card(plain.page), 'card')
  assert.doesNotMatch(card(plain.page), /data-dgreview/)
  assert.match(card(plain.page), /data-dgsend="bd-1"/)
})

test('escaping and CSP: hostile titles, ids in attributes, night / source are text; the digest HTML has no inline style and no tags from the message', async () => {
  const evil = '<img src=x onerror=alert(1)>'
  const { page } = await openThread({ thread: [msgIn('a', block(digest([item('a1', { title: evil, type: '"><script>x</script>', severity: '<i>' })], { night: evil, source: '</div><b>s</b>' })))] })
  await until(() => card(page), 'card')
  const c = card(page)
  assert.doesNotMatch(c, /<img|<script|<b>|<i>|onerror=alert\(1\)>/)
  assert.match(c, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(c, /<span class="dgb">&quot;&gt;&lt;script&gt;x&lt;\/script&gt;<\/span><span class="dgb sev-unknown">&lt;i&gt;<\/span>/)
  assert.match(c, /Behavior digest &middot; &lt;img/)
  assert.doesNotMatch(c, /style=/, 'CSP: no inline style attributes')
  // the CSS the card needs: 44 px touch targets, no inner scroller, nothing wider than the screen
  const css = page.run('1') && (await import('../hub/chat.js')).chatAppCss()
  assert.match(css, /\.dgrow\{[^}]*min-height:44px/)
  assert.match(css, /\.dgtools button\{[^}]*min-height:44px/)
  assert.match(css, /\.dgcard\{[^}]*min-width:0;max-width:100%/)
  assert.doesNotMatch(css.slice(css.indexOf('.dgcard')), /overflow-y:(auto|scroll)|max-height:\d/, 'the list scrolls with the page')
  assert.match(css, /\.dgb\.sev-high\{[^}]*color:var\(--bad\)/)
  assert.match(css, /\.dgb\.sev-med\{background:var\(--warn-bg\);[^}]*color:var\(--warn-fg\)/)
})

test('item extras: metric line, cost and agent tag are shown under the title; wrong types or over-long strings are ignored; all of it is escaped', async () => {
  const long = 'x'.repeat(61)
  const items = [
    item('m1', { metric: { name: 'wasted_turns', value: 14, unit: 'turns', limit: 10 }, cost_usd: 1.5, agent: 'planner' }),
    item('m2', { metric: { name: 'retries', value: 3 } }),
    item('m3', { metric: { name: '<b>n</b>', value: 1.25, unit: '"u"&' }, agent: '<img src=x onerror=1>' }),
    item('bad1', { metric: { name: 'ok', value: '7' }, cost_usd: '1.50', agent: 5 }),
    item('bad2', { metric: { name: long, value: 1 }, cost_usd: Infinity, agent: long }),
    item('bad3', { metric: { name: 'ok', value: NaN, unit: 'u' }, cost_usd: -1, agent: '' }),
    item('bad4', { metric: [1, 2], cost_usd: null, agent: { a: 1 } }),
    item('part', { metric: { name: 'ok', value: 2, unit: long, limit: 'ten' } }),
  ]
  const { page } = await openThread({ thread: [msgIn('a', block(digest(items)))] })
  await until(() => card(page), 'card')
  const row = id => { const t = card(page), i = t.indexOf(`|${id}"`); return t.slice(i, t.indexOf('</button>', i)) }
  assert.match(row('m1'), /<span class="dgt">title m1<\/span><span class="dgx">wasted_turns: 14 turns \(limit 10\) · \$1\.50<\/span><span class="dgm">.*<span class="dgb dgagent">planner<\/span>/)
  assert.match(row('m2'), /<span class="dgx">retries: 3<\/span>/)
  assert.doesNotMatch(row('m2'), /dgagent|\$/)
  assert.match(row('m3'), /<span class="dgx">&lt;b&gt;n&lt;\/b&gt;: 1\.25 &quot;u&quot;&amp;<\/span>/)
  assert.match(row('m3'), /<span class="dgb dgagent">&lt;img src=x onerror=1&gt;<\/span>/)
  assert.doesNotMatch(card(page), /<img|<b>n/, 'no raw markup from the sender')
  for (const id of ['bad1', 'bad2', 'bad3', 'bad4']) assert.doesNotMatch(row(id), /dgx|dgagent/, `${id}: nothing copied`)
  assert.match(row('part'), /<span class="dgx">ok: 2<\/span>/, 'a bad unit / limit drops only that part')
  assert.equal(rows(page).length, 8, 'the rows themselves are all still there')
})
