// `mesh-agentd --ensure` (lib/agentd-ensure.js) on all three platforms through a fake OS layer: default config, the
// login task (Windows Task Scheduler XML in UTF-16LE, macOS LaunchAgent, Linux systemd --user), idempotency, the
// daemon's pidfile, restart only on a code change and only by the pidfile pid, deferral while a run is going, dry
// run. Then once for real (POSIX): a detached daemon, its pidfile, a restart and a refused second daemon.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpDir } from './helpers.js'
import { teeStderr } from '../lib/agentd-log.js'
import {
  ensure, codeRev, pidFile, readPidFile, claimPidFile, releasePidFile, removeIfSame, isAgentd, defaultSys, taskXml, launchdPlist, systemdUnit,
  DEFAULT_CONFIG, LAUNCHER_VBS, utf16, runsInProgress, TASK_NAME, LAUNCHD_LABEL, SYSTEMD_UNIT,
} from '../lib/agentd-ensure.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REV = 'aaaaaaaaaaaa'
const sleep = ms => new Promise(r => setTimeout(r, ms))

const PATHS = {
  win32: { node: 'C:\\Program Files\\nodejs\\node.exe', repo: 'C:\\Users\\Jörg Ä\\agent-mesh', script: 'C:\\Users\\Jörg Ä\\agent-mesh\\bin\\mesh-agentd.js' },
  darwin: { node: '/opt/homebrew/bin/node', repo: '/Users/me/Claude/agent-mesh', script: '/Users/me/Claude/agent-mesh/bin/mesh-agentd.js' },
  linux: { node: '/usr/bin/node', repo: '/home/pi/Claude/agent-mesh', script: '/home/pi/Claude/agent-mesh/bin/mesh-agentd.js' },
}
const DAEMON_LINE = { win32: s => `"C:\\Program Files\\nodejs\\node.exe" "${s}" run`, darwin: s => `/opt/homebrew/bin/node ${s} run`, linux: s => `/usr/bin/node ${s} run` }

// A stateful stand-in for schtasks / launchctl / systemctl / ps / powershell / taskkill / kill.
function fakeSys(platform, { systemctl = true, live = [], cmdlines = {}, bootTime = 0 } = {}) {
  const homedir = tmpDir('ensure-user-')
  const st = { installed: false, loaded: false, enabled: false, live: new Set(live), cmdlines: { ...cmdlines }, home: null, starts: true, nextPid: 5000, taskStates: [] }
  const calls = []
  // what the scheduler's start does: a new daemon claims the pidfile (st.starts = false: the start is dropped)
  const started = () => {
    if (!st.home || !st.starts) return
    const pid = st.nextPid++
    fs.mkdirSync(path.join(st.home, 'agentd'), { recursive: true })
    fs.writeFileSync(pidFile(st.home), JSON.stringify({ pid, started_at: Date.now(), code_rev: REV }))
    st.live.add(pid)
    st.cmdlines[pid] = DAEMON_LINE[platform](PATHS[platform].script)
  }
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
  const no = (code = 1) => ({ code, stdout: '', stderr: 'no' })
  const sys = {
    platform, homedir, env: platform === 'win32' ? { SystemRoot: 'C:\\Windows' } : {}, execPath: PATHS[platform].node,
    uid: () => 501, user: () => 'PC\\jörg',
    async exec(cmd, args) {
      calls.push([cmd, ...args])
      const k = [cmd, ...args].join(' ')
      if (k === `schtasks /Query /TN ${TASK_NAME}`) return st.installed ? ok() : no()
      if (k.startsWith('schtasks /Create ')) { st.installed = true; return ok() }
      if (k === `schtasks /Query /TN ${TASK_NAME} /FO CSV /NH`) return ok(`"\\${TASK_NAME}","N/A","${st.taskStates.shift() ?? 'Ready'}"\r\n`)
      if (k.startsWith('schtasks /Run ')) { if (!st.installed) return no(); started(); return ok() }
      if (cmd === 'taskkill') { st.live.delete(Number(args[1])); return ok() }
      if (cmd === 'powershell.exe' || cmd === 'ps') { const pid = Number((/ProcessId=(\d+)/.exec(k) ?? /-p (\d+)/.exec(k))[1]); return st.cmdlines[pid] ? ok(st.cmdlines[pid] + '\n') : no() }
      if (k === `launchctl print gui/501/${LAUNCHD_LABEL}`) return st.loaded ? ok() : no(113)
      if (k.startsWith('launchctl bootstrap ')) { st.loaded = true; return ok() }
      if (k.startsWith('launchctl bootout ')) { st.loaded = false; return ok() }
      if (k.startsWith('launchctl kickstart ')) { if (!st.loaded) return no(); started(); return ok() }
      if (k === 'systemctl --user show-environment') return systemctl ? ok() : no()
      if (k === `systemctl --user is-enabled ${SYSTEMD_UNIT}`) return st.enabled ? ok() : no()
      if (k === 'systemctl --user daemon-reload') return ok()
      if (k === `systemctl --user enable --now ${SYSTEMD_UNIT}`) { st.enabled = true; return ok() }
      if (k === `systemctl --user start ${SYSTEMD_UNIT}`) { started(); return ok() }
      return no(127)
    },
    kill(pid, sig) { calls.push(['kill', pid, sig]); st.live.delete(pid) },
    alive: pid => st.live.has(pid),
    procCmdline: pid => st.cmdlines[pid] ?? null,
    bootTime: () => bootTime,
    sleep: async () => {},
    spawnDetached(cmd, args, opts) { calls.push(['spawn', cmd, ...args, `cwd=${opts.cwd}`]); return 31337 },
  }
  return { sys, st, calls, homedir }
}
// status checks are the only exec calls an unchanged machine may see
const STATUS = /^(schtasks \/Query|launchctl print|systemctl --user (show-environment|is-enabled)|ps -p|powershell\.exe )/
const NO_SHIM = async () => ({ action: 'unchanged', file: 'mesh' })          // no test touches a real ~/.local/bin
const run = (f, home, over = {}) => { f.st.home = home; return ensure({ home, sys: f.sys, repo: PATHS[f.sys.platform].repo, script: PATHS[f.sys.platform].script, rev: REV, waitMs: 50, startMs: 50, shim: NO_SHIM, ...over }) }
const daemonUp = (f, home, { pid = 4242, rev = REV, started = Date.now() } = {}) => {
  fs.mkdirSync(path.join(home, 'agentd'), { recursive: true })
  fs.writeFileSync(pidFile(home), JSON.stringify({ pid, started_at: started, code_rev: rev }))
  f.st.live.add(pid)
  f.st.cmdlines[pid] = DAEMON_LINE[f.sys.platform](PATHS[f.sys.platform].script)
}
const cmds = f => f.calls.map(c => c.join(' '))

