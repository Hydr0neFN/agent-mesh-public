// Activity feed for the mobile UI: tails the Claude Code transcript of THIS session and turns it into
// compact events (what the session said and did), which mesh-mcp pushes to the hub.
//
// Privacy rules (the point of this file):
//   - only user text, assistant text, tool NAME + a short argument summary (path / command / pattern),
//     and a short tool error line are forwarded;
//   - never tool_result bodies, file contents (Write/Edit input), thinking blocks, images, or the raw
//     transcript entry;
//   - every string goes through redact() (tokens, keys, passwords, credentials in URLs ...), here and
//     again on the hub (sanitizeEvent), so a client that skips it cannot get a secret into the feed.
//
// Transcript: <config dir>/projects/<cwd with every non-alphanumeric as '-'>/<sessionId>.jsonl, one JSON
// object per line: { type: 'user'|'assistant'|..., uuid, timestamp, isMeta, isSidechain, message:{role,content} }.
import fs from 'node:fs'
import path from 'node:path'
import { claudeConfigDir } from './claude-session.js'
import { createLimitTracker } from './limit.js'
import { createBackgroundTracker, notificationText } from './background.js'

export const MAX_TEXT = 16000       // chars of user / assistant text per event (2000 cut long replies in the phone chat)
export const MAX_ARG = 120          // chars of a tool argument summary
export const MAX_ERROR = 160        // chars of a tool error line
export const MAX_SUB_TEXT = 300     // chars of a subagent's assistant text per event
export const MAX_AGENT_DESC = 120   // chars of an agent description
const MAX_HUB_ARG = 200
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const SUB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const KINDS = new Set(['user', 'assistant', 'tool', 'error', 'agent', 'ctx'])
export const MAX_CTX_TOKENS = 100_000_000      // sanity bound of a context size
const AGENT_PHASES = new Set(['start', 'link', 'state', 'end'])
export const AGENT_STATUSES = new Set(['running', 'done', 'failed', 'stopped'])
const AGENT_TOOLS = new Set(['Agent', 'Task'])
const STOP_TOOLS = new Set(['TaskStop', 'KillShell', 'KillBash'])      // stop an agent / background task without any <task-notification>

// ---- redaction --------------------------------------------------------------------------------

