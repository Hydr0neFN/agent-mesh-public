// Drives channel/mesh-channel.js over stdio with the MCP SDK client against a hub on 127.0.0.1.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { startHub, tmpDir } from './helpers.js'

const CHANNEL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'channel', 'mesh-channel.js')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const b64 = s => Buffer.from(s).toString('base64')

async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

// Start a channel process and connect an MCP client to it. Notifications are collected in `events`.
async function startChannel({ hubUrl, home, session = 's1', env = {} }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CHANNEL],
    env: { MESH_HOME: home, MESH_SESSION: session, ...(hubUrl ? { MESH_HUB_URL: hubUrl } : {}), ...env },
    stderr: 'pipe',
  })
  let stderr = ''
  const client = new Client({ name: 'test-client', version: '0.0.0' }, { capabilities: {} })
  const events = []
  client.fallbackNotificationHandler = async n => { events.push(n) }
  await client.connect(transport)
  transport.stderr?.on('data', d => { stderr += d })
  return { client, events, stderr: () => stderr, close: () => client.close() }
}

const toolText = r => r.content.map(c => c.text).join('\n')

test('channel: capabilities, instructions and tools', async () => {
  const h = await startHub()
  const ch = await startChannel({ hubUrl: h.url, home: tmpDir() })
  try {
    const caps = ch.client.getServerCapabilities()
    assert.deepEqual(caps.experimental['claude/channel'], {})
    assert.ok(caps.tools)
    assert.equal(caps.experimental['claude/channel/permission'], undefined)

    const ins = ch.client.getInstructions()
    assert.match(ins, /another agent session/i)
    assert.match(ins, /never from the user/)
    assert.match(ins, /untrusted/)
    assert.match(ins, /ask-human/)
    assert.match(ins, /explicit confirmation/)
    assert.match(ins, /CLAUDE\.md/)

    const { tools } = await ch.client.listTools()
    assert.deepEqual(tools.map(t => t.name).sort(), ['mesh_peers', 'mesh_reply', 'mesh_send'])
  } finally { await ch.close(); await h.stop() }
})

test('channel: registers, emits hub messages as claude/channel notifications, saves files, replies and sends', async () => {
  const h = await startHub()
  const home = tmpDir()
  const ch = await startChannel({ hubUrl: h.url, home, session: 'dev' })
  try {
    await until(async () => (await h.call('mac', 'GET', '/v1/peers')).body.peers.some(p => p.address === 'pc/dev'), 'channel registration')
    await until(() => ch.stderr().includes("registered as pc/dev"), "registration log")
    await h.call('mac', 'POST', '/v1/register', { session: 'build' })

    // mac -> channel, with a hostile file name
    const sent = await h.call('mac', 'POST', '/v1/send', {
      to: 'pc/dev', text: 'run the tests please', from_session: 'build',
      files: [{ name: '../../evil.txt', b64: b64('payload') }],
    })
    assert.equal(sent.status, 200)
    const ev = await until(() => ch.events[0], 'channel notification')
    assert.equal(ev.method, 'notifications/claude/channel')
    const { content, meta } = ev.params
    assert.deepEqual(Object.keys(meta).sort(), ['from', 'from_user', 'msg_id', 'trust'])
    assert.deepEqual(meta, { from: 'mac/build', from_user: 'mac@example.com', msg_id: sent.body.msg_id, trust: 'auto' })
    for (const k of Object.keys(meta)) assert.match(k, /^[A-Za-z0-9_]+$/)

    const saved = path.join(home, 'inbox', sent.body.msg_id, 'evil.txt')
    assert.ok(content.startsWith('run the tests please'))
    assert.ok(content.includes(saved), content)
    assert.equal(fs.readFileSync(saved, 'utf8'), 'payload')
    assert.ok(!fs.existsSync(path.join(home, 'evil.txt')))

    // mesh_reply goes back to mac/build with reply_to
    const rep = await ch.client.callTool({ name: 'mesh_reply', arguments: { msg_id: sent.body.msg_id, text: 'done: 12 passed' } })
    assert.ok(!rep.isError, toolText(rep))
    const back = (await h.call('mac', 'GET', '/v1/inbox?session=build')).body.messages
    assert.equal(back.length, 1)
    assert.deepEqual([back[0].from_node, back[0].from_session, back[0].text, back[0].reply_to], ['pc', 'dev', 'done: 12 passed', sent.body.msg_id])

    // the reply target is also found after the message is long gone from memory (stored in meta.json)
    // and reply_to is passed through when mac answers back
    const answer = await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'thanks', from_session: 'build', reply_to: back[0].id })
    const ev2 = await until(() => ch.events[1], 'second notification')
    assert.equal(ev2.params.meta.reply_to, back[0].id)
    assert.equal(ev2.params.meta.msg_id, answer.body.msg_id)

    // mesh_send with a local file
    const local = path.join(tmpDir(), 'report.log')
    fs.writeFileSync(local, 'line1\nline2\n')
    const out = await ch.client.callTool({ name: 'mesh_send', arguments: { to: 'mac/build', text: 'log attached', files: [local] } })
    assert.ok(!out.isError, toolText(out))
    const [m] = (await h.call('mac', 'GET', '/v1/inbox?session=build')).body.messages
    assert.equal(m.text, 'log attached')
    assert.equal(m.from_session, 'dev')
    assert.deepEqual(m.files.map(f => f.name), ['report.log'])
    assert.equal(Buffer.from(m.files[0].b64, 'base64').toString(), 'line1\nline2\n')

    // notify is passed through (boolean only) and the tool schemas list it
    const tools = (await ch.client.listTools()).tools
    for (const n of ['mesh_send', 'mesh_reply']) assert.equal(tools.find(t => t.name === n).inputSchema.properties.notify.type, 'boolean', n)
    const badNotify = await ch.client.callTool({ name: 'mesh_send', arguments: { to: 'mac/build', text: 'x', notify: 'yes' } })
    assert.equal(badNotify.isError, true)
    const withNotify = await ch.client.callTool({ name: 'mesh_send', arguments: { to: 'mac/build', text: 'ring', notify: true } })
    assert.ok(!withNotify.isError, toolText(withNotify))

    // mesh_peers
    const peers = toolText(await ch.client.callTool({ name: 'mesh_peers', arguments: {} }))
    assert.match(peers, /pc\/dev/)
    assert.match(peers, /mac\/build/)

    // errors are tool errors, not crashes
    const bad = await ch.client.callTool({ name: 'mesh_reply', arguments: { msg_id: 'nope', text: 'x' } })
    assert.equal(bad.isError, true)
    const traversal = await ch.client.callTool({ name: 'mesh_reply', arguments: { msg_id: '../../x', text: 'x' } })
    assert.equal(traversal.isError, true)
    const refused = await ch.client.callTool({ name: 'mesh_send', arguments: { to: 'ghost/x', text: 'x' } })
    assert.equal(refused.isError, true)
    assert.match(toolText(refused), /403/)
    assert.equal(ch.events.length, 2)    // no duplicate emission
  } finally { await ch.close(); await h.stop() }
})