test('Windows: config, a UTF-16LE task XML with the absolute node and repo paths, schtasks /Create /XML ... /F, start with schtasks /Run; a second run only checks', async () => {
  const home = tmpDir('ensure-home-')
  const f = fakeSys('win32')
  const r = await run(f, home)
  assert.equal(r.code, 0)
  assert.deepEqual(r.lines, [`config: created ${path.join(home, 'agentd.json')}`, 'login task: installed', 'daemon: started'])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'agentd.json'), 'utf8')), DEFAULT_CONFIG)
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, 'agentd.json')).mode & 0o777, 0o600)

  const xmlFile = path.join(home, 'agentd', 'agentd.task.xml')
  const raw = fs.readFileSync(xmlFile)
  assert.deepEqual([...raw.subarray(0, 2)], [0xff, 0xfe], 'UTF-16LE byte order mark')
  const xml = raw.subarray(2).toString('utf16le')
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-16"\?>/)
  for (const s of [PATHS.win32.node, PATHS.win32.script, PATHS.win32.repo, path.join(home, 'agentd', 'agentd-launch.vbs'), 'C:\\Windows\\System32\\wscript.exe']) assert.ok(xml.includes(s), s)
  assert.match(xml, /<LogonTrigger>[\s\S]*<UserId>PC\\jörg<\/UserId>/)
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/)
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/)
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/)
  assert.match(xml, /<RestartOnFailure>/)
  assert.match(xml, /<Arguments>\/\/B \/\/Nologo &quot;.*agentd-launch\.vbs&quot; &quot;C:\\Program Files\\nodejs\\node\.exe&quot; &quot;.*mesh-agentd\.js&quot;<\/Arguments>/)
  const vbs = fs.readFileSync(path.join(home, 'agentd', 'agentd-launch.vbs'))
  assert.deepEqual([...vbs.subarray(0, 2)], [0xff, 0xfe])
  const vbsText = vbs.subarray(2).toString('utf16le')
  assert.match(vbsText, /sh\.Environment\("PROCESS"\)\("MESH_AGENTD_SUPERVISED"\) = "1"/)
  assert.match(vbsText, /  rc = sh\.Run\(.* run", 0, True\)\r\n  If rc = 0 Or rc = 3 Then Exit Do\r\n/, 'hidden window, waits for the daemon, ends on a stop or a second daemon')
  assert.match(vbsText, /  If rc = 75 Then pause = 2\r\n[\s\S]*WScript\.Sleep pause \* 1000\r\n[\s\S]*Loop\r\n/, 'starts it again after a self-update or a failure')
  assert.deepEqual(cmds(f), [`schtasks /Query /TN ${TASK_NAME}`, `schtasks /Create /XML ${xmlFile} /TN ${TASK_NAME} /F`, `schtasks /Run /TN ${TASK_NAME}`])

  // the daemon is up with this code: nothing to do but look
  daemonUp(f, home)
  f.calls.length = 0
  const again = await run(f, home)
  assert.deepEqual(again.lines, ['login task: ok', 'daemon: running'])
  assert.ok(cmds(f).every(c => STATUS.test(c)), cmds(f).join('\n'))
  assert.deepEqual(fs.readFileSync(xmlFile), raw, 'not rewritten')
})

test('Windows: a code change restarts by taskkill /PID <pidfile pid> /T /F, then schtasks /Run; node moved = the task is updated', async () => {
  const home = tmpDir('ensure-home-')
  const f = fakeSys('win32')
  await run(f, home)
  daemonUp(f, home, { rev: 'oldoldoldold' })
  f.calls.length = 0
  const r = await run(f, home)
  assert.deepEqual(r.lines, ['login task: ok', 'daemon: restarted'])
  assert.deepEqual(cmds(f).filter(c => !STATUS.test(c)), ['taskkill /PID 4242 /T /F', `schtasks /Run /TN ${TASK_NAME}`])
  assert.notEqual(readPidFile(pidFile(home))?.pid, 4242, 'the killed daemon could not remove its pidfile; ensure did (the new daemon wrote its own)')

  f.sys.execPath = 'D:\\node22\\node.exe'
  f.calls.length = 0
  daemonUp(f, home)
  const moved = await run(f, home)
  assert.deepEqual(moved.lines, ['login task: updated', 'daemon: running'])
  assert.ok(cmds(f).some(c => c.startsWith('schtasks /Create /XML')))
  assert.ok(fs.readFileSync(path.join(home, 'agentd', 'agentd.task.xml')).subarray(2).toString('utf16le').includes('D:\\node22\\node.exe'))

  // stale/old launcher VBS alone triggers a rewrite and task update
  const launcherFile = path.join(home, 'agentd', 'agentd-launch.vbs')
  fs.writeFileSync(launcherFile, 'old vbs')
  f.calls.length = 0
  const vbsUpdated = await run(f, home)
  assert.deepEqual(vbsUpdated.lines, ['login task: updated', 'daemon: running'])
  assert.ok(cmds(f).some(c => c.startsWith('schtasks /Create /XML')))
  assert.match(fs.readFileSync(launcherFile).subarray(2).toString('utf16le'), /If rc = 0 Or rc = 3 Then Exit Do/)
})