const REDACTED = '[redacted]'
const TOKEN_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,                              // OpenAI / Anthropic style
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g, /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,                       // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,                        // AWS access key id
  /\bAIza[0-9A-Za-z_-]{30,}/g,                             // Google API key
  /\bya29\.[A-Za-z0-9_-]{20,}/g,                           // Google OAuth access token
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g,               // Stripe
  /\bnpm_[A-Za-z0-9]{30,}/g, /\btskey-[A-Za-z0-9-]{10,}/g, // npm, Tailscale
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g,                       // Telegram bot token
  /(?<![\w-])eyJ[A-Za-z0-9_-]{8,2000}\.[A-Za-z0-9_-]{8,2000}\.[A-Za-z0-9_-]{8,2000}/g,   // JWT
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g,
]
// user:password@ in a URL
const URL_CREDS = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/:@]{1,200}:[^\s/@]{1,500}@/gi
// NAME=value / "name": "value" / name: value where the name says it is a secret
const SECRET_ASSIGN = /(\b[\w.-]{0,40}(?:token|secret|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credentials?|authorization|cookie)[\w.-]{0,20})(["']?\s*[:=]\s*["']?)(?:Bearer\s+|Basic\s+)?([^\s"'`,;&)]{6,})/gi
// --password hunter2 / --token=abc
const SECRET_FLAG = /(--?(?:token|password|passwd|secret|api-key|apikey|access-key|auth)[= ]+)(?!-)(\S{4,})/gi

export function redact(text) {
  let s = String(text ?? '')
  for (const re of TOKEN_PATTERNS) s = s.replace(re, REDACTED)
  s = s.replace(URL_CREDS, `$1${REDACTED}@`)
  s = s.replace(SECRET_ASSIGN, (_, k, sep) => `${k}${sep}${REDACTED}`)
  s = s.replace(SECRET_FLAG, (_, k) => `${k}${REDACTED}`)
  return s
}

const oneLine = s => String(s).replace(/\s+/g, ' ').trim()
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

// ---- parsing ----------------------------------------------------------------------------------

// Tool input fields that are safe to summarise, in order of preference. Anything else (content,
// old_string, new_string, prompt, edits, ...) is never looked at.
const ARG_KEYS = ['file_path', 'notebook_path', 'command', 'pattern', 'path', 'url', 'query', 'description', 'skill']

export function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') return ''
  for (const k of ARG_KEYS) {
    const v = input[k]
    if (typeof v === 'string' && v.trim()) return cut(redact(oneLine(v)), MAX_ARG)
  }
  return ''
}

const COMMAND_RECORD_RE = /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>/i
const COMPACT_NOW_CMD_RE = /(?:^|[;&|\n]|\s)(?:py(?:thon3?)?(?:\.exe)?(?:\s+-3)?\s+)\S*compact-now\.py\b|(?:^|[;&|\n])\s*\S*compact-now\.py\b/

// Wrappers Claude Code puts into user messages that are not something the user typed.
function userText(raw) {
  let t = String(raw)
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
  if (/^\s*<local-command-(?:stdout|stderr|caveat)>/.test(t)) return ''
  if (/^\s*<task-notification>/.test(t)) return ''      // shown as an agent event, not as something the user typed
  const cmd = /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>([^<]{1,80})<\/command-name>/.exec(t)
  if (cmd) {
    const args = /<command-args>([^<]{0,200})<\/command-args>/.exec(t)
    return `${cmd[1].trim()}${args && args[1].trim() ? ' ' + args[1].trim() : ''}`
  }
  return t.trim()
}

// Prompts that run background housekeeping rather than owner work: never push "finished" when their turn ends.
// `[compact-continue]` (work resumed after a compact) is NOT housekeeping and must still push.
export function isHousekeepingPrompt(text) {
  const raw = String(text ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
  if (!raw) return false
  const cmd = /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\s*([^<\s]{1,80})\s*<\/command-name>/i.exec(raw)
  if (cmd) {
    const name = cmd[1].replace(/^\//, '').toLowerCase()
    return name === 'compact' || name === 'compact-now'
  }
  return raw.startsWith('[idle-checkpoint]') || raw.startsWith('[keep-warm]') || raw.startsWith('/compact')
}

// A prompt typed while a turn was running is recorded as an attachment, not as a user message ('' for every other attachment).
function queuedPrompt(entry) {
  const a = entry.attachment
  return a?.type === 'queued_command' && a.commandMode === 'prompt' && a.origin?.kind === 'human' && !a.isMeta && !entry.isMeta ? a.prompt : ''
}

function updateHousekeeping(entry, current) {
  if (!entry || typeof entry !== 'object' || entry.isSidechain) return current
  if (entry.type === 'attachment') {
    // real work typed into a housekeeping turn ends the mark; a checkpoint typed into a working turn does not set it
    const typed = current && queuedPrompt(entry)
    return typed ? updateHousekeeping({ type: 'user', message: { content: typed } }, current) : current
  }
  if (entry.type === 'summary' || entry.isCompactSummary) return current
  if (entry.type === 'system' && /compact_boundary/i.test(String(entry.subtype ?? ''))) {
    return entry.compactMetadata?.trigger === 'manual' ? true : current
  }
  const msg = entry.message
  if (!msg || typeof msg !== 'object') return current
  const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : Array.isArray(msg.content) ? msg.content : []
  if (entry.type === 'user') {
    if (entry.isMeta) return current
    for (const b of content) {
      if (!b || b.type !== 'text' || typeof b.text !== 'string') continue
      const stripped = b.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
      if (COMMAND_RECORD_RE.test(stripped)) return isHousekeepingPrompt(b.text)
      if (/^\s*<task-notification>/.test(stripped)) return false
      const pt = userText(b.text)
      if (pt) return isHousekeepingPrompt(pt)
    }
    return current
  }
  if (entry.type === 'assistant') {
    for (const b of content) {
      if (!b || b.type !== 'tool_use') continue
      const name = toolName(b.name)
      const input = b.input && typeof b.input === 'object' ? b.input : null
      if (name === 'Skill' && typeof input?.skill === 'string' && input.skill.trim().replace(/^\//, '') === 'compact-now') return true
      if (name === 'Bash' && typeof input?.command === 'string' && COMPACT_NOW_CMD_RE.test(input.command)) return true
    }
  }
  return current
}

const toolName = n => (typeof n === 'string' ? n.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 80) : '')

// task-notification status -> agent status (unknown values are not guessed)
const NOTE_STATUS = { completed: 'done', done: 'done', success: 'done', failed: 'failed', error: 'failed', killed: 'stopped', stopped: 'stopped', cancelled: 'stopped', canceled: 'stopped' }
const noteTag = (t, tag) => { const m = new RegExp('<' + tag + '>([^<]{0,400})</' + tag + '>').exec(t); return m ? m[1].trim() : '' }
const subIdOf = v => (typeof v === 'string' && SUB_ID_RE.test(v) ? v : '')
const agentKey = v => (typeof v === 'string' ? v.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 64) : '')
const cleanLabel = (v, n) => (typeof v === 'string' ? v.replace(/[^A-Za-z0-9 _.:-]/g, '').slice(0, n) : '')

// One transcript entry -> 0..n events. `toolNames` (tool_use id -> name) is state kept by the caller
// so a failed tool_result can be labelled; `agent:<id>` keys remember which tool calls started agents,
// `task:<id|name>` the aid of the call that launched a task / agent (a stop names it by agentId, backgroundTaskId or name),
// `stop:<id>` the aid a stop call is about.
// opts.sidechain: the entry comes from a subagent's own transcript (its prompt is never forwarded).
export function entryToEvents(entry, toolNames = new Map(), opts = {}) {
  if (!entry || typeof entry !== 'object' || (entry.isSidechain && !opts.sidechain)) return []
  if (entry.type === 'attachment') {
    // a task notification that arrived in the middle of a turn is recorded as an attachment, not as a user message
    // (so is a message the owner typed while the session was working: origin human; a peer's message is on the phone already)
    const content = opts.sidechain ? '' : queuedPrompt(entry) || notificationText(entry)
    return content ? entryToEvents({ type: 'user', uuid: entry.uuid, timestamp: entry.timestamp, message: { content } }, toolNames, opts) : []
  }
  if (entry.type !== 'user' && entry.type !== 'assistant') return []
  const msg = entry.message
  if (!msg || typeof msg !== 'object') return []
  const parsed = Date.parse(entry.timestamp)
  const t = Number.isFinite(parsed) ? parsed : Date.now()
  const base = typeof entry.uuid === 'string' ? entry.uuid.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 48) : ''
  const out = []
  const push = (k, n, extra) => out.push({ ...(base ? { id: `${base}:${n}` } : {}), t, k, ...extra })
  const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : Array.isArray(msg.content) ? msg.content : []

  content.forEach((b, i) => {
    if (!b || typeof b !== 'object') return
    if (entry.type === 'user') {
      if (entry.isMeta) return
      if (b.type === 'tool_result' && !opts.sidechain && agentKey(b.tool_use_id) && !toolNames.has(`agent:${b.tool_use_id}`) && agentKey(entry.toolUseResult?.backgroundTaskId)) {
        // a shell that was not started in the background but was moved there (its timeout ran out): a background task from here on
        toolNames.set(`agent:${b.tool_use_id}`, 'bg')
        push('agent', `a${i}`, { aid: agentKey(b.tool_use_id), ph: 'start', status: 'running', atype: toolNames.get(b.tool_use_id) || 'Bash', bg: true })
      }
      if (b.type === 'tool_result' && !opts.sidechain && toolNames.has(`agent:${b.tool_use_id}`)) {
        // the result of an Agent / background call: only the status and agent id of the structured
        // result are read (never its content); a failure also falls through to the error event below
        const kind = toolNames.get(`agent:${b.tool_use_id}`)      // 'fg' | 'bg'
        const aid = agentKey(b.tool_use_id)
        const tur = entry.toolUseResult && typeof entry.toolUseResult === 'object' ? entry.toolUseResult : null
        const sub = tur ? subIdOf(tur.agentId) : ''
        if (sub) push('agent', `l${i}`, { aid, ph: 'link', sub })
        for (const v of tur ? [tur.agentId, tur.backgroundTaskId] : []) { const k = agentKey(v); if (k) toolNames.set(`task:${k}`, aid) }
        if (b.is_error === true) push('agent', `e${i}`, { aid, ph: 'end', status: 'failed' })
        else if (kind === 'fg' && !(tur && /^(?:async_launched|teammate_spawned)$/.test(String(tur.status)))) push('agent', `e${i}`, { aid, ph: 'end', status: 'done' })
      }
      if (b.type === 'tool_result' && !opts.sidechain && toolNames.has(`stop:${b.tool_use_id}`)) {
        // a stop that reports success ends the agent for good (a failed or already-gone one changes nothing)
        const tur = entry.toolUseResult && typeof entry.toolUseResult === 'object' ? entry.toolUseResult : null
        if (b.is_error !== true && tur) push('agent', `s${i}`, { aid: toolNames.get(`stop:${b.tool_use_id}`), ph: 'end', status: 'stopped' })
      }
      if (b.type === 'text' && typeof b.text === 'string') {
        if (opts.sidechain) return                       // a subagent's first user message is its prompt
        if (b.text.includes('<task-notification>')) {
          // a background task / agent finished: only the status, the ids and a one-line summary
          const status = NOTE_STATUS[noteTag(b.text, 'status').toLowerCase()]
          const aid = agentKey(noteTag(b.text, 'tool-use-id')) || agentKey(noteTag(b.text, 'task-id'))
          const summary = cut(redact(oneLine(noteTag(b.text, 'summary'))), MAX_AGENT_DESC)
          // "completed" + "waiting on its own background work": the agent stopped but is alive and may resume (its own tool-use id is
          // a new one after a SendMessage resume, so the task id goes along as `sub`); a state, not an end, under a new event id
          const waiting = status === 'done' && /waiting on its own background work/i.test(noteTag(b.text, 'summary')) && !!aid
          if (waiting) push('agent', `w${i}`, { aid, ph: 'state', status: 'running', wait: true, ...(subIdOf(noteTag(b.text, 'task-id')) ? { sub: noteTag(b.text, 'task-id') } : {}) })
          else if (status && aid) push('agent', `n${i}`, { aid, ph: 'end', status, ...(summary ? { text: summary } : {}) })
          return
        }
        const text = userText(b.text)
        // typed into the terminal by the compact script, not by the owner: no "You" row, no owner presence
        if (text && !text.startsWith('[compact-continue]')) push('user', i, { text: cut(redact(text), MAX_TEXT) })
      } else if (b.type === 'tool_result' && b.is_error === true) {
        // only a short first line of an ERROR; the bodies of successful results are never read
        const raw = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map(c => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join(' ') : ''
        push('error', i, { name: toolNames.get(b.tool_use_id) || 'tool', text: cut(redact(oneLine(raw.split('\n')[0] || 'failed')), MAX_ERROR) })
      }
      return
    }
    if (b.type === 'text' && typeof b.text === 'string') {
      const text = b.text.trim()
      if (text) push('assistant', i, { text: cut(redact(text), opts.sidechain ? MAX_SUB_TEXT : MAX_TEXT) })
    } else if (b.type === 'tool_use') {
      const name = toolName(b.name)
      if (!name) return
      if (typeof b.id === 'string') { toolNames.set(b.id, name); if (toolNames.size > 500) toolNames.delete(toolNames.keys().next().value) }
      const arg = summarizeToolInput(b.input)
      push('tool', i, { name, ...(arg ? { arg } : {}) })
      const input = b.input && typeof b.input === 'object' ? b.input : {}
      const bg = input.run_in_background === true
      if (!opts.sidechain && typeof b.id === 'string' && (AGENT_TOOLS.has(name) || bg)) {
        // only name, subagent_type, description (and the command of a background Bash) are read; the prompt never is
        toolNames.set(`agent:${b.id}`, bg ? 'bg' : 'fg')
        const tn = cleanLabel(input.name, 80).trim()
        if (tn) toolNames.set(`task:${agentKey(tn)}`, agentKey(b.id))
        const desc = typeof input.description === 'string' ? input.description : AGENT_TOOLS.has(name) ? '' : arg
        const aname = cleanLabel(input.name, 80)
        push('agent', `a${i}`, { aid: agentKey(b.id), ph: 'start', status: 'running', ...(aname ? { name: aname } : {}), atype: cleanLabel(input.subagent_type, 40) || name, ...(desc ? { text: cut(redact(oneLine(desc)), MAX_AGENT_DESC) } : {}), ...(bg ? { bg: true } : {}) })
      }
      if (!opts.sidechain && typeof b.id === 'string' && STOP_TOOLS.has(name)) {
        // only the task id is read; unknown ids (the launch is not in this tail) are ignored
        const aid = toolNames.get(`task:${agentKey(input.task_id ?? input.shell_id)}`)
        if (aid) toolNames.set(`stop:${b.id}`, aid)
      }
    }
    // thinking, redacted_thinking, images, anything else: dropped
  })
  return out
}

export function parseLine(line, toolNames, opts = {}) {
  let entry
  try { entry = JSON.parse(line) } catch { return [] }
  if (opts.onEntry) { try { opts.onEntry(entry) } catch { /* the hook is optional */ } }
  return entryToEvents(entry, toolNames, opts)
}

// The context size a MAIN transcript entry reports: input + cache read + cache creation tokens of the usage of an
// assistant entry (what the model was sent for that turn). Subagent (sidechain) entries, synthetic / error entries and
// entries without a usage give null. -> { tokens, t, id } | null
export function contextTokens(entry) {
  if (!entry || typeof entry !== 'object' || entry.type !== 'assistant' || entry.isSidechain || entry.isApiErrorMessage) return null
  const msg = entry.message
  if (!msg || typeof msg !== 'object' || msg.model === '<synthetic>') return null
  const u = msg.usage
  if (!u || typeof u !== 'object') return null
  let tokens = 0
  for (const v of [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens]) {
    if (v === undefined || v === null) continue
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null
    tokens += v
  }
  if (!(tokens > 0) || tokens > MAX_CTX_TOKENS) return null
  const parsed = Date.parse(entry.timestamp)
  const id = typeof entry.uuid === 'string' ? entry.uuid.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 48) : ''
  return { tokens: Math.round(tokens), t: Number.isFinite(parsed) ? parsed : Date.now(), id }
}

// The hub's gate for pushed events: whatever a client sends is rebuilt from known fields, bounded
// and redacted again. -> event | null
export function sanitizeEvent(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || !KINDS.has(raw.k)) return null
  const str = (v, n, re) => (typeof v === 'string' ? (re ? v.replace(re, '') : v).slice(0, n) : '')
  let t = Number(raw.t)
  if (!Number.isFinite(t) || t < nowMs - 30 * 86_400_000) t = nowMs
  t = Math.min(Math.round(t), nowMs)
  const id = str(raw.id, 64, /[^A-Za-z0-9._:-]/g)
  const sub = typeof raw.sub === 'string' && SUB_ID_RE.test(raw.sub) ? raw.sub : ''
  if (raw.k === 'ctx') {
    // the main session's context size (see contextTokens): one number, nothing else
    const tokens = typeof raw.tokens === 'number' ? Math.round(raw.tokens) : NaN
    if (!Number.isFinite(tokens) || tokens < 0 || tokens > MAX_CTX_TOKENS) return null
    return { ...(id ? { id } : {}), t, k: 'ctx', tokens }
  }
  if (raw.k === 'agent') {
    // an agent / background task lifecycle event: labels and a bounded description only
    const aid = str(raw.aid, 64, /[^A-Za-z0-9._:-]/g)
    if (!aid || !AGENT_PHASES.has(raw.ph)) return null
    const status = AGENT_STATUSES.has(raw.status) ? raw.status : ''
    if ((raw.ph === 'state' || raw.ph === 'end') && !status) return null
    const label = (v, n) => str(v, n, /[^A-Za-z0-9 _.:-]/g).trim()
    const aname = label(raw.name, 80), atype = label(raw.atype, 40)
    const desc = cut(redact(oneLine(str(raw.text, MAX_AGENT_DESC + 40))), MAX_AGENT_DESC)
    const parent = str(raw.parent, 64, /[^A-Za-z0-9._:-]/g)      // aid of the agent that launched this one (start / link)
    return { ...(id ? { id } : {}), t, k: 'agent', aid, ph: raw.ph, ...(status ? { status } : {}), ...(aname ? { name: aname } : {}), ...(atype ? { atype } : {}), ...(desc ? { text: desc } : {}), ...(sub ? { sub } : {}), ...(parent && parent !== aid ? { parent } : {}), ...(raw.bg === true ? { bg: true } : {}), ...(raw.wait === true && raw.ph === 'state' ? { wait: true } : {}) }
  }
  if (sub && raw.k === 'user') return null          // a subagent's prompt is never stored
  const text = raw.k === 'tool' ? '' : cut(redact(str(raw.text, MAX_TEXT + 100)), sub ? MAX_SUB_TEXT : MAX_TEXT)
  const name = str(raw.name, 80, /[^A-Za-z0-9_.:-]/g)
  const arg = cut(redact(str(raw.arg, MAX_HUB_ARG)), MAX_HUB_ARG)
  if ((raw.k === 'user' || raw.k === 'assistant') && !text) return null
  if ((raw.k === 'tool' || raw.k === 'error') && !name) return null
  return { ...(id ? { id } : {}), t, k: raw.k, ...(sub ? { sub } : {}), ...(text ? { text } : {}), ...(name ? { name } : {}), ...(arg && raw.k === 'tool' ? { arg } : {}) }
}

// ---- locating and tailing the transcript -----------------------------------------------------

export function transcriptPath(sessionId, cwd, env = process.env) {
  if (!SESSION_ID_RE.test(String(sessionId))) return null
  return path.join(claudeConfigDir(env), 'projects', String(cwd).replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`)
}

