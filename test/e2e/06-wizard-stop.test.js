// E2E-8: the phone's New-session wizard against the real agentd daemon (bin/mesh-agentd.js with a stand-in `claude -p`):
// the dirs list, the hub's "frequent" top 3 (hub/dirusage.js) and the page's Frequent group; E2E-9: "Stop this turn"
// (POST /v1/agentd/interrupt) on a headless run that is really a child process, by API and in the page.
// The harness phone is logged in just now, so its cookie is a fresh passkey assertion: start / send pass the freshness gate
// (the gate itself is E2E-1); the page needs no passkey prompt either.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { startE2E, until, closeBrowser } from './harness.js'

after(closeBrowser)

// phone-origin control routes (/v1/agentd/*) over the logged-in bridge: { status, body }
const ctl = x => async (method, p, body) => {
  const res = await fetch(x.phoneUrl + p, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: await res.json().catch(() => null) }
}
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
// the frequent row's .sub path: the last two segments, joined with the path's own separator (hub/chat.js shortPath)
const short2 = p => { const s = String(p), parts = s.split(/[\\\/]+/).filter(Boolean); return parts.length <= 2 ? s : parts.slice(-2).join(s.includes('\\') ? '\\' : '/') }

// start alpha x3, beta x2, gamma, delta (in that order, so delta is the most recent of the two single uses)
async function seedStarts(x, a, c) {
  const order = ['alpha', 'alpha', 'alpha', 'beta', 'beta', 'gamma', 'delta']
  for (const [i, p] of order.entries()) {
    const r = await c('POST', '/v1/agentd/start', { node: 'pc', dir: a.dirs[p], prompt: `seed ${i} ${p}` })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.dir, a.dirs[p])
    assert.equal(r.body.mode, 'headless')
  }
  await until(() => a.claude.calls().length === order.length, `${order.length} claude runs`, 10000, 50)
}

test('E2E-8 wizard API: dirs lists roots, presets and the defaults with no frequent; after 7 starts frequent is the top 3 and each start ran claude -p in its directory', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const a = await x.startAgentd({ presets: true })
    const c = ctl(x)
    // the agentd's first control poll marks the machine online
    const machines = await until(async () => { const r = await c('GET', '/v1/agentd/machines'); return r.body?.machines?.find(m => m.node === 'pc' && m.online) ? r.body.machines : null }, 'pc online', 10000, 100)
    assert.equal(machines.length, 1)

    const dirs0 = await c('GET', '/v1/agentd/dirs?node=pc')
    assert.equal(dirs0.status, 200, JSON.stringify(dirs0.body))
    assert.equal(dirs0.body.mode, 'headless')
    assert.equal(dirs0.body.permission_mode, 'bypassPermissions')
    assert.deepEqual(dirs0.body.roots, [path.dirname(a.dirs.alpha)])
    assert.deepEqual(dirs0.body.dirs.map(d => [d.path, d.label, d.exists]), ['alpha', 'beta', 'gamma', 'delta'].map(p => [a.dirs[p], 'preset ' + p, true]))
    assert.ok(dirs0.body.dirs.every(d => d.permission_mode === 'bypassPermissions'))
    assert.equal('frequent' in dirs0.body, false, 'no start yet: no frequent group')

    await seedStarts(x, a, c)
    const dirs1 = await c('GET', '/v1/agentd/dirs?node=pc')
    assert.equal(dirs1.status, 200)
    // top 3 by count; the tie of gamma and delta (1 each) goes to the more recently used one (delta)
    assert.deepEqual(dirs1.body.frequent, [{ dir: a.dirs.alpha, count: 3 }, { dir: a.dirs.beta, count: 2 }, { dir: a.dirs.delta, count: 1 }])
    assert.equal(dirs1.body.dirs.length, 4, 'presets are unchanged by the usage')

    // one real `claude -p` per start, in the chosen directory, the prompt on stdin
    const calls = a.claude.calls()
    assert.deepEqual(calls.map(k => k.cwd).sort(), ['alpha', 'alpha', 'alpha', 'beta', 'beta', 'gamma', 'delta'].map(p => a.dirs[p]).sort())
    // the runs are separate processes: their log order is theirs, not the start order
    assert.deepEqual(calls.map(k => k.input).sort(), ['alpha', 'alpha', 'alpha', 'beta', 'beta', 'gamma', 'delta'].map((p, i) => `seed ${i} ${p}`))
    for (const k of calls) {
      assert.equal(k.args[0], '-p')
      assert.ok(k.args.includes('--session-id'))
      assert.equal(k.args[k.args.indexOf('--permission-mode') + 1], 'bypassPermissions')
    }
    // a refused start (a directory outside the roots) is not counted
    const outside = await c('POST', '/v1/agentd/start', { node: 'pc', dir: path.dirname(path.dirname(a.dirs.alpha)), prompt: 'nope' })
    assert.notEqual(outside.status, 200, JSON.stringify(outside.body))
    assert.deepEqual((await c('GET', '/v1/agentd/dirs?node=pc')).body.frequent, dirs1.body.frequent)
  } finally { await x.stop() }
})

