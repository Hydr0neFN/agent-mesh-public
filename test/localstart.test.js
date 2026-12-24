// Local start (lib/localstart.js, `mesh start`): the permission check of the spool directory on both platforms, the
// daemon side (start-only, strict request shape, shared validation through agent.handle, expiry, audit without the
// prompt) and the CLI end to end against an in-process agent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'
import { tmpDir } from './helpers.js'
import { createAgent, listSessions, SESSION_ID_RE } from '../lib/agentd.js'
import { sddlProblems, checkSpool, prepareSpool, serveSpool, submitStart, spoolDir, PARAM_KEYS } from '../lib/localstart.js'

const MESH_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'mesh.js')
const USER = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
const SECRET = 'SECRET-PROMPT-7f3a do the thing'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const hex32 = () => crypto.randomBytes(16).toString('hex')

// ---- fixtures -----------------------------------------------------------------------------------------------

function fakeSpawn() {
  const calls = []
  const impl = (command, args, options) => { calls.push({ command, args, options }); return { on() {}, once() {}, unref() {}, pid: 1, stdin: { end() {}, on() {} }, stdout: { on() {} }, stderr: { on() {} } } }
  impl.calls = calls
  return impl
}

// <mesh home>/agentd is the agentd home, <agentd home>/local the spool; the agent is a real one with a stub spawn.
function setup({ roots, prepare = true, agentExtra = {} } = {}) {
  const meshHome = fs.realpathSync.native(tmpDir('localstart-'))
  const allowed = path.join(meshHome, 'allowed'), other = path.join(meshHome, 'other')
  fs.mkdirSync(allowed); fs.mkdirSync(other)
  const home = path.join(meshHome, 'agentd')
  const dir = spoolDir(home)
  const spawnImpl = fakeSpawn()
  const cfg = { dirs: [], problems: [], roots: roots ?? [allowed], max_sessions: 5, claude_bin: 'claude', terminal: 'auto', mode: 'window', permission_mode: 'bypassPermissions' }
  const agent = createAgent({ home, loadConfigImpl: () => cfg, spawnImpl, platform: 'win32', startWaitMs: 0, env: {}, registryDir: path.join(home, 'no-registry'), ...agentExtra })
  if (prepare) assert.deepEqual(prepareSpool(dir), { ok: true })
  const logs = []
  return { meshHome, allowed, other, home, dir, agent, spawnImpl, cfg, logs, logger: m => logs.push(m) }
}
const reqBody = (id, params, over = {}) => ({ v: 1, id, created_at: Date.now(), action: 'start', params, ...over })
function drop(dir, id, body) {
  fs.writeFileSync(path.join(dir, `${id}.req.json`), typeof body === 'string' ? body : JSON.stringify(body))
}
const readRes = (dir, id) => { try { return JSON.parse(fs.readFileSync(path.join(dir, `${id}.res.json`), 'utf8')) } catch { return null } }
const specOf = (home, id) => JSON.parse(fs.readFileSync(path.join(home, 'sessions', `${id}.json`), 'utf8'))

// ---- 1. SDDL ------------------------------------------------------------------------------------------------

test('sddlProblems: owner-only and user+SYSTEM+Administrators ACLs are fine', () => {
  assert.deepEqual(sddlProblems(`D:PAI(A;OICI;FA;;;${USER})`, { userSid: USER, ownerSid: USER }), [])
  assert.deepEqual(sddlProblems(`O:${USER}G:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER})`, { userSid: USER }), [])
  assert.deepEqual(sddlProblems(`O:BAG:SYD:P(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${USER})(A;;FA;;;CO)(A;;FA;;;OW)(A;;FA;;;S-1-3-0)`, { userSid: USER }), [])
  // exactly what `icacls /save` writes on Windows 11: no owner part
  assert.deepEqual(sddlProblems(`D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${USER})`, { userSid: USER, ownerSid: USER }), [])
  assert.deepEqual(sddlProblems(`D:P(A;OICI;FA;;;SY)(D;OICI;FA;;;WD)(A;OICI;FA;;;${USER})`, { userSid: USER, ownerSid: USER }), [], 'a deny entry never widens access')
})