// The expected path, else any project directory holding <sessionId>.jsonl (very long cwd names are
// shortened by Claude Code, and CLAUDE_CODE_SESSION_ID is unique anyway).
export function findTranscript(sessionId, cwd, env = process.env) {
  const expected = transcriptPath(sessionId, cwd, env)
  if (!expected) return null
  if (fs.existsSync(expected)) return expected
  const root = path.join(claudeConfigDir(env), 'projects')
  let dirs = []
  try { dirs = fs.readdirSync(root) } catch { return null }
  for (const d of dirs) {
    const p = path.join(root, d, `${sessionId}.jsonl`)
    if (fs.existsSync(p)) return p
  }
  return null
}

// The sub-mains that stopped with background work of their own ("is waiting on its own background work") and were not notified
// again since: found in the last `bytes` of the main transcript, which reaches back further than the tail's first read, so an MCP
// (re)start brings them back into the running tree. One wait event (the newest) per task id; a later notification of the same task
// (finished for good, or waiting again with a newer id) replaces it; older than maxAgeMs is dropped.
export function scanWaitingAgents(file, { bytes = 4 * 1024 * 1024, maxAgeMs = 86_400_000, now = Date.now } = {}) {
  let buf
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const size = fs.fstatSync(fd).size, n = Math.min(bytes, size)
      buf = Buffer.alloc(n)
      fs.readSync(fd, buf, 0, n, size - n)
      if (size > n) { const nl = buf.indexOf(0x0a); buf = nl < 0 ? Buffer.alloc(0) : buf.subarray(nl + 1) }
    } finally { fs.closeSync(fd) }
  } catch { return [] }
  const latest = new Map()
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.includes('task-notification')) continue
    const task = /<task-id>([A-Za-z0-9_-]{1,64})<\/task-id>/.exec(line)
    if (!task) continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    const ev = entryToEvents(entry, new Map()).find(e => e.k === 'agent')
    if (ev) latest.set(task[1], ev.wait ? ev : null)      // a line that merely quotes the tags is no notification
  }
  const t0 = now() - maxAgeMs
  return [...latest.values()].filter(ev => ev && ev.t >= t0)
}

