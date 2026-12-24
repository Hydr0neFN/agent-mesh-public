// E2E-10 offline (shell cache of the real service worker, the page's offline cache, sign-out wipe, the outbox) and E2E-11 tasks
// (task_* tools of the real MCP server, GET /v1/chat/tasks, tasks_blocked on the session list, the dock under the composer).
//
// E2E-10a/b run against the real worker. They found two worker bugs (fixed with this suite): the remote origin sent
// `content-security-policy: default-src 'none'` on /chat/sw.js too, so the worker's own fetch() was blocked (every navigation with the
// worker active failed with net::ERR_FAILED), and shellCopy cloned the response after respondWith had read it, so mesh-shell-* stayed empty.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { startE2E, until, closeBrowser } from './harness.js'

after(closeBrowser)

const CACHE_KEY = 'meshchat.cache.v1'
const OUT_KEY = 'agentMeshOutbox.v1'
const PEER = 'pc/dev'
const HASH_DEV = '#/peer/' + encodeURIComponent(PEER)
const shellCaches = page => page.evaluate(async () => {
  const o = {}
  for (const k of await caches.keys()) o[k] = (await (await caches.open(k)).keys()).map(r => new URL(r.url).pathname)
  return o
})
const shellPaths = async page => Object.entries(await shellCaches(page)).filter(([k]) => k.startsWith('mesh-shell-')).flatMap(([, v]) => v)
// the outbox lives in IndexedDB (localStorage is its fallback)
const outboxRows = page => page.evaluate(k => new Promise(resolve => {
  const ls = () => resolve(JSON.parse(localStorage.getItem(k) ?? '[]'))
  const open = indexedDB.open('agentMeshOutbox')
  open.onerror = ls
  open.onsuccess = () => {
    const db = open.result
    if (!db.objectStoreNames.contains('out')) { db.close(); return ls() }
    const all = db.transaction('out', 'readonly').objectStore('out').getAll()
    all.onsuccess = () => { db.close(); resolve(all.result) }
    all.onerror = () => { db.close(); ls() }
  }
}), OUT_KEY)
const lsCache = page => page.evaluate(k => { const raw = localStorage.getItem(k); return raw ? JSON.parse(raw) : null }, CACHE_KEY)
const homeHas = (page, peer) => page.evaluate(p => !!document.querySelector(`[data-peer="${p}"]`), peer)
const bannerText = page => page.evaluate(() => document.querySelector('.banner.offl')?.textContent ?? null)

// the worker controls the page and the shell (/chat, app.js, app.css) is in mesh-shell-*, after an online load
async function warmShell(page) {
  await until(() => page.evaluate(() => !!navigator.serviceWorker.controller), 'the service worker to control the page', 15000, 100)
  await page.reload()                                           // this load goes through the worker, which copies the shell
  await until(async () => { const p = await shellPaths(page); return ['/chat', '/chat/app.js', '/chat/app.css'].every(s => p.includes(s)) }, 'the shell in mesh-shell-*', 10000, 100)
}

test('E2E-10a offline: the shell comes from the worker cache, the cached list shows with the offline banner, online brings live data', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    await x.session('dev')
    const page = await x.openPage()
    await page.waitForSelector(`[data-peer="${PEER}"]`)
    await warmShell(page)
    await page.waitForSelector(`[data-peer="${PEER}"]`)
    // a live tick wrote the list into the offline cache
    const cached = await until(async () => { const c = await lsCache(page); return c?.list?.peers?.some(p => p.peer === PEER) ? c : null }, 'the live list in meshchat.cache.v1', 8000, 100)
    assert.equal(cached.v, 1)
    assert.equal(await bannerText(page), null, 'online: no offline banner')
    assert.ok(!JSON.stringify(cached).includes('"token"'), 'no token in the cache')

    // network gone, worker active: both a reload and a navigation to /chat still load the app
    await page.context_.setOffline(true)
    await page.reload()
    await page.waitForSelector('.banner.offl')
    assert.match(await bannerText(page), /^offline · last updated \d\d:\d\d$/)
    assert.ok(await homeHas(page, PEER), 'the cached row is shown')
    await page.goto(new URL('/chat', page.url()).href)
    await page.waitForSelector('.banner.offl')
    assert.ok(await homeHas(page, PEER), 'also after a navigation to /chat')
    assert.equal(await page.evaluate(() => navigator.onLine), false)

    // a session that appears while the phone is offline is not known; back online the live list replaces the cached one
    const ops = await x.session('ops')
    assert.ok(ops.address)
    assert.ok(!(await homeHas(page, 'pc/ops')), 'offline: not shown')
    await page.context_.setOffline(false)
    await page.waitForSelector('[data-peer="pc/ops"]', { timeout: 20000 })
    await until(async () => (await bannerText(page)) === null, 'the offline banner to go', 10000, 100)
    assert.ok(await homeHas(page, PEER))
    await until(async () => (await lsCache(page))?.list?.peers?.some(p => p.peer === 'pc/ops'), 'the live list written to the cache again', 8000, 100)
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})

