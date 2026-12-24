// The phone page's home screen (the one-row "Older sessions" layout), the running-subagent chips above the composer, the
// "limited" session status and the wrapping rules. The page script runs against a DOM shim and a scripted fake hub.
// The shim cannot lay out, so wrapping and contrast are checked on the CSS text.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs, chatAppCss } from '../hub/chat.js'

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

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
function openPage({ remote = true, routes }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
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
  return { els, calls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, hash: () => location.hash, chips: () => els.agentchips.innerHTML }
}

const HOUR = 3600 * 1000
// the machines and sessions of a fake hub; `state` is mutable
function hubOf(state = {}) {
  const s = {
    machines: [{ node: 'pc', online: true }, { node: 'sleepy', online: false }],
    peers: [], sessions: {}, threads: [], thread: [], agents: [], ...state,
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: s.threads })
      case '/v1/chat/sessions': return json(200, { sessions: s.sessions })
      case '/v1/chat/thread': return json(200, { entries: s.thread })
      case '/v1/chat/activity': return json(200, { events: [], status: s.activityStatus ?? null })
      case '/v1/chat/agents': return json(200, { agents: s.agents })
      case '/v1/agentd/machines': return json(200, { machines: s.machines })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      default: return undefined
    }
  }
  return { s, routes }
}
const peerRows = () => {
  const now = Date.now()
  return [
    { address: 'pc/live', node: 'pc', session: 'live', online: true, last_seen: now },
    { address: 'pc/pin', node: 'pc', session: 'pin', online: true, last_seen: now - 1000 },
    { address: 'pc/old1', node: 'pc', session: 'old1', online: false, last_seen: now - 1 * HOUR },
    { address: 'pc/old2', node: 'pc', session: 'old2', online: false, last_seen: now - 30 * HOUR },
  ]
}
const at = (text, s) => text.indexOf(s)

test('home order: + New session, (Pinned), Online, ONE Older sessions row (count + latest time, no Offline section)', async () => {
  const { routes } = hubOf({ peers: peerRows() })
  const page = openPage({ routes })
  page.run("creds.pins = ['pc/pin']")
  await until(() => page.text().includes('data-older="1"'), 'list')
  const v = page.text()
  const order = ['data-new="1"', '<h2>Pinned</h2>', '<h2>Online (1)</h2>', 'data-older="1"']
  const idx = order.map(s => at(v, s))
  assert.ok(idx.every(i => i >= 0), `all parts present: ${idx}`)
  assert.deepEqual([...idx].sort((a, b) => a - b), idx, 'in the owner\'s order')
  assert.doesNotMatch(v, /<h2>Offline/)
  assert.doesNotMatch(v, /data-peer="pc\/old[12]"/, 'offline sessions are only on #/older')
  assert.match(v, /Older sessions \(2\) &rsaquo;<\/div><div class="sub">latest 1 h ago</)
  page.els.view.fire('click', tap('data-older', '1'))
  await until(() => page.text().includes('data-peer="pc/old1"'), 'older page')
  assert.match(page.text(), /pc\/old1".*pc\/old2"/s)
  assert.doesNotMatch(page.text(), /data-peer="pc\/live"/)
})

// ---- the agent tree ---------------------------------------------------------------------------------------------

const AG = n => Array.from({ length: n }, (_, i) => ({ aid: `toolu_${i}`, name: `worker-${i}`, atype: 'builder', text: `task ${i} <b>x</b>`, status: 'running', t0: 1000 + i, duration_ms: 5000, sub: `s${i}` }))

