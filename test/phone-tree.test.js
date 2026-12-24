// The agent tree on the phone: the subagent watcher resolves which agent launched which (meta.toolUseId ->
// the Agent / Task tool_use in the main transcript or another subagent's transcript, never guessed by timing),
// sanitizeEvent / foldAgents keep `parent`, and the agents page renders an indented tree (running agents with their
// last action, finished ones folded into "done (N)"). Events without `parent` (older feeds) stay top level.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir, startHub } from './helpers.js'
import { sanitizeEvent, createSubagentWatcher } from '../lib/transcript.js'
import { foldAgents } from '../hub/agents.js'
import { chatPage, chatAppCss } from '../hub/chat.js'

const T0 = Date.parse('2026-03-01T10:00:00Z')
const iso = ms => new Date(T0 + ms).toISOString()

// ---- the watcher ----

function layout() {
  const root = tmpDir('mesh-tree-')
  const projDir = path.join(root, 'projects', 'C--proj')
  const dir = path.join(projDir, 'sess-1', 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  const main = path.join(projDir, 'sess-1.jsonl')
  fs.writeFileSync(main, '')
  const line = (file, e) => fs.appendFileSync(file, JSON.stringify(e) + '\n')
  const useLine = (uuid, id, name = 'Agent', ms = 0) => ({ type: 'assistant', uuid, timestamp: iso(ms), message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id, name, input: { description: 'x', prompt: 'SECRET-PROMPT' } }] } })
  return {
    main, dir,
    mainUse: (id, name) => line(main, useLine('m' + id, id, name)),
    subUse: (sub, id, name) => line(path.join(dir, `agent-${sub}.jsonl`), { isSidechain: true, agentId: sub, ...useLine('s' + id, id, name) }),
    agent: (sub, meta) => {
      if (meta) fs.writeFileSync(path.join(dir, `agent-${sub}.meta.json`), JSON.stringify(meta))
      line(path.join(dir, `agent-${sub}.jsonl`), { isSidechain: true, agentId: sub, type: 'assistant', uuid: 'u' + sub, timestamp: iso(1000), message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'text', text: 'working' }] } })
    },
  }
}
const starts = evs => Object.fromEntries(evs.filter(e => e.k === 'agent' && e.ph === 'start').map(e => [e.sub, e]))

test('watcher: a tool_use in the main transcript = top level; one in a subagent transcript = that subagent (its aid) is the parent', () => {
  const L = layout()
  L.mainUse('toolu_top')
  L.agent('a1', { agentType: 'builder', toolUseId: 'toolu_top' })
  L.subUse('a1', 'toolu_kid', 'Task')                      // a1 launches a2 (old tool name Task)
  L.agent('a2', { agentType: 'Explore', toolUseId: 'toolu_kid' })
  L.subUse('a2', 'toolu_grand')
  L.agent('a3', { agentType: 'general', toolUseId: 'toolu_grand' })
  L.agent('a4', { agentType: 'old' })                      // older layout: no toolUseId
  const w = createSubagentWatcher({ locate: () => L.main, now: () => Date.now() })
  const first = w.poll()
  const s = starts(first)
  assert.equal(s.a1.aid, 'toolu_top')
  assert.equal('parent' in s.a1, false, 'launched by the main session: top level')
  assert.equal(s.a2.aid, 'toolu_kid')
  assert.equal(s.a2.parent, 'toolu_top', 'owned by a1: the parent is a1\'s aid (its toolUseId)')
  assert.equal(s.a3.parent, 'toolu_kid')
  assert.equal(s.a4.aid, 'a4')
  assert.equal('parent' in s.a4, false, 'no toolUseId: top level')
  assert.deepEqual(first.filter(e => e.ph === 'link').map(e => [e.sub, e.parent]).sort(), [['a2', 'toolu_top'], ['a3', 'toolu_kid']], 'resolved at announce time: the parent is also sent as a link event (a hub that holds the start event drops a second start)')
  assert.equal(JSON.stringify(first).includes('SECRET-PROMPT'), false)
  assert.deepEqual(w.poll(), [])
})

