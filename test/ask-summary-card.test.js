// The phone ask card (hub/chat.js askCard) no longer renders the AI summary block, even when ask.ai is present.
// The page script runs against a minimal DOM shim, like test/mobile-ask-ux-b-ui.test.js but without a hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs, chatAppCss } from '../hub/chat.js'

const el = () => ({ innerHTML: '', textContent: '', className: '', hidden: false, value: '', style: {}, listeners: {}, addEventListener() {}, focus() {} })

function openPage() {
  const els = new Proxy({}, { get: (t, k) => (t[k] ??= el()) })
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: Object.assign(el(), { matchMedia: () => ({ matches: false }) }), location: { hash: '' }, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async () => new Response('{}', { status: 404 }),
  })
  vm.runInContext(chatAppJs(), ctx)
  const run = c => vm.runInContext(c, ctx)
  const card = a => {
    ctx.__ask = JSON.stringify(a)
    return run('askCard(JSON.parse(__ask))')
  }
  return { run, card }
}

const ask = (o = {}) => ({
  ask_id: 'ask_1', kind: 'ask', status: 'open', from: 'pc/dev', from_node: 'pc', from_session: 'dev', from_role: 'main',
  question: 'Which branch?', options: ['a', 'b'], priority: 'normal', context: ['c1'], created_at: 0, expires_at: 0, ...o,
})

const clean = h => h.replace(/<span class="dgb askage">[^<]*<\/span>/, '')

test('a snapshot of the card without an AI summary', () => {
  const { card } = openPage()
  assert.equal(clean(card(ask())), '<div class="askc" data-askcard="ask_1"><div class="askh"><span class="achip k4"><i></i><span>pc/dev</span></span><span class="dgb asktag">main</span></div><div class="askq">Which branch?</div><div class="askctx">c1</div><div class="askopts abc"><button class="startbtn" type="button" data-askopt="ask_1|0">a</button><button class="startbtn" type="button" data-askopt="ask_1|1">b</button></div><textarea class="field" rows="2" maxlength="2000" placeholder="Your answer" data-asktext="ask_1"></textarea><div class="askopts"><button class="startbtn" type="button" data-asksend="ask_1">Send</button><button class="startbtn alt" type="button" data-askback="ask_1">Ask back</button></div></div>')
})

test('ask.ai is ignored: the card is byte-identical and never shows ai-sum markup', () => {
  const { card } = openPage()
  const plain = card(ask())
  for (const ai of [undefined, null, 'x', ['x'],
    { summary: ['first line', 'second line'], risk: 'high', unrated: false, model: 'm', ms: 5 },
    { summary: ['x'], risk: 'low', unrated: true }]) {
    const h = card(ask({ ai }))
    assert.equal(h, plain)
    assert.ok(!h.includes('ai-sum'))
    assert.ok(!h.includes('ai-line'))
    assert.ok(!h.includes('AI summary'))
  }
})

test('askTimeSig ignores ask.ai', () => {
  const { run } = openPage()
  const set = s => run(`asks.list = ${JSON.stringify(s)}`)
  set([ask()])
  const before = run('askTimeSig()')
  set([ask({ ai: { risk: 'high', summary: ['x'] } })])
  assert.equal(run('askTimeSig()'), before)
  set([ask({ ai: { risk: 'low', summary: ['x'], unrated: true } })])
  assert.equal(run('askTimeSig()'), before)
})

test('the CSS no longer carries the ai-sum / ai-line rules', () => {
  const css = chatAppCss()
  assert.ok(!/\.ai-sum\b/.test(css))
  assert.ok(!/\.ai-line\b/.test(css))
})