test('sddlProblems: Everyone, Users, Authenticated Users, a foreign SID, a foreign owner, no DACL, unreadable entries are problems', () => {
  const bad = (sddl, opts = { userSid: USER, ownerSid: USER }) => sddlProblems(sddl, opts)
  const wd = bad(`D:PAI(A;OICI;FA;;;${USER})(A;OICI;FA;;;WD)`)
  assert.equal(wd.length, 1); assert.match(wd[0], /WD/)
  const bu = bad(`D:PAI(A;OICI;FA;;;SY)(A;;0x1200a9;;;BU)(A;OICI;FA;;;${USER})`)
  assert.equal(bu.length, 1); assert.match(bu[0], /BU/)
  assert.equal(bad(`D:(A;;FR;;;AU)`).length, 1)
  assert.equal(bad(`D:(A;;FR;;;S-1-1-0)`).length, 1, 'Everyone by SID')
  assert.equal(bad(`D:(A;;FR;;;S-1-5-32-545)`).length, 1, 'Users by SID')
  assert.equal(bad(`D:(A;;FA;;;S-1-5-21-9-9-9-1002)`).length, 1, 'another account')
  assert.equal(bad(`D:(A;;FA;;;${USER.toLowerCase()})`).length, 0, 'SID case does not matter')
  assert.ok(bad(`O:S-1-5-21-9-9-9-1002G:SYD:(A;;FA;;;S-1-5-21-9-9-9-1002)`, { userSid: USER }).length >= 1, 'foreign owner (its own ACE is allowed only as the owner, the owner itself is the problem)')
  assert.match(bad(`O:S-1-5-21-9-9-9-1002D:(A;;FA;;;SY)`, { userSid: USER }).join(), /owned by/)
  assert.ok(bad(`O:${USER}G:SY`, { userSid: USER }).some(p => /no DACL/.test(p)))
  assert.ok(bad('', { userSid: USER, ownerSid: USER }).some(p => /no DACL/.test(p)))
  assert.ok(bad(`D:(A;;FA;;;${USER})`, { userSid: USER }).some(p => /owner of the directory is unknown/.test(p)), 'no owner anywhere')
  assert.ok(bad(`D:(A;;FA;;;SY)(XA;;FX;;;WD;(@User.x==1))`).length >= 1, 'a conditional entry cannot be judged')
  assert.ok(bad(`D:(A;;FA)`).length >= 1)
})

// ---- 2. checkSpool / prepareSpool ----------------------------------------------------------------------------

const stat = ({ dir = true, link = false, uid = 1000, mode = 0o40700 } = {}) => ({ isDirectory: () => dir, isSymbolicLink: () => link, uid, mode, ino: 7, birthtimeMs: 1 })

test('checkSpool POSIX: a real directory of this user with mode 700 passes; a symlink, a file, another owner, group / other bits do not', () => {
  const dir = '/home/u/.agent-mesh/agentd/local'
  const run = s => checkSpool(dir, { platform: 'linux', uid: 1000, lstat: () => s })
  assert.deepEqual(run(stat()), { ok: true })
  assert.deepEqual(run(stat({ mode: 0o40500 })), { ok: true })
  assert.match(run(stat({ link: true })).problem, /symbolic link/)
  assert.match(run(stat({ dir: false })).problem, /not a directory/)
  assert.match(run(stat({ uid: 0 })).problem, /owned by uid 0/)
  for (const mode of [0o40770, 0o40777, 0o40701, 0o40750, 0o40707]) assert.match(run(stat({ mode })).problem, /must be 700/, mode.toString(8))
  assert.match(checkSpool(dir, { platform: 'linux', uid: 1000, lstat: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }) } }).problem, /does not exist/)
})

test('prepareSpool POSIX: creates the directory and sets mode 700; a symlink is refused', () => {
  const calls = []
  const root = tmpDir('localstart-prep-')
  const dir = path.join(root, 'local')
  const r = prepareSpool(dir, { platform: 'linux', uid: 1000, chmod: (p, m) => calls.push([p, m]), lstat: p => (fs.existsSync(p) ? stat() : (() => { throw new Error('none') })()) })
  assert.deepEqual(r, { ok: true })
  assert.deepEqual(calls, [[dir, 0o700]])
  assert.ok(fs.statSync(dir).isDirectory())
  assert.throws(() => prepareSpool(dir, { platform: 'linux', uid: 1000, lstat: () => stat({ link: true }) }), /symbolic link/)
})

test('checkSpool POSIX, real: mode 700 passes, 770 and 777 do not', t => {
  if (process.platform === 'win32') return t.skip('POSIX modes do not exist on Windows (the win32 branch is tested instead)')
  const dir = path.join(tmpDir('localstart-posix-'), 'local')
  assert.deepEqual(prepareSpool(dir), { ok: true })
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  for (const m of [0o770, 0o777, 0o707]) { fs.chmodSync(dir, m); assert.equal(checkSpool(dir).ok, false, m.toString(8)) }
  fs.chmodSync(dir, 0o700)
  assert.deepEqual(checkSpool(dir), { ok: true })
  const link = path.join(path.dirname(dir), 'link')
  fs.symlinkSync(dir, link)
  assert.match(checkSpool(link).problem, /symbolic link/)
})

