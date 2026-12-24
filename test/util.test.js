import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sanitizeFilename, sanitizeFilenames, sanitizeSessionName, parseAddress } from '../lib/util.js'
import { startHub, tmpDir } from './helpers.js'

const MESH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'mesh.js')
const run = promisify(execFile)

test('sanitizeFilename', () => {
  assert.equal(sanitizeFilename('report.pdf'), 'report.pdf')
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd')
  assert.equal(sanitizeFilename('C:\\Windows\\system32\\cmd.exe'), 'cmd.exe')
  assert.equal(sanitizeFilename('nul'), '_nul')
  assert.equal(sanitizeFilename('COM1.txt'), '_COM1.txt')
  assert.equal(sanitizeFilename('..'), 'file')
  assert.equal(sanitizeFilename(''), 'file')
  assert.equal(sanitizeFilename('a\u0000b\nc'), 'a_b_c')
  assert.equal(sanitizeFilename('x\u202eexe.txt'), 'xexe.txt')
  const long = sanitizeFilename('a'.repeat(300) + '.json')
  assert.equal(long.length, 100)
  assert.ok(long.endsWith('.json'))
  assert.deepEqual(sanitizeFilenames(['A.txt', 'a.txt', 'a.txt']), ['A.txt', 'a-1.txt', 'a-2.txt'])
})

test('session names and addresses', () => {
  assert.equal(sanitizeSessionName('My PC-123!'), 'My-PC-123-')
  assert.equal(sanitizeSessionName('...'), 'session')
  assert.deepEqual(parseAddress('Mac/build.1'), { node: 'mac', session: 'build.1' })
  assert.equal(parseAddress('mac'), null)
  assert.equal(parseAddress('mac/a/b'), null)
  assert.equal(parseAddress('/x'), null)
})

test('cli: mesh peers and mesh send talk to the hub', async () => {
  const h = await startHub()
  try {
    await h.call('pc', 'POST', '/v1/register', { session: 'dev' })
    const env = { ...process.env, MESH_HUB_URL: h.url, MESH_HOME: tmpDir() }
    // the CLI sends no test header, so the stub identifies it as node "pc"
    const peers = await run(process.execPath, [MESH, 'peers'], { env })
    assert.match(peers.stdout, /you are pc/)
    assert.match(peers.stdout, /pc\/dev/)
    const sent = await run(process.execPath, [MESH, 'send', 'pc/dev', 'hello', 'from', 'cli'], { env })
    assert.match(sent.stdout, /queued \w+ for pc\/dev/)
    const [m] = (await h.call('pc', 'GET', '/v1/inbox?session=dev')).body.messages
    assert.equal(m.text, 'hello from cli')
    assert.equal(m.from_session, '')
    await assert.rejects(run(process.execPath, [MESH, "send", "ghost/x", "hi"], { env }), /allowlist/)
  } finally { await h.stop() }
})