// poll() reads what was appended since the last call and returns the new events. The first poll
// starts `backfillBytes` before the end of the file (the recent history, not the whole transcript).
// A truncated or replaced file is read again from the start. A partial last line waits for its newline;
// a line longer than maxLineBytes is skipped.
export function createTailer({ locate, backfillBytes = 256 * 1024, maxLineBytes = 8 * 1024 * 1024, chunkBytes = 1024 * 1024, maxPollBytes = 16 * 1024 * 1024, sidechain = false, onEntry = null, onReset = null }) {
  const toolNames = new Map()
  const parseOpts = { sidechain, onEntry }
  let file = null, ino = null, offset = 0, carry = Buffer.alloc(0), skipping = false, dropFirst = false, started = false

  function reset(next, st) {
    file = next; ino = st.ino; carry = Buffer.alloc(0); skipping = false
    if (onReset) { try { onReset(next) } catch { /* the hook is optional */ } }
    if (!started && st.size > backfillBytes) { offset = st.size - backfillBytes; dropFirst = true } else { offset = 0; dropFirst = false }
    started = true
  }

  function lines(buf, out) {
    let data = skipping ? buf : Buffer.concat([carry, buf])
    carry = Buffer.alloc(0)
    if (dropFirst || skipping) {
      const nl = data.indexOf(0x0a)
      if (nl < 0) { return }                       // still inside the dropped partial/oversize line
      data = data.subarray(nl + 1); dropFirst = false; skipping = false
    }
    const last = data.lastIndexOf(0x0a)
    if (last < 0) { carry = data; if (carry.length > maxLineBytes) { carry = Buffer.alloc(0); skipping = true } return }
    for (const raw of data.subarray(0, last).toString('utf8').split('\n')) if (raw.trim()) out.push(...parseLine(raw, toolNames, parseOpts))
    carry = Buffer.from(data.subarray(last + 1))
    if (carry.length > maxLineBytes) { carry = Buffer.alloc(0); skipping = true }
  }

  return {
    file: () => file,
    poll() {
      const out = []
      const found = locate()
      if (!found) return out
      let st
      try { st = fs.statSync(found) } catch { return out }
      if (found !== file || (ino !== null && st.ino !== ino && st.ino !== 0) || st.size < offset) reset(found, st)
      if (st.size <= offset) return out
      let fd
      try { fd = fs.openSync(found, 'r') } catch { return out }
      try {
        let budget = maxPollBytes
        const buf = Buffer.alloc(chunkBytes)
        while (offset < st.size && budget > 0) {
          const n = fs.readSync(fd, buf, 0, Math.min(chunkBytes, st.size - offset), offset)
          if (n <= 0) break
          offset += n; budget -= n
          lines(buf.subarray(0, n), out)
        }
      } finally { fs.closeSync(fd) }
      return out
    },
  }
}

