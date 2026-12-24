#!/usr/bin/env node
// mesh: CLI for humans, installers and the deploy scripts.
//   mesh install   [--settings <path>] [--claude-config <path>] [--hub-urls <url,url>]
//   mesh uninstall [--settings <path>] [--claude-config <path>]
//   mesh doctor
//   mesh failover --to primary|standby [--dry-run]
//   mesh rollback [--yes]
//   mesh send <node/session> <text> [--file <path>]...      (send, peers, doctor, report, task, todo take --json: docs/cli-json.md)
//   mesh report --title <t> [--kind morning|final|other] [--format auto|markdown|html] [--key <k>] [--from <name>] [--project <p>] [--via <v>] [--image <png|jpg|webp>]... [<file>|-]
//                 markdown is the default and the normal choice; use html only when the owner asks for a visual layout
//                 attach pictures with --image (repeatable, PNG/JPEG/WebP, 1.5 MB each, 6 MB in all) and refer to them in the markdown as ![alt](img:<file name>)
//   mesh todo add --title <t> [--node <n>] [--dir <d>] [--model <m>] [--effort <e>] [--key <k>] [--from <name>] [--handoff <text> | <file> | -] [--questions-file <json>]
//   mesh todo list [--status open|done|dropped|all]
//   mesh todo result --id <id> --text <t>
//   mesh task update --id <id> (--session-id <claude session id> | --session <name>) [--status blocked] [--title-suffix <text>] [--as-agent <owner>] [--project <p>]
//                 node-level: flips the `doing` item of a dead worker to blocked (used by the owner's task-gate hook)
//   mesh peers
//   mesh balance [refresh]
//   mesh hub
import fs from 'node:fs'
import path from 'node:path'
import { readLocalFiles, formatPeers, loadReportImages, MAX_REPORT_IMAGES } from '../lib/client.js'
import { loadHubUrls, createHubClient } from '../lib/hubclient.js'
import { envelope, classify, EXIT } from '../lib/cli-json.js'
import { meshHome } from '../lib/util.js'
import { writeTaskCache } from '../lib/taskcache.js'
import { readIdentity } from '../lib/lineage.js'
import { readClaudeSession } from '../lib/claude-session.js'

// The hub, with failover over every configured URL (MESH_HUB_URLS / MESH_HUB_URL / hub_urls / hub_url), like the MCP server and mesh-agentd.
const hubClient = () => createHubClient(loadHubUrls())
// --json: one envelope on stdout, the exit-code map of docs/cli-json.md. Set in run().
let JSON_MODE = false
const JSON_CMDS = new Set(['send', 'peers', 'doctor', 'report', 'task', 'todo'])
function emit(text, data, { ok = true, code = 'OK', message = 'ok' } = {}) {
  if (JSON_MODE) console.log(JSON.stringify(envelope(ok, code, ok ? message : text, data)))
  else if (text !== undefined && text !== null) console.log(text)
}

const TODO_USAGE = `  mesh todo add --title <t> [--node <n>] [--dir <d>] [--model <m>] [--effort <e>] [--key <k>] [--from <name>] [--handoff <text> | <file> | -] [--questions-file <json>]
  mesh todo list [--status open|done|dropped|all]
  mesh todo result --id <id> --text <t>`

