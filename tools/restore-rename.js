#!/usr/bin/env node
// Joins the history a rename split before the hub moved it by itself: the phone chat entries, activity, task list and mutes
// still kept under the old name go to the new one, and so do messages a failed /v1/merge left behind. Asks are not touched.
//
//   STOP THE HUB FIRST.
//   node tools/restore-rename.js <hub data dir> [--apply] [--transcript <node>/<new>=<sessionId>.jsonl] "<node>/<old> -> <node>/<new>" ...
//
// Without --apply it only reports (it works on a throwaway copy). All arguments, names, transcripts and data files are checked
// before the first write. --apply is refused while a hub process uses the data dir; it copies the files it may write to
// <data dir>/backup-restore-<time>/ first and keeps their owner, group and mode (so it can run as root). A failed write ends with
// exit 1 and the command that restores the backup.
// "<node>/@<conversation_id>" as the old side picks exactly one conversation. A conversation the hub no longer knows is only
// listed by a "<node>/<old>" pair; it moves when named this way.
// --transcript rebuilds the main activity feed from a Claude Code transcript (not the subagent feeds; the hub keeps
// only what is younger than its ttl_seconds).
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createChatLog } from '../hub/chat.js'
import { createActivityStore } from '../hub/activity.js'
import { createTaskStore } from '../hub/tasks.js'
import { createPrefs } from '../hub/notify.js'
import { parseLine, sanitizeEvent } from '../lib/transcript.js'
import { parseAddress } from '../lib/util.js'

const WRITES = ['chat.jsonl', 'activity.jsonl', 'tasks.json', 'push-prefs.json', 'messages.jsonl']
const fail = msg => { console.error(`restore-rename: ${msg}`); process.exit(1) }

const pairs = [], transcripts = new Map()
let dataDir = null, apply = false
for (let argv = process.argv.slice(2), i = 0; i < argv.length; i++) {
  const a = argv[i]
  const pair = /^\s*([^/\s]+)\/(\S+)\s*->\s*([^/\s]+)\/([^@\s]\S*)\s*$/.exec(a)
  if (a === '--apply') apply = true
  else if (a === '--transcript') { const m = /^([^=]+)=(.+)$/.exec(argv[++i] ?? '') ?? fail('--transcript wants <node>/<new>=<file>'); if (transcripts.has(m[1])) fail(`--transcript ${m[1]} is given twice`); transcripts.set(m[1], m[2]) }
  else if (pair) { if (pair[1] !== pair[3]) fail(`"${a}": a rename stays on one node`); pairs.push({ node: pair[1], old: pair[2], name: pair[4] }) }
  else if (!dataDir && !a.startsWith('-')) dataDir = a
  else fail(`not understood: ${a}`)
}
if (!dataDir || !pairs.length) fail('usage: restore-rename.js <data dir> [--apply] [--transcript <node>/<new>=<file>] "<node>/<old> -> <node>/<new>" ...')
if (!fs.existsSync(path.join(dataDir, 'sessions.json'))) fail(`${dataDir} is not a hub data directory (no sessions.json)`)

// everything is checked here, on the data dir itself, before the first write
const read = f => { try { return fs.readFileSync(path.join(dataDir, f), 'utf8') } catch (e) { if (e.code === 'ENOENT') return ''; return fail(`${f}: ${e.message}`) } }
const readJson = (f, other) => { const text = read(f); try { return text ? JSON.parse(text) : other } catch (e) { return fail(`${f}: ${e.message}`) } }
const jsonLines = f => read(f).split('\n').flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
const sessions = readJson('sessions.json', {})
const convs = readJson('conversations.json', {}).conversations ?? {}
const lists = readJson('tasks.json', {}).lists ?? {}
const muted = Object.values(readJson('push-prefs.json', {}).prefs ?? {}).flatMap(p => p.muted ?? [])
const kept = jsonLines('chat.jsonl'), feed = jsonLines('activity.jsonl')
read('messages.jsonl')