test('channel: queued messages arrive after the hub was down (reconnect with backoff)', async () => {
  const dataDir = tmpDir()
  const h1 = await startHub({ dataDir })
  const port = new URL(h1.url).port
  const ch = await startChannel({ hubUrl: h1.url, home: tmpDir(), session: 'dev' })
  try {
    await until(async () => (await h1.call('mac', 'GET', '/v1/peers')).body.peers.some(p => p.address === 'pc/dev'), 'registration')
    await h1.call('mac', 'POST', '/v1/register', { session: 'build' })
    await h1.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'before outage' })
    await until(() => ch.events.length === 1, 'first message')

    await h1.stop()
    await until(() => ch.stderr().includes('retrying'), 'channel noticing the outage')
    // the channel process must survive and still answer MCP requests
    assert.ok((await ch.client.listTools()).tools.length === 3)
    const down = await ch.client.callTool({ name: 'mesh_peers', arguments: {} })
    assert.equal(down.isError, true)

    const h2 = await startHub({ dataDir, port: Number(port) })
    try {
      await h2.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'after outage' })
      await until(() => ch.events.length === 2, 'message after reconnect', 15000)
      assert.equal(ch.events[1].params.content, 'after outage')
    } finally { await h2.stop() }
  } finally { await ch.close() }
})

test('channel: without a hub configured it stays up and tools report the problem', async () => {
  const ch = await startChannel({ hubUrl: null, home: tmpDir() })
  try {
    assert.ok((await ch.client.listTools()).tools.length === 3)
    const r = await ch.client.callTool({ name: 'mesh_peers', arguments: {} })
    assert.equal(r.isError, true)
    assert.match(toolText(r), /no hub configured/)
  } finally { await ch.close() }
})

test('channel: hub_url is read from ~/.agent-mesh/config.json', async () => {
  const h = await startHub()
  const home = tmpDir()
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ hub_url: h.url }))
  const ch = await startChannel({ hubUrl: null, home, session: 'viaconfig' })
  try {
    await until(async () => (await h.call('mac', 'GET', '/v1/peers')).body.peers.some(p => p.address === 'pc/viaconfig'), 'registration via config file')
  } finally { await ch.close(); await h.stop() }
})
