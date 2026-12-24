// Identity Phase B, sub-phase B2, row 9 (postman unit): with duplicate display names the postman wakes a session
// through its own uds address, never through the shared name. Row 9.3 is covered by 8.9 in identity-b-flow.test.js.
// Written from the phase B2/B3 test plan.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { tmpDir } from './helpers.js'
import { createPostman } from '../lib/postman.js'

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'regression', 'fixtures')
const SID_A = '11111111-1111-4111-8111-111111111111'
const SID_B = '22222222-2222-4222-8222-222222222222'

// A stand-in for child_process.spawn: `script(args, input)` -> { code, stdout }.
function fakeSpawn(script) {
  const calls = []
  const impl = (cmd, args) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {}
    let input = ''
    child.stdin.on('data', d => { input += d })
    child.stdin.on('finish', () => setImmediate(() => {
      const r = script(args, input)
      calls.push({ args, input, ...r })
      child.stdout.end(r.stdout ?? '')
      setImmediate(() => child.emit('close', r.code ?? 0))
    }))
    return child
  }
  return { impl, calls }
}

const agents = JSON.stringify([{ sessionId: SID_A, name: 'AgentMesh6' }, { sessionId: SID_B, name: 'AgentMesh6' }])
function postman(script) {
  const sp = fakeSpawn((args, input) => (args[0] === 'agents' ? { code: 0, stdout: agents } : script(args, input)))
  const lines = []
  const pm = createPostman({ direct: false, haikuFallback: true, bin: 'no-such-claude-bin', socket: () => '\\\\.\\pipe\\LOCAL\\cc-msg-1', sessionId: () => SID_B, dir: tmpDir('mesh-b2-pm-'), spawnImpl: sp.impl, logger: m => lines.push(m) })
  return { sp, lines, pm }
}

test('B2 9.1 two live Claude sessions share the display name: the postman uses the uds pipe address, never the name', async () => {
  // postman-ok-pipe.jsonl is a SendMessage success to uds://./pipe/LOCAL/cc-msg-1
  const ok = fs.readFileSync(path.join(FIX, 'postman-ok-pipe.jsonl'), 'utf8')
  const { sp, lines, pm } = postman(() => ({ code: 0, stdout: ok }))
  const v = await pm.notify({ kind: 'message', msg_id: 'mvb2wake01', from: 'phone/mobile', trust: 'auto' })
  assert.equal(v, true, lines.join('\n'))
  assert.ok(lines.some(l => /delivered via uds/.test(l)), lines.join('\n'))
  const sent = sp.calls.filter(c => c.args.includes('haiku'))
  assert.equal(sent.length, 1)
  assert.ok(sent[0].input.includes('uds://./pipe/LOCAL/cc-msg-1'))
  assert.ok(!sent.some(c => c.input.includes('AgentMesh6')), 'the shared display name is never an address')
})

test('B2 9.2 uds fails and the display name is shared: no name fallback, verdict false', async () => {
  const { sp, lines, pm } = postman(() => ({ code: 0, stdout: '' }))
  const v = await pm.notify({ kind: 'message', msg_id: 'mvb2wake02', from: 'phone/mobile', trust: 'auto' })
  assert.equal(v, false, lines.join('\n'))
  const sent = sp.calls.filter(c => c.args.includes('haiku'))
  assert.equal(sent.length, 1, 'only the uds attempt')
  assert.ok(!sent.some(c => c.input.includes('AgentMesh6')), 'no name fallback')
  // the failure line reads "... not delivered via uds: ...", so only a success line (no "not ") counts
  assert.ok(!lines.some(l => /(?<!not )delivered via/.test(l)), lines.join('\n'))
})