// ---- subagents ---------------------------------------------------------------------------------

// Claude Code keeps each subagent in <project dir>/<sessionId>/subagents/agent-<id>.jsonl (same line
// format as the main transcript, isSidechain: true) plus agent-<id>.meta.json { agentType, description,
// name, toolUseId, ... }. The watcher tails the most recent ones and returns their events tagged with
// `sub`, plus an agent 'start' event (from the meta file) and 'state' events (running / done, from the
// last transcript entry: an assistant entry that ended its turn = done). Prompts are never forwarded.
//
// Parent linkage (the agent tree): meta.toolUseId is the id of the Agent / Task tool_use that launched the
// subagent, and that tool_use sits either in the main transcript (-> top level) or in another subagent's
// transcript (-> that subagent is the parent; its aid is agentKey(its meta.toolUseId) || its sub id). The watcher
// reads those transcripts incrementally (each file once, byte budget per poll, owners cached by tool_use id) and
// never guesses by timing. The start event is emitted once, as soon as the subagent is seen: when the owner is
// already known it carries `parent`; otherwise a later `link` event { aid, ph: 'link', sub, parent } follows once a
// later poll resolves it (an unresolved one stays at top level). No parent = top level. A subagent with no toolUseId
// (a named teammate spawned from inside a subagent: taskKind in_process_teammate) falls back to meta.parentAgentId, the
// sub id of its parent (-> that subagent's aid; an unknown sub id is taken verbatim; itself or a malformed id = none).
const SUB_FILE_RE = /^agent-([A-Za-z0-9_-]{1,64})\.jsonl$/