const USAGE = `usage:
  mesh install   [--settings <path>] [--claude-config <path>] [--hub-urls <url,url>]
                 register the mesh MCP server (user scope) and accept cross-session messages
  mesh uninstall [--settings <path>] [--claude-config <path>]
  mesh doctor    read-only: will Claude Code accept the postman's pointers, and is the direct sender usable?
  (send, peers, doctor, report, task and todo take --json: one {ok,code,message,data} object on stdout, exit codes per docs/cli-json.md)
  mesh failover --to primary|standby [--dry-run]
                 move the hub and pages.example.net to the other Pi
  mesh rollback [--yes]
                 remove the service, the ingress rule and the DNS record (plan only without --yes)
  mesh send <node/session> <text> [--file <path>]...
  mesh report --title <t> [--kind morning|final|other] [--format auto|markdown|html] [--key <dedupe>] [--from <name>]
              [--project <p>] [--via <label>] [--image <png|jpg|webp>]... [--body <text> | <file> | -]
                 put a report in the phone Inbox (Reports); the body is a file, "-" (stdin) or --body.
                 format auto = html for a .html/.htm file, else markdown
                 markdown is the default and the normal choice; use html only when the owner asks for a visual layout
                 attach pictures with --image (repeatable, PNG/JPEG/WebP, 1.5 MB each, 6 MB in all) and refer to them in the markdown as ![alt](img:<file name>)
${TODO_USAGE}
  mesh task update --id <id> (--session-id <claude session id> | --session <name>) [--status blocked] [--title-suffix <text>]
                   [--as-agent <owner>] [--project <p>]
                 flip the \`doing\` item of a dead worker to blocked (node-level, no session token; only \`blocked\` is accepted).
                 --as-agent: only if the item is still that owner's; --title-suffix is appended once; the local task cache is refreshed
  mesh peers
  mesh balance [refresh]
                 print the provider balance this machine reports to the phone; refresh asks mesh-agentd to collect now
  mesh ds-issuer init [--force]
                 write the scoped-token issuer key (~/.agent-mesh/ds-issuer.key, 0600) and print the sha-256 for the hub's nodes.<node>.ds_issuer_sha256
  mesh hub       start the hub (see README for MESH_HUB_* settings)`

// Parses `--flag value` / `--flag=value` and boolean flags; unknown flags are an error.
function parseFlags(rest, { values = [], bools = [] }) {
  const out = {}
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    const eq = a.indexOf('=')
    const name = a.startsWith('--') ? (eq > 0 ? a.slice(2, eq) : a.slice(2)) : null
    if (name && values.includes(name)) {
      const v = eq > 0 ? a.slice(eq + 1) : rest[++i]
      if (v === undefined || v === '') throw new UsageError(`--${name} needs a value`)
      out[name] = v
    } else if (name && bools.includes(name) && eq < 0) out[name] = true
    else throw new UsageError(`unexpected argument "${a}"`)
  }
  return out
}
class UsageError extends Error {}
const MAX_PROMPT_FILE = 1024 * 1024

async function install(mode, rest) {
  const { applyInstall, defaultPaths } = await import('../lib/install.js')
  const f = parseFlags(rest, { values: ['settings', 'claude-config', ...(mode === 'install' ? ['hub-urls'] : [])] })
  const d = defaultPaths()
  const settingsPath = path.resolve(f.settings ?? d.settings)
  const claudePath = path.resolve(f['claude-config'] ?? d.claudeConfig)
  const changed = applyInstall(mode, { settingsPath, claudePath })
  console.log(`${mode}: ${claudePath} ${changed.claude ? 'updated' : 'unchanged'}, ${settingsPath} ${changed.settings ? 'updated' : 'unchanged'}`)
  if (mode === 'install' && f['hub-urls']) {
    const file = path.join(meshHome(), 'config.json')
    let cfg = {}
    try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* new file */ }
    const urls = f['hub-urls'].split(',').map(s => s.trim()).filter(Boolean)
    if (JSON.stringify(cfg.hub_urls) !== JSON.stringify(urls)) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify({ ...cfg, hub_urls: urls }, null, 2) + '\n')
      console.log(`hub URLs written to ${file}`)
    }
  }
  if (mode === 'install') console.log('Start Claude Code as usual (`claude`); each session registers itself with the hub.')
}

async function failover(rest) {
  const f = parseFlags(rest, { values: ['to'], bools: ['dry-run'] })
  const { planFailover, executePlan, siteConfig } = await import('../lib/failover.js')
  if (!f.to) throw new UsageError('--to primary|standby is required')
  const plan = planFailover(f.to, siteConfig())   // throws on anything but primary|standby, before any action
  if (f['dry-run']) { for (const a of plan) console.log(JSON.stringify({ ...a, dry_run: true })); return }
  executePlan(plan, { log: a => console.log(JSON.stringify(a)) })
}

async function rollback(rest) {
  const f = parseFlags(rest, { bools: ['yes', 'dry-run'] })
  const { planRollback, executePlan, siteConfig } = await import('../lib/failover.js')
  const plan = planRollback(siteConfig())
  if (!f.yes || f['dry-run']) {
    for (const a of plan) console.log(JSON.stringify({ ...a, dry_run: true }))
    console.error('plan only; run `mesh rollback --yes` to execute')
    return
  }
  executePlan(plan, { log: a => console.log(JSON.stringify(a)) })
}

