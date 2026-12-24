// Read-only repo view for the phone: a session's directory tree (fs_list / fs_read) and its git state
// (repo_status / repo_diff). Everything here is pure reading: the only process started is git, through
// execFile with no shell, and only the subcommands in GIT_READ_ONLY. Nothing writes to the repo.
//
// Every `path` is relative to the session's base directory (resolveAllowed's real path), POSIX style.
// Paths are resolved with realpath and must stay inside the base: a symlink or junction that leads out is
// refused, and fs_list leaves such an entry out. `.git` is never shown, and files whose name looks like a
// secret are listed (hidden: true) but never read or diffed.
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { redact } from './transcript.js'

export const MAX_FILE_BYTES = 200 * 1024
export const MAX_DIFF_BYTES = 200 * 1024
const MAX_ENTRIES = 500
const MAX_STATUS_FILES = 300
const MAX_UNTRACKED_FILES = 200
const GIT_TIMEOUT_MS = 15000
const GIT_MAX_BUFFER = 8 * 1024 * 1024

// The only git subcommands this file may run. `git()` refuses anything else (a typo cannot become a write).
export const GIT_READ_ONLY = new Set(['rev-parse', 'status', 'diff', 'diff-index', 'ls-files'])

// The comparison key of a resolved path: case-insensitive where the file system usually is.
function pathKey(p) {
  let k = (process.platform === 'win32' ? path.win32 : path.posix).normalize(String(p))
  if (process.platform === 'win32') k = k.replace(/^\\\\\?\\(?=[A-Za-z]:)/, '')
  if (k.length > 1) k = k.replace(/[\\/]+$/, '') || k
  return process.platform === 'win32' || process.platform === 'darwin' ? k.toLowerCase() : k
}
const stripLong = p => (process.platform === 'win32' ? p.replace(/^\\\\\?\\(?=[A-Za-z]:)/, '') : p)
const insideKey = (key, baseKey) => key === baseKey || key.startsWith(baseKey.endsWith(path.sep) ? baseKey : baseKey + path.sep)

// ---- names that are never shown ---------------------------------------------------------------

const SENSITIVE = [
  /^\.env(\..*)?$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /\.(pem|key|p12|pfx|ppk|kdbx|jks|keystore|gpg)$/i,
  /^(credentials|\.npmrc|\.netrc|_netrc|\.pgpass|\.git-credentials|\.pypirc|\.htpasswd)$/i,
  /secret/i,
]
export const isSensitive = name => SENSITIVE.some(re => re.test(String(name ?? '')))

const DENIED = new Set(['bad_path', 'outside', 'not_allowed_path', 'sensitive'])
const MESSAGES = {
  bad_path: 'that path is not valid',
  outside: 'that path is outside this session\'s directory',
  not_allowed_path: 'that path is not shown',
  sensitive: 'that file is not shown',
  not_found: 'no such file or directory',
  not_dir: 'not a directory',
  is_dir: 'that is a directory',
  not_file: 'that is not a regular file',
  not_text: 'binary file',
  not_repo: 'not a git repository',
  git_failed: 'git could not read this directory',
}
function refuse(code) {
  return { ok: false, code, message: MESSAGES[code] ?? code, ...(DENIED.has(code) ? { denied: true } : {}) }
}

// ---- confinement ------------------------------------------------------------------------------

const isGitSegment = s => s.toLowerCase() === '.git'

// A resolved path (a link followed) must not run through a `.git` directory of the base either.
function viaGit(real, baseReal) {
  const rest = path.relative(baseReal, real)
  return rest.split(path.sep).some(isGitSegment)
}