test('E2E-8 wizard page: Frequent group above the presets with the top 3 rows and counts, a frequent row opens its form, Start creates the session and its answer', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const a = await x.startAgentd({ presets: true })
    const c = ctl(x)
    await until(async () => (await c('GET', '/v1/agentd/machines')).body?.machines?.some(m => m.online), 'pc online', 10000, 100)
    await seedStarts(x, a, c)
    const before = a.claude.calls().length

    const page = await x.openPage({ hash: '#/new/pc' })
    // the picker: h2 headings in order, the Frequent rows (name, sub, count) before the Presets rows
    const shape = () => page.evaluate(() => {
      const hs = [...document.querySelectorAll('#view h2')].map(h => h.textContent.trim())
      const freq = [...document.querySelectorAll('#view button[data-newfreq]')].map(b => ({ name: b.querySelector('.name').textContent.trim(), sub: b.querySelector('.sub').textContent.trim(), title: b.getAttribute('title'), top: b.getBoundingClientRect().top }))
      const presets = [...document.querySelectorAll('#view button[data-newdir]')].map(b => ({ name: b.querySelector('.name').textContent.trim(), top: b.getBoundingClientRect().top }))
      return { hs, freq, presets }
    })
    const s = await until(async () => { const v = await shape(); return v.freq.length && v.presets.length ? v : null }, 'the Frequent and Presets groups', 15000, 150)
      .catch(async e => { throw new Error(`${e.message}; page: ${(await page.evaluate(() => document.body.innerText)).slice(0, 500)}`) })
    assert.deepEqual(s.hs.slice(0, 2), ['Frequent', 'Presets on pc'])
    assert.deepEqual(s.freq.map(f => [f.name, f.sub]), [
      ['preset alpha', `${short2(a.dirs.alpha)} · 3 sessions`],
      ['preset beta', `${short2(a.dirs.beta)} · 2 sessions`],
      ['preset delta', `${short2(a.dirs.delta)} · 1 session`],
    ])
    assert.deepEqual(s.freq.map(f => f.title), [a.dirs.alpha, a.dirs.beta, a.dirs.delta], 'the full path is the row title')
    assert.equal(s.presets.length, 4)
    assert.ok(Math.max(...s.freq.map(f => f.top)) < Math.min(...s.presets.map(p => p.top)), 'Frequent sits above the presets')

    // tapping the alpha row opens the form for that directory
    await page.click('#view button[data-newfreq="0"]')
    await page.waitForSelector('#newprompt')
    assert.match(await page.textContent('#view h2'), new RegExp(`^pc · ${a.dirs.alpha.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))
    assert.equal(await page.inputValue('#newmode'), 'headless')
    assert.match(await page.textContent('#view .banner'), /Permission mode: bypassPermissions/)

    // Start from the form: no passkey prompt (the login is fresh); the page goes back to the list
    await page.fill('#newprompt', 'from the form')
    await page.click('button[data-start]')
    await page.waitForFunction(() => location.hash === '' || location.hash === '#')
    await until(() => a.claude.calls().length === before + 1, 'the claude run of the form start', 10000, 50)
    const run = a.claude.calls().at(-1)
    assert.equal(run.cwd, a.dirs.alpha)
    assert.equal(run.input, 'from the form')

    // the new session is listed under "Started from here" and its screen shows the stand-in's echo
    const list = await until(async () => { const r = await c('GET', '/v1/agentd/sessions?node=pc'); return r.body?.sessions?.length === 8 ? r.body.sessions : null }, 'eight sessions listed', 10000, 100)
    const mine = list.find(m => m.dir === a.dirs.alpha && m.last_result === 'echo: from the form')
    assert.ok(mine, JSON.stringify(list.map(m => [m.dir, m.last_result])))
    await page.waitForSelector(`button[data-ctl="pc|${mine.id}"]`)
    await page.click(`button[data-ctl="pc|${mine.id}"]`)
    await page.waitForSelector('#view .act.asst')
    assert.equal(await page.textContent('#view .act.asst'), 'echo: from the form')
    assert.match(await page.textContent('#view .banner'), /^idle .*headless \(claude -p\)/)

    // the hub counted it: alpha is 4 now
    const freq = (await c('GET', '/v1/agentd/dirs?node=pc')).body.frequent
    assert.deepEqual(freq[0], { dir: a.dirs.alpha, count: 4 })
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})

test('E2E-9 stop the turn by API: interrupt kills the SLOW claude child, the session stays resumable, a normal message resumes and echoes; no turn / unknown id are refused', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const a = await x.startAgentd()
    const c = ctl(x)
    await until(async () => (await c('GET', '/v1/agentd/machines')).body?.machines?.some(m => m.online), 'pc online', 10000, 100)

    const st = await c('POST', '/v1/agentd/start', { node: 'pc', dir: a.dirs.alpha, prompt: 'first turn' })
    assert.equal(st.status, 200, JSON.stringify(st.body))
    const { id, claude_session: claudeSession } = st.body
    await until(async () => (await c('GET', '/v1/agentd/sessions?node=pc')).body.sessions.find(s => s.id === id)?.status === 'idle', 'the first turn to end', 10000, 100)

    // nothing running: not_running (a normal 422 with the code)
    const idle = await c('POST', '/v1/agentd/interrupt', { node: 'pc', id })
    assert.equal(idle.status, 422, JSON.stringify(idle.body))
    assert.equal(idle.body.error, 'not_running')

    // a SLOW turn (send needs the fresh login too): a child process that lasts 60 s
    const sent = await c('POST', '/v1/agentd/send', { node: 'pc', id, text: 'SLOW work' })
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    const slow = await until(() => a.claude.calls().find(k => k.input === 'SLOW work'), 'the SLOW claude child', 10000, 50)
    assert.ok(slow.args.includes('--resume'))
    assert.ok(alive(slow.pid), 'the SLOW child is running')
    assert.equal((await c('GET', '/v1/agentd/sessions?node=pc')).body.sessions.find(s => s.id === id).status, 'running')

    // unknown / malformed ids
    const unknown = await c('POST', '/v1/agentd/interrupt', { node: 'pc', id: '0123456789abcdef' })
    assert.equal(unknown.status, 403, JSON.stringify(unknown.body))
    assert.equal(unknown.body.error, 'denied')
    const malformed = await c('POST', '/v1/agentd/interrupt', { node: 'pc', id: 'nope' })
    assert.equal(malformed.status, 400)
    assert.equal(malformed.body.error, 'bad_id')
    const offline = await c('POST', '/v1/agentd/interrupt', { node: 'mac', id })
    assert.equal(offline.status, 503)
    assert.equal(offline.body.error, 'agentd_offline')
    assert.ok(alive(slow.pid), 'refused interrupts leave the turn alone')

    // the interrupt: 200, the child is gone, the session is idle again (not stopped)
    const it = await c('POST', '/v1/agentd/interrupt', { node: 'pc', id })
    assert.equal(it.status, 200, JSON.stringify(it.body))
    assert.equal(it.body.status, 'interrupting')
    assert.equal(it.body.dropped, 0)
    await until(() => !alive(slow.pid), 'the SLOW child to die', 10000, 100)
    const after = await until(async () => { const s = (await c('GET', '/v1/agentd/sessions?node=pc')).body.sessions.find(m => m.id === id); return s.status === 'idle' ? s : null }, 'the session to be idle', 10000, 100)
    assert.ok(after.last_interrupted_at, 'the interruption is recorded')
    assert.equal(after.last_error ?? null, null, 'an interrupt is not a failure')
    assert.equal(a.claude.calls().length, 2, 'the interrupt did not start another run')

    // still resumable: a normal message runs --resume and echoes
    const again = await c('POST', '/v1/agentd/send', { node: 'pc', id, text: 'after the stop' })
    assert.equal(again.status, 200, JSON.stringify(again.body))
    await until(() => a.claude.calls().length === 3, 'the resumed run', 10000, 50)
    const run = a.claude.calls()[2]
    assert.equal(run.input, 'after the stop')
    assert.equal(run.args[run.args.indexOf('--resume') + 1], claudeSession)
    assert.ok(!run.args.includes('--session-id'))
    const fin = await until(async () => { const s = (await c('GET', '/v1/agentd/sessions?node=pc')).body.sessions.find(m => m.id === id); return s.last_result === 'echo: after the stop' ? s : null }, 'the echo', 10000, 100)
    assert.equal(fin.status, 'idle')
    assert.ok(a.claude.calls().filter(k => k.input === 'SLOW work').every(k => !alive(k.pid)))
  } finally { await x.stop() }
})

test('E2E-9 stop the turn in the page: #stopturn appears while the headless session is busy, tap arms, second tap kills the child and hides the button', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const a = await x.startAgentd()
    const c = ctl(x)
    await until(async () => (await c('GET', '/v1/agentd/machines')).body?.machines?.some(m => m.online), 'pc online', 10000, 100)

    // the SLOW first turn is a real child. The stand-in claude has no mesh MCP server, so the mesh session a real claude would register
    // (session id = the agentd's claude_session, which is how the page maps a thread to the agentd session) and the busy hook are done here.
    const st = await c('POST', '/v1/agentd/start', { node: 'pc', dir: a.dirs.beta, prompt: 'SLOW from the start' })
    assert.equal(st.status, 200, JSON.stringify(st.body))
    const { id, claude_session: claudeSession } = st.body
    const slow = await until(() => a.claude.calls().find(k => k.input === 'SLOW from the start'), 'the SLOW claude child', 10000, 50)
    assert.ok(alive(slow.pid))
    const web = await x.rawSession('beta-run', { session_id: claudeSession })
    const busy = await web.call('POST', '/v1/activity', { session: 'beta-run', events: [], status: 'busy' })
    assert.equal(busy.status, 200, JSON.stringify(busy.body))

    const page = await x.openPage({ hash: '#/peer/' + encodeURIComponent('pc/beta-run') })
    const btn = page.locator('#stopturn')
    await btn.waitFor({ state: 'visible', timeout: 15000 })
    assert.equal((await btn.textContent()).trim(), 'Stop')
    assert.equal(await page.locator('#view .working').count(), 1, 'the working indicator shows while busy')

    await btn.click()                                              // first tap arms only
    await until(async () => (await btn.textContent()).trim() === 'Tap again to stop', 'the button to arm', 5000, 50)
    assert.ok(alive(slow.pid), 'arming does not stop anything')
    assert.equal((await c('GET', '/v1/agentd/sessions?node=pc')).body.sessions.find(s => s.id === id).status, 'running')

    await btn.click()                                              // second tap stops the turn
    await until(() => !alive(slow.pid), 'the SLOW child to die', 10000, 100)
    await until(async () => !(await btn.isVisible()), 'the Stop button to hide', 8000, 100)
    await until(async () => (await page.locator('#view .working').count()) === 0, 'the working indicator to go', 8000, 100)
    const after = await until(async () => { const s = (await c('GET', '/v1/agentd/sessions?node=pc')).body.sessions.find(m => m.id === id); return s.status === 'idle' ? s : null }, 'the session to be idle', 10000, 100)
    assert.ok(after.last_interrupted_at)
    assert.equal(after.last_error ?? null, null)
    // the hub still calls the killed turn busy (the hook never reports idle); the page keeps the button hidden anyway
    await new Promise(r => setTimeout(r, 1500))
    assert.equal(await btn.isVisible(), false)
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})