test('E2E-10b sign-out wipes the offline data: cache key and mesh-shell-* gone, the pending-open cache untouched, offline load shows no old rows, cookie dead', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    await x.session('dev')
    const page = await x.openPage()
    await page.waitForSelector(`[data-peer="${PEER}"]`)
    await warmShell(page)
    await page.waitForSelector(`[data-peer="${PEER}"]`)
    await until(async () => (await lsCache(page))?.list?.peers?.some(p => p.peer === PEER), 'the live list in the cache', 8000, 100)
    // the notification-tap cache is not an offline cache of the app data: offlineClear only deletes mesh-shell-*
    await page.evaluate(async () => { await (await caches.open('mesh-pending-open')).put('/chat/tap-marker', new Response('{}')) })
    const before = await shellCaches(page)
    assert.ok(Object.keys(before).some(k => k.startsWith('mesh-shell-')))
    assert.deepEqual(before['mesh-pending-open'], ['/chat/tap-marker'])

    page.once('dialog', d => d.accept())      // sign-out asks for confirmation (home footer button)
    await page.click('#logout')
    await page.waitForURL(/\/chat\/login$/)
    assert.equal(await page.evaluate(k => localStorage.getItem(k), CACHE_KEY), null, 'the offline list cache is gone')
    // the login page the sign-out lands on loads /chat/app.css through the worker, which copies that public stylesheet into a fresh
    // mesh-shell-* cache (minor, see the report); the app itself (the page, app.js) and everything that was cached is gone
    await until(async () => (await shellPaths(page)).every(p => p === '/chat/app.css'), 'the app shell gone from mesh-shell-* (have ' + JSON.stringify(await shellCaches(page)) + ')', 8000, 100)
    assert.deepEqual((await shellCaches(page))['mesh-pending-open'], ['/chat/tap-marker'], 'pending-open is not part of the wipe')

    // the login cookie of the bridge is dead: the API answers 401 login_required
    const threads = await page.evaluate(async () => { const r = await fetch('/v1/chat/threads?session=mobile'); return { status: r.status, body: await r.json().catch(() => null) } })
    assert.equal(threads.status, 401)
    assert.equal(threads.body?.error, 'login_required')

    // offline now: the shell is not cached any more, so the old rows cannot come back
    await page.context_.setOffline(true)
    await assert.rejects(page.goto(new URL('/chat', page.url()).href), /net::ERR_/, 'nothing to serve /chat from')
    const html = await until(() => page.content().catch(() => null), 'the browser error page', 5000, 100)
    assert.ok(!html.includes(PEER), 'no old row in the page')
    assert.ok(!html.includes('data-peer'))
    await page.context_.setOffline(false)
  } finally { await x.stop() }
})

test('E2E-10c a message sent offline waits in the outbox and reaches the session exactly once, with the same id, when the phone is back online', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const dev = await x.session('dev')
    const page = await x.openPage({ hash: HASH_DEV })
    await page.waitForSelector('#input', { state: 'visible' })
    const creds = JSON.parse(await page.evaluate(() => localStorage.getItem('agentMeshChat.v1')))
    const headers = { 'x-mesh-token': creds.token, 'x-mesh-session-id': creds.session_id }
    const sent = async () => ((await x.hub.call('phone', 'GET', `/v1/chat/thread?session=mobile&peer=${encodeURIComponent(PEER)}`, undefined, headers)).body.entries ?? []).filter(e => e.dir === 'out')

    await page.context_.setOffline(true)
    const text = 'typed with no network'
    await page.fill('#input', text)
    await page.click('#send')
    await until(async () => (await page.evaluate(() => document.querySelector('.msgs')?.textContent ?? '')).includes('queued · will send when online'), 'the queued note', 8000, 100)
    const out = await until(async () => { const l = await outboxRows(page); return l.length ? l : null }, 'the entry in the stored outbox', 8000, 100)
    assert.equal(out.length, 1)
    assert.equal(out[0].text, text)
    assert.equal(out[0].state, 'sending', 'queued, never failed, while offline')
    const id = out[0].id
    assert.equal((await sent()).length, 0, 'nothing reached the hub while offline')

    await page.context_.setOffline(false)
    const entry = await until(async () => (await sent()).find(e => e.text === text) ?? null, 'the message on the hub after going online', 20000, 150)
    assert.equal(entry.idem, id, 'delivered under the id the outbox had')
    await until(async () => (await outboxRows(page)).length === 0, 'the outbox to empty', 10000, 100)

    await until(() => dev.claude.callsFor(entry.id).length, 'the postman call for the delivered message', 30000, 100)
    const read = await dev.ok('mesh_read', { msg_id: entry.id })
    assert.equal(read.text, text)
    assert.equal(read.from, 'phone/mobile')
    await new Promise(r => setTimeout(r, 400))                  // a duplicate send would land by now
    const all = await sent()
    assert.equal(all.filter(e => e.text === text).length, 1, 'exactly one copy in the thread')
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})