test('tree: the running subagents sit in the composer container as rows (name, description, stable colour class); finished ones and an empty list hide the strip', async () => {
  const { s, routes } = hubOf({ peers: peerRows(), agents: [...AG(3), { aid: 'old', name: 'finished', status: 'done', t0: 1 }] })
  const html = chatPage()
  assert.match(html, /<form id="composer" hidden>\s*<div id="dock" hidden>[\s\S]*?<div id="agentchips" hidden><\/div><\/div>\s*<\/div>\s*<div id="ctxmeter"/, 'inside the composer dock, above the textarea, the meter after it')
  assert.ok(html.indexOf('id="agentchips"') < html.indexOf('<textarea id="input"'))

  const page = openPage({ remote: false, routes })
  await until(() => page.text().includes('data-peer="pc/live"'), 'list')
  page.go('#/peer/pc%2Flive')
  await until(() => page.chips().includes('data-agent="toolu_0"'), 'tree')
  assert.equal(page.els.agentchips.hidden, false)
  assert.equal(page.els.composer.hidden, false)
  const rows = [...page.chips().matchAll(/<button class="atr k(\d) d0" type="button" data-agent="([^"]+)" title="([^"]*)"><i><\/i><b>([^<]*)<\/b><span class="adesc">([^<]*)<\/span><\/button>/g)]
  assert.equal(rows.length, 3, 'only the running ones')
  assert.deepEqual(rows.map(m => m[2]), ['toolu_0', 'toolu_1', 'toolu_2'])
  assert.equal(rows[0][4], 'worker-0', 'the name, not the type')
  assert.equal(rows[0][5], 'task 0 &lt;b&gt;x&lt;/b&gt;', 'the description, escaped')
  assert.doesNotMatch(page.chips(), /<b>x|style=|finished|data-agents/)
  for (const m of rows) assert.equal(Number(m[1]), page.run(`agentHue(${JSON.stringify(m[2])})`), 'the colour comes from the id')
  const hues = new Set(Array.from({ length: 40 }, (_, i) => page.run(`agentHue('toolu_${i}')`)))
  assert.equal(hues.size, 6, 'all six hues are used')
  assert.equal(page.run("agentHue('x1')"), page.run("agentHue('x1')"), 'stable')

  // a row opens that agent's feed
  page.els.agentchips.fire('click', tap('data-agent', 'toolu_1'))
  assert.equal(page.hash(), '#/peer/pc%2Flive/agent/toolu_1')
  assert.equal(page.els.composer.hidden, true)
  assert.equal(page.chips(), '', 'no strip inside the agents screens')

  // none running: hidden
  page.go('#/peer/pc%2Flive')
  s.agents = s.agents.map(a => ({ ...a, status: 'done' }))
  await page.run('lastSig = ""; tick()')
  await until(() => page.els.agentchips.hidden === true, 'hidden')
  assert.equal(page.chips(), '')
})