// A relative path the phone may name: POSIX separators only, no drive, no absolute path, no `..`, no NUL,
// at most 1024 chars. Returns the normalized form ('' = the base itself) or null.
function cleanRel(rel) {
  if (typeof rel !== 'string' || rel.length > 1024) return null
  if (rel.includes('\0') || rel.includes('\\')) return null
  if (process.platform === 'win32' && rel.includes(':')) return null      // `name::$DATA` reaches a file past its name checks
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return null
  const parts = rel.split('/')
  if (parts.some(s => s === '..')) return null
  return parts.filter(s => s !== '' && s !== '.').join('/')
}

// -> { ok: true, real, rel } | { ok: false, code }. `real` is the realpath of base/rel (a link resolved),
// `rel` its normalized POSIX form.
export function safeResolve(base, rel) {
  const cleaned = cleanRel(rel)
  if (cleaned === null) return { ok: false, code: 'bad_path' }
  if (cleaned.split('/').some(isGitSegment)) return { ok: false, code: 'not_allowed_path' }
  let baseReal
  try { baseReal = stripLong(fs.realpathSync.native(base)) } catch { return { ok: false, code: 'not_found' } }
  let real
  try { real = stripLong(fs.realpathSync.native(path.join(baseReal, cleaned))) } catch { return { ok: false, code: 'not_found' } }
  if (!insideKey(pathKey(real), pathKey(baseReal))) return { ok: false, code: 'outside' }
  if (viaGit(real, baseReal)) return { ok: false, code: 'not_allowed_path' }
  return { ok: true, real, rel: cleaned }
}

// The same checks as safeResolve but for a path that may not exist (a deleted file): the nearest existing
// ancestor is resolved and must stay inside the base, so a symlinked directory cannot be used to diff out.
function resolveLoose(base, rel) {
  const cleaned = cleanRel(rel)
  if (cleaned === null) return { ok: false, code: 'bad_path' }
  if (cleaned.split('/').some(isGitSegment)) return { ok: false, code: 'not_allowed_path' }
  let baseReal
  try { baseReal = stripLong(fs.realpathSync.native(base)) } catch { return { ok: false, code: 'not_found' } }
  let cur = path.join(baseReal, cleaned)
  const full = cur
  let real = null
  for (;;) {
    try { real = stripLong(fs.realpathSync.native(cur)); break } catch {
      const up = path.dirname(cur)
      if (up === cur) break
      cur = up
    }
  }
  if (real === null) return { ok: false, code: 'not_found' }
  if (!insideKey(pathKey(real), pathKey(baseReal))) return { ok: false, code: 'outside' }
  if (viaGit(real, baseReal)) return { ok: false, code: 'not_allowed_path' }
  return { ok: true, rel: cleaned, ...(cur === full ? { real } : {}) }      // `real` only when the path itself exists
}

// ---- reading text -----------------------------------------------------------------------------

// A strict UTF-8 decode; when the read was cut mid-character, up to 3 trailing bytes are dropped.
function decodeText(buf, truncated) {
  if (buf.subarray(0, 8000).includes(0)) return null
  const drops = truncated ? [0, 1, 2, 3] : [0]
  for (const drop of drops) {
    if (buf.length - drop < 0) continue
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, buf.length - drop)) } catch { /* try a byte shorter */ }
  }
  return null
}

// -> { ok: true, text, size, truncated } | { ok: false, code }. Reads at most MAX_FILE_BYTES.
function readTextFile(abs) {
  let fd
  try {
    const pre = fs.statSync(abs)      // before open(): opening a named pipe would block the daemon
    if (pre.isDirectory()) return { ok: false, code: 'is_dir' }
    if (!pre.isFile()) return { ok: false, code: 'not_file' }
  } catch { return { ok: false, code: 'not_found' } }
  try { fd = fs.openSync(abs, 'r') } catch { return { ok: false, code: 'not_found' } }
  try {
    const st = fs.fstatSync(fd)
    if (st.isDirectory()) return { ok: false, code: 'is_dir' }
    if (!st.isFile()) return { ok: false, code: 'not_file' }
    const size = st.size
    const truncated = size > MAX_FILE_BYTES
    const want = Math.min(size, MAX_FILE_BYTES)
    const buf = Buffer.alloc(want)
    let off = 0
    while (off < want) {
      let n
      try { n = fs.readSync(fd, buf, off, want - off, off) } catch { break }
      if (n <= 0) break
      off += n
    }
    const text = decodeText(buf.subarray(0, off), truncated)
    if (text === null) return { ok: false, code: 'not_text' }
    return { ok: true, text, size, truncated }
  } finally { try { fs.closeSync(fd) } catch { /* already closed */ } }
}