test('macOS: a LaunchAgent (RunAtLoad, KeepAlive, logs under ~/.agent-mesh/agentd), bootstrap gui/<uid>; a change is booted out first; start with kickstart', async () => {
  const home = tmpDir('ensure-home-')
  const f = fakeSys('darwin')
  const r = await run(f, home)
  assert.deepEqual(r.lines.slice(1), ['login task: installed', 'daemon: started'])
  const plist = path.join(f.homedir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)
  const text = fs.readFileSync(plist, 'utf8')
  assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/)
  assert.match(text, /<key>KeepAlive<\/key>\s*<true\/>/)
  assert.match(text, new RegExp(`<string>${PATHS.darwin.node}</string>\\s*<string>${PATHS.darwin.script}</string>\\s*<string>run</string>`))
  assert.ok(text.includes(`<string>${path.posix.join(path.join(home, 'agentd'), 'agentd.log')}</string>`))
  assert.ok(text.includes('<string>/opt/homebrew/bin:'), 'PATH starts with node\'s own directory')
  assert.match(text, /<key>MESH_AGENTD_SUPERVISED<\/key>\s*<string>1<\/string>/)
  assert.deepEqual(cmds(f), [`launchctl print gui/501/${LAUNCHD_LABEL}`, `launchctl bootstrap gui/501 ${plist}`, `launchctl kickstart gui/501/${LAUNCHD_LABEL}`])

  daemonUp(f, home)
  f.calls.length = 0
  assert.deepEqual((await run(f, home)).lines, ['login task: ok', 'daemon: running'])
  assert.ok(cmds(f).every(c => STATUS.test(c)), cmds(f).join('\n'))

  f.calls.length = 0
  const moved = await run(f, home, { repo: '/Users/me/elsewhere', script: '/Users/me/elsewhere/bin/mesh-agentd.js' })
  assert.equal(moved.lines[0], 'login task: updated')
  assert.deepEqual(cmds(f).filter(c => !STATUS.test(c)), [`launchctl bootout gui/501/${LAUNCHD_LABEL}`, `launchctl bootstrap gui/501 ${plist}`])
  assert.ok(fs.readFileSync(plist, 'utf8').includes('/Users/me/elsewhere/bin/mesh-agentd.js'))
})

test('Linux: a systemd --user unit (Restart=on-failure), daemon-reload + enable --now; idempotent; no systemctl --user = warning, a detached daemon, exit 0', async () => {
  const home = tmpDir('ensure-home-')
  const f = fakeSys('linux')
  const r = await run(f, home)
  assert.deepEqual(r.lines.slice(1), ['login task: installed', 'daemon: started'])
  const unit = path.join(f.homedir, '.config', 'systemd', 'user', SYSTEMD_UNIT)
  const text = fs.readFileSync(unit, 'utf8')
  assert.match(text, /^ExecStart="\/usr\/bin\/node" "\/home\/pi\/Claude\/agent-mesh\/bin\/mesh-agentd\.js" run$/m)
  assert.match(text, /^Environment="MESH_AGENTD_SUPERVISED=1"$/m)
  assert.match(text, /^Restart=on-failure$/m)
  assert.match(text, /^WantedBy=default\.target$/m)
  assert.deepEqual(cmds(f).filter(c => !STATUS.test(c)), ['systemctl --user daemon-reload', `systemctl --user enable --now ${SYSTEMD_UNIT}`, `systemctl --user start ${SYSTEMD_UNIT}`])

  daemonUp(f, home)
  f.calls.length = 0
  assert.deepEqual((await run(f, home)).lines, ['login task: ok', 'daemon: running'])
  assert.ok(cmds(f).every(c => STATUS.test(c)), cmds(f).join('\n'))

  const pi = fakeSys('linux', { systemctl: false })
  const h2 = tmpDir('ensure-home-')
  const x = await run(pi, h2)
  assert.equal(x.code, 0)
  assert.match(x.lines[1], /^warning: login task: systemctl --user is not available/)
  assert.equal(x.lines[2], 'daemon: started (pid 31337)')
  assert.deepEqual(pi.calls.at(-1), ['spawn', PATHS.linux.node, PATHS.linux.script, 'run', `cwd=${PATHS.linux.repo}`])
  assert.equal(fs.existsSync(path.join(pi.homedir, '.config')), false)
})