test('watcher: a parent without a toolUseId of its own is named by its sub id', () => {
  const L = layout()
  L.agent('a1', { agentType: 'builder' })
  L.subUse('a1', 'toolu_kid')
  L.agent('a2', { agentType: 'Explore', toolUseId: 'toolu_kid' })
  const s = starts(createSubagentWatcher({ locate: () => L.main, now: () => Date.now() }).poll())
  assert.equal(s.a1.aid, 'a1')
  assert.equal(s.a2.parent, 'a1')
})

test('watcher: unresolved stays top level; a later poll that finds the owner sends one link event with the parent (never guessed)', () => {
  const L = layout()
  L.agent('a1', { agentType: 'builder', toolUseId: 'toolu_top' })
  L.agent('a2', { agentType: 'Explore', toolUseId: 'toolu_late' })
  L.agent('a9', { agentType: 'lost', toolUseId: 'toolu_nowhere' })
  const w = createSubagentWatcher({ locate: () => L.main, now: () => Date.now() })
  const first = w.poll()
  const s = starts(first)
  assert.deepEqual(Object.keys(s).sort(), ['a1', 'a2', 'a9'])
  for (const k of ['a1', 'a2', 'a9']) assert.equal('parent' in s[k], false)
  assert.deepEqual(first.filter(e => e.ph === 'link'), [])
  // the owners show up
  L.mainUse('toolu_top')
  L.subUse('a1', 'toolu_late')
  const next = w.poll().filter(e => e.ph === 'link')
  assert.deepEqual(next.map(e => [e.aid, e.sub, e.parent]), [['toolu_late', 'a2', 'toolu_top']], 'a1 is main-owned (no link needed), a9 stays unresolved')
  assert.match(next[0].id, /^sub:a2:parent/)
  assert.deepEqual(w.poll().filter(e => e.ph === 'link'), [], 'sent once')
})

test('watcher: a self-launched id is top level; a transcript bigger than the per-poll budget is read in bounded steps', () => {
  const L = layout()
  L.agent('a1', { agentType: 'x', toolUseId: 'toolu_self' })
  L.subUse('a1', 'toolu_self')
  const s = starts(createSubagentWatcher({ locate: () => L.main, now: () => Date.now() }).poll())
  assert.equal('parent' in s.a1, false)

  const M = layout()
  const pad = JSON.stringify({ type: 'assistant', uuid: 'p', timestamp: iso(0), message: { role: 'assistant', content: [{ type: 'text', text: 'z'.repeat(2000) }] } }) + '\n'
  fs.appendFileSync(M.main, pad.repeat(200))               // ~400 KB before the tool_use
  M.mainUse('toolu_top')
  M.agent('a1', { agentType: 'builder', toolUseId: 'toolu_top' })
  M.agent('a2', { agentType: 'kid', toolUseId: 'toolu_kid' })
  M.subUse('a1', 'toolu_kid')
  const w = createSubagentWatcher({ locate: () => M.main, now: () => Date.now(), scanBudget: 64 * 1024 })
  const first = w.poll()
  assert.equal(starts(first).a2.parent, undefined, 'the first poll did not get through the whole main transcript')
  let all = []
  for (let i = 0; i < 30; i++) all = all.concat(w.poll())
  assert.deepEqual(all.filter(e => e.ph === 'link').map(e => [e.sub, e.parent]), [['a2', 'toolu_top']])
})

