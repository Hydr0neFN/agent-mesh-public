// Regression tests for the round-4 panel findings:
//   R7.F6   a live session's name is not re-registered with its (public) session id alone
//   R7.F5   a read whose response never arrived does not consume the message
//   R7.F4   merge moves messages in every state, so reply/status on an already-read one work
//   R7.F3   cf arguments (JSON with & | < > % ^ ") reach the program unchanged through a .cmd shim
//   R7.F11  % in a .cmd postman argument is not expanded by cmd.exe
//   R7.F12  MESH_CLAUDE_BIN given as a path without extension finds the .exe/.cmd next to it
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startHub, stubIdentify } from '../helpers.js'
import { defaultRunner } from '../../lib/failover.js'
import { createPostman, resolveClaudeCommand } from '../../lib/postman.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const hdr = (tok, sid) => ({ 'x-mesh-token': tok, 'x-mesh-session-id': sid })
const reg = (h, node, session, session_id, extra = {}, headers) => h.call(node, 'POST', '/v1/register', { session, session_id, ...extra }, headers)
const send = (h, node, from, tok, sid, to, text) => h.call(node, 'POST', '/v1/send', { from_session: from, to, text }, hdr(tok, sid))

test('R7.F6 a live session cannot be re-registered with its public session id; its own token can', async () => {
  const h = await startHub()
  try {
    const a = (await reg(h, 'mac', 'alice', 'A1')).body
    const v = (await reg(h, 'pc', 'victim', 'V-sess-id')).body
    const poll = h.call('pc', 'GET', '/v1/pointers?session=victim&wait=20', undefined, hdr(v.token, 'V-sess-id'))
    const { msg_id } = (await send(h, 'mac', 'alice', a.token, 'A1', 'pc/victim', 'private body')).body
    await poll
    const sid = (await h.call('pc', 'GET', '/v1/peers')).body.peers.find(p => p.address === 'pc/victim').session_id
    assert.equal(sid, 'V-sess-id', 'the session id stays visible in /v1/peers (mesh_peers contract)')
    const steal = await reg(h, 'pc', 'victim', sid)
    assert.equal(steal.status, 409)
    assert.equal(steal.body.token, undefined)
    const bad = await reg(h, 'pc', 'victim', sid, {}, hdr('wrong', sid))
    assert.equal(bad.status, 409)
    const vic = await h.call('pc', 'POST', '/v1/read', { session: 'victim', msg_id }, hdr(v.token, 'V-sess-id'))
    assert.equal(vic.status, 200, 'the victim still holds its token')
    assert.equal(vic.body.message.text, 'private body')
    const own = await reg(h, 'pc', 'victim', sid, {}, hdr(v.token, sid))
    assert.equal(own.status, 200)
    assert.ok(own.body.token && own.body.token !== v.token)
  } finally { await h.stop() }
})

test('R7.F6 a restart of the same session id needs no token once its poll connection dropped or it closed cleanly', async () => {
  const h = await startHub()
  try {
    const v = (await reg(h, 'pc', 'victim', 'V1')).body
    const u = new URL(h.url)
    // a parked poll whose client dies (process killed): the hub sees the connection drop
    const s = net.connect(+u.port, u.hostname)
    await new Promise(r => s.on('connect', r))
    s.write(`GET /v1/pointers?session=victim&wait=20 HTTP/1.1\r\nHost: x\r\nx-test-node: pc\r\nx-mesh-token: ${v.token}\r\nx-mesh-session-id: V1\r\n\r\n`)
    await sleep(300)
    s.destroy()
    await sleep(300)
    const again = await reg(h, 'pc', 'victim', 'V1')
    assert.equal(again.status, 200, 'crash + immediate restart')
    await h.call('pc', 'POST', '/v1/unregister', { session: 'victim' }, hdr(again.body.token, 'V1'))
    const third = await reg(h, 'pc', 'victim', 'V1')
    assert.equal(third.status, 200, 'restart after a clean close')
  } finally { await h.stop() }
})

test('R7.F5 a read whose response was never delivered leaves the message readable', async () => {
  // The connection dies while the hub writes the response: a request carrying x-test-drop gets its
  // socket destroyed right after the response was handed over, with a backlog still unflushed.
  const identify = ctx => {
    if (ctx.req.headers['x-test-drop']) {
      const res = ctx.req.socket._httpMessage
      const end = res.end.bind(res)
      res.end = (...a) => {
        ctx.req.socket.write(Buffer.alloc(32 << 20))    // a backlog the socket cannot flush at once
        const r = end(...a)
        ctx.req.socket.destroy()
        return r
      }
    }
    return stubIdentify(ctx)
  }
  const h = await startHub({ identify })
  try {
    const a = (await reg(h, 'mac', 'alice', 'A1')).body
    const b = (await reg(h, 'pc', 'bob', 'B1')).body
    const { msg_id } = (await send(h, 'mac', 'alice', a.token, 'A1', 'pc/bob', 'the body')).body
    await h.call('pc', 'POST', '/v1/read', { session: 'bob', msg_id }, { ...hdr(b.token, 'B1'), 'x-test-drop': '1' }).then(() => assert.fail('the connection should have died'), () => {})
    await sleep(200)
    const st = await h.call('mac', 'GET', `/v1/status?session=alice&msg_id=${msg_id}`, undefined, hdr(a.token, 'A1'))
    assert.notEqual(st.body.state, 'read')
    const retry = await h.call('pc', 'POST', '/v1/read', { session: 'bob', msg_id }, hdr(b.token, 'B1'))
    assert.equal(retry.status, 200)
    assert.equal(retry.body.message.text, 'the body')
    await sleep(100)
    const after = await h.call('mac', 'GET', `/v1/status?session=alice&msg_id=${msg_id}`, undefined, hdr(a.token, 'A1'))
    assert.equal(after.body.state, 'read', 'a delivered read does mark the message read')
    assert.equal(after.body.read_by_session_id, 'B1')
  } finally { await h.stop() }
})