const lineCount = text => {
  if (!text) return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

const capBytes = (text, max) => {
  const buf = Buffer.from(text)
  if (buf.length <= max) return { text, truncated: false }
  let cut = buf.subarray(0, max).toString('utf8')
  const nl = cut.lastIndexOf('\n')
  if (nl >= 0) cut = cut.slice(0, nl + 1)
  return { text: cut, truncated: true }
}

// ---- fs_list / fs_read ------------------------------------------------------------------------

const byName = (a, b) => {
  const x = a.name.toLowerCase(), y = b.name.toLowerCase()
  return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

// The entries of base/rel: directories first, then files, each group case-insensitive by name. `.git` is
// left out; a link whose target is outside the base is left out; a sensitive name is listed hidden.
export function fsList(base, rel = '', { readdir = fs.readdirSync, stat = fs.statSync } = {}) {
  const r = safeResolve(base, rel)
  if (!r.ok) return refuse(r.code)
  let st
  try { st = stat(r.real) } catch { return refuse('not_found') }
  if (!st.isDirectory()) return refuse('not_dir')
  let baseKey
  try { baseKey = pathKey(stripLong(fs.realpathSync.native(base))) } catch { baseKey = pathKey(base) }
  let found = []
  try { found = readdir(r.real, { withFileTypes: true }) } catch { found = [] }
  const entries = []
  for (const e of found) {
    if (isGitSegment(e.name)) continue
    const full = path.join(r.real, e.name)
    let type = null, size
    if (e.isSymbolicLink()) {
      try {
        const lreal = stripLong(fs.realpathSync.native(full))
        if (!insideKey(pathKey(lreal), baseKey)) continue      // leads out: not shown
        if (viaGit(lreal, stripLong(fs.realpathSync.native(base)))) continue      // leads into .git: not shown
        const target = stat(full)
        type = target.isDirectory() ? 'dir' : target.isFile() ? 'file' : null
        if (type === 'file') size = target.size
      } catch { continue }
    } else if (e.isDirectory()) type = 'dir'
    else if (e.isFile()) {
      type = 'file'
      try { size = stat(full).size } catch { size = 0 }
    }
    if (!type) continue
    const entry = { name: e.name, type }
    if (type === 'file') entry.size = size ?? 0
    if (isSensitive(e.name)) entry.hidden = true
    entries.push(entry)
  }
  entries.sort((a, b) => (a.type === b.type ? 0 : a.type === 'dir' ? -1 : 1) || byName(a, b))
  return {
    ok: true,
    result: { path: r.rel, entries: entries.slice(0, MAX_ENTRIES), ...(entries.length > MAX_ENTRIES ? { truncated: true } : {}) },
  }
}

// The text of base/rel (never a directory, never a sensitive name), redacted.
export function fsRead(base, rel, _impl = {}) {
  const r = safeResolve(base, rel)
  if (!r.ok) return refuse(r.code)
  if (isSensitive(path.posix.basename(r.rel)) || isSensitive(path.basename(r.real))) return refuse('sensitive')
  const rd = readTextFile(r.real)
  if (!rd.ok) return refuse(rd.code)
  return { ok: true, result: { path: r.rel, size: rd.size, text: redact(rd.text), truncated: rd.truncated } }
}

// ---- git --------------------------------------------------------------------------------------

const GIT_PREFIX = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-c', 'diff.external=', '-c', 'core.pager=cat']
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short']

// `git diff HEAD` refreshes the index when only a timestamp changed (a write that ignores --no-optional-locks and
// can make an agent's own `git add` fail on index.lock): the plumbing `diff-index` never writes it. With no HEAD
// the index is compared with the empty tree (`diff --cached`, no refresh either).
function diffArgs(haveHead, flags, tail) {
  return haveHead ? ['diff-index', [...flags, '-M', 'HEAD', ...tail]] : ['diff', ['--cached', ...flags, ...tail]]
}

function gitEnv() {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_EXTERNAL_DIFF: '', GIT_NO_LAZY_FETCH: '1' }
  // the daemon's own repo / config overrides must not redirect the view
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG(_.*)?)$/.test(k)) delete env[k]
  return env
}