function winExec(sddl, { owner = USER, bom = true, log = [] } = {}) {
  return (file, args, opts) => {
    const name = path.basename(file).toLowerCase()
    log.push([name, args])
    if (name === 'whoami.exe') return `"desktop\\me","${USER}"\r\n`
    if (name === 'icacls.exe' && args[1] === '/save') {
      const body = Buffer.from(`${args[0]}\r\n${sddl}\r\n`, 'utf16le')
      fs.writeFileSync(args[2], bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body)
      return 'Successfully processed 1 files; Failed processing 0 files\r\n'
    }
    if (name === 'powershell.exe') return `${owner}\r\n`
    return ''
  }
}

test('checkSpool win32 (injected icacls / whoami / owner): a user+SYSTEM ACL passes, with or without a BOM; Everyone or Users does not', () => {
  const dir = tmpDir('localstart-win-')
  const good = `D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${USER})`
  assert.deepEqual(checkSpool(dir, { platform: 'win32', exec: winExec(good) }), { ok: true })
  assert.deepEqual(checkSpool(dir, { platform: 'win32', exec: winExec(good, { bom: false }) }), { ok: true })
  const ev = checkSpool(dir, { platform: 'win32', exec: winExec(`${good}(A;OICI;FA;;;WD)`) })
  assert.equal(ev.ok, false); assert.match(ev.problem, /WD/)
  const bu = checkSpool(dir, { platform: 'win32', exec: winExec(`${good}(A;;0x1200a9;;;BU)`) })
  assert.equal(bu.ok, false); assert.match(bu.problem, /BU/)
  const foreign = checkSpool(dir, { platform: 'win32', exec: winExec(good, { owner: 'S-1-5-21-9-9-9-1002' }) })
  assert.equal(foreign.ok, false); assert.match(foreign.problem, /owned by/)
  assert.equal(checkSpool(dir, { platform: 'win32', exec: winExec(good, { owner: 'S-1-5-32-544' }) }).ok, true, 'Administrators may own it')
  assert.equal(checkSpool(dir, { platform: 'win32', exec: () => { throw new Error('icacls missing') } }).ok, false, 'a check that cannot run fails closed')
  assert.equal(checkSpool(dir, { platform: 'win32', lstat: () => stat({ link: true }), exec: winExec(good) }).ok, false, 'a junction / symlink')
})