test('R7.F4 merge moves already-read messages too: reply and status work from the merged name', async () => {
  const h = await startHub()
  try {
    const a = (await reg(h, 'mac', 'alice', 'A1')).body
    const fb = (await reg(h, 'pc', 'proj-abcdef12', 'S1', { derived: true })).body
    const { msg_id } = (await send(h, 'mac', 'alice', a.token, 'A1', 'pc/proj-abcdef12', 'question')).body
    const pending = (await send(h, 'mac', 'alice', a.token, 'A1', 'pc/proj-abcdef12', 'second')).body.msg_id
    assert.equal((await h.call('pc', 'POST', '/v1/read', { session: 'proj-abcdef12', msg_id }, hdr(fb.token, 'S1'))).status, 200)
    const pr = (await reg(h, 'pc', 'proj', 'S1', { derived: true })).body
    const mg = await h.call('pc', 'POST', '/v1/merge', { session: 'proj', from: 'proj-abcdef12', from_token: fb.token }, hdr(pr.token, 'S1'))
    assert.equal(mg.status, 200)
    assert.equal(mg.body.moved, 1, 'moved counts pending messages only')
    const rp = await h.call('pc', 'POST', '/v1/reply', { session: 'proj', msg_id, text: 'answer' }, hdr(pr.token, 'S1'))
    assert.equal(rp.status, 200)
    const st = await h.call('pc', 'GET', `/v1/status?session=proj&msg_id=${msg_id}`, undefined, hdr(pr.token, 'S1'))
    assert.equal(st.status, 200)
    assert.equal(st.body.state, 'read')
    const rd = await h.call('pc', 'POST', '/v1/read', { session: 'proj', msg_id: pending }, hdr(pr.token, 'S1'))
    assert.equal(rd.body.message.text, 'second')
  } finally { await h.stop() }
})

const win = { skip: process.platform !== 'win32' }

test('R7.F3 cf arguments with cmd.exe metacharacters arrive unchanged through a .cmd shim', win, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-cf-'))
  fs.writeFileSync(path.join(dir, 'echo.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
  fs.writeFileSync(path.join(dir, 'cf.cmd'), '@ECHO off\r\nnode "%~dp0echo.js" %*\r\n')
  const oldPath = process.env.PATH
  process.env.PATH = dir + ';' + oldPath
  try {
    const services = ['http://localhost:1', 'http://x/?a=1&b=2', 'http://x/?q=1&echo INJECTED&', 'x|y<z>w', '%PATH% !PATH! ^caret', 'quote"in"side', 'trailing\\', '(paren) a,b;c']
    for (const service of services) {
      const body = JSON.stringify({ config: { ingress: [{ hostname: 'a.example', service }] } })
      const r = defaultRunner('cf', ['tunnels', 'config', 'update', 'T', '--body', body])
      assert.equal(r.code, 0, `${service}: ${r.stderr}`)
      assert.deepEqual(JSON.parse(r.stdout.trim().split('\n')[0]), ['tunnels', 'config', 'update', 'T', '--body', body], service)
    }
  } finally { process.env.PATH = oldPath; fs.rmSync(dir, { recursive: true, force: true }) }
})

test('R7.F11 % in a postman argument is not expanded by cmd.exe', win, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'f11-'))
  const binDir = path.join(root, 'bin'); fs.mkdirSync(binDir)
  const out = path.join(root, 'argv.json')
  fs.writeFileSync(path.join(binDir, 'rec.js'), 'require("fs").writeFileSync(process.env.F11_OUT, JSON.stringify(process.argv.slice(2)))')
  fs.writeFileSync(path.join(binDir, 'claude.cmd'), '@ECHO off\r\nnode "%~dp0rec.js" %*\r\n')
  const dir = path.join(root, 'pm-%OS%-^x')
  try {
    const pm = createPostman({ bin: path.join(binDir, 'claude.cmd'), socket: '/tmp/f11.sock', dir, env: { ...process.env, F11_OUT: out }, timeoutMs: 20000, haikuFallback: true })
    await pm.notify({ kind: 'message', msg_id: 'abc123', from: 'mac/alice', trust: 'ask-human' })
    const argv = JSON.parse(fs.readFileSync(out, 'utf8'))
    assert.equal(argv[argv.indexOf('--mcp-config') + 1], path.join(dir, 'postman-mcp.json'))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('R7.F12 MESH_CLAUDE_BIN without extension: the .exe/.cmd/.bat next to it is used on Windows', () => {
  const files = new Set(['C:\\npm\\claude', 'C:\\npm\\claude.cmd'])
  const exists = p => files.has(p)
  assert.deepEqual(resolveClaudeCommand('C:\\npm\\claude', { platform: 'win32', exists }), { command: 'C:\\npm\\claude.cmd', prefix: [], shell: true })
  files.add('C:\\npm\\claude.exe')
  assert.equal(resolveClaudeCommand('C:\\npm\\claude', { platform: 'win32', exists }).command, 'C:\\npm\\claude.exe')
  assert.equal(resolveClaudeCommand('C:\\npm\\claude.cmd', { platform: 'win32', exists }).command, 'C:\\npm\\claude.cmd')
  assert.equal(resolveClaudeCommand('/usr/bin/claude', { platform: 'linux', exists }).command, '/usr/bin/claude')
})