export function createSubagentWatcher({ locate, maxAgents = 24, maxAgeMs = 86_400_000, now = Date.now, backfillBytes = 24 * 1024, perPoll = 40, scanBudget = 4 * 1024 * 1024, scanFileMax = 16 * 1024 * 1024, scanFiles = 64 }) {
  const known = new Map()      // agent id -> { tailer, last, announced, state, aid, tuid, parent }
  const owners = new Map()     // Agent / Task tool_use id -> '' (main transcript) | sub id of the transcript holding it
  const scans = new Map()      // transcript file -> { offset, carry } (how far it was read for owners)

  const readMeta = file => {
    try {
      if (fs.statSync(file).size > 64 * 1024) return {}
      const m = JSON.parse(fs.readFileSync(file, 'utf8'))
      return m && typeof m === 'object' ? m : {}
    } catch { return {} }
  }
  const firstTimestamp = file => {
    try {
      const fd = fs.openSync(file, 'r')
      try {
        const buf = Buffer.alloc(16 * 1024)
        const n = fs.readSync(fd, buf, 0, buf.length, 0)
        const ts = Date.parse(JSON.parse(buf.toString('utf8', 0, n).split('\n')[0]).timestamp)
        return Number.isFinite(ts) ? ts : 0
      } finally { fs.closeSync(fd) }
    } catch { return 0 }
  }

  // the Agent / Task tool_use blocks of one transcript line -> owners (first seen wins)
  const collect = (line, owner) => {
    if (!line.includes('"tool_use"')) return
    let e
    try { e = JSON.parse(line) } catch { return }
    const c = e && e.message && e.message.content
    if (!Array.isArray(c)) return
    for (const b of c) {
      if (!b || b.type !== 'tool_use' || !AGENT_TOOLS.has(b.name) || typeof b.id !== 'string' || owners.has(b.id)) continue
      if (owners.size >= 20_000) owners.delete(owners.keys().next().value)
      owners.set(b.id, owner)
    }
  }
  // read one transcript on from where the last scan stopped, at most `budget` bytes; returns the bytes read
  const scanFile = (file, owner, budget) => {
    let fd
    try { fd = fs.openSync(file, 'r') } catch { return 0 }
    let used = 0
    try {
      const size = fs.fstatSync(fd).size
      let s = scans.get(file)
      if (!s || size < s.offset) { s = { offset: Math.max(0, size - scanFileMax), carry: Buffer.alloc(0) }; scans.set(file, s) }
      while (s.offset < size && used < budget) {
        const buf = Buffer.alloc(Math.min(256 * 1024, size - s.offset))
        const n = fs.readSync(fd, buf, 0, buf.length, s.offset)
        if (n <= 0) break
        s.offset += n; used += n
        const data = s.carry.length ? Buffer.concat([s.carry, buf.subarray(0, n)]) : buf.subarray(0, n)
        const nl = data.lastIndexOf(10)
        if (nl < 0) { s.carry = data.length > 4 * 1024 * 1024 ? Buffer.alloc(0) : Buffer.from(data); continue }
        s.carry = Buffer.from(data.subarray(nl + 1))
        for (const line of data.toString('utf8', 0, nl).split('\n')) collect(line, owner)
      }
    } catch { /* unreadable: try again next poll */ } finally { fs.closeSync(fd) }
    return used
  }
  const aidOfSub = (dir, id) => known.get(id)?.aid || agentKey(readMeta(path.join(dir, `agent-${id}.meta.json`)).toolUseId) || id

  return {
    poll() {
      const main = locate()
      if (!main) return []
      const dir = path.join(main.replace(/\.jsonl$/, ''), 'subagents')
      let names
      try { names = fs.readdirSync(dir) } catch { return [] }
      const t = now()
      const files = []
      for (const n of names) {
        const m = SUB_FILE_RE.exec(n)
        if (!m) continue
        let st
        try { st = fs.statSync(path.join(dir, n)) } catch { continue }
        if (t - st.mtimeMs <= maxAgeMs || known.has(m[1])) files.push({ id: m[1], file: path.join(dir, n), mtime: st.mtimeMs })
      }
      files.sort((a, b) => b.mtime - a.mtime)
      const out = []
      const picked = files.slice(0, maxAgents)
      for (const { id, file } of picked) {
        if (known.has(id)) continue
        const meta = readMeta(path.join(dir, `agent-${id}.meta.json`))
        const a = { announced: false, aid: agentKey(meta.toolUseId) || id, state: '', last: null, meta, tuid: typeof meta.toolUseId === 'string' ? meta.toolUseId : '', parent: undefined }
        a.tailer = createTailer({
          locate: () => file, backfillBytes, sidechain: true,
          onEntry: e => { if (e && (e.type === 'user' || e.type === 'assistant')) a.last = e },
        })
        known.set(id, a)
      }
      // owners of the tool_use ids not resolved yet: the main transcript first, then the newest subagent transcripts
      if (picked.some(({ id }) => { const a = known.get(id); return a.tuid && a.parent === undefined && !owners.has(a.tuid) })) {
        let budget = scanBudget
        budget -= scanFile(main, '', budget)
        for (const f of files.slice(0, scanFiles)) { if (budget <= 0) break; budget -= scanFile(f.file, f.id, budget) }
      }
      for (const { id, file, mtime } of picked) {
        const a = known.get(id)
        if (!a.tuid && a.parent === undefined) {
          const pid = a.meta?.parentAgentId
          a.parent = typeof pid === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(pid) && pid !== id ? aidOfSub(dir, pid) : ''
          if (a.parent === a.aid) a.parent = ''
        }
        if (a.tuid && a.parent === undefined && owners.has(a.tuid)) {
          const o = owners.get(a.tuid)
          const p = o === '' || o === id ? '' : aidOfSub(dir, o)
          a.parent = p === a.aid ? '' : p
        }
        const events = a.tailer.poll().slice(-perPoll).map(e => ({ ...e, sub: id }))
        if (!a.announced) {
          a.announced = true
          const meta = a.meta
          a.meta = null
          const aname = cleanLabel(meta.name, 80)
          a.linked = false
          out.push({
            id: `sub:${id}:start`, t: firstTimestamp(file) || mtime, k: 'agent', aid: a.aid, ph: 'start', status: 'running', sub: id,
            ...(aname ? { name: aname } : {}),
            atype: cleanLabel(meta.agentType, 40) || 'agent',
            ...(typeof meta.description === 'string' && meta.description.trim() ? { text: cut(redact(oneLine(meta.description)), MAX_AGENT_DESC) } : {}),
            ...(a.parent ? { parent: a.parent } : {}),
            bg: true,
          })
        }
        // the parent also goes as its own link event, even when it is in the start event: a hub that already holds the start
        // event of this agent (announced earlier without a parent, by an older MCP or before the owner was known) drops a start
        // event with a known id, and would never learn the parent otherwise
        if (a.parent && !a.linked) {
          a.linked = true
          out.push({ id: `sub:${id}:parent`, t: now(), k: 'agent', aid: a.aid, ph: 'link', sub: id, parent: a.parent })
        }
        out.push(...events)
        const e = a.last
        const uuid = e ? agentKey(e.uuid) : ''
        if (uuid) {
          const ended = e.type === 'assistant' && /^(?:end_turn|stop_sequence|max_tokens)$/.test(String(e.message?.stop_reason))
          const state = ended ? 'done' : 'running'
          const tt = Date.parse(e.timestamp)
          if (state !== a.state) {
            a.state = state
            out.push({ id: `sub:${id}:${state}:${uuid.slice(0, 24)}`, t: Number.isFinite(tt) ? tt : mtime, k: 'agent', aid: a.aid, ph: 'state', status: state, sub: id })
          }
        }
      }
      return out
    },
  }
}