test('restart: SIGTERM to exactly the pidfile pid, only on a code change, deferred while a headless run is going', async () => {
  const home = tmpDir('ensure-home-')
  const f = fakeSys('linux', { live: [77] })                    // 77: an unrelated process that must never be signalled
  await run(f, home)
  daemonUp(f, home, { rev: 'oldoldoldold' })
  // a headless run in progress (state file says running, its pid is alive)
  const sessions = path.join(home, 'agentd', 'sessions')
  fs.mkdirSync(sessions, { recursive: true })
  fs.writeFileSync(path.join(sessions, '0123456789abcdef.state.json'), JSON.stringify({ status: 'running', run_pid: 5555 }))
  fs.writeFileSync(path.join(sessions, '1123456789abcdef.state.json'), JSON.stringify({ status: 'running', run_pid: 6666 }))   // dead: not in progress
  f.st.live.add(5555)
  f.calls.length = 0
  const d = await run(f, home)
  assert.deepEqual(d.lines, ['login task: ok', 'daemon: restart deferred: 1 run(s) in progress'])
  assert.equal(d.code, 0)
  assert.equal(f.calls.some(c => c[0] === 'kill'), false)

  f.st.live.delete(5555)
  f.calls.length = 0
  const r = await run(f, home)
  assert.deepEqual(r.lines, ['login task: ok', 'daemon: restarted'])
  assert.deepEqual(f.calls.filter(c => c[0] === 'kill'), [['kill', 4242, 'SIGTERM']])
  assert.equal(f.st.live.has(77), true)

  // same code: never touched
  daemonUp(f, home)
  f.calls.length = 0
  assert.equal((await run(f, home)).lines[1], 'daemon: running')
  assert.equal(f.calls.some(c => c[0] === 'kill'), false)

  // a daemon that does not exit within the wait is not started twice
  const stuck = fakeSys('linux')
  await run(stuck, home)
  daemonUp(stuck, home, { rev: 'oldoldoldold' })
  stuck.sys.kill = (pid, sig) => stuck.calls.push(['kill', pid, sig])
  stuck.calls.length = 0
  const s = await run(stuck, home)
  assert.match(s.lines[1], /^warning: daemon: pid 4242 did not exit/)
  assert.equal(stuck.calls.some(c => c[0] === 'spawn' || c.join(' ').includes('systemctl --user start')), false)
})

test('stale pidfile: a dead pid, or a live pid that is not a mesh-agentd, is removed and the daemon started; nothing is killed', async () => {
  for (const [what, setup] of [
    ['dead', f => {}],
    ['someone else', f => { f.st.live.add(4242); f.st.cmdlines[4242] = '/usr/bin/node /srv/other.js' }],
    ['a session runner', f => { f.st.live.add(4242); f.st.cmdlines[4242] = `/usr/bin/node ${PATHS.linux.script} run-session 0123456789abcdef` }],
  ]) {
    const home = tmpDir('ensure-home-')
    const f = fakeSys('linux')
    fs.mkdirSync(path.join(home, 'agentd'), { recursive: true })
    fs.writeFileSync(pidFile(home), JSON.stringify({ pid: 4242, started_at: Date.now(), code_rev: 'x' }))
    setup(f)
    const r = await run(f, home)
    assert.equal(r.lines.at(-1), 'daemon: started', what)
    assert.notEqual(readPidFile(pidFile(home))?.pid, 4242, what)       // the stale one is gone (the started daemon wrote its own)
    assert.equal(f.calls.some(c => c[0] === 'kill' || c[0] === 'taskkill'), false, what)
  }
})

test('process check: by command line where the OS gives one; otherwise the pid counts only if the pidfile is younger than the boot', async () => {
  const f = fakeSys('linux', { live: [10, 11], cmdlines: { 10: `/usr/bin/node ${PATHS.linux.script}` }, bootTime: 1000 })
  assert.equal(await isAgentd({ pid: 10, started_at: 1 }, f.sys), true, 'mesh-agentd with no subcommand is the daemon')
  assert.equal(await isAgentd({ pid: 12, started_at: 5000 }, f.sys), false, 'dead')
  assert.equal(await isAgentd({ pid: 11, started_at: 5000 }, f.sys), true, 'no command line: written after the boot')
  assert.equal(await isAgentd({ pid: 11, started_at: 500 }, f.sys), false, 'written before the boot: the pid is someone else\'s now')
  const w = fakeSys('win32', { live: [20], cmdlines: { 20: '"C:\\nodejs\\node.exe" "C:\\x\\bin\\mesh-agentd.js" run  ' } })
  assert.equal(await isAgentd({ pid: 20, started_at: 1 }, w.sys), true)
  assert.deepEqual(w.calls[0].slice(0, 3), ['powershell.exe', '-NoProfile', '-NonInteractive'])
})

test('--dry-run changes nothing and runs only status checks; an existing config is never touched', async () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const home = tmpDir('ensure-home-')
    const f = fakeSys(platform)
    const r = await run(f, home, { dryRun: true })
    assert.equal(r.lines[0], `config: would create ${path.join(home, 'agentd.json')}`, platform)
    assert.equal(r.lines[1], 'login task: would install', platform)
    assert.equal(r.lines[2], 'daemon: would start', platform)
    assert.deepEqual(fs.readdirSync(home), [], `${platform}: nothing written`)
    assert.ok(cmds(f).every(c => STATUS.test(c)), cmds(f).join('\n'))
    assert.equal(f.calls.some(c => c[0] === 'spawn'), false)
    assert.deepEqual(fs.readdirSync(f.homedir), [])

    // dry run of a restart
    await run(f, home)
    daemonUp(f, home, { rev: 'oldoldoldold' })
    f.calls.length = 0
    assert.equal((await run(f, home, { dryRun: true })).lines.at(-1), 'daemon: would restart (code oldoldoldold -> aaaaaaaaaaaa)')
    assert.ok(cmds(f).every(c => STATUS.test(c)), cmds(f).join('\n'))
  }
  const home = tmpDir('ensure-home-')
  const mine = '{ "roots": ["/srv/code"], "dirs": [], "mode": "window" }\n'
  fs.writeFileSync(path.join(home, 'agentd.json'), mine)
  const r = await run(fakeSys('linux'), home)
  assert.equal(r.lines.some(l => l.startsWith('config:')), false)
  assert.equal(fs.readFileSync(path.join(home, 'agentd.json'), 'utf8'), mine)
})