test('checkSpool win32: the owner lookup is cached per directory identity; prepareSpool locks the directory to this user and SYSTEM', () => {
  const dir = tmpDir('localstart-win-')
  const log = []
  const good = `D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${USER})`
  const ownerCache = new Map()
  for (let i = 0; i < 3; i++) assert.equal(checkSpool(dir, { platform: 'win32', exec: winExec(good, { log }), ownerCache }).ok, true)
  assert.equal(log.filter(([n]) => n === 'powershell.exe').length, 1)
  assert.equal(log.filter(([n]) => n === 'icacls.exe').length, 3, 'the ACL itself is read every time')

  const plog = []
  prepareSpool(dir, { platform: 'win32', exec: winExec(good, { log: plog }) })
  const ic = plog.find(([n, a]) => n === 'icacls.exe' && a.includes('/inheritance:r'))
  assert.deepEqual(ic[1], [dir, '/inheritance:r', '/grant:r', `*${USER}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F'])
})

test('checkSpool win32, real icacls: prepareSpool yields ok; granting Everyone makes it a problem', t => {
  if (process.platform !== 'win32') return t.skip('needs icacls (Windows only)')
  const dir = path.join(tmpDir('localstart-real-'), 'local')
  assert.deepEqual(prepareSpool(dir), { ok: true })
  assert.deepEqual(checkSpool(dir), { ok: true })
  execFileSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'), [dir, '/grant', '*S-1-1-0:(OI)(CI)R'], { stdio: 'ignore' })
  const r = checkSpool(dir)
  assert.equal(r.ok, false)
  assert.match(r.problem, /WD/)
})

// ---- 3. daemon side, end to end -------------------------------------------------------------------------------

test('serveSpool: a valid request starts a session through agent.handle; the prompt is in the spec only, never in the log', async () => {
  const S = setup()
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger })
  try {
    const id = hex32()
    drop(S.dir, id, reqBody(id, { dir: S.allowed, name: 'Local Job', prompt: SECRET, mode: 'window' }))
    await spool.scan()
    const res = readRes(S.dir, id)
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.match(res.result.id, SESSION_ID_RE)
    assert.equal(res.result.mode, 'window')
    assert.equal(res.result.title, '\u{1F4F1} Local Job')
    assert.match(res.result.claude_session, /^[0-9a-f-]{36}$/)
    assert.equal(specOf(S.home, res.result.id).prompt, SECRET)
    assert.ok(S.agent.sessions().some(s => s.id === res.result.id), 'listed for the phone')
    assert.equal(JSON.stringify(S.spawnImpl.calls).includes(SECRET), false, 'not on any command line')
    assert.equal(S.logs.join('\n').includes(SECRET), false, 'not in the log')
    assert.ok(S.logs.includes(`local start by CLI: dir=${S.allowed} name=Local Job mode=window -> ok id=${res.result.id}`), S.logs.join('\n'))
    assert.deepEqual(fs.readdirSync(S.dir).filter(n => !n.endsWith('.res.json')), [], 'the request and its claim are gone')
  } finally { spool.stop() }
})

test('serveSpool: the timer drives the scan by itself, one request at a time', async () => {
  const S = setup()
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger, intervalMs: 20 })
  try {
    const ids = [hex32(), hex32()]
    for (const id of ids) drop(S.dir, id, reqBody(id, { dir: S.allowed, prompt: 'p', mode: 'window' }))
    const end = Date.now() + 5000
    while (ids.some(id => !readRes(S.dir, id)) && Date.now() < end) await sleep(20)
    for (const id of ids) assert.equal(readRes(S.dir, id)?.ok, true)
    assert.equal(listSessions(S.home).length, 2)
  } finally { spool.stop() }
})

test('serveSpool: results older than 5 minutes and stray claims / temp files older than 2 minutes are removed, fresh ones stay', async () => {
  const S = setup()
  const t0 = Date.now()
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger, now: () => t0 + 10 * 60_000 })
  const mk = (name, ageMs) => { const p = path.join(S.dir, name); fs.writeFileSync(p, '{}'); const t = new Date(t0 - ageMs + 10 * 60_000); fs.utimesSync(p, t, t); return p }
  const oldRes = mk(`${hex32()}.res.json`, 6 * 60_000), freshRes = mk(`${hex32()}.res.json`, 4 * 60_000)
  const oldClaim = mk(`${hex32()}.claimed`, 3 * 60_000), oldTmp = mk(`${hex32()}.tmp`, 3 * 60_000), freshTmp = mk(`${hex32()}.tmp`, 30_000)
  const other = mk('notes.txt', 60 * 60_000)
  try {
    await spool.scan()
    assert.deepEqual([oldRes, oldClaim, oldTmp].map(fs.existsSync), [false, false, false])
    assert.deepEqual([freshRes, freshTmp, other].map(fs.existsSync), [true, true, true])
  } finally { spool.stop() }
})

// ---- 4. refusals ---------------------------------------------------------------------------------------------

test('serveSpool: every refusal answers with its code and starts nothing', async () => {
  const S = setup()
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger })
  const ok = { dir: S.allowed, prompt: 'hi', mode: 'window' }
  const cases = [
    ['dir outside the roots', { params: { ...ok, dir: S.other } }, 'not_allowed'],
    ['dir with traversal', { params: { ...ok, dir: path.join(S.allowed, '..', 'other') } }, 'not_allowed'],
    ['relative dir', { params: { ...ok, dir: 'allowed' } }, 'not_allowed'],
    ['bad name', { params: { ...ok, name: 'a;b' } }, 'bad_name'],
    ['bad mode', { params: { ...ok, mode: 'remote' } }, 'bad_mode'],
    ['bad model', { params: { ...ok, model: 'x y; rm' } }, 'bad_model'],
    ['bad effort', { params: { ...ok, effort: 'ultra' } }, 'bad_effort'],
    ['over-long prompt', { params: { ...ok, prompt: 'x'.repeat(8001) } }, 'bad_prompt'],
    ['prompt not text', { params: { ...ok, prompt: { a: 1 } } }, 'bad_prompt'],
    ...['send', 'stop', 'list_sessions', 'deliver_answer', 'rename', 'list_dirs', 'browse', 'away_set', 'configure', 'nope'].map(a => [`action ${a}`, { action: a, params: { id: 'a'.repeat(16), text: 'x', path: S.allowed } }, 'bad_action']),
    ['no action', { action: undefined }, 'bad_action'],
    ['extra param key', { params: { ...ok, cwd: S.other } }, 'bad_request'],
    ['__proto__ param key', { raw: id => `{"v":1,"id":"${id}","created_at":${Date.now()},"action":"start","params":{"__proto__":{"x":1},"dir":${JSON.stringify(S.allowed)}}}` }, 'bad_request'],
    ['extra top-level key', { extra: { delay: 5 } }, 'bad_request'],
    ['params missing', { params: undefined }, 'bad_request'],
    ['params an array', { params: [S.allowed] }, 'bad_request'],
    ['version 2', { v: 2 }, 'bad_request'],
    ['id differs from the file name', { id: hex32() }, 'bad_request'],
    ['created_at a string', { created_at: String(Date.now()) }, 'bad_request'],
    ['created_at missing', { created_at: undefined }, 'bad_request'],
    ['created_at null', { created_at: null }, 'bad_request'],
    ['malformed JSON', { raw: () => '{ "v": 1, ' }, 'bad_request'],
    ['JSON that is not an object', { raw: () => '[1,2]' }, 'bad_request'],
    ['oversize file', { raw: id => JSON.stringify(reqBody(id, { ...ok, prompt: 'x' })) + ' '.repeat(70 * 1024) }, 'bad_request'],
    ['expired (created 2 minutes ago)', { created_at: Date.now() - 120_000 }, 'expired'],
  ]
  try {
    for (const [what, spec, code] of cases) {
      const id = hex32()
      const body = reqBody(id, ok)
      for (const [k, v] of Object.entries(spec)) { if (['raw', 'extra'].includes(k)) continue; if (v === undefined) delete body[k]; else body[k] = v }
      Object.assign(body, spec.extra ?? {})
      drop(S.dir, id, spec.raw ? spec.raw(id) : body)
      await spool.scan()
      const res = readRes(S.dir, id)
      assert.ok(res, `${what}: an answer`)
      assert.equal(res.ok, false, what)
      assert.equal(res.code, code, `${what}: ${JSON.stringify(res)}`)
      assert.equal(fs.existsSync(path.join(S.dir, `${id}.req.json`)), false, `${what}: request consumed`)
      assert.equal(fs.existsSync(path.join(S.dir, `${id}.claimed`)), false, `${what}: claim removed`)
    }
    assert.equal(S.spawnImpl.calls.length, 0, 'no terminal was launched')
    assert.deepEqual(listSessions(S.home), [], 'no session exists')
    assert.ok(S.logs.some(l => /refused/.test(l)), 'refusals are logged')
    assert.equal(S.logs.join('\n').includes('xxxxxxxx'), false)
  } finally { spool.stop() }
})

test('serveSpool: a symlink named like a request is not followed and is removed; its target stays', async t => {
  const S = setup()
  const target = path.join(S.meshHome, 'target.json')
  const id = hex32()
  fs.writeFileSync(target, JSON.stringify(reqBody(id, { dir: S.allowed, prompt: 'hi', mode: 'window' })))
  try { fs.symlinkSync(target, path.join(S.dir, `${id}.req.json`), 'file') } catch { return t.skip('cannot create a symlink here') }
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger })
  try {
    await spool.scan()
    assert.equal(readRes(S.dir, id)?.code, 'bad_request')
    assert.equal(fs.existsSync(target), true)
    assert.equal(fs.existsSync(path.join(S.dir, `${id}.req.json`)), false)
    assert.equal(S.spawnImpl.calls.length, 0)
  } finally { spool.stop() }
})

test('serveSpool: the deadline passed to the agent is min(created_at, now) + 30 s: a far-future created_at does not extend the life', async () => {
  const seen = []
  const agent = { handle: async (action, params, ctx) => { seen.push({ action, params, ctx }); return { ok: true, result: { id: 'abcdabcdabcdabcd' } } } }
  const S = setup()
  const spool = serveSpool({ agent, dir: S.dir, logger: S.logger, now: () => 1_000_000 })
  try {
    for (const createdAt of [9e15, 1_000_000, 500_000]) {
      const id = hex32()
      drop(S.dir, id, reqBody(id, { dir: S.allowed }, { created_at: createdAt }))
      await spool.scan()
    }
    assert.deepEqual(seen.map(s => s.ctx), [{ deadline: 1_030_000 }, { deadline: 1_030_000 }, { deadline: 530_000 }])
    assert.deepEqual(seen.map(s => s.action), ['start', 'start', 'start'])
  } finally { spool.stop() }
})

// ---- 5. insecure spool ---------------------------------------------------------------------------------------

test('serveSpool: when the permission check fails nothing is processed, the request file is untouched, the problem is logged once', async () => {
  const S = setup()
  let verdict = { ok: false, problem: 'Everyone has access' }
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger, check: () => verdict })
  try {
    const id = hex32()
    drop(S.dir, id, reqBody(id, { dir: S.allowed, prompt: 'hi', mode: 'window' }))
    const old = new Date(Date.now() - 3_600_000)
    fs.utimesSync(path.join(S.dir, `${id}.req.json`), old, old)
    await spool.scan(); await spool.scan()
    assert.equal(fs.existsSync(path.join(S.dir, `${id}.req.json`)), true, 'not claimed, not garbage-collected')
    assert.equal(readRes(S.dir, id), null)
    assert.equal(S.spawnImpl.calls.length, 0)
    assert.equal(S.logs.filter(l => /Everyone has access/.test(l)).length, 1, 'logged once')
    verdict = { ok: true }
    fs.utimesSync(path.join(S.dir, `${id}.req.json`), new Date(), new Date())
    await spool.scan()
    assert.equal(readRes(S.dir, id)?.ok, true, 'once the problem is gone it is served')
  } finally { spool.stop() }
})

test('serveSpool, real: a spool others can write to (POSIX mode 777) is ignored', async t => {
  if (process.platform === 'win32') return t.skip('POSIX modes (the injected-check test above covers the logic on Windows)')
  const S = setup()
  fs.chmodSync(S.dir, 0o777)
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger })
  try {
    const id = hex32()
    drop(S.dir, id, reqBody(id, { dir: S.allowed, prompt: 'hi', mode: 'window' }))
    await spool.scan()
    assert.equal(fs.existsSync(path.join(S.dir, `${id}.req.json`)), true)
    assert.equal(S.spawnImpl.calls.length, 0)
    assert.ok(S.logs.some(l => /must be 700/.test(l)))
  } finally { spool.stop() }
})

// ---- 6. CLI --------------------------------------------------------------------------------------------------

function runCli(args, { meshHome, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MESH_BIN, ...args], { env: { ...process.env, MESH_HOME: meshHome }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', c => { stdout += c })
    child.stderr.on('data', c => { stderr += c })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}
function pidfile(S, pid = process.pid) {
  fs.mkdirSync(S.home, { recursive: true })
  fs.writeFileSync(path.join(S.home, 'agentd.pid'), JSON.stringify({ pid, started_at: Date.now() }))
}

test('mesh start: prints one line, exit 0; the session exists; the prompt (inline or @file) is in the spec only', async () => {
  const S = setup()
  pidfile(S)
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger, intervalMs: 20 })
  try {
    const a = await runCli(['start', '--dir', S.allowed, '--name', 'CliJob', '--prompt', SECRET], { meshHome: S.meshHome })
    assert.equal(a.code, 0, a.stderr)
    const m = /^started ([a-f0-9]{16}) \(window\) in (.+?)  claude_session=([0-9a-f-]{36})  title=(.+)$/.exec(a.stdout.trim())
    assert.ok(m, a.stdout)
    assert.equal(a.stdout.trim().split('\n').length, 1)
    assert.equal(m[2], S.allowed)
    assert.equal(m[4], '\u{1F4F1} CliJob')
    assert.equal(specOf(S.home, m[1]).prompt, SECRET)
    assert.ok(S.agent.sessions().some(s => s.id === m[1]))
    assert.equal((a.stdout + a.stderr).includes(SECRET), false, 'the prompt is never printed')

    const file = path.join(S.meshHome, 'prompt.txt')
    fs.writeFileSync(file, `${SECRET} from a file\nline two`)
    const b = await runCli(['start', `--dir=${S.allowed}`, '--prompt', `@${file}`, '--mode', 'window'], { meshHome: S.meshHome })
    assert.equal(b.code, 0, b.stderr)
    const id = /^started ([a-f0-9]{16})/.exec(b.stdout)[1]
    assert.equal(specOf(S.home, id).prompt, `${SECRET} from a file\nline two`)
    assert.equal((b.stdout + b.stderr).includes('from a file'), false)
    assert.equal(S.logs.join('\n').includes('from a file'), false)
    assert.equal(JSON.stringify(S.spawnImpl.calls).includes(SECRET), false)
    assert.deepEqual(fs.readdirSync(S.dir), [], 'the CLI removes the answer it read')
  } finally { spool.stop() }
})

test('effort: PARAM_KEYS accepts it; a request with model and effort is stored in the spec; mesh start --effort works and a bad level is a usage error', async () => {
  assert.ok(PARAM_KEYS.has('effort'))
  const S = setup()
  pidfile(S)
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger, intervalMs: 20 })
  try {
    const id = hex32()
    drop(S.dir, id, reqBody(id, { dir: S.allowed, prompt: 'hi', mode: 'window', model: 'opus', effort: 'high' }))
    await spool.scan()
    const res = readRes(S.dir, id)
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.result.effort, 'high')
    assert.deepEqual([specOf(S.home, res.result.id).model, specOf(S.home, res.result.id).effort], ['opus', 'high'])

    const a = await runCli(['start', '--dir', S.allowed, '--prompt', 'x', '--effort', 'max'], { meshHome: S.meshHome })
    assert.equal(a.code, 0, a.stderr)
    const sid = /^started ([a-f0-9]{16})/.exec(a.stdout)[1]
    assert.equal(specOf(S.home, sid).effort, 'max')
    const bad = await runCli(['start', '--dir', S.allowed, '--effort', 'ultra'], { meshHome: S.meshHome })
    assert.equal(bad.code, 2, bad.stderr)
    assert.match(bad.stderr, /--effort/)
  } finally { spool.stop() }
})

test('mesh start: usage errors exit 2 and say what is wrong', async () => {
  const S = setup()
  for (const args of [['start'], ['start', '--prompt', 'x'], ['start', '--dir', S.allowed, '--mode', 'remote'], ['start', '--dir', S.allowed, '--bogus', '1'], ['start', '--dir']]) {
    const r = await runCli(args, { meshHome: S.meshHome })
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`)
    assert.match(r.stderr, /usage:/)
    assert.equal(r.stdout, '')
  }
})