// ---- pushing to the hub -----------------------------------------------------------------------

const BATCH = 100
// The hub takes at most 768 KB per push (hub/meshd.js MAX_ACTIVITY_BODY_BYTES). One event is at most ~100 KB
// (MAX_TEXT chars, 6 bytes each when every char is JSON-escaped), so a batch stops when its events' JSON passes this size
// (the rest of the 768 KB is room for the envelope), and always takes one event.
export const BATCH_BYTES = 512 * 1024
const QUEUE_MAX = 3000
const STATUS_EVERY_MS = 1000
const HEARTBEAT_MS = 60_000

// The front of the queue: at most BATCH events and BATCH_BYTES of JSON, at least one event.
export function takeBatch(queue) {
  let n = 0, bytes = 0
  while (n < queue.length && n < BATCH) {
    const b = Buffer.byteLength(JSON.stringify(queue[n]) || '')
    if (n && bytes + b > BATCH_BYTES) break
    bytes += b; n++
  }
  return queue.slice(0, n)
}

// New transcript events + the session status go to send({ events, status }). It ticks when the
// transcript file changes (fs.watch, so an event is on its way within ~100 ms of the line being
// written) and every intervalMs as the fallback (watching is not reliable on every filesystem).
// A failed send keeps the events (bounded) and backs off; it never throws into the caller.
//
// Usage limit (lib/limit.js): the same tail feeds a limit tracker. While the session is limited the pushed
// status is 'limited' and the payload carries `limit_resets_at` (epoch ms), so the hub and the phone know
// why it is silent and the hub stops renotifying it. `limit()` is the current state for the postman hold;
// `onLimit(state)` fires when it changes. `sessionId` may be a function (the id changes under /clear).
// Background work (lib/background.js): the payload carries `background`, how much of the session's own work still runs after its turn
// ended, so the hub does not call an idle session finished. `startedAt()`: when this claude process started (what an earlier one launched is gone).
// Returns { tick, stop, limit }; `timers: false` leaves the ticking to the caller (tests).
export function startActivityFeed({ sessionId, cwd, env = process.env, send, readStatus = () => null, intervalMs = 1000, now = Date.now, logger = () => {}, timers = true, onLimit = null, limitTz, startedAt = () => 0, readPanel = () => null }) {
  const tracker = createLimitTracker({ defaultTz: limitTz, now })
  // the newest main-transcript assistant usage; a { k: 'ctx', tokens } event goes out only when it differs from the last one sent
  let ctxNow = null, ctxSent = 0, housekeeping = false, sentHousekeeping = false, lastBackground = 0, sentBackground = 0
  let panel = null, sentPanel = 'null'
  const background = createBackgroundTracker()
  const tailer = createTailer({
    locate: () => findTranscript(typeof sessionId === 'function' ? sessionId() : sessionId, cwd, env),
    onEntry: e => { tracker.observe(e); background.observe(e); const c = contextTokens(e); if (c) ctxNow = c; housekeeping = updateHousekeeping(e, housekeeping) },
    onReset: () => { tracker.reset(); background.reset(); ctxNow = null; housekeeping = false },
  })
  const subagents = createSubagentWatcher({ locate: () => tailer.file(), now })
  const queue = []
  let limitKey = ''
  let lastLimit = 0, sentLimit = 0, baseStatus = null, baseWaiting = ''
  let lastStatus = null, sentStatus = null, lastWaiting = '', sentWaiting = '', statusAt = 0, lastSent = 0, failures = 0, retryAt = 0, sending = false, lastLogged = '', rerun = false
  let watcher = null, watched = null, debounce = null, waitScanned = null

  function watch() {
    const f = tailer.file()
    if (!timers || f === watched) return
    try { watcher?.close() } catch { /* ignore */ }
    watcher = null; watched = f
    if (!f) return
    try {
      watcher = fs.watch(f, { persistent: false }, () => {
        if (debounce) return
        debounce = setTimeout(() => { debounce = null; tick().catch(() => {}) }, 50)
        debounce.unref?.()
      })
      watcher.on('error', () => { watcher = null; watched = null })
    } catch { watched = null }   // the 1 s poll still covers it
  }

  async function tick() {
    if (sending) { rerun = true; return }
    try { await run() } finally {
      watch()
      if (rerun) { rerun = false; setImmediate(() => tick().catch(() => {})) }
    }
  }

  async function run() {
    let fresh = []
    try { fresh = tailer.poll() } catch (e) { logger(`activity: cannot read the transcript: ${e.message}`) }
    const mainFile = tailer.file()
    if (mainFile && mainFile !== waitScanned) { waitScanned = mainFile; try { fresh.unshift(...scanWaitingAgents(mainFile, { now })) } catch { /* optional */ } }
    try { fresh.push(...subagents.poll()) } catch (e) { logger(`activity: cannot read the subagent transcripts: ${e.message}`) }
    const ctxWant = ctxNow ? ctxNow.tokens : 0      // 0 = unknown: a new / emptied transcript clears the phone's meter
    if (ctxWant !== ctxSent) {
      fresh.push({ id: ctxNow ? `ctx:${ctxNow.id || ctxNow.t}:${ctxWant}` : `ctx:clear:${now()}`, t: ctxNow ? ctxNow.t : now(), k: 'ctx', tokens: ctxWant })
      ctxSent = ctxWant
    }
    queue.push(...fresh)
    const lim = tracker.state(now())
    lastLimit = lim.limited ? lim.resets_at : 0
    if (onLimit) {
      const key = lim.limited ? String(lim.resets_at) : ''
      if (key !== limitKey) { limitKey = key; try { onLimit(lim) } catch (e) { logger(`activity: limit hook failed: ${e.message}`) } }
    }
    if (queue.length > QUEUE_MAX) queue.splice(0, queue.length - QUEUE_MAX)
    const t = now()
    if (t - statusAt >= STATUS_EVERY_MS) {
      statusAt = t
      try { const s = readStatus(); baseStatus = s ? s.status : null; baseWaiting = s && s.status === 'waiting' && s.waitingFor ? s.waitingFor : '' } catch { /* keep the last one */ }
      try { lastBackground = background.count(startedAt() || 0) } catch { /* keep the last one */ }
      // only while the session is busy or a run is still open: an idle session reads nothing
      if (baseStatus === 'busy' || panel) { try { panel = readPanel() } catch { panel = null } }
    }
    lastStatus = lastLimit ? 'limited' : baseStatus      // out of usage outranks busy / idle
    lastWaiting = lastLimit ? '' : baseWaiting
    if (t < retryAt) return
    if (!queue.length && !(t - lastSent >= HEARTBEAT_MS) && lastStatus === sentStatus && lastWaiting === sentWaiting && lastLimit === sentLimit && housekeeping === sentHousekeeping && lastBackground === sentBackground && JSON.stringify(panel) === sentPanel) return
    sending = true
    const batch = takeBatch(queue)
    const hk = housekeeping, bg = lastBackground, pn = panel
    try {
      await send({ events: batch, status: lastStatus, ...(lastWaiting ? { waiting_for: lastWaiting } : {}), ...(lastLimit ? { limit_resets_at: lastLimit } : {}), ...(hk ? { housekeeping: true } : {}), background: bg, ...(pn ? { panel: pn } : {}) })
      queue.splice(0, batch.length)
      sentStatus = lastStatus; sentWaiting = lastWaiting; sentLimit = lastLimit; sentHousekeeping = hk; sentBackground = bg; sentPanel = JSON.stringify(pn)
      lastSent = t; failures = 0; retryAt = 0
      if (queue.length) rerun = true      // more than one batch was waiting
    } catch (e) {
      failures++
      retryAt = t + Math.min(60_000, 1500 * 2 ** Math.min(failures, 6))
      if (e.message !== lastLogged) { lastLogged = e.message; logger(`activity: push failed: ${e.message}`) }
    } finally { sending = false }
  }

  const timer = timers ? setInterval(() => { tick().catch(() => {}) }, intervalMs) : null
  timer?.unref()
  if (timers) setImmediate(() => tick().catch(() => {}))
  return { tick, limit: () => tracker.state(now()), stop: () => { if (timer) clearInterval(timer); if (debounce) clearTimeout(debounce); try { watcher?.close() } catch { /* ignore */ } } }
}