test('generated files: XML / plist values are escaped, systemd % and quotes are escaped, MESH_HOME is passed on when set', () => {
  const xml = taskXml({ nodePath: 'C:\\a&b\\node.exe', script: 'C:\\r<x>\\bin\\mesh-agentd.js', repo: 'C:\\r<x>', user: 'D\\u', launcher: 'C:\\l.vbs', wscript: 'C:\\w.exe', home: 'C:\\mh' })
  assert.ok(xml.includes('C:\\a&amp;b\\node.exe') && xml.includes('C:\\r&lt;x&gt;') && !xml.includes('<x>'))
  assert.ok(xml.includes('&quot;C:\\mh&quot;'))
  const pl = launchdPlist({ nodePath: '/n/node', script: '/r&d/bin/mesh-agentd.js', repo: '/r&d', homedir: '/Users/me', logDir: '/Users/me/.agent-mesh/agentd', home: '/tmp/mh' })
  assert.ok(pl.includes('<string>/r&amp;d</string>') && pl.includes('<key>MESH_HOME</key>'))
  const u = systemdUnit({ nodePath: '/n/node', script: '/r 100%/"q"/bin/mesh-agentd.js', repo: '/r 100%', homedir: '/home/me', home: null })
  assert.match(u, /^ExecStart="\/n\/node" "\/r 100%%\/\\"q\\"\/bin\/mesh-agentd\.js" run$/m)
  assert.match(u, /^WorkingDirectory=\/r 100%%$/m)
  assert.doesNotMatch(u, /MESH_HOME/)
})

test('pidfile: the daemon claims it (0600, { pid, started_at, code_rev }); a second live daemon is refused; a stale one is replaced; release removes only its own', async () => {
  const home = tmpDir('ensure-home-')
  const f = fakeSys('linux', { live: [100, 200], cmdlines: { 100: `/usr/bin/node ${PATHS.linux.script} run`, 200: '/usr/bin/vim' } })
  const a = await claimPidFile({ home, rev: REV, sys: f.sys, pid: 100, now: () => 123 })
  assert.equal(a.ok, true)
  assert.deepEqual(readPidFile(pidFile(home)), { pid: 100, started_at: 123, code_rev: REV })
  if (process.platform !== 'win32') assert.equal(fs.statSync(pidFile(home)).mode & 0o777, 0o600)
  assert.deepEqual(await claimPidFile({ home, rev: REV, sys: f.sys, pid: 300 }), { ok: false, pid: 100 })
  releasePidFile({ home, pid: 300 })
  assert.equal(readPidFile(pidFile(home)).pid, 100, 'not its pidfile')
  f.st.live.delete(100)
  assert.equal((await claimPidFile({ home, rev: 'b', sys: f.sys, pid: 300 })).ok, true, 'dead holder = stale')
  fs.writeFileSync(pidFile(home), JSON.stringify({ pid: 200, started_at: 1, code_rev: 'x' }))
  assert.equal((await claimPidFile({ home, rev: 'b', sys: f.sys, pid: 300 })).ok, true, 'a live process that is not a mesh-agentd = stale')
  releasePidFile({ home, pid: 300 })
  assert.equal(fs.existsSync(pidFile(home)), false)
})

test('code_rev: a short hash of bin/mesh-agentd.js and lib/*.js; any change there changes it', () => {
  const root = tmpDir('ensure-rev-')
  fs.mkdirSync(path.join(root, 'bin')); fs.mkdirSync(path.join(root, 'lib'))
  fs.writeFileSync(path.join(root, 'bin', 'mesh-agentd.js'), 'a')
  fs.writeFileSync(path.join(root, 'lib', 'x.js'), 'b')
  fs.writeFileSync(path.join(root, 'lib', 'notes.md'), 'c')
  const r1 = codeRev(root)
  assert.match(r1, /^[0-9a-f]{12}$/)
  fs.writeFileSync(path.join(root, 'lib', 'notes.md'), 'changed')
  assert.equal(codeRev(root), r1, 'not code')
  fs.writeFileSync(path.join(root, 'lib', 'x.js'), 'b2')
  assert.notEqual(codeRev(root), r1)
  assert.match(codeRev(), /^[0-9a-f]{12}$/)
})

test('nothing in bin/ or lib/ kills by image or process name', () => {
  for (const dir of ['bin', 'lib']) {
    for (const f of fs.readdirSync(path.join(REPO, dir)).filter(n => n.endsWith('.js'))) {
      const text = fs.readFileSync(path.join(REPO, dir, f), 'utf8')
      for (const bad of [/\/IM\b/i, /\bpkill\b/, /\bkillall\b/]) assert.doesNotMatch(text, bad, `${dir}/${f}`)
    }
  }
})

// ---- for real: a detached daemon (no login task in this test), its pidfile, a restart, a refused second daemon ----

const aliveReal = pid => { try { process.kill(pid, 0); return true } catch { return false } }
async function until(fn, what, ms = 10_000) {
  const end = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(50)
  }
}