// git(base, sub, args, { execFile }) -> Promise<{ code, stdout, stderr }>; never rejects. Only a subcommand
// in GIT_READ_ONLY may run; anything else throws (never a shell, never a write).
export function git(base, sub, args, { execFile: run = execFile } = {}) {
  if (!GIT_READ_ONLY.has(sub)) throw new Error(`git ${sub} is not a read-only command`)
  return new Promise(resolve => {
    try {
      run('git', [...GIT_PREFIX, sub, ...args], {
        cwd: base, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: GIT_MAX_BUFFER, encoding: 'utf8', env: gitEnv(),
      }, (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        resolve({ code: typeof err.code === 'number' ? err.code : 1, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      })
    } catch (e) { resolve({ code: 1, stdout: '', stderr: String(e?.message ?? e) }) }
  })
}

const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])
function statusLetter(x, y) {
  if (x === '?' || y === '?') return '?'
  if (UNMERGED.has(x + y)) return 'U'
  if (x === 'R' || y === 'R') return 'R'
  if (x === 'D' || y === 'D') return 'D'
  if (x === 'A') return 'A'
  return 'M'
}

// `## main...origin/main` -> main; detached or unborn -> null.
function parseBranch(rec) {
  const s = rec.slice(3)
  if (s.startsWith('No commits yet on ')) return null
  const name = s.split('...')[0]
  return !name || name.startsWith('HEAD') ? null : name
}

const stripPrefix = (p, prefix) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p)

// `--porcelain=v1 -z` records; status paths are relative to the repository root, so the base's prefix is
// stripped. A rename/copy record is followed by the original path, which is skipped.
function parseStatus(out, prefix) {
  const tokens = out.split('\0')
  let branch = null
  const entries = []
  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i]
    if (!rec) continue
    if (rec.startsWith('## ')) { branch = parseBranch(rec); continue }
    if (rec.length <= 3) continue
    const x = rec[0], y = rec[1]
    const p = stripPrefix(rec.slice(3), prefix)
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') i++
    if (p) entries.push({ path: p, status: statusLetter(x, y) })
  }
  return { branch, entries }
}

// `--numstat -z`: add \t del \t path \0 (a rename has an empty path then old \0 new \0). `-` = binary.
function parseNumstat(out) {
  const map = new Map()
  const tokens = out.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i]
    if (!rec) continue
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(rec)
    if (!m) continue
    let p = m[3]
    if (p === '') { p = tokens[i + 2] ?? tokens[i + 1] ?? ''; i += 2 }
    if (!p) continue
    if (m[1] === '-' || m[2] === '-') map.set(p, { add: null, del: null, binary: true })
    else map.set(p, { add: Number(m[1]), del: Number(m[2]) })
  }
  return map
}

const readPrefix = async (base, impl) => {
  const r = await git(base, 'rev-parse', ['--show-prefix'], impl)
  return r.code === 0 ? r.stdout.replace(/\r?\n$/, '') : ''
}

