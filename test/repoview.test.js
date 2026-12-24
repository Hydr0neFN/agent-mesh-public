// Read-only repo view (lib/repoview.js): path confinement, text-only reads, git status / diff, and the guarantee
// that nothing writes to the repository. Uses a real temp directory and the real git.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpDir } from './helpers.js'
import { safeResolve, fsList, fsRead, repoStatus, repoDiff, git, GIT_READ_ONLY, MAX_FILE_BYTES, MAX_DIFF_BYTES } from '../lib/repoview.js'
import crypto from 'node:crypto'

let haveGit = true
try { execFileSync('git', ['--version'], { stdio: 'ignore' }) } catch { haveGit = false }
const gitTest = (name, fn) => test(name, { skip: haveGit ? false : 'git is not installed' }, fn)

const G = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString()
const write = (base, rel, text) => { fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true }); fs.writeFileSync(path.join(base, rel), text) }
const sha = file => crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex')

// a repo with a first commit
function repo() {
  const base = fs.realpathSync.native(tmpDir('repoview-'))
  G(base, 'init', '-q')
  write(base, 'a.txt', 'one\ntwo\nthree\n')
  write(base, 'gone.txt', 'bye\n')
  write(base, 'src/b.js', 'let b = 1\n')
  write(base, '.env', 'KEY=1\n')
  fs.writeFileSync(path.join(base, 'bin.dat'), Buffer.from([0, 1, 2, 3]))
  G(base, 'add', '-A')
  G(base, 'commit', '-q', '-m', 'first')
  return base
}

// a link that points out of the base; null when the platform refuses to create it
function link(target, at, type) {
  try { fs.symlinkSync(target, at, type); return true } catch { return false }
}

test('safeResolve refuses dot-dot, absolute, drive, backslash, NUL and .git paths', () => {
  const base = fs.realpathSync.native(tmpDir('repoview-'))
  write(base, 'ok.txt', 'x')
  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'C:\\x', 'C:/x', 'a\\b', 'a\0b', 'x'.repeat(1025)]) {
    assert.equal(safeResolve(base, bad).code, 'bad_path', JSON.stringify(bad))
  }
  assert.equal(safeResolve(base, 5).code, 'bad_path')
  assert.equal(safeResolve(base, '.git/config').code, 'not_allowed_path')
  assert.equal(safeResolve(base, 'sub/.GIT/x').code, 'not_allowed_path')
  assert.equal(safeResolve(base, 'missing').code, 'not_found')
  assert.deepEqual(safeResolve(base, 'ok.txt').ok, true)
  assert.equal(safeResolve(base, '').rel, '')
})

test('a link that leads out of the base is refused everywhere and left out of the listing', t => {
  const base = fs.realpathSync.native(tmpDir('repoview-'))
  const outside = fs.realpathSync.native(tmpDir('repoview-out-'))
  write(outside, 'secret.txt', 'outside\n')
  write(base, 'inside.txt', 'inside\n')
  const dirLink = link(outside, path.join(base, 'out'), 'junction')
  const fileLink = link(path.join(outside, 'secret.txt'), path.join(base, 'peek.txt'), 'file')
  const okLink = link(path.join(base, 'inside.txt'), path.join(base, 'alias.txt'), 'file')
  if (!dirLink && !fileLink && !okLink) return t.skip('cannot create links here')
  if (dirLink) {
    assert.equal(safeResolve(base, 'out').code, 'outside')
    assert.equal(fsList(base, 'out').code, 'outside')
    assert.equal(fsRead(base, 'out/secret.txt').code, 'outside')
  }
  if (fileLink) assert.equal(fsRead(base, 'peek.txt').code, 'outside')
  const names = fsList(base, '').result.entries.map(e => e.name)
  assert.ok(names.includes('inside.txt'))
  assert.equal(names.includes('out'), false, 'escaping directory link is not listed')
  assert.equal(names.includes('peek.txt'), false, 'escaping file link is not listed')
  if (okLink) {
    assert.ok(names.includes('alias.txt'))
    assert.equal(fsRead(base, 'alias.txt').result.text, 'inside\n')
  }
})