test('mesh start: a denied directory exits 1 with the agentd\'s code and message on stderr, nothing on stdout, and starts nothing', async () => {
  const S = setup()
  pidfile(S)
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger, intervalMs: 20 })
  try {
    const r = await runCli(['start', '--dir', S.other, '--prompt', SECRET], { meshHome: S.meshHome })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /^mesh: not_allowed: /m)
    assert.equal(r.stdout, '')
    assert.equal((r.stdout + r.stderr).includes(SECRET), false)
    assert.equal(S.spawnImpl.calls.length, 0)
    const bad = await runCli(['start', '--dir', S.allowed, '--name', 'a;b', '--prompt', 'x'], { meshHome: S.meshHome })
    assert.equal(bad.code, 1)
    assert.match(bad.stderr, /^mesh: bad_name: /m)
    const gone = await runCli(['start', '--dir', S.allowed, '--prompt', '@' + path.join(S.meshHome, 'missing.txt')], { meshHome: S.meshHome })
    assert.equal(gone.code, 1)
    assert.match(gone.stderr, /cannot read the prompt file/)
  } finally { spool.stop() }
})

test('mesh start: no agentd (no pidfile, a dead pid, or no spool at all) fails fast with exit 1 and the hint', async () => {
  const S = setup()
  const t0 = Date.now()
  const nopid = await runCli(['start', '--dir', S.allowed, '--prompt', SECRET], { meshHome: S.meshHome })
  assert.equal(nopid.code, 1)
  assert.match(nopid.stderr, /mesh-agentd is not running.*mesh-agentd --ensure/)
  assert.ok(Date.now() - t0 < 10_000, 'fast')
  assert.equal(fs.readdirSync(S.dir).length, 0, 'nothing was written')
  pidfile(S, 2 ** 22 + 12345)            // a pid nobody has
  const dead = await runCli(['start', '--dir', S.allowed], { meshHome: S.meshHome })
  assert.equal(dead.code, 1)
  assert.match(dead.stderr, /not running/)
  const S2 = setup({ prepare: false })
  const nospool = await runCli(['start', '--dir', S2.allowed], { meshHome: S2.meshHome })
  assert.equal(nospool.code, 1)
  assert.match(nospool.stderr, /mesh-agentd --ensure/)
  assert.equal((nopid.stdout + nopid.stderr + dead.stderr).includes(SECRET), false)
})