const MAX_REPORT_FILE = 1024 * 1024
const REPORT_VALUES = ['title', 'kind', 'format', 'key', 'from', 'project', 'via', 'body']

// `mesh report`: flags plus at most one positional (a file, or "-" for stdin); --body <text> is the body itself
async function report(rest) {
  const flags = [], pos = [], images = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--image' || a.startsWith('--image=')) {
      const v = a === '--image' ? rest[++i] : a.slice('--image='.length)
      if (v === undefined || v === '' || (a === '--image' && v.startsWith('--'))) throw new UsageError('--image needs a file')
      images.push({ path: v })
    } else if (a.startsWith('--')) {
      flags.push(a)
      if (!a.includes('=') && REPORT_VALUES.includes(a.slice(2)) && i + 1 < rest.length) flags.push(rest[++i])
    } else pos.push(a)
  }
  if (images.length > MAX_REPORT_IMAGES) throw new UsageError(`at most ${MAX_REPORT_IMAGES} images`)
  const f = parseFlags(flags, { values: REPORT_VALUES })
  if (!f.title) throw new UsageError('--title is required')
  if (pos.length > 1) throw new UsageError('at most one body file (or "-")')
  if (f.body !== undefined && pos.length) throw new UsageError('give the body as --body <text> or as a file, not both')
  if (f.body === undefined && !pos.length) throw new UsageError('a body is required: a file, "-" (stdin) or --body <text>')
  if (f.kind && !['morning', 'final', 'other'].includes(f.kind)) throw new UsageError('--kind must be morning, final or other')
  const fmt = f.format ?? 'auto'
  if (!['auto', 'markdown', 'html'].includes(fmt)) throw new UsageError('--format must be auto, markdown or html')
  let body = f.body, name = null
  if (pos.length) {
    name = pos[0]
    if (name === '-') {
      const chunks = []
      let n = 0
      for await (const c of process.stdin) { n += c.length; if (n > MAX_REPORT_FILE) throw new Error('stdin is larger than 1 MB'); chunks.push(c) }
      body = Buffer.concat(chunks).toString('utf8')
    } else {
      try {
        const st = fs.statSync(name)
        if (!st.isFile()) throw new Error('not a regular file')
        if (st.size > MAX_REPORT_FILE) throw new Error('larger than 1 MB')
        body = fs.readFileSync(name, 'utf8')
      } catch (e) { throw Object.assign(new Error(`cannot read ${name}: ${e.code ?? e.message}`), { code: e.code }) }
    }
  }
  const format = fmt === 'auto' ? (name && /\.html?$/i.test(name) ? 'html' : 'markdown') : fmt
  const reportImages = images.length ? loadReportImages(images) : []
  const out = await hubClient().call('POST', '/v1/reports', {
    title: f.title, body, format, via: f.via ?? 'cli',
    ...(f.kind ? { kind: f.kind } : {}), ...(f.key ? { dedupe_key: f.key } : {}),
    ...(f.from ? { from_name: f.from } : {}), ...(f.project ? { project: f.project } : {}),
    ...(reportImages.length ? { images: reportImages } : {}),
  }, { timeoutMs: reportImages.length ? 60_000 : 30_000 })
  emit(`report ${out.report_id}${out.existing ? ' (already posted)' : ''}`, { report_id: out.report_id, existing: !!out.existing })
}