test('repo_diff does not follow a link out either', async t => {
  const base = fs.realpathSync.native(tmpDir('repoview-'))
  const outside = fs.realpathSync.native(tmpDir('repoview-out-'))
  write(outside, 'f.txt', 'x\n')
  if (!link(outside, path.join(base, 'out'), 'junction')) return t.skip('cannot create links here')
  const r = await repoDiff(base, 'out/f.txt')
  assert.deepEqual([r.ok, r.denied, r.code], [false, true, 'outside'])
})

test('fs_list: directories first and sorted, .git left out, a secret-looking name listed as hidden, 500 cap', () => {
  const base = fs.realpathSync.native(tmpDir('repoview-'))
  fs.mkdirSync(path.join(base, '.git'))
  fs.mkdirSync(path.join(base, 'zdir'))
  fs.mkdirSync(path.join(base, 'Adir'))
  write(base, 'b.txt', 'bb')
  write(base, 'A.txt', 'a')
  write(base, '.env', 'K=1')
  write(base, 'server.pem', 'x')
  const r = fsList(base, '')
  assert.deepEqual(r.result.entries.map(e => e.name), ['Adir', 'zdir', '.env', 'A.txt', 'b.txt', 'server.pem'])
  assert.deepEqual(r.result.entries.filter(e => e.hidden).map(e => e.name), ['.env', 'server.pem'])
  assert.equal(r.result.entries.find(e => e.name === 'b.txt').size, 2)
  assert.equal(fsList(base, 'b.txt').code, 'not_dir')
  const many = fs.realpathSync.native(tmpDir('repoview-'))
  for (let i = 0; i < 520; i++) fs.writeFileSync(path.join(many, `f${i}.txt`), '')
  const big = fsList(many, '')
  assert.equal(big.result.entries.length, 500)
  assert.equal(big.result.truncated, true)
})

test('fs_read: text, size cap, binary and sensitive refusals, redaction', () => {
  const base = fs.realpathSync.native(tmpDir('repoview-'))
  const token = 'ghp_' + 'a1B2c3D4e5'.repeat(4)
  write(base, 'note.txt', `hello\ntoken ${token}\n`)
  write(base, 'big.txt', 'x'.repeat(MAX_FILE_BYTES + 5000))
  write(base, 'u.txt', 'caf\u00e9 \u4e2d\u6587\n')
  fs.writeFileSync(path.join(base, 'nul.bin'), Buffer.from('ab\0cd'))
  fs.writeFileSync(path.join(base, 'bad.txt'), Buffer.from([0x61, 0xff, 0xfe, 0x62]))
  write(base, '.env', 'A=1')
  write(base, 'server.pem', 'x')
  write(base, 'dir/x.txt', 'x')
  const n = fsRead(base, 'note.txt')
  assert.equal(n.ok, true)
  assert.ok(n.result.text.startsWith('hello\n'))
  assert.equal(n.result.text.includes(token), false, 'token redacted')
  assert.equal(n.result.truncated, false)
  const b = fsRead(base, 'big.txt')
  assert.equal(b.result.truncated, true)
  assert.equal(b.result.size, MAX_FILE_BYTES + 5000)
  assert.equal(b.result.text.length, MAX_FILE_BYTES)
  assert.equal(fsRead(base, 'u.txt').result.text, 'caf\u00e9 \u4e2d\u6587\n')
  assert.deepEqual([fsRead(base, 'nul.bin').ok, fsRead(base, 'nul.bin').code], [false, 'not_text'])
  assert.equal(fsRead(base, 'bad.txt').code, 'not_text')
  for (const p of ['.env', 'server.pem']) {
    const r = fsRead(base, p)
    assert.deepEqual([r.ok, r.denied, r.code], [false, true, 'sensitive'], p)
  }
  assert.equal(fsRead(base, 'dir').code, 'is_dir')
  assert.equal(fsRead(base, 'dir/none').code, 'not_found')
})

test('fs_read: a multi-byte character cut by the size cap does not make the file binary', () => {
  const base = fs.realpathSync.native(tmpDir('repoview-'))
  write(base, 'wide.txt', 'a' + '\u4e2d'.repeat(Math.ceil(MAX_FILE_BYTES / 3) + 10))
  const r = fsRead(base, 'wide.txt')
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200))
  assert.equal(r.result.truncated, true)
})