test('for real: ensure starts a detached daemon that writes its pidfile; same code = running; new code = SIGTERM + start; a second daemon refuses; clean exit removes the pidfile', async t => {
  if (process.platform === 'win32') return t.skip('POSIX signals; Windows is covered through the fake layer')
  const home = tmpDir('ensure-real-')
  const saved = { MESH_HOME: process.env.MESH_HOME, MESH_HUB_URLS: process.env.MESH_HUB_URLS }
  process.env.MESH_HOME = home
  process.env.MESH_HUB_URLS = 'http://127.0.0.1:9'           // unreachable: the daemon keeps retrying, which is all we need
  const sys = { ...defaultSys(), platform: 'linux', exec: async () => ({ code: 1, stdout: '', stderr: 'no systemd here' }) }
  const pids = []
  try {
    const first = await ensure({ home, sys, shim: NO_SHIM })
    assert.equal(first.lines[0], `config: created ${path.join(home, 'agentd.json')}`)
    assert.match(first.lines[2], /^daemon: started \(pid \d+\)$/)
    const rec = await until(() => readPidFile(pidFile(home)), 'the pidfile')
    pids.push(rec.pid)
    assert.equal(rec.code_rev, codeRev())
    assert.equal((await ensure({ home, sys, shim: NO_SHIM })).lines.at(-1), 'daemon: running')

    // a second daemon refuses while this one is alive
    const second = spawn(process.execPath, [path.join(REPO, 'bin', 'mesh-agentd.js'), 'run'], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    second.stderr.on('data', d => { err += d })
    const code = await new Promise(r => second.on('exit', r))
    assert.equal(code, 3)
    assert.match(err, new RegExp(`another mesh-agentd is running \\(pid ${rec.pid}\\)`))
    assert.equal(readPidFile(pidFile(home)).pid, rec.pid)

    // a pull changed the code
    const re = await ensure({ home, sys, rev: 'changedchang', shim: NO_SHIM })
    assert.match(re.lines.at(-1), /^daemon: restarted \(pid \d+\)$/)
    assert.equal(aliveReal(rec.pid), false)
    const next = await until(() => { const p = readPidFile(pidFile(home)); return p && p.pid !== rec.pid ? p : null }, 'the new pidfile')
    pids.push(next.pid)
    process.kill(next.pid, 'SIGTERM')
    await until(() => !aliveReal(next.pid), 'the daemon to exit')
    assert.equal(fs.existsSync(pidFile(home)), false, 'a clean exit removes the pidfile')
  } finally {
    for (const p of pids) { try { process.kill(p, 'SIGKILL') } catch { /* gone */ } }
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

test('for real: a SIGTERM as soon as the pidfile appears still removes it', async t => {
  if (process.platform === 'win32') return t.skip('POSIX signals')
  const home = tmpDir('ensure-early-')
  const env = { ...process.env, MESH_HOME: home, MESH_HUB_URLS: 'http://127.0.0.1:9' }
  for (let i = 0; i < 5; i++) {
    const p = spawn(process.execPath, [path.join(REPO, 'bin', 'mesh-agentd.js'), 'run'], { env, stdio: 'ignore' })
    t.after(() => p.kill('SIGKILL'))
    const ended = new Promise(r => p.on('exit', (code, signal) => r({ code, signal })))
    for (const end = Date.now() + 10_000; !fs.existsSync(pidFile(home)) && Date.now() < end;) await sleep(1)      // until() polls too rarely to land in the window
    p.kill('SIGTERM')
    assert.deepEqual(await ended, { code: 0, signal: null })
    assert.equal(fs.existsSync(pidFile(home)), false, 'a clean exit removes the pidfile')
  }
})

// ---- Windows fix round: XML comments, restart timing, pidfile races ----

test('generated XML / plist comments contain no "--" (illegal in XML: schtasks /Create /XML rejects the file as malformed)', () => {
  const docs = [
    taskXml({ nodePath: 'C:\\n\\node.exe', script: 'C:\\r\\bin\\mesh-agentd.js', repo: 'C:\\r', user: 'D\\u', launcher: 'C:\\l.vbs', wscript: 'C:\\w.exe', home: null }),
    launchdPlist({ nodePath: '/n/node', script: '/r/bin/mesh-agentd.js', repo: '/r', homedir: '/Users/me', logDir: '/l', home: null }),
  ]
  for (const doc of docs) {
    const comments = [...doc.matchAll(/<!--([\s\S]*?)-->/g)]
    assert.ok(comments.length >= 1, 'the generated file carries its comment')
    for (const c of comments) assert.doesNotMatch(c[1], /--/, c[1])
  }
})

test('Windows restart: the task is started only after it left Running (else IgnoreNew drops the /Run), and "restarted" needs a new pidfile', async () => {
  const home = tmpDir('ensure-home-')
  const f = fakeSys('win32')
  await run(f, home)
  daemonUp(f, home, { rev: 'oldoldoldold' })
  f.st.taskStates = ['Running', 'Running', 'Ready']
  f.calls.length = 0
  const r = await run(f, home)
  assert.deepEqual(r.lines, ['login task: ok', 'daemon: restarted'])
  const c = cmds(f).filter(x => /^(taskkill|schtasks \/(Run|Query \/TN \S+ \/FO))/.test(x))
  const q = `schtasks /Query /TN ${TASK_NAME} /FO CSV /NH`
  assert.deepEqual(c, ['taskkill /PID 4242 /T /F', q, q, q, `schtasks /Run /TN ${TASK_NAME}`], 'two polls see Running, the third Ready; only then /Run')
  assert.notEqual(readPidFile(pidFile(home)).pid, 4242)

  // the task never leaves Running within the timeout: /Run is tried anyway, and the missing pidfile is caught
  const g = fakeSys('win32')
  await run(g, home)
  daemonUp(g, home, { rev: 'oldoldoldold' })
  g.st.taskStates = Array(10_000).fill('Running')
  g.st.starts = false                                          // IgnoreNew drops the /Run
  const s = await run(g, home, { startMs: 30 })
  assert.match(s.lines[1], /^daemon: restarted \(pid 31337; the schtasks start left no pidfile within 0 s, started directly\)$/)
})

test('a start that leaves no pidfile falls back to a detached daemon and says so; the plain start path confirms the pidfile too', async () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const home = tmpDir('ensure-home-')
    const f = fakeSys(platform)
    f.st.starts = false
    const r = await run(f, home)
    assert.match(r.lines.at(-1), /^daemon: started \(pid 31337; the (schtasks|launchd|systemd) start left no pidfile within 0 s, started directly\)$/, platform)
    assert.equal(f.calls.filter(c => c[0] === 'spawn').length, 1, platform)
    // the scheduler's start worked: its daemon's pidfile is the confirmation, nothing is spawned
    const ok = fakeSys(platform)
    const o = await run(ok, tmpDir('ensure-home-'))
    assert.equal(o.lines.at(-1), 'daemon: started', platform)
    assert.equal(ok.calls.some(c => c[0] === 'spawn'), false, platform)
  }
})

test('pidfile claim is atomic: complete from the first moment, no temp file left; "being written" (young, empty) is not stale', async () => {
  const home = tmpDir('ensure-home-')
  const f = fakeSys('linux')
  const file = pidFile(home)
  assert.equal((await claimPidFile({ home, rev: REV, sys: f.sys, pid: 100 })).ok, true)
  assert.equal(readPidFile(file).pid, 100)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['agentd.pid'], 'the temp file is gone')
  // a reader polling during a claim never sees an empty / partial file: the link either does not exist yet or is whole
  const seen = new Set()
  const realLink = fs.linkSync
  fs.rmSync(file)
  fs.linkSync = (a, b) => { seen.add(fs.readFileSync(a, 'utf8')); return realLink(a, b) }
  try { await claimPidFile({ home, rev: REV, sys: f.sys, pid: 101 }) } finally { fs.linkSync = realLink }
  assert.equal(JSON.parse([...seen][0]).pid, 101, 'the temp file was complete before it was linked')
  assert.equal(readPidFile(file).pid, 101)

  // somebody is mid-write (older daemon version, or another process): an empty young file is left alone
  fs.writeFileSync(file, '')
  assert.deepEqual(await claimPidFile({ home, rev: REV, sys: f.sys, pid: 102 }), { ok: false, pid: null })
  assert.equal(fs.readFileSync(file, 'utf8'), '', 'not deleted')
  const e = await run(fakeSys('linux'), home)
  assert.equal(e.lines.at(-1), 'daemon: a pidfile is being written; left alone')
  assert.equal(fs.readFileSync(file, 'utf8'), '')
  // the same file after 5 s is garbage and replaced
  const old = new Date(Date.now() - 6000)
  fs.utimesSync(file, old, old)
  assert.equal((await claimPidFile({ home, rev: REV, sys: f.sys, pid: 102 })).ok, true)
  assert.equal(readPidFile(file).pid, 102)
  fs.writeFileSync(file, '{ not json')
  fs.utimesSync(file, old, old)
  assert.equal((await claimPidFile({ home, rev: REV, sys: f.sys, pid: 103 })).ok, true, 'unparsable and old = stale')
})

test('a stale pidfile is deleted only if it is still the same pid and started_at after the (slow) stale check', async () => {
  // ensure: the check of the old record runs, a daemon claims the file meanwhile, the new record survives
  const home = tmpDir('ensure-home-')
  const f = fakeSys('linux', { live: [4242], cmdlines: { 4242: '/usr/bin/node /srv/other.js' } })
  fs.mkdirSync(path.dirname(pidFile(home)), { recursive: true })
  fs.writeFileSync(pidFile(home), JSON.stringify({ pid: 4242, started_at: 1, code_rev: 'x' }))
  const cmd = f.sys.procCmdline
  f.sys.procCmdline = pid => {
    const line = cmd(pid)
    fs.writeFileSync(pidFile(home), JSON.stringify({ pid: 9999, started_at: 2, code_rev: REV }))    // a daemon claims it now
    return line
  }
  f.st.starts = false                                          // the scheduler's start would refuse behind the live claimant
  await run(f, home)
  assert.equal(readPidFile(pidFile(home)).pid, 9999,'the new daemon\'s pidfile was not deleted')

  // claimPidFile: same, with the holder found dead while a live daemon takes over the file
  const home2 = tmpDir('ensure-home-')
  const g = fakeSys('linux', { live: [200], cmdlines: { 200: `/usr/bin/node ${PATHS.linux.script} run` } })
  fs.mkdirSync(path.dirname(pidFile(home2)), { recursive: true })
  fs.writeFileSync(pidFile(home2), JSON.stringify({ pid: 100, started_at: 1, code_rev: 'x' }))
  g.sys.alive = pid => {
    if (pid === 100) fs.writeFileSync(pidFile(home2), JSON.stringify({ pid: 200, started_at: 2, code_rev: REV }))
    return g.st.live.has(pid)
  }
  assert.deepEqual(await claimPidFile({ home: home2, rev: REV, sys: g.sys, pid: 300 }), { ok: false, pid: 200 })
  assert.equal(readPidFile(pidFile(home2)).pid, 200)

  // removeIfSame directly
  const h = tmpDir('ensure-home-')
  const file = pidFile(h)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const rec = { pid: 1, started_at: 5, code_rev: 'x' }
  fs.writeFileSync(file, JSON.stringify({ ...rec, started_at: 6 }))
  assert.equal(removeIfSame(file, rec), false, 'same pid, other started_at')
  fs.writeFileSync(file, JSON.stringify(rec))
  assert.equal(removeIfSame(file, rec), true)
  assert.equal(fs.existsSync(file), false)
})

test('the mesh CLI shim step: called with this machine\'s node/repo/PATH, reported when it changes, a failure never fails ensure', async () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const f = fakeSys(platform)
    f.sys.env.PATH = '/x/bin'
    const seen = []
    const shim = async o => { seen.push(o); return { action: 'created', file: path.join(f.homedir, '.local', 'bin', 'mesh') } }
    const r = await run(f, tmpDir('ensure-home-'), { shim })
    const want = PATHS[platform]
    assert.deepEqual(seen, [{ platform, home: f.homedir, pathEnv: '/x/bin', script: path.join(want.repo, 'bin', 'mesh.js'), nodePath: want.node, dryRun: false }], platform)
    assert.equal(r.lines.at(-1), `mesh CLI: created ~${path.sep}.local${path.sep}bin${path.sep}mesh`, platform)
    assert.equal(r.code, 0)

    const d = await run(f, tmpDir('ensure-home-'), { dryRun: true, shim })
    assert.equal(seen.at(-1).dryRun, true)
    assert.match(d.lines.at(-1), /^mesh CLI: would create ~/, platform)
  }
  const f = fakeSys('linux')
  const skipped = await run(f, tmpDir('ensure-home-'), { shim: async () => ({ action: 'skipped', file: '/usr/local/bin/mesh', reason: 'exists and is not an agent-mesh shim' }) })
  assert.equal(skipped.lines.at(-1), 'mesh CLI: skipped (exists and is not an agent-mesh shim) /usr/local/bin/mesh')
  const note = await run(f, tmpDir('ensure-home-'), { shim: async () => ({ action: 'unchanged', file: '/usr/local/bin/mesh', reason: 'not on PATH: add /x' }) })
  assert.equal(note.lines.at(-1), 'mesh CLI: /usr/local/bin/mesh (not on PATH: add /x)')
  const broke = await run(f, tmpDir('ensure-home-'), { shim: async () => { throw new Error('EACCES') } })
  assert.equal(broke.lines.at(-1), 'mesh CLI: not installed (EACCES)')
  assert.equal(broke.code, 0)
})