const span = list => list.length ? ` (${new Date(Math.min(...list.map(e => e.at))).toISOString()} .. ${new Date(Math.max(...list.map(e => e.at))).toISOString()})` : ''
const olds = new Set()
for (const pair of pairs) {
  const { node, old, name } = pair
  const one = old.startsWith('@') ? old.slice(1) : null
  const from = `${node}/${old}`, to = `${node}/${name}`
  for (const a of [one ? null : from, to]) if (a && parseAddress(a)?.node !== a.split('/')[0]) fail(`${a}: not a session name`)
  if (olds.has(from)) fail(`${from}: this old side is named twice`)
  olds.add(from)
  const known = one
    ? convs[one]?.node === node || kept.some(e => e.conv === one && e.peer?.startsWith(`${node}/`)) || feed.some(r => r.o === one && r.key?.startsWith(`${node}/`)) || !!lists[one] || muted.includes(from)
    : !!sessions[from] || Object.values(convs).some(c => c.node === node && c.name === old) || kept.some(e => e.peer === from) || feed.some(r => r.key?.split('#')[0] === from) || !!lists[`legacy:${from}`] || muted.includes(from)
  if (!known) fail(`${from}: nothing is kept under this name (spelling?)`)
  pair.toConv = sessions[to]?.conversation_id ?? Object.values(convs).filter(c => c.node === node && c.name === name).sort((a, b) => b.created_at - a.created_at)[0]?.id
  if (!pair.toConv) fail(`${to}: the hub knows no conversation of this name`)
  pair.sid = sessions[to]?.session_id ?? convs[pair.toConv]?.lease?.session_id
}
for (const [to, file] of transcripts) {
  const pair = pairs.find(p => `${p.node}/${p.name}` === to) ?? fail(`--transcript ${to}: no pair renames to ${to}`)
  if (path.basename(file) !== `${pair.sid}.jsonl`) fail(`${file} is not the transcript of ${to} (session ${pair.sid})`)
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (e) { fail(`transcript ${file}: ${e.message}`) }
  const names = new Map()
  const events = text.split('\n').flatMap(l => parseLine(l, names)).map(e => sanitizeEvent(e)).filter(e => e && !e.sub && e.k !== 'agent' && e.k !== 'ctx')
  if (!events.length) fail(`transcript ${file}: no events in it`)
  transcripts.set(to, events)
}

// A running hub holds these files in memory and writes them back over the change. -> the pid of a node process running a hub on
// this data dir, or of one whose data dir cannot be read (another user's process: run as root). /proc on Linux, ps elsewhere.
function hubOn(dir) {
  const want = fs.statSync(dir)
  const linux = fs.existsSync('/proc/self/cmdline')
  const ps = (...args) => execFileSync('ps', args, { encoding: 'utf8', maxBuffer: 1 << 26 })
  const proc = (pid, f) => { try { return fs.readFileSync(`/proc/${pid}/${f}`, 'utf8') } catch { return '' } }
  const procs = linux
    ? fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).map(pid => [pid, proc(pid, 'cmdline').replaceAll('\0', ' ')])
    : ps('-axwwo', 'pid=,command=').split('\n').flatMap(l => { const m = /^\s*(\d+)\s+(.*)$/.exec(l); return m ? [[m[1], m[2]]] : [] })
  for (const [pid, cmd] of procs) {
    if (!/^(\S*\/)?node(js)?\s(.*[\s/])?(meshd\.js|mesh(\.js)?\s+hub)(\s|$)/.test(cmd)) continue
    let vars = []
    try {
      vars = linux
        ? proc(pid, 'environ').split('\0').map(v => /^([^=]+)=([^]*)$/.exec(v)).filter(Boolean)
        : [...ps('-Eww', '-o', 'command=', '-p', pid).matchAll(/\s(MESH_DATA_DIR|MESH_HOME|HOME)=(\S+)/g)]
    } catch { /* gone or not ours: no variables */ }
    const env = Object.fromEntries(vars.map(m => [m[1], m[2]]))
    const home = env.MESH_HOME || (env.HOME && path.join(env.HOME, '.agent-mesh'))
    let data = env.MESH_DATA_DIR || (home && path.join(home, 'hub'))
    try {
      if (data && !path.isAbsolute(data)) data = path.resolve(fs.readlinkSync(`/proc/${pid}/cwd`), data)
      if (!data) return pid
      const s = fs.statSync(data)
      if (s.dev === want.dev && s.ino === want.ino) return pid
    } catch (e) { if (e.code !== 'ENOENT' || !path.isAbsolute(data)) return pid }
  }
  return null
}