gitTest('repo_status: modified, added, deleted, untracked, binary, branch', async () => {
  const base = repo()
  write(base, 'a.txt', 'one\nTWO\nthree\nfour\n')
  fs.unlinkSync(path.join(base, 'gone.txt'))
  write(base, 'new.txt', 'n1\nn2\n')
  G(base, 'add', 'new.txt')
  write(base, 'untracked/x.txt', 'x1\nx2\nx3\n')
  write(base, 'untracked/y.txt', 'y\n')
  fs.writeFileSync(path.join(base, 'bin.dat'), Buffer.from([0, 9, 9, 9, 9]))
  write(base, '.env', 'KEY=2\n')
  const r = await repoStatus(base)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.result.repo, true)
  assert.ok(r.result.branch, 'branch name')
  const by = Object.fromEntries(r.result.files.map(f => [f.path, f]))
  assert.deepEqual([by['a.txt'].status, by['a.txt'].add, by['a.txt'].del], ['M', 2, 1])
  assert.deepEqual([by['gone.txt'].status, by['gone.txt'].add, by['gone.txt'].del], ['D', 0, 1])
  assert.deepEqual([by['new.txt'].status, by['new.txt'].add, by['new.txt'].del], ['A', 2, 0])
  assert.deepEqual([by['untracked/x.txt'].status, by['untracked/x.txt'].add, by['untracked/x.txt'].del], ['?', 3, 0])
  assert.equal(by['untracked/y.txt'].add, 1)
  assert.equal(by['bin.dat'].binary, true)
  assert.equal(by['bin.dat'].add, null)
  assert.equal(by['.env'].sensitive, true)
  assert.deepEqual(r.result.files.map(f => f.path), [...r.result.files.map(f => f.path)].sort())
})

gitTest('repo_status: not a repository, and a subfolder of a repository', async () => {
  const plain = fs.realpathSync.native(tmpDir('repoview-plain-'))
  const none = await repoStatus(plain)
  assert.deepEqual([none.ok, none.result.repo, none.result.files], [true, false, []])
  const base = repo()
  write(base, 'src/b.js', 'let b = 2\n')
  write(base, 'a.txt', 'changed\n')
  const sub = await repoStatus(path.join(base, 'src'))
  assert.deepEqual(sub.result.files.map(f => [f.path, f.status, f.add, f.del]), [['b.js', 'M', 1, 1]])
  const d = await repoDiff(path.join(base, 'src'), 'b.js')
  assert.ok(d.result.diff.includes('+let b = 2'), d.result.diff)
})

gitTest('repo_diff: modified file, untracked file, deleted file, binary, no commits yet', async () => {
  const base = repo()
  write(base, 'a.txt', 'one\nTWO\nthree\n')
  write(base, 'fresh.txt', 'p\nq\n')
  fs.unlinkSync(path.join(base, 'gone.txt'))
  fs.writeFileSync(path.join(base, 'bin.dat'), Buffer.from([0, 7, 7]))
  const m = await repoDiff(base, 'a.txt')
  assert.equal(m.ok, true)
  assert.ok(m.result.diff.includes('@@') && m.result.diff.includes('+TWO') && m.result.diff.includes('-two'), m.result.diff)
  assert.equal(m.result.status, 'M')
  const u = await repoDiff(base, 'fresh.txt')
  assert.equal(u.result.status, '?')
  assert.ok(u.result.diff.includes('+++ b/fresh.txt') && u.result.diff.includes('+p\n+q\n'), u.result.diff)
  assert.equal(u.result.diff.split('\n').filter(l => l && !/^(---|\+\+\+|@@)/.test(l)).every(l => l.startsWith('+')), true)
  const d = await repoDiff(base, 'gone.txt')
  assert.equal(d.result.status, 'D')
  assert.ok(d.result.diff.includes('-bye'), d.result.diff)
  const bn = await repoDiff(base, 'bin.dat')
  assert.deepEqual([bn.result.binary, bn.result.diff], [true, ''])
  const clean = await repoDiff(base, 'src/b.js')
  assert.equal(clean.result.diff, '')
  assert.equal((await repoDiff(base, '../x')).code, 'bad_path')
  assert.equal((await repoDiff(base, '.git/config')).code, 'not_allowed_path')

  const young = fs.realpathSync.native(tmpDir('repoview-young-'))
  G(young, 'init', '-q')
  write(young, 'f.txt', 'one\n')
  G(young, 'add', 'f.txt')
  write(young, 'g.txt', 'two\n')
  const st = await repoStatus(young)
  assert.deepEqual(st.result.files.map(f => [f.path, f.status, f.add]), [['f.txt', 'A', 1], ['g.txt', '?', 1]])
  assert.ok((await repoDiff(young, 'f.txt')).result.diff.includes('+one'))
})