test('submitStart: refuses an unsafe spool before writing anything; times out with the hint and withdraws its request', async () => {
  const S = setup()
  pidfile(S)
  await assert.rejects(submitStart({ dir: S.allowed }, { home: S.home, deps: { platform: 'linux', uid: 1000, lstat: () => stat({ mode: 0o40777 }) } }), /refusing to use the local start channel.*must be 700/)
  assert.deepEqual(fs.readdirSync(S.dir), [])
  // nobody serves the spool: the request is withdrawn on timeout
  await assert.rejects(submitStart({ dir: S.allowed }, { home: S.home, timeoutMs: 300, graceMs: 100 }), /no answer from mesh-agentd within [0-9]+s \(is it running\? try: mesh-agentd --ensure\)/)
  assert.deepEqual(fs.readdirSync(S.dir), [], 'the unclaimed request was removed')
})

// ---- 7. the hub path is unchanged ----------------------------------------------------------------------------

test('regression: agent.handle(start) still works directly (the hub path), the spool is not involved', async () => {
  const S = setup({ prepare: false })
  const r = await S.agent.handle('start', { dir: S.allowed, prompt: 'from the hub', name: 'Hub Job', mode: 'window' })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.result.title, '\u{1F4F1} Hub Job')
  assert.equal(specOf(S.home, r.result.id).prompt, 'from the hub')
  assert.equal((await S.agent.handle('start', { dir: S.other, prompt: 'x' })).denied, true)
  assert.equal(fs.existsSync(S.dir), false, 'no spool was created by the agent itself')
})