const copy = (from, to, names) => { for (const f of names) if (fs.existsSync(path.join(from, f))) fs.copyFileSync(path.join(from, f), path.join(to, f)) }
// run as root, a rewritten file would be root's and the hub (its own user) could not read it: every file gets back what it had
const stat = f => { try { return fs.statSync(path.join(dataDir, f)) } catch { return null } }
const was = new Map(WRITES.map(f => [f, stat(f)]))
const dirStat = fs.statSync(dataDir)
const own = (file, s, mode = s.mode & 0o7777) => { fs.chownSync(file, s.uid, s.gid); fs.chmodSync(file, mode) }
const keepOwners = to => { for (const [f, s] of was) if (fs.existsSync(path.join(to, f))) own(path.join(to, f), s ?? dirStat, s ? undefined : 0o600) }

// a failed write must not end as success: the stores only log theirs, so their logger throws, and whatever is thrown ends here
let backup = null, changing = false
process.on('uncaughtException', e => {
  if (!changing) fail(`failed, no data file was changed: ${e.message}`)
  let owners = ''
  try { keepOwners(dataDir) } catch (o) { owners = `\nOwner or mode not set back: ${o.message}` }
  fail(`write failed: ${e.message}${owners}\nThe data may be half changed. Keep the hub stopped and copy the backup back:\n  cp -p '${backup}'/* '${dataDir}'/`)
})
const logger = (_, msg) => { if (!msg.startsWith('skipping')) throw new Error(msg) }     // a torn line is skipped, as by the hub