test('tree: a long list shows the first 5 top-level rows and the rest counted in "+N", which opens the agents list', async () => {
  const { routes } = hubOf({ peers: peerRows(), agents: AG(15) })
  const page = openPage({ remote: false, routes })
  await until(() => page.text().includes('data-peer="pc/live"'), 'list')
  page.go('#/peer/pc%2Flive')
  await until(() => page.chips().includes('toolu_0'), 'tree')
  assert.equal((page.chips().match(/data-agent="/g) || []).length, 5)
  assert.match(page.chips(), /<button class="atr more" type="button" data-agents="1">\+10<\/button>$/)
  page.els.agentchips.fire('click', tap('data-agents', '1'))
  assert.equal(page.hash(), '#/peer/pc%2Flive/agents', '+N opens the agents list')
})

// ---- the "limited" status --------------------------------------------------------------------------------

function limitTime() { const d = new Date(); d.setHours(23, 10, 0, 0); return d.getTime() }

test('limited: the list row says "Queued · sends 23:10" (amber chip) instead of idle/busy', async () => {
  const lim = limitTime()
  const { routes } = hubOf({ peers: peerRows(), sessions: { 'pc/live': { status: 'limited', limit_resets_at: lim, activity_at: Date.now() }, 'pc/pin': { status: 'idle', activity_at: 1 } } })
  const page = openPage({ remote: false, routes })
  await until(() => page.text().includes('data-peer="pc/live"'), 'list')
  const live = page.text().slice(at(page.text(), 'data-peer="pc/live"'))
  assert.match(live.slice(0, live.indexOf('</button>')), /<span class="chip lim">Queued · sends 23:10<\/span>/)
  assert.doesNotMatch(live.slice(0, live.indexOf('</button>')), />limited</)
  const pin = page.text().slice(at(page.text(), 'data-peer="pc/pin"'))
  assert.match(pin.slice(0, pin.indexOf('</button>')), /<span class="chip">idle<\/span>/, 'other statuses are unchanged')
  assert.doesNotMatch(page.text().slice(0, at(page.text(), 'data-peer="pc/live"')), /undefined/)
})

test('limited: title line "limit until 23:10", and unread outgoing bubbles get a muted "Queued · sends 23:10" line (read ones, incoming ones and other sessions do not)', async () => {
  const lim = limitTime()
  const now = Date.now()
  const thread = [
    { id: 'a', dir: 'in', text: 'hello', at: now - 5000 },
    { id: 'b', dir: 'out', text: 'please continue', at: now - 4000, state: 'notified' },
    { id: 'c', dir: 'out', text: 'seen one', at: now - 3000, state: 'read' },
    { id: 'd', dir: 'out', text: 'queued one', at: now - 2000, state: 'queued' },
    { id: 'e', dir: 'out', text: 'failed one', at: now - 1000, state: 'undelivered' },
  ]
  const { s, routes } = hubOf({ peers: peerRows(), thread, sessions: { 'pc/live': { status: 'limited', limit_resets_at: lim } } })
  const page = openPage({ remote: false, routes })
  await until(() => page.text().includes('data-peer="pc/live"'), 'list')
  page.go('#/peer/pc%2Flive')
  await until(() => page.text().includes('please continue'), 'thread')
  assert.match(page.els.title.innerHTML, /live<small>pc &middot; online &middot; limit until 23:10<\/small>/)
  assert.equal((page.text().match(/class="meta out lim">Queued · sends 23:10</g) || []).length, 2, 'notified + queued')
  const t = page.text()
  assert.ok(t.indexOf('please continue') < t.indexOf('meta out lim') && t.indexOf('meta out lim') < t.indexOf('seen one'), 'the line sits under its own bubble')
  assert.match(t, /seen one<\/div><div class="meta out">[^<]*&middot; <span class="ok">read<\/span><\/div><div class="bubble out">queued one/, 'a read bubble has no queued line')
  assert.match(t, /failed one<\/div><div class="meta out">[^<]*&middot; <span class="bad">undelivered<\/span><\/div>(?!<div class="meta out lim")/)

  // the limit is over: plain thread again
  s.sessions = { 'pc/live': { status: 'idle' } }
  await page.run('lastSig = ""; tick()')
  await until(() => !page.text().includes('meta out lim'), 'no queued lines')
  assert.doesNotMatch(page.els.title.innerHTML, /usage limit|limit until/)
})

test('limited: the live status (activity / stream) works the same, and an unknown reset time is said plainly', async () => {
  const { routes } = hubOf({ peers: peerRows(), thread: [{ id: 'b', dir: 'out', text: 'hi', at: Date.now(), state: 'notified' }], activityStatus: 'limited' })
  const page = openPage({ remote: false, routes })
  await until(() => page.text().includes('data-peer="pc/live"'), 'list')
  page.go('#/peer/pc%2Flive')
  await until(() => page.text().includes('meta out lim'), 'queued line')
  assert.match(page.text(), /Queued · sends when the limit resets/)
  assert.match(page.els.title.innerHTML, /usage limit<\/small>/)
  page.run("handleFrame('event: status\\ndata: {\"status\":\"limited\",\"limit_resets_at\":" + limitTime() + "}')")
  page.run('renderPeer()')
  assert.match(page.text(), /Queued · sends 23:10/)
  assert.match(page.els.title.innerHTML, /limit until 23:10/)
})

// ---- wrapping and colours (CSS text: the shim cannot lay out) ---------------------------------------------

const css = chatAppCss()
// the declarations of every rule with exactly this selector, joined
const rule = sel => { const all = [...css.matchAll(new RegExp(`(?:^|\\n|\\})${sel.replace(/[.*+?^${}()|[\]\\>]/g, '\\$&')}\\{([^}]*)\\}`, 'g'))].map(m => m[1]); return all.length ? all.join(';') : null }

test('wrapping: text always wraps to the screen; only code / table blocks scroll, inside their own box; main never scrolls sideways', () => {
  const has = (sel, ...decls) => { const r = rule(sel); assert.ok(r, `rule ${sel} exists`); for (const d of decls) assert.ok(r.split(';').includes(d), `${sel} has ${d} (got ${r})`) }
  has('main', 'min-width:0', 'overflow-x:hidden')
  has('html,body', 'max-width:100vw', 'overflow-x:hidden')
  has('.msgs>*,.bubble', 'min-width:0')                                   // flex children may shrink below their content
  has('.act,.md,.foldbody,.agentsbar,.acard', 'min-width:0', 'max-width:100%')
  // the tool-call fold button is .act (margin 0 16px): 100% wide plus its margins was 32 px wider than the screen
  has('.act.fold', 'width:calc(100% - 32px)')
  has('.act,.bubble,.md,.md-p,.md-h,.md li,.md a', 'overflow-wrap:anywhere')    // long words and URLs break
  has('.md .md-pre', 'max-width:100%', 'overflow-x:auto', 'overflow-wrap:normal')
  assert.match(css, /\.md \.md-pre\{[^}]*white-space:pre[;}]/, 'code keeps its lines (and scrolls in its own box)')
  assert.match(css, /\.bubble\{max-width:85%;/)
  assert.match(css, /main\{flex:1;overflow-y:auto;/)
  assert.match(css, /\.md\{white-space:normal;overflow-wrap:anywhere\}/)
  // the remote page serves the same CSS from /chat/app.css, the tailnet page inline
  assert.ok(chatPage().includes('.md .md-pre{max-width:100%;overflow-x:auto;overflow-wrap:normal}'))
})

// WCAG contrast
const lum = hex => { const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] }
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
const hex6 = h => (h.length === 4 ? '#' + [...h.slice(1)].map(c => c + c).join('') : h)
function tokens(block) { return Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):(#[0-9a-f]{3,6})(?![0-9a-f])/g)].map(m => [m[1], hex6(m[2])])) }

test('chips: six hues with separate light and dark tokens, text contrast >= 4.5:1 in both', () => {
  const light = tokens(/\n:root\{--warn-bg[^}]*\}/.exec(css)[0])
  const dark = tokens(/@media \(prefers-color-scheme:dark\)\{:root\{--warn-bg[^}]*\}/.exec(css)[0])
  const base = tokens(/:root\{--bg:[^}]*\}/.exec(css)[0])
  const baseDark = tokens(/@media \(prefers-color-scheme:dark\)\{:root\{--bg:[^}]*\}/.exec(css)[0])
  for (const [name, t, b] of [['light', light, base], ['dark', dark, baseDark]]) {
    for (let i = 0; i < 6; i++) {
      for (const k of ['bg', 'fg', 'dot']) assert.ok(t[`k${i}-${k}`], `${name} k${i}-${k}`)
      assert.ok(contrast(t[`k${i}-fg`], t[`k${i}-bg`]) >= 4.5, `${name} hue ${i} text ${contrast(t[`k${i}-fg`], t[`k${i}-bg`]).toFixed(2)}`)
      assert.ok(contrast(t[`k${i}-dot`], t[`k${i}-bg`]) >= 1.5, `${name} hue ${i} dot is visible on the chip`)
      assert.match(css, new RegExp(`\\.achip\\.k${i}\\{background:var\\(--k${i}-bg\\);color:var\\(--k${i}-fg\\)\\}\\.achip\\.k${i} i\\{background:var\\(--k${i}-dot\\)\\}`))
    }
    assert.ok(contrast(t['warn-fg'], t['warn-bg']) >= 4.5, `${name} Queued chip`)
    assert.ok(contrast(t['warn-fg'], b.panel) >= 4.5, `${name} amber text on the panel`)
    assert.ok(contrast(t['warn-fg'], b.bg) >= 4.5, `${name} muted Queued line on the page`)
    assert.ok(contrast(b.bad, b.panel) >= 4.5, `${name} red text on the panel`)
  }
  assert.notDeepEqual(light, dark)
  // the touch size: chips are ~28 px tall, the hit area is padded
  assert.match(rule('.achip'), /min-height:28px/)
  assert.match(rule('.achip::after'), /top:-4px;bottom:-4px/)
})

test('white text on a blue fill is readable in both themes (>= 4.5:1); a select is a 44 px target', () => {
  const base = tokens(/:root\{--bg:[^}]*\}/.exec(css)[0])
  const baseDark = tokens(/@media \(prefers-color-scheme:dark\)\{:root\{--bg:[^}]*\}/.exec(css)[0])
  const fill = baseDark['accent-bg'] ?? base['accent-bg']
  for (const t of [base['accent-bg'], fill]) assert.ok(t && contrast('#ffffff', t) >= 4.5, `white on ${t}`)
  // no rule puts white or accent text colour on the lighter accent that dark mode uses for blue text
  const bad = [...css.matchAll(/([^{}\n]*)\{([^{}]*)\}/g)].filter(m => /background(-color)?:var\(--accent\)/.test(m[2]) && /color:(var\(--accent-text\)|#fff)/.test(m[2]))
  assert.deepEqual(bad.map(m => m[1]), [])
  assert.match(css, /\.bubble\.out\{[^}]*background:var\(--accent-bg\)/)
  assert.match(css, /\nselect\.field\{[^}]*appearance:none;min-height:44px;/)
})