// ---- review fixes: scan cost, prompt file limits, interrupted CLI ----------------------------------------------

test('serveSpool: stray non-request files cost no process spawn; the ACL is read only when a request is there, whoami once, and a pass is trusted for 3 s', async () => {
  const S = setup()
  const log = []
  const exec = winExec(`D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${USER})`, { log })
  let clock = 1_000_000
  const agent = { handle: async () => ({ ok: true, result: { id: 'abcdabcdabcdabcd' } }) }
  const spool = serveSpool({ agent, dir: S.dir, logger: S.logger, now: () => clock, platform: 'win32', exec })
  try {
    fs.writeFileSync(path.join(S.dir, 'notes.txt'), 'x')
    fs.writeFileSync(path.join(S.dir, `${hex32()}.res.json`), '{}')
    for (let i = 0; i < 5; i++) await spool.scan()
    assert.equal(log.length, 0, 'no exec at all for files that are not requests')

    const send = async () => { const id = hex32(); drop(S.dir, id, reqBody(id, { dir: S.allowed }, { created_at: clock })); await spool.scan(); assert.equal(readRes(S.dir, id)?.ok, true) }
    await send()
    assert.equal(log.filter(([n]) => n === 'icacls.exe').length, 1)
    clock += 1000; await send(); await send()
    assert.equal(log.filter(([n]) => n === 'icacls.exe').length, 1, 'within 3 s the verdict is reused')
    clock += 4000; await send()
    assert.equal(log.filter(([n]) => n === 'icacls.exe').length, 2, 'after 3 s the ACL is read again')
    assert.equal(log.filter(([n]) => n === 'whoami.exe').length, 1, 'the user SID is looked up once')
  } finally { spool.stop() }
})