gitTest('repo_diff: a diff over the cap is cut at a line boundary and marked truncated; a sensitive file shows nothing', async () => {
  const base = repo()
  const lines = []
  for (let i = 0; i < 20000; i++) lines.push(`line number ${i} with some padding text`)
  write(base, 'a.txt', lines.join('\n') + '\n')
  const r = await repoDiff(base, 'a.txt')
  assert.equal(r.result.truncated, true)
  assert.ok(Buffer.byteLength(r.result.diff) <= MAX_DIFF_BYTES)
  assert.ok(r.result.diff.endsWith('\n'))
  write(base, '.env', 'KEY=top\n')
  const s = await repoDiff(base, '.env')
  assert.deepEqual([s.result.sensitive, s.result.diff], [true, ''])
})

test('git(): only the read-only subcommands run', async () => {
  assert.deepEqual([...GIT_READ_ONLY].sort(), ['diff', 'diff-index', 'ls-files', 'rev-parse', 'status'])
  for (const sub of ['add', 'checkout', 'reset', 'commit', 'config', 'stash', 'clean', 'gc', 'push', 'restore']) {
    assert.throws(() => git('.', sub, []), /not a read-only command/, sub)
  }
})

test('git is started with execFile (no shell), a fixed prefix and the environment that blocks locks and external diff', async () => {
  const calls = []
  const run = (cmd, args, opts, cb) => { calls.push({ cmd, args, opts }); cb(null, '', '') }
  await git('/x', 'status', ['--porcelain=v1'], { execFile: run })
  assert.equal(calls[0].cmd, 'git')
  assert.ok(calls[0].args.slice(0, 2).join(' ') === '--no-optional-locks --literal-pathspecs', calls[0].args.join(' '))
  assert.ok(calls[0].args.includes('core.fsmonitor=false') && calls[0].args.includes('diff.external='))
  assert.equal(calls[0].opts.shell, undefined)
  assert.equal(calls[0].opts.cwd, '/x')
  assert.equal(calls[0].opts.env.GIT_OPTIONAL_LOCKS, '0')
  assert.equal(calls[0].opts.env.GIT_EXTERNAL_DIFF, '')
})

gitTest('read-only guarantee: status and diff leave the index and the working tree untouched', async () => {
  const base = repo()
  write(base, 'a.txt', 'changed\n')
  write(base, 'new/file.txt', 'n\n')
  const index = path.join(base, '.git', 'index')
  const porcelain = G(base, 'status', '--porcelain')      // git's own refresh of the index happens here, before the measurement
  const before = { idx: sha(index), mtime: fs.statSync(index).mtimeMs, porcelain, tree: sha(path.join(base, 'a.txt')) }
  await repoStatus(base)
  await repoDiff(base, 'a.txt')
  await repoDiff(base, 'new/file.txt')
  fsList(base, '')
  fsRead(base, 'a.txt')
  assert.equal(sha(index), before.idx)
  assert.equal(fs.statSync(index).mtimeMs, before.mtime)
  assert.equal(G(base, 'status', '--porcelain'), before.porcelain)
  assert.equal(sha(path.join(base, 'a.txt')), before.tree)
})

// ---- critic follow-ups: a diff is of one file, links cannot reach .env or .git, no named pipe, no stream names ----

gitTest('repo_diff of a folder or the root is refused, so a sensitive file cannot ride along', async () => {
  const base = repo()
  write(base, 'src/server.key', 'old\n')
  G(base, 'add', '-A'); G(base, 'commit', '-q', '-m', 'key')
  write(base, 'src/server.key', 'old\nNEWKEYLINE\n')
  write(base, '.env', 'KEY=1\nNEWENVLINE=2\n')
  write(base, 'src/b.js', 'let b = 2\n')
  for (const rel of ['', 'src', 'src/']) {
    const r = await repoDiff(base, rel)
    assert.equal(r.ok, false, JSON.stringify(rel))
    assert.equal(r.code, 'is_dir')
    assert.ok(!JSON.stringify(r).includes('NEWKEYLINE') && !JSON.stringify(r).includes('NEWENVLINE'))
  }
  assert.ok((await repoDiff(base, 'src/b.js')).result.diff.includes('+let b = 2'))
  assert.equal((await repoDiff(base, 'src/server.key')).result.sensitive, true)
})