test('sanitizeEvent keeps a clean parent (start / link), drops a self-parent and junk', () => {
  const now = Date.now()
  assert.equal(sanitizeEvent({ k: 'agent', t: now, aid: 'toolu_B', ph: 'start', status: 'running', parent: 'toolu_A' }, now).parent, 'toolu_A')
  assert.equal(sanitizeEvent({ k: 'agent', t: now, aid: 'toolu_B', ph: 'link', sub: 'a2', parent: 'to<o>lu_A' }, now).parent, 'toolu_A')
  assert.equal('parent' in sanitizeEvent({ k: 'agent', t: now, aid: 'x', ph: 'start', parent: 'x' }, now), false)
  assert.equal('parent' in sanitizeEvent({ k: 'agent', t: now, aid: 'x', ph: 'start', parent: 42 }, now), false)
})

// ---- folding ----

const ag = (aid, t, extra) => ({ k: 'agent', aid, t: T0 + t, seq: t, ph: 'start', status: 'running', atype: aid, ...extra })
const parents = list => Object.fromEntries(list.map(a => [a.aid, a.parent ?? null]))

test('foldAgents: keeps parent (first seen wins), maps a sub id to its aid, ignores self / cycle / unknown parents; events without parent still fold', () => {
  const now = T0 + 10_000
  const out = foldAgents([
    ag('A', 1), ag('B', 2, { parent: 'A', sub: 'sb' }), ag('C', 3, { parent: 'B' }), ag('C', 4, { ph: 'link', sub: 'sc', parent: 'A' }),
    ag('D', 5, { parent: 'sb' }),                      // named by its sub id
    ag('S', 6, { parent: 'S' }),                       // self
    ag('X', 7, { parent: 'Y' }), ag('Y', 8, { parent: 'X' }),   // cycle: one edge breaks
    ag('U', 9, { parent: 'ghost' }),                   // not in the list
    ag('L', 10), ag('L', 11, { ph: 'link', sub: 'sl', parent: 'A' }),   // the parent arrives with a later link event
  ], () => null, now)
  const p = parents(out)
  assert.deepEqual([p.A, p.B, p.C, p.D, p.S, p.U, p.L], [null, 'A', 'B', 'B', null, null, 'A'])
  assert.equal([p.X, p.Y].filter(v => v).length, 1, 'a cycle keeps one edge at most')
  assert.equal(out.length, 9)
  // old feeds: nothing has a parent
  const old = foldAgents([ag('A', 1), ag('B', 2), { k: 'agent', aid: 'B', t: T0 + 3, seq: 3, ph: 'end', status: 'done' }], () => null, now)
  assert.deepEqual(old.map(a => 'parent' in a), [false, false])
})

// ---- the page ----

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
}
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what, ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(15)
  }
}
function openPage(url) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true; els.bell.hidden = true; els.logout.hidden = true
  const win = new El('window')
  win.isSecureContext = true; win.matchMedia = () => ({ matches: false })
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, atob: globalThis.atob,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {}, navigator: {},
    fetch: (p, init = {}) => fetch(url + p, { ...init, headers: { ...init.headers, 'x-test-node': 'phone' } }),
  })
  const html = chatPage()
  vm.runInContext(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return { els, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML }
}
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }

test('agents page: indented tree, last action only for running agents, finished ones folded into "done (N)" (tap to open), header count over all levels, orphans at top level', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const r = await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-pc-dev' })
    const t = Date.now()
    const A = (id, dt, extra) => ({ id, t: t - dt, k: 'agent', aid: id, ph: 'start', status: 'running', ...extra })
    await h.call('pc', 'POST', '/v1/activity', {
      session: 'dev', status: 'busy',
      events: [
        A('toolu_root', 9000, { atype: 'builder', sub: 'r1' }),
        A('toolu_kid', 8000, { atype: 'Explore', parent: 'toolu_root', sub: 'k1' }),
        A('toolu_grand', 7000, { atype: 'Bash', parent: 'toolu_kid', sub: 'g1' }),
        A('toolu_fin', 6000, { atype: 'Plan', parent: 'toolu_root', sub: 'f1' }),
        { id: 'fin-end', t: t - 5000, k: 'agent', aid: 'toolu_fin', ph: 'end', status: 'done' },
        A('toolu_old', 5500, { atype: 'Oldie' }),
        { id: 'old-end', t: t - 5000, k: 'agent', aid: 'toolu_old', ph: 'end', status: 'failed' },
        A('toolu_orph', 4000, { atype: 'Orphan', parent: 'toolu_missing' }),
        { id: 'k1a', t: t - 1000, k: 'tool', name: 'Read', arg: 'lib/kid.js', sub: 'k1' },
        { id: 'g1a', t: t - 900, k: 'tool', name: 'Grep', arg: 'needle', sub: 'g1' },
        { id: 'f1a', t: t - 4900, k: 'tool', name: 'Read', arg: 'finished-last.js', sub: 'f1' },
      ],
    }, { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id })
    const page = openPage(h.phoneUrl)
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    page.go('#/peer/pc%2Fdev/agents')
    await until(() => /Running \(\d\)/.test(page.text()), 'agents list')
    const v = page.text()
    assert.match(v, /Running \(4\)/, 'count over all levels')
    // the hub passed parent through, and only where one is known
    assert.equal(page.run('agents.filter(function (a) { return a.parent; }).map(function (a) { return a.aid + ">" + a.parent; }).sort().join()'), 'toolu_fin>toolu_root,toolu_grand>toolu_kid,toolu_kid>toolu_root')
    // nesting: root row, then its atree holding the child, whose atree holds the grandchild
    const root = v.indexOf('data-agent="toolu_root"'), kid = v.indexOf('data-agent="toolu_kid"'), grand = v.indexOf('data-agent="toolu_grand"'), orph = v.indexOf('data-agent="toolu_orph"')
    assert.ok(root >= 0 && root < kid && kid < grand, 'parent before child before grandchild')
    const depth = i => (v.slice(0, i).match(/<div[ >]/g) || []).length - (v.slice(0, i).match(/<\/div>/g) || []).length     // open wrappers at that point
    assert.deepEqual([root, kid, grand, orph].map(depth), [0, 1, 2, 0], 'one nesting level per generation; the orphan (parent not in the list) is top level')
    // last action: running agents only
    assert.match(v, /class="sub mono">Read lib\/kid\.js/)
    assert.match(v, /class="sub mono">Grep needle/)
    assert.doesNotMatch(v, /finished-last/, 'a finished agent shows no last action')
    // finished: one "done (N)" row per level, closed (rows hidden) until tapped
    assert.match(v, /data-grp="adone:toolu_root"[^>]*>&#9656; done \(1\)</, 'Plan is folded under its parent')
    assert.match(v, /data-grp="adone:"[^>]*>&#9656; done \(1\)</, 'Oldie is folded at the top level')
    assert.match(v, /<div class="adonebody" hidden>/)
    // one line per agent: type, status, elapsed
    assert.match(v, /data-agent="toolu_kid"[^>]*><div class="name">Explore<\/div><span class="chip st-running">running<\/span><span class="sub el">started \d\d:\d\d &middot; \d+ s</)
    // open the top-level "done" row
    page.els.view.fire('click', tap('data-grp', 'adone:'))
    const v2 = page.text()
    assert.match(v2, /data-grp="adone:"[^>]*>&#9662; done \(1\)</)
    assert.match(v2, /<div class="adonebody">[^]*data-agent="toolu_old"/)
    // the bar of the session view keeps counting running agents over all levels
    page.go('#/peer/pc%2Fdev')
    await until(() => page.text().includes('data-agents="1"'), 'bar')
    assert.match(page.text(), /<b>4 agents running<\/b> &middot; 6 recent/)
  } finally { await h.stop() }
})

test('agents page: a finished parent with a running child stays visible; events without parent render flat; cyclic parents do not loop; deep chains stop indenting; labels are escaped', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const page = openPage(h.phoneUrl)
    const mk = (aid, extra = {}) => ({ aid, atype: aid, name: '', text: '', status: 'running', t0: Date.now(), duration_ms: 1000, last_line: 'doing ' + aid, ...extra })
    const render = list => { page.run(`agents = ${JSON.stringify(list)}`); return page.run('agentTree(agents)') }
    let t = render([mk('P', { status: 'done' }), mk('C', { parent: 'P' }), mk('Q', { status: 'done' })])
    assert.match(t.shown, /data-agent="P"[\s\S]*<div class="atree">[\s\S]*data-agent="C"/)
    assert.doesNotMatch(t.shown, /data-agent="Q"/)
    assert.match(t.done, /done \(1\)/)
    assert.doesNotMatch(t.shown.match(/data-agent="P".*?<\/button>/s)[0], /doing P/, 'finished: no last action')
    t = render([mk('A'), mk('B')])
    assert.doesNotMatch(t.shown, /atree/)
    assert.equal(t.done, '')
    t = render([mk('X', { parent: 'Y' }), mk('Y', { parent: 'X' })])
    assert.equal((t.shown.match(/data-agent="X"/g) || []).length, 1)
    assert.equal((t.shown.match(/data-agent="Y"/g) || []).length, 1)
    const chain = Array.from({ length: 12 }, (_, i) => mk('n' + i, i ? { parent: 'n' + (i - 1) } : {}))
    t = render(chain)
    assert.equal((t.shown.match(/data-agent=/g) || []).length, 12)
    assert.ok((t.shown.match(/<div class="atree">/g) || []).length < 11)
    t = render([mk('<b>', { atype: '<img onerror=x>' })])
    assert.doesNotMatch(t.shown, /<img|<b>/)
  } finally { await h.stop() }
})