// The untracked file's numbers: the line count when it is small text, binary otherwise.
function untrackedStats(abs, rel) {
  let st
  try { st = fs.lstatSync(abs) } catch { return null }
  const link = st.isSymbolicLink()      // listed, but never followed (its target may be outside the base)
  if (!link && !st.isFile()) return null
  let add = null, binary = false
  if (link) binary = true
  else if (st.size > MAX_FILE_BYTES) binary = true
  else {
    const rd = readTextFile(abs)
    if (rd.ok) add = lineCount(rd.text)
    else binary = true
  }
  return {
    path: rel, status: '?', add, del: binary ? null : 0, ...(binary ? { binary: true } : {}),
    ...(isSensitive(path.posix.basename(rel)) ? { sensitive: true } : {}),
  }
}

// The git state of base: { repo: false, files: [] } when it is not in a repository, else the branch and the
// changed files (at most MAX_STATUS_FILES, sorted by path, relative to base).
export async function repoStatus(base, impl = {}) {
  const top = await git(base, 'rev-parse', ['--show-toplevel'], impl)
  if (top.code !== 0) return { ok: true, result: { repo: false, files: [] } }
  const prefix = await readPrefix(base, impl)
  const under = prefix ? ['--', '.'] : []
  const head = await git(base, 'rev-parse', ['--verify', 'HEAD'], impl)
  const haveHead = head.code === 0

  const st = await git(base, 'status', ['--porcelain=v1', '-z', '--untracked-files=normal', '--branch', ...under], impl)
  if (st.code !== 0) return refuse('git_failed')
  const { branch, entries } = parseStatus(st.stdout, prefix)

  const [nsSub, nsArgs] = diffArgs(haveHead, ['--numstat', '-z', ...DIFF_FLAGS, '--relative'], under)
  const numstat = parseNumstat((await git(base, nsSub, nsArgs, impl)).stdout)

  const files = new Map()
  for (const e of entries) {
    if (e.status === '?') continue
    const ns = numstat.get(e.path)
    files.set(e.path, {
      path: e.path, status: e.status, add: ns ? ns.add : 0, del: ns ? ns.del : 0,
      ...(ns?.binary ? { binary: true } : {}),
      ...(isSensitive(path.posix.basename(e.path)) ? { sensitive: true } : {}),
    })
  }

  // Untracked files (an untracked directory comes as `dir/`): expanded, capped, then measured.
  const untracked = []
  for (const e of entries) {
    if (e.status !== '?' || untracked.length >= MAX_UNTRACKED_FILES) continue
    if (!e.path.endsWith('/')) { untracked.push(e.path); continue }
    const dir = e.path.replace(/\/+$/, '')
    const ls = await git(base, 'ls-files', ['--others', '--exclude-standard', '-z', '--', dir], impl)
    if (ls.code !== 0) continue
    for (const p of ls.stdout.split('\0')) {
      if (!p || untracked.length >= MAX_UNTRACKED_FILES) continue
      untracked.push(p)
    }
  }
  for (const p of untracked) {
    // git follows directory junctions: the folder part must resolve inside the base, the last part is never followed
    const dirPart = path.posix.dirname(p)
    const pr = safeResolve(base, dirPart === '.' ? '' : dirPart)
    if (!pr.ok) continue
    const info = untrackedStats(path.join(pr.real, path.posix.basename(p)), p)
    if (info) files.set(p, info)
  }

  const list = [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return {
    ok: true,
    result: {
      repo: true, root: base, branch, files: list.slice(0, MAX_STATUS_FILES),
      ...(list.length > MAX_STATUS_FILES ? { truncated: true } : {}),
    },
  }
}

// The status letter of one path from a targeted --porcelain run (null when the file is clean).
function statusOf(out, prefix, rel) {
  const { entries } = parseStatus(out, prefix)
  const hit = entries.find(e => e.path === rel || e.path === `${rel}/`)
  return hit?.status ?? null
}

function untrackedDiff(rel, text) {
  const lines = text.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const n = lines.length
  const head = `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +${n ? 1 : 0},${n} @@\n`
  return n ? head + lines.map(l => `+${l}`).join('\n') + '\n' : head
}

// The unified diff of base/rel: tracked changes from git, an untracked file synthesized. Binary -> no text.
export async function repoDiff(base, rel, impl = {}) {
  const r = resolveLoose(base, rel)
  if (!r.ok) return refuse(r.code)
  const cleaned = r.rel
  if (cleaned === '') return refuse('is_dir')      // a diff is of one file: a folder would carry the sensitive ones along
  const sensitive = isSensitive(path.posix.basename(cleaned)) || (!!r.real && isSensitive(path.basename(r.real)))
  const pathspec = cleaned === '' ? '.' : cleaned
  const empty = (status, extra) => ({ ok: true, result: { path: cleaned, status, diff: '', truncated: false, binary: false, ...extra } })

  const top = await git(base, 'rev-parse', ['--show-toplevel'], impl)
  if (top.code !== 0) return refuse('not_repo')
  const prefix = await readPrefix(base, impl)
  const head = await git(base, 'rev-parse', ['--verify', 'HEAD'], impl)
  const haveHead = head.code === 0

  // A full status (not limited by a pathspec) so rename detection still names this path, as repo_status does.
  const st = await git(base, 'status', ['--porcelain=v1', '-z', '--untracked-files=normal', ...(prefix ? ['--', '.'] : [])], impl)
  const letter = st.code === 0 ? statusOf(st.stdout, prefix, cleaned || '.') : null
  if (sensitive) return empty(letter ?? 'M', { sensitive: true })

  const ls = await git(base, 'ls-files', ['-z', '--', pathspec], impl)
  const lsNames = ls.code === 0 ? ls.stdout.split('\0').filter(Boolean) : []
  if (lsNames.length > 1 || (lsNames.length === 1 && lsNames[0] !== cleaned)) return refuse('is_dir')      // a folder (or a prefix), not a file
  const tracked = lsNames.length === 1

  if (!tracked) {
    const rd = (() => {
      let stat
      try { stat = fs.statSync(path.join(base, cleaned)) } catch { return null }
      if (!stat.isFile()) return null
      return readTextFile(path.join(base, cleaned))      // resolveLoose proved the real path is inside the base
    })()
    if (!rd) return empty(letter ?? '?')
    if (!rd.ok) return empty(letter ?? '?', { binary: true })
    const cap = capBytes(untrackedDiff(cleaned, rd.text), MAX_DIFF_BYTES)
    return { ok: true, result: { path: cleaned, status: letter ?? '?', diff: redact(cap.text), truncated: cap.truncated, binary: false } }
  }

  // `<path>` also matches `<path>/*` of HEAD (a folder replaced by a file): only this one file may be in the diff
  const [nmSub, nmArgs] = diffArgs(haveHead, ['--name-only', '-z', '--relative'], ['--', pathspec])
  const names = await git(base, nmSub, nmArgs, impl)
  if (names.code !== 0) return refuse('git_failed')
  if (names.stdout.split('\0').filter(Boolean).some(n => n !== cleaned)) return refuse('is_dir')

  const [dfSub, dfArgs] = diffArgs(haveHead, [...DIFF_FLAGS, '--unified=3', '--relative'], ['--', pathspec])
  const d = await git(base, dfSub, dfArgs, impl)
  if (d.code !== 0) return refuse('git_failed')
  const binary = /^Binary files .* differ$/m.test(d.stdout) || d.stdout.includes('GIT binary patch')
  if (binary) return empty(letter ?? 'M', { binary: true })
  const cap = capBytes(d.stdout, MAX_DIFF_BYTES)
  return { ok: true, result: { path: cleaned, status: letter ?? 'M', diff: redact(cap.text), truncated: cap.truncated, binary: false } }
}