test('a running worker job defers the restart, also when the job itself runs --ensure; a dead pid does not', async () => {
  const home = tmpDir('ensure-home-')
  const f = fakeSys('win32', { live: [555] })
  await run(f, home)
  daemonUp(f, home, { rev: 'oldoldoldold' })
  const dir = path.join(home, 'agentd', 'worker')
  fs.mkdirSync(dir, { recursive: true })
  const job = o => fs.writeFileSync(path.join(dir, 'wj_0123456789abcdef.json'), JSON.stringify({ job_id: 'wj_0123456789abcdef', ...o }))
  job({ status: 'running' })
  f.calls.length = 0
  assert.deepEqual((await run(f, home)).lines, ['login task: ok', 'daemon: restart deferred: 1 run(s) in progress'])
  assert.ok(!cmds(f).some(c => c.startsWith('taskkill')))
  job({ status: 'running', pid: 556 })
  assert.equal(runsInProgress(home, p => p === 555), 0)
  job({ status: 'done' })
  assert.deepEqual((await run(f, home)).lines, ['login task: ok', 'daemon: restarted'])
})

test('agentd-log: stderr and an uncaught error go to the file too; a big file is rotated', () => {
  const file = path.join(tmpDir('agentd-log-'), 'agentd', 'agentd.log')
  const seen = [], on = {}
  const stream = { write: s => { seen.push(s); return true } }
  teeStderr(file, { stream, proc: { on: (k, fn) => { on[k] = fn } }, maxBytes: 60, now: () => new Date(0) })
  stream.write('[x] one\n')
  on.uncaughtExceptionMonitor(new Error('boom'), 'uncaughtException')
  assert.deepEqual(seen, ['[x] one\n'])
  assert.match(fs.readFileSync(file, 'utf8'), /^1970-01-01T00:00:00\.000Z \[x\] one\n.*uncaughtException: Error: boom/)
  on.exit(1)
  assert.match(fs.readFileSync(file, 'utf8'), /^\S+ \[mesh-agentd\] exit code 1\n$/)
  assert.ok(fs.existsSync(file + '.1'))
})

test('Windows launcher for real: a failure is started again, exit 3 ends it, both are in agentd.log', { skip: process.platform !== 'win32' && 'Windows only', timeout: 60_000 }, async () => {
  const dir = tmpDir('agentd launch ')
  const vbs = path.join(dir, 'agentd-launch.vbs'), stub = path.join(dir, 'stub.js'), runs = path.join(dir, 'runs')
  fs.writeFileSync(vbs, utf16(LAUNCHER_VBS))
  fs.writeFileSync(stub, `const fs = require('fs'); fs.appendFileSync(${JSON.stringify(runs)}, 'x'); process.exit(fs.readFileSync(${JSON.stringify(runs)}).length === 1 ? 1 : 3)`)
  const code = await new Promise((resolve, reject) => spawn('wscript.exe', ['//B', '//Nologo', vbs, process.execPath, stub], { windowsHide: true }).on('error', reject).on('exit', resolve))
  assert.equal(code, 3)
  assert.equal(fs.readFileSync(runs, 'utf8'), 'xx')
  const text = fs.readFileSync(path.join(dir, 'agentd.log'), 'utf8')
  assert.match(text, /exit code 1, starting again in 5 s/)
  assert.match(text, /exit code 3, not starting again/)
})