test('agents page: styles keep the tree inside the phone width (no horizontal scroll)', () => {
  const css = chatAppCss()
  assert.match(css, /\.atree\{margin-left:14px;[^}]*min-width:0\}/)
  assert.match(css, /\.acard\.arow\{[^}]*flex-wrap:wrap/)
  assert.match(css, /.arow,.atree,.adone,.adonebody{min-width:0;max-width:100%}/)
  assert.match(css, /html,body\{max-width:100vw;overflow-x:hidden\}/)
})

test('watcher: the parent is also sent as its own link event when it is in the start event, so a hub that already holds the start event learns it', () => {
  const L = layout()
  L.mainUse('toolu_top')
  L.agent('a1', { agentType: 'builder', toolUseId: 'toolu_top' })
  L.subUse('a1', 'toolu_kid')
  L.agent('a2', { agentType: 'Explore', toolUseId: 'toolu_kid' })
  const w = createSubagentWatcher({ locate: () => L.main, now: () => Date.now() })
  const first = w.poll()
  const start = first.find(e => e.ph === 'start' && e.sub === 'a2')
  assert.equal(start.parent, 'toolu_top', 'parent is in the start event')
  const link = first.filter(e => e.ph === 'link' && e.sub === 'a2')
  assert.equal(link.length, 1)
  assert.equal(link[0].parent, start.parent)
  assert.equal(link[0].aid, start.aid)
  assert.match(link[0].id, /^sub:a2:parent/)
  assert.notEqual(link[0].id, start.id, 'its own id, so a ring that dropped the start event as a duplicate still stores it')
  assert.equal(first.filter(e => e.ph === 'link' && e.sub === 'a1').length, 0, 'a main-owned agent has no parent: no link')
  assert.deepEqual(w.poll().filter(e => e.ph === 'link'), [], 'sent once')

  // the hub side: a ring that had the start event (without parent) before, folds the link event into the parent
  const stripped = { ...start }
  delete stripped.parent
  const folded = foldAgents([{ seq: 1, ...stripped }, { seq: 2, ...link[0] }, { seq: 3, ...first.find(e => e.ph === 'start' && e.sub === 'a1') }])
  assert.equal(folded.find(a => a.sub === 'a2').parent, 'toolu_top')
})