async function start(rest) {
  const f = parseFlags(rest, { values: ['dir', 'name', 'prompt', 'mode', 'model', 'effort'] })
  if (!f.dir) throw new UsageError('--dir <path> is required')
  if (f.mode && !['window', 'headless'].includes(f.mode)) throw new UsageError('--mode must be window or headless')
  if (f.effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(f.effort)) throw new UsageError('--effort must be low, medium, high, xhigh or max')
  let prompt = f.prompt
  if (prompt?.startsWith('@')) {
    const file = path.resolve(prompt.slice(1))
    let fd
    try {
      fd = fs.openSync(file, 'r')
      const st = fs.fstatSync(fd)
      if (!st.isFile()) throw new Error('not a regular file')
      if (st.size > MAX_PROMPT_FILE) throw new Error(`larger than ${MAX_PROMPT_FILE / 1024 / 1024} MB`)
      prompt = fs.readFileSync(fd, 'utf8')
    } catch (e) { throw new Error(`cannot read the prompt file ${file}: ${e.code ?? e.message}`) } finally { if (fd !== undefined) fs.closeSync(fd) }
  }
  const { submitStart } = await import('../lib/localstart.js')
  const { agentdHome } = await import('../lib/agentd.js')
  const params = { dir: path.resolve(f.dir), mode: f.mode ?? 'window', ...(f.name ? { name: f.name } : {}), ...(prompt ? { prompt } : {}), ...(f.model ? { model: f.model } : {}), ...(f.effort ? { effort: f.effort } : {}) }
  const out = await submitStart(params, { home: agentdHome() })
  if (!out.ok) { console.error(`mesh: ${out.code}: ${out.message}`); process.exitCode = 1; return }
  const r = out.result
  console.log(`started ${r.id} (${r.mode}) in ${r.dir}  claude_session=${r.claude_session}  title=${r.title}`)
}

async function balance(rest) {
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== 'refresh')) throw new UsageError(`unexpected argument "${rest[0] === 'refresh' ? rest[1] : rest[0]}"`)
  const { agentdHome } = await import('../lib/agentd.js')
  const { readBalanceCache, formatBalance } = await import('../lib/balance.js')
  const { balanceExitCode } = await import('../lib/balance-cli.js')
  const cacheFile = path.join(agentdHome(), 'balance.json')
  if (!rest.length) { const cache = readBalanceCache(cacheFile); console.log(formatBalance(cache)); process.exitCode = balanceExitCode(cache); return }
  const before = readBalanceCache(cacheFile)?.at ?? null
  fs.mkdirSync(agentdHome(), { recursive: true })
  fs.writeFileSync(path.join(agentdHome(), 'balance-refresh'), new Date().toISOString())
  const end = Date.now() + 45_000
  while (Date.now() < end) {
    await new Promise(r => setTimeout(r, 300))
    const c = readBalanceCache(cacheFile)
    if (c && c.at !== before) { console.log(formatBalance(c)); process.exitCode = balanceExitCode(c); return }
  }
  console.error('mesh: no new balance within 45 s (is mesh-agentd running on a machine with a key file?)')
  process.exitCode = 1
}

const TASK_VALUES = ['id', 'session', 'session-id', 'status', 'title-suffix', 'as-agent', 'project']
async function task(rest) {
  const [sub, ...more] = rest
  if (sub !== 'update') throw new UsageError('usage: mesh task update --id <id> (--session-id <id> | --session <name>) [--status blocked] [--title-suffix <text>] [--as-agent <owner>] [--project <p>]')
  const f = parseFlags(more, { values: TASK_VALUES })
  if (!f.id) throw new UsageError('--id is required')
  if (!f.session && !f['session-id']) throw new UsageError('--session-id or --session is required')
  if (f.status !== undefined && f.status !== 'blocked') throw new UsageError('--status must be blocked')
  const body = { id: f.id, status: 'blocked', ...(f.session ? { session: f.session } : {}), ...(f['session-id'] ? { session_id: f['session-id'] } : {}),
    ...(f['title-suffix'] ? { title_suffix: f['title-suffix'] } : {}), ...(f['as-agent'] ? { as_agent: f['as-agent'] } : {}), ...(f.project ? { project: f.project } : {}) }
  const r = await hubClient().call('POST', '/v1/tasks/orphan', body, { timeoutMs: 8000 })
  // keep the hook's task cache in step with the hub when the Claude session id is known (the next task_* call of that session rewrites it anyway)
  if (r.changed && f['session-id'] && r.list) writeTaskCache(meshHome(), f['session-id'], r.list)
  const text = r.changed ? `blocked ${f.id}` : `unchanged ${f.id} (${r.skipped ?? 'no change'}${r.item?.status ? `, status ${r.item.status}` : ''})`
  emit(text, { id: f.id, changed: !!r.changed, ...(r.skipped ? { skipped: r.skipped } : {}), ...(r.item?.status ? { status: r.item.status } : {}) })
}