// ---- E2E-11 tasks -------------------------------------------------------------------------------------------------------
const titles = list => list.items.map(i => i.title)
const statusOf = (list, id) => list.items.find(i => i.id === id)?.status
const phoneTasks = (x, peer = PEER) => x.phone.get('/v1/chat/tasks?peer=' + encodeURIComponent(peer))

test('E2E-11a a session works its task list through the MCP tools; revisions count, a stale base_revision conflicts, the phone sees it all', async () => {
  const x = await startE2E()
  try {
    const dev = await x.session('dev')
    const made = await dev.ok('task_set', { base_revision: 0, scope: 'e2e plan', items: [{ title: 'write plan', id: 'plan' }] })
    assert.equal(made.base_revision, 1)
    const impl = await dev.ok('task_add', { title: 'implement', id: 'impl' })
    assert.equal(impl.base_revision, 2)
    const test_ = await dev.ok('task_add', { title: 'write tests', id: 'tests' })
    assert.equal(test_.base_revision, 3)
    assert.equal(test_.item.status, 'todo')

    const doing = await dev.ok('task_update', { id: 'impl', status: 'doing' })
    assert.equal(doing.item.status, 'doing')
    assert.equal(doing.base_revision, 4)

    // the phone's read of the list: own items in order, with their status
    let view = await phoneTasks(x)
    assert.equal(view.status, 200, JSON.stringify(view.body))
    assert.equal(view.body.peer, PEER)
    assert.equal(view.body.active, true)
    assert.equal(view.body.own.session, 'dev')
    assert.equal(view.body.own.scope, 'e2e plan')
    assert.equal(view.body.own.revision, 4)
    assert.deepEqual(titles(view.body.own), ['write plan', 'implement', 'write tests'])
    assert.equal(statusOf(view.body.own, 'impl'), 'doing')
    assert.equal(view.body.own.counts.open, 3)
    let sessions = await x.phone.get('/v1/chat/sessions')
    assert.equal('tasks_blocked' in (sessions.body.sessions[PEER] ?? {}), false, 'nothing blocked yet')

    // blocked is flagged on the session list
    const blocked = await dev.ok('task_update', { id: 'impl', status: 'blocked' })
    assert.equal(blocked.base_revision, 5)
    sessions = await x.phone.get('/v1/chat/sessions')
    assert.equal(sessions.status, 200)
    assert.equal(sessions.body.sessions[PEER].tasks_blocked, 1)
    view = await phoneTasks(x)
    assert.equal(statusOf(view.body.own, 'impl'), 'blocked')

    // a write on a stale base_revision is refused with the current revision and changes nothing
    const stale = await dev.call('task_add', { title: 'overwrite', base_revision: 2 })
    assert.equal(stale.isError, true)
    assert.match(stale.text, /409 conflict/)
    assert.match(stale.text, /current_revision is 5/)
    assert.deepEqual(titles((await dev.ok('task_list', {})).own), ['write plan', 'implement', 'write tests'])
    const staleSet = await dev.call('task_set', { base_revision: 3, items: [{ title: 'wipe' }] })
    assert.equal(staleSet.isError, true)
    assert.match(staleSet.text, /409 conflict/)

    // done: the flag goes, the item keeps its place and gets a completion time; the revision moves on
    const done = await dev.ok('task_done', { id: 'impl' })
    assert.equal(done.item.status, 'done')
    assert.ok(done.item.completed_at)
    assert.equal(done.base_revision, 6)
    sessions = await x.phone.get('/v1/chat/sessions')
    assert.equal('tasks_blocked' in (sessions.body.sessions[PEER] ?? {}), false)
    view = await phoneTasks(x)
    assert.deepEqual(view.body.own.items.map(i => [i.id, i.status]), [['plan', 'todo'], ['impl', 'done'], ['tests', 'todo']])
    assert.equal(view.body.own.counts.open, 2)
    assert.equal(view.body.own.revision, 6)

    // an unchanged write does not move the revision
    const again = await dev.ok('task_update', { id: 'impl', status: 'done' })
    assert.equal(again.base_revision, 6)
  } finally { await x.stop() }
})