test('serveSpool: stale temp / claim files are removed even when the check fails, but a request never is', async () => {
  const S = setup()
  const t0 = Date.now()
  const spool = serveSpool({ agent: S.agent, dir: S.dir, logger: S.logger, now: () => t0 + 10 * 60_000, check: () => ({ ok: false, problem: 'bad acl' }) })
  const mk = name => { const p = path.join(S.dir, name); fs.writeFileSync(p, '{}'); const t = new Date(t0); fs.utimesSync(p, t, t); return p }
  const req = mk(`${hex32()}.req.json`), tmp = mk(`${hex32()}.tmp`), claim = mk(`${hex32()}.claimed`)
  try {
    await spool.scan()
    assert.deepEqual([tmp, claim].map(fs.existsSync), [false, false])
    assert.equal(fs.existsSync(req), true)
  } finally { spool.stop() }
})

test('submitStart: an interrupt while waiting removes its request, exits 130 / 143, and the listeners are gone afterwards', async () => {
  const { EventEmitter } = await import('node:events')
  const S = setup()
  pidfile(S)
  const proc = new EventEmitter()
  const exits = []
  proc.exit = c => exits.push(c)
  const p = submitStart({ dir: S.allowed }, { home: S.home, timeoutMs: 600, graceMs: 50, pollMs: 20, proc })
  await sleep(150)
  assert.equal(fs.readdirSync(S.dir).filter(n => n.endsWith('.req.json')).length, 1)
  assert.equal(proc.listenerCount('SIGINT'), 1)
  proc.emit('SIGINT')
  assert.deepEqual(fs.readdirSync(S.dir), [], 'withdrawn')
  assert.deepEqual(exits, [130])
  await assert.rejects(p, /no answer/)
  for (const e of ['SIGINT', 'SIGTERM', 'exit']) assert.equal(proc.listenerCount(e), 0, e)
  const q = submitStart({ dir: S.allowed }, { home: S.home, timeoutMs: 600, graceMs: 50, pollMs: 20, proc })
  await sleep(100); proc.emit('SIGTERM')
  assert.deepEqual(exits, [130, 143])
  await assert.rejects(q, /no answer/)
})

test('mesh start: --prompt @path refuses a directory and a file over 1 MB with a clear error', async () => {
  const S = setup()
  pidfile(S)
  const big = path.join(S.meshHome, 'big.txt')
  fs.writeFileSync(big, 'x'.repeat(1024 * 1024 + 1))
  for (const target of [S.allowed, big]) {
    const r = await runCli(['start', '--dir', S.allowed, '--prompt', `@${target}`], { meshHome: S.meshHome })
    assert.equal(r.code, 1, r.stderr)
    assert.match(r.stderr, /cannot read the prompt file/)
    assert.equal(r.stdout, '')
  }
  assert.equal(S.spawnImpl.calls.length, 0)
})