const TODO_VALUES = ['title', 'node', 'dir', 'model', 'effort', 'key', 'from', 'handoff', 'questions-file']
const MAX_HANDOFF = 8000
async function todo(rest) {
  const [sub, ...more] = rest
  if (sub === 'add') {
    const flags = [], pos = []
    for (let i = 0; i < more.length; i++) {
      const a = more[i]
      if (a.startsWith('--')) {
        flags.push(a)
        if (TODO_VALUES.includes(a.slice(2))) {
          if (more[i + 1] === undefined || more[i + 1].startsWith('--')) throw new UsageError(`${a} needs a value`)
          flags.push(more[++i])
        }
      } else pos.push(a)
    }
    const f = parseFlags(flags, { values: TODO_VALUES })
    if (!f.title) throw new UsageError('--title is required')
    if (pos.length > 1) throw new UsageError('at most one handoff file (or "-")')
    if (f.handoff !== undefined && pos.length) throw new UsageError('give the handoff as --handoff <text> or as a file, not both')
    let handoff = f.handoff
    if (pos.length) {
      const [name] = pos
      handoff = ''
      try {
        if (name !== '-' && !fs.statSync(name).isFile()) throw new Error('not a regular file')
        const stream = name === '-' ? process.stdin.setEncoding('utf8') : fs.createReadStream(name, { encoding: 'utf8' })
        for await (const chunk of stream) {
          handoff += chunk
          if (handoff.length > MAX_HANDOFF) break
        }
      } catch (e) { throw Object.assign(new Error(`cannot read ${name}: ${e.code ?? e.message}`), { code: e.code }) }
    }
    if (handoff?.length > MAX_HANDOFF) throw new Error(`handoff is longer than ${MAX_HANDOFF} characters`)
    const { title, node, dir, model, effort, key, from } = f
    let asked = {}
    if (f['questions-file']) {
      const name = f['questions-file']
      let json
      try { json = JSON.parse(fs.readFileSync(name, 'utf8')) } catch (e) { throw Object.assign(new Error(`cannot read ${name}: ${e.code ?? e.message}`), { code: e.code }) }
      // An array of questions, or {summary, questions}.
      asked = Array.isArray(json) ? { questions: json } : { summary: json?.summary, questions: json?.questions }
      if (!Array.isArray(asked.questions)) throw new Error(`${name} holds no questions array`)
      const { modeFile, MODE_MAX_AGE_MS } = await import('../lib/agentd.js')
      const night = fs.statSync(modeFile('night'), { throwIfNoEntry: false })
      if (night && Date.now() - night.mtimeMs < MODE_MAX_AGE_MS.night) asked.quiet = true
    }
    // Run inside a mesh session, the answers go back to it by default. The conversation's token proves it is that session.
    const sid = process.env.CLAUDE_CODE_SESSION_ID
    const me = sid ? readIdentity(meshHome(), readClaudeSession(sid).sessionId) : null
    const out = await hubClient().call('POST', '/v1/todos/add', { title, handoff, target: { node, dir, model, effort }, key, from_name: from, conv: me?.conversation_id, ...asked },
      me?.resume_token ? { headers: { 'x-mesh-conv-token': me.resume_token } } : {})
    emit(`todo ${out.todo.id} added`, out)
  } else if (sub === 'list') {
    const { status = 'open' } = parseFlags(more, { values: ['status'] })
    if (!['open', 'done', 'dropped', 'all'].includes(status)) throw new UsageError('--status must be open, done, dropped or all')
    const out = await hubClient().call('GET', `/v1/todos?status=${status}`)
    emit(out.todos.map(it => {
      const o = it.origin
      const from = o.kind === 'owner' ? '' : ` (from ${o.node}/${o.name || (o.kind === 'node' ? 'cli' : o.conv)})`
      const qs = (it.questions ?? []).filter(q => !q.withdrawn)
      const counts = qs.length ? `  (questions: ${qs.filter(q => q.answered).length} of ${qs.length} answered)` : ''
      return `${it.id}  ${it.status}  ${it.title}${from}${it.target.node ? `  [${it.target.node}]` : ''}${counts}`
    }).join('\n') || 'no todos', out)
  } else if (sub === 'result') {
    const { id, text } = parseFlags(more, { values: ['id', 'text'] })
    if (!id || !text) throw new UsageError('--id and --text are required')
    const out = await hubClient().call('POST', '/v1/todos/result', { id, text })
    emit('ok', out)
  } else throw new UsageError(`usage:\n${TODO_USAGE}`)
}