gitTest('repo_diff of a link to .env is sensitive (the real name counts); a link into .git is not shown', async t => {
  const base = repo()
  write(base, '.env', 'KEY=1\nLINKLEAK=2\n')
  if (!link('.env', path.join(base, 'envlink'))) return t.skip('cannot create a symlink here')
  const r = await repoDiff(base, 'envlink')
  assert.ok(!JSON.stringify(r).includes('LINKLEAK'))
  assert.equal(r.result?.sensitive, true)
  assert.equal(fsRead(base, 'envlink').code, 'sensitive')
  if (!link(path.join(base, '.git'), path.join(base, 'gj'), 'junction')) return t.skip('cannot create a junction here')
  assert.equal(fsRead(base, 'gj/config').code, 'not_allowed_path')
  assert.equal(fsList(base, 'gj').code, 'not_allowed_path')
  assert.equal((await repoDiff(base, 'gj/config')).code, 'not_allowed_path')
  assert.ok(!fsList(base, '').result.entries.some(e => e.name === 'gj'), 'a link into .git is left out of the listing')
})

test('a named pipe is not opened (the daemon would block) and a stream suffix is refused on Windows', t => {
  const base = fs.realpathSync.native(tmpDir('repoview-'))
  write(base, 'f.txt', 'x')
  if (process.platform === 'win32') {
    assert.equal(safeResolve(base, 'f.txt::$DATA').code, 'bad_path')
    assert.equal(safeResolve(base, 'f.txt:stream').code, 'bad_path')
    return
  }
  try { execFileSync('mkfifo', [path.join(base, 'pipe')]) } catch { return t.skip('mkfifo is not available') }
  assert.equal(fsRead(base, 'pipe').code, 'not_file')
})

gitTest('an untracked symlink is listed without being read', async t => {
  const base = repo()
  const outside = fs.realpathSync.native(tmpDir('repoview-out-'))
  write(outside, 'o.txt', 'a\nb\nc\n')
  if (!link(path.join(outside, 'o.txt'), path.join(base, 'ln.txt'))) return t.skip('cannot create a symlink here')
  const r = await repoStatus(base)
  const f = r.result.files.find(x => x.path === 'ln.txt')
  assert.ok(f, 'listed')
  assert.equal(f.binary, true)
  assert.equal(f.add, null)
})

// ---- opus review follow-ups ----

gitTest('a touched (not edited) file does not make status / diff rewrite .git/index', async () => {
  const base = repo()
  const idx = path.join(base, '.git', 'index')
  const later = new Date(Date.now() + 5000)
  fs.utimesSync(path.join(base, 'a.txt'), later, later)
  const before = sha(idx)
  await repoStatus(base)
  await repoDiff(base, 'a.txt')
  assert.equal(sha(idx), before, 'index bytes unchanged')
})

gitTest('repo_diff of a path that was a folder in HEAD and is now a file does not show the old folder files', async () => {
  const base = repo()
  write(base, 'keys/server.key', 'plain-key-material-0123\n')
  G(base, 'add', '-A'); G(base, 'commit', '-q', '-m', 'keys')
  G(base, 'rm', '-r', '-q', 'keys')
  write(base, 'keys', 'now a file\n')
  G(base, 'add', 'keys')
  const r = await repoDiff(base, 'keys')
  assert.ok(!JSON.stringify(r).includes('plain-key-material'))
  assert.equal(r.ok, false)
})

gitTest('repo_status leaves out untracked files that sit behind a junction out of the base', async t => {
  const base = repo()
  const outside = fs.realpathSync.native(tmpDir('repoview-out-'))
  write(outside, 'o.txt', 'a\nb\n')
  write(base, 'u/keep.txt', 'k\n')
  if (!link(outside, path.join(base, 'u', 'junc'), 'junction')) return t.skip('cannot create a junction here')
  const r = await repoStatus(base)
  const paths = r.result.files.map(f => f.path)
  assert.ok(paths.includes('u/keep.txt'))
  assert.ok(!paths.some(p => p.includes('junc/')), JSON.stringify(paths))
})