test('E2E-11b a session, and the phone view of it, shows its own list only, also inside one project', async () => {
  const x = await startE2E()
  try {
    const dev = await x.session('dev')
    const rev = await x.session('rev')                          // same cwd = same project
    const other = await x.session('lone', { cwd: x.dir('other-project') })
    await dev.ok('task_set', { base_revision: 0, scope: 'dev part', items: [{ title: 'dev one' }] })
    await rev.ok('task_set', { base_revision: 0, scope: 'rev part', items: [{ title: 'rev one' }, { title: 'rev two', status: 'doing' }] })
    await other.ok('task_set', { base_revision: 0, scope: 'elsewhere', items: [{ title: 'lone one' }] })

    const mine = await dev.ok('task_list', { scope: 'project' })
    assert.deepEqual(titles(mine.own), ['dev one'])
    assert.deepEqual(mine.others, [], 'scope=project is accepted and lists no other session')
    assert.deepEqual((await dev.ok('task_list', { scope: 'own' })).others, [])
    const revList = await rev.ok('task_list', { scope: 'project' })
    assert.deepEqual(revList.others, [])
    assert.deepEqual(titles(revList.own), ['rev one', 'rev two'])
    const alone = await other.ok('task_list', { scope: 'project' })
    assert.deepEqual(alone.others, [], 'nobody else in that project')
    assert.deepEqual(titles(alone.own), ['lone one'])

    // the phone's view of dev: its own list, nothing of the other sessions
    const view = await phoneTasks(x)
    assert.equal(view.status, 200, JSON.stringify(view.body))
    assert.deepEqual(titles(view.body.own), ['dev one'])
    assert.deepEqual(view.body.others, [])
    assert.doesNotMatch(JSON.stringify(view.body), /rev one|rev two|lone one/)
    const foreign = await phoneTasks(x, 'pc/lone')
    assert.deepEqual(foreign.body.others, [])
    assert.deepEqual(titles(foreign.body.own), ['lone one'])
  } finally { await x.stop() }
})

test('E2E-11c the dock under the composer: one-line summary, expands on tap, rows show title and status, an MCP update shows after the next poll', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const dev = await x.session('dev')
    await dev.ok('task_set', { base_revision: 0, items: [{ title: 'design the thing', id: 'a', status: 'doing' }, { title: 'build the thing', id: 'b' }, { title: 'ship the thing', id: 'c' }] })
    const page = await x.openPage({ hash: HASH_DEV })
    await page.waitForSelector('#dock', { state: 'visible' })
    const sum = () => page.evaluate(() => document.getElementById('docksum').textContent)
    await until(async () => /^step 1\/3/.test(await sum()), 'the collapsed summary', 15000, 150)
    assert.equal(await sum(), 'step 1/3 · doing: design the thing')
    assert.equal(await page.getAttribute('#dockbar', 'aria-expanded'), 'false')
    assert.equal(await page.isVisible('#dockbody'), false, 'collapsed: no rows')
    assert.ok((await page.evaluate(() => document.getElementById('dockbar').offsetHeight)) >= 36)

    await page.click('#dockbar')
    assert.equal(await page.getAttribute('#dockbar', 'aria-expanded'), 'true')
    await page.waitForSelector('#dockbody', { state: 'visible' })
    const rows = () => page.evaluate(() => [...document.querySelectorAll('#taskchips .tkitem')].map(r => [r.querySelector('.tktitle').textContent, r.querySelector('.tk').className.replace(/^tk\s*/, '')]))
    assert.deepEqual(await rows(), [['design the thing', 'doing'], ['build the thing', 'todo'], ['ship the thing', 'todo']])

    // the session blocks one and finishes another; while the thread stream is up the page refreshes the tasks every 5th tick (~15 s)
    await dev.ok('task_update', { id: 'b', status: 'blocked' })
    await dev.ok('task_done', { id: 'a' })
    await until(async () => (await rows()).length === 2, 'the rows to follow the update after the poll', 25000, 200)
    assert.equal(await sum(), 'step 1/3', 'expanded: the step count only, the rows show the rest')
    assert.equal(await page.getAttribute('#dockbar', 'class'), 'warn', 'a blocked item turns the bar red')
    // a done item is gone from the rows, with no "done" line
    assert.deepEqual(await rows(), [['build the thing', 'blocked'], ['ship the thing', 'todo']])
    assert.doesNotMatch(await page.evaluate(() => document.getElementById('taskchips').textContent), /design the thing|\d+ done/)

    await page.click('#dockbar')
    assert.equal(await page.isVisible('#dockbody'), false, 'a second tap collapses it again')
    assert.equal(await sum(), 'step 1/3 · blocked: build the thing')
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})