async function run(argv) {
  let [cmd, ...rest] = argv
  if (JSON_CMDS.has(cmd) && rest.includes('--json')) {
    if (cmd === 'send') {
      // the message body is free text: only a leading/trailing --json is the flag, a word in the middle stays in the message
      if (rest[0] === '--json') { JSON_MODE = true; rest = rest.slice(1) }
      else if (rest[rest.length - 1] === '--json') { JSON_MODE = true; rest = rest.slice(0, -1) }
    } else { JSON_MODE = true; rest = rest.filter(a => a !== '--json') }
  }
  if (cmd === 'hub') {
    const { main } = await import('../hub/meshd.js')
    await main()
    return    // the listening server keeps the process alive
  }
  if (cmd === 'install' || cmd === 'uninstall') { await install(cmd, rest); return process.exit(0) }
  if (cmd === 'doctor') {
    const doctor = await import('../lib/doctor.js')
    if (!JSON_MODE) { process.exitCode = doctor.runDoctor() ? 1 : 0; return }
    const { inbound, lines, warnings } = doctor.collectDoctor()
    const data = { warnings, findings: [...inbound.problems.map(text => ({ level: 'warn', text })), ...lines], layers: inbound.layers }
    console.log(JSON.stringify(envelope(warnings === 0, warnings ? 'DOCTOR_WARN' : 'OK', warnings ? `${warnings} warning(s)` : 'no warnings', data)))
    process.exitCode = warnings ? EXIT.other : 0
    return
  }
  if (cmd === 'failover') { await failover(rest); return process.exit(0) }
  if (cmd === 'rollback') { await rollback(rest); return process.exit(0) }
  if (cmd === 'start') { await start(rest); return }
  if (cmd === 'balance') { await balance(rest); return }
  if (cmd === 'report') { await report(rest); return process.exit(0) }
  if (cmd === 'task') { await task(rest); return process.exit(0) }
  if (cmd === 'todo') { await todo(rest); return process.exit(0) }
  if (cmd === 'ds-issuer') {
    if (rest[0] !== 'init' || rest.slice(1).some(a => a !== '--force')) throw new UsageError('usage: mesh ds-issuer init [--force]')
    const { createHash, randomBytes } = await import('node:crypto')
    const file = path.join(meshHome(), 'ds-issuer.key')
    if (fs.existsSync(file) && !rest.includes('--force')) throw new Error(`${file} exists (use --force to replace it; the hub hash must then be updated)`)
    const key = randomBytes(32).toString('base64url')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${key}\n`, { mode: 0o600 })
    console.log(`wrote ${file}\nds_issuer_sha256: ${createHash('sha256').update(key).digest('hex')}`)
    return process.exit(0)
  }
  if (cmd === 'peers') {
    const peers = await hubClient().call('GET', '/v1/peers')
    emit(formatPeers(peers), peers)
    return process.exit(0)
  }
  if (cmd === 'send') {
    const files = []
    const pos = []
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--file' || rest[i] === '-f') files.push(rest[++i])
      else pos.push(rest[i])
    }
    const [to, ...words] = pos
    const text = words.join(' ')
    if (!to || (!text && !files.length) || files.includes(undefined)) {
      console.error(USAGE)
      if (JSON_MODE) console.log(JSON.stringify(envelope(false, 'USAGE', 'usage: mesh send <node/session> <text> [--file <path>]...', {})))
      return process.exit(2)
    }
    const out = await hubClient().call('POST', '/v1/send', { to, text, files: readLocalFiles(files) })
    emit(`queued ${out.msg_id} for ${out.to}`, { msg_id: out.msg_id, to: out.to })
    return process.exit(0)
  }
  console.error(USAGE)
  process.exit(cmd && cmd !== '--help' ? 2 : 0)
}

run(process.argv.slice(2)).catch(e => {
  console.error(`mesh: ${e.message}`)
  const usage = e instanceof UsageError || /--to must be/.test(e.message)
  if (usage) console.error(USAGE)
  if (JSON_MODE) {
    const c = classify(e, { usage })
    console.log(JSON.stringify(envelope(false, c.code, c.message, c.data)))
    process.exit(c.exit)
  }
  process.exit(usage ? 2 : 1)
})