let dir = dataDir
if (apply) {
  const hub = hubOn(dataDir)
  if (hub) fail(`a hub (pid ${hub}) is running on ${dataDir}, or on a directory this user cannot see: stop it first (sudo systemctl stop agent-mesh)`)
  backup = path.join(dataDir, `backup-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  fs.mkdirSync(backup, { mode: 0o700 })
  copy(dataDir, backup, WRITES)
  own(backup, dirStat, 0o700)
  keepOwners(backup)
  console.log(`backup: ${backup}`)
  changing = true
} else {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-rename-'))
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }))     // copies of private data do not stay in tmp
  copy(dataDir, dir, [...WRITES, 'sessions.json', 'conversations.json'])
  console.log('dry run: nothing is written (add --apply)')
}

const chatLines = () => { try { return fs.readFileSync(path.join(dir, 'chat.jsonl'), 'utf8').split('\n').flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } }) } catch { return [] } }

// a message still addressed to the old conversation (its merge never came) would pull its chat entry back to it
function moveMessages(from, toConv, node, name) {
  const file = path.join(dir, 'messages.jsonl')
  if (!fs.existsSync(file)) return
  const msgs = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    try {
      const r = JSON.parse(line)
      if (r.op === 'msg') msgs.set(r.msg.id, { ...r.msg })
      else if (msgs.has(r.id)) Object.assign(msgs.get(r.id), r.patch)
    } catch { /* empty or torn line: the hub skips it too */ }
  }
  const patches = [...msgs.values()].flatMap(m => {
    const patch = {
      ...(m.to_conv === from && m.to_node === node ? { to_conv: toConv, to_session: name } : {}),
      ...(m.from_conv === from && m.from_node === node ? { from_conv: toConv, from_session: name } : {}),
    }
    return Object.keys(patch).length ? [JSON.stringify({ op: 'set', id: m.id, patch }) + '\n'] : []
  })
  if (patches.length) fs.appendFileSync(file, '\n' + patches.join(''))
}

// the hub prunes by its own ttl at its next start; nothing is dropped here
const keepAll = () => Infinity
const chat = createChatLog({ file: path.join(dir, 'chat.jsonl'), ttlMs: keepAll, logger })
const activity = createActivityStore({ file: path.join(dir, 'activity.jsonl'), ttlMs: keepAll, logger })
const tasks = createTaskStore({ file: path.join(dir, 'tasks.json'), logger })
const prefs = createPrefs({ dir, logger })

const named = new Set(pairs.filter(p => p.old.startsWith('@')).map(p => p.old.slice(1)))

for (const { node, old, name, toConv, sid } of pairs) {
  const to = `${node}/${name}`
  const entries = chatLines()
  const one = old.startsWith('@') ? old.slice(1) : null
  const from = one ? null : `${node}/${old}`
  const fromPeer = from ?? entries.find(e => e.conv === one && !e.peer.includes('/@') && e.peer.startsWith(`${node}/`))?.peer ?? feed.find(r => r.o === one && r.key?.startsWith(`${node}/`))?.key.split('#')[0] ?? (convs[one] ? `${node}/${convs[one].name}` : null)
  const holder = fromPeer ? sessions[fromPeer] : null
  const held = !!holder && holder.session_id !== sid
  const found = one ? [one] : [...new Set([
    ...entries.filter(e => e.peer === from && e.conv).map(e => e.conv),
    ...Object.values(convs).filter(c => c.node === node && c.name === old).map(c => c.id),
  ])].filter(c => c !== toConv)
  // never join two session ids: a conversation the hub still knows as another session's stays (name it as @<id> to force it)
  const other = one ? [] : found.filter(c => (held && c === holder.conversation_id) || (convs[c]?.lease?.session_id && convs[c].lease.session_id !== sid))
  // nor what a conversation the hub no longer knows left here: nothing says whose it was (name it as @<id> to take it)
  const events = one ? [] : feed.filter(r => r.key?.split('#')[0] === from)
  const unknown = one ? [] : [...new Set([...found, ...events.flatMap(r => r.o ?? [])])].filter(c => c !== toConv && !convs[c])
  const skipped = unknown.filter(c => !named.has(c) && !other.includes(c))
  const fromConvs = found.filter(c => !other.includes(c) && !unknown.includes(c))
  console.log(`${from ?? `${node}/@${one}`} -> ${to} (conversation ${toConv})`)
  for (const c of other) console.log(`  skipped conversation ${c}: it belongs to another session id`)
  for (const c of skipped) {
    console.log(`  skipped conversation ${c}: the hub no longer knows it (${entries.filter(e => e.conv === c).length} chat entries${span(entries.filter(e => e.conv === c))}, ` +
      `${events.filter(r => r.o === c).length} activity events, ${tasks.get(c)?.items.length ?? 0} tasks). To take it, add "${node}/@${c} -> ${to}"`)
  }

  for (const c of fromConvs) {
    const moved = chat.move({ node, fromPeer, toPeer: to, fromConv: c, toConv, since: Infinity })
    const items = tasks.get(c)?.items.length ?? 0
    tasks.move(c, toConv, name)
    prefs.rename(`${node}/@${c}`, `${node}/@${toConv}`)
    moveMessages(c, toConv, node, name)
    console.log(`  conversation ${c}: ${moved} chat entries${span(entries.filter(e => e.conv === c))}, ${items} tasks`)
  }

  if (held) console.log('  another session holds the old name: its activity and mute stay')
  else if (fromPeer) {
    let moved = 0
    for (const c of fromConvs.length || other.length ? fromConvs : [unknown.length ? toConv : null]) moved += activity.move(fromPeer, to, c, toConv)
    if (!other.length && !skipped.length) tasks.move(`legacy:${fromPeer}`, toConv, name)
    prefs.rename(fromPeer, to)
    console.log(`  activity: ${moved} events`)
  }

  const rebuilt = transcripts.get(to)
  if (!rebuilt) continue
  const have = new Set(activity.list(to, 0, Number.MAX_SAFE_INTEGER).events.map(e => e.id))
  const temp = `${node}/@restore`
  const added = activity.push(temp, rebuilt.filter(e => !have.has(e.id)), toConv)
  activity.move(temp, to, toConv)
  console.log(`  transcript: ${added.length} events rebuilt`)
}
if (apply) keepOwners(dataDir)
