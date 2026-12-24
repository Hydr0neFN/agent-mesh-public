// E2E-12..15: the read-only view of a session's folder (Changes, one file's diff, the Files browser and the file viewer,
// all from lib/repoview.js on the machine through the real agentd), its confinement against escapes, the composer's @
// path autocomplete and the search screen (GET /v1/chat/search). The folder is a real git repository in the agentd's
// root, whose cwd a stand-in session reported; the page is the real /chat in a headless browser.
// docs/MOBILE.md "Read-only repo view, Files, @ autocomplete and Search".
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { startE2E, until, closeBrowser } from './harness.js'

after(closeBrowser)

// phone-origin control routes (/v1/agentd/*) over the logged-in bridge: { status, body, text }
const ctl = x => async (method, p) => {
  const res = await fetch(x.phoneUrl + p, { method })
  const text = await res.text()
  let body = null
  try { body = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, body, text }
}
const q = encodeURIComponent
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })

// A real git repository under the agentd's root: one commit with src/a.js, README.md and .env (a fake token, built here
// by concatenation), then a modified src/a.js, an untracked new.txt and README.md deleted.
function makeRepo(parent) {
  const dir = fs.mkdtempSync(path.join(parent, 'viewrepo-'))
  const token = ['tok', 'E2E', 'fake', 'abcdef123456'].join('_')
  fs.mkdirSync(path.join(dir, 'src'))
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'const a = 1\n')
  fs.writeFileSync(path.join(dir, 'README.md'), '# readme\n')
  fs.writeFileSync(path.join(dir, '.env'), `TOKEN=${token}\n`)
  git(dir, 'init', '-q')
  git(dir, 'config', 'core.autocrlf', 'false')
  git(dir, 'config', 'user.name', 'e2e')
  git(dir, 'config', 'user.email', 'e2e@example.invalid')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'init')
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'const a = 1\nconst b = 2\n')
  fs.writeFileSync(path.join(dir, 'new.txt'), 'fresh line\n')
  fs.rmSync(path.join(dir, 'README.md'))
  return { dir: fs.realpathSync.native(dir), token }
}

const READ_FILES = ['src/a.js', 'new.txt', '.env']
// the working tree as the phone must leave it: the bytes of every file plus git's own view
const snapshot = dir => ({
  status: git(dir, 'status', '--porcelain'),
  files: Object.fromEntries(READ_FILES.map(p => [p, fs.readFileSync(path.join(dir, p))])),
})

test('E2E-12 repo/fs API: a real session folder lists its changed files, one diff has the added line, the folder lists dirs first and the file viewer reads text; .env is refused and its token is in no answer', async () => {
  const x = await startE2E()
  try {
    const a = await x.startAgentd()
    const c = ctl(x)
    await until(async () => (await c('GET', '/v1/agentd/machines')).body?.machines?.some(m => m.online), 'pc online', 10000, 100)
    const repo = makeRepo(path.dirname(a.dirs.alpha))
    await x.rawSession('viewer', { cwd: repo.dir })          // the session whose cwd is the folder the phone may read
    const dir = q(repo.dir)
    const seen = []
    const get = async p => { const r = await c('GET', p); seen.push(r.text); return r }

    // git status of the folder: .env is unchanged (and never listed), .git is not a file of the view
    const st = await get(`/v1/agentd/repo?node=pc&dir=${dir}`)
    assert.equal(st.status, 200, st.text)
    assert.equal(st.body.ok, true)
    assert.equal(st.body.repo, true)
    const files = Object.fromEntries(st.body.files.map(f => [f.path, f]))
    assert.deepEqual(Object.keys(files), ['README.md', 'new.txt', 'src/a.js'])
    assert.deepEqual([files['src/a.js'].status, files['src/a.js'].add, files['src/a.js'].del], ['M', 1, 0])
    assert.deepEqual([files['new.txt'].status, files['new.txt'].add, files['new.txt'].del], ['?', 1, 0])
    assert.deepEqual([files['README.md'].status, files['README.md'].add, files['README.md'].del], ['D', 0, 1])

    // the diff of the modified file carries the added line
    const df = await get(`/v1/agentd/repo/diff?node=pc&dir=${dir}&path=${q('src/a.js')}`)
    assert.equal(df.status, 200, df.text)
    assert.deepEqual([df.body.path, df.body.status, df.body.binary], ['src/a.js', 'M', false])
    assert.ok(df.body.diff.includes('+const b = 2'), df.body.diff)

    // the folder: directories first, .git left out, .env listed but hidden
    const ls = await get(`/v1/agentd/fs?node=pc&dir=${dir}`)
    assert.equal(ls.status, 200, ls.text)
    assert.deepEqual(ls.body.entries.map(e => [e.name, e.type]), [['src', 'dir'], ['.env', 'file'], ['new.txt', 'file']])
    assert.equal(ls.body.entries.find(e => e.name === '.env').hidden, true)
    assert.equal(ls.body.entries.some(e => e.name === '.git'), false, '.git is never shown')

    // a text file is read as it is on disk
    const rd = await get(`/v1/agentd/file?node=pc&dir=${dir}&path=${q('src/a.js')}`)
    assert.equal(rd.status, 200, rd.text)
    assert.equal(rd.body.text, 'const a = 1\nconst b = 2\n')
    assert.equal(rd.body.truncated, false)

    // a sensitive name is refused, and neither its read nor its diff carries the token
    const env = await get(`/v1/agentd/file?node=pc&dir=${dir}&path=${q('.env')}`)
    assert.equal(env.status, 403, env.text)
    assert.equal(env.body.error, 'denied')
    assert.match(env.text, /not shown/i)
    const envDiff = await get(`/v1/agentd/repo/diff?node=pc&dir=${dir}&path=${q('.env')}`)
    assert.equal(envDiff.status, 200, envDiff.text)
    assert.deepEqual([envDiff.body.sensitive, envDiff.body.diff], [true, ''])
    for (const text of seen) assert.equal(text.includes(repo.token), false, 'the .env token never reaches the phone')
  } finally { await x.stop() }
})

test('E2E-13 escape attempts: traversal, absolute, Windows, .git and a link out are refused; an unreported dir is 403 unknown_dir; the repo is untouched', async () => {
  const x = await startE2E()
  try {
    const a = await x.startAgentd()
    const c = ctl(x)
    await until(async () => (await c('GET', '/v1/agentd/machines')).body?.machines?.some(m => m.online), 'pc online', 10000, 100)
    const repo = makeRepo(path.dirname(a.dirs.alpha))
    await x.rawSession('viewer', { cwd: repo.dir })
    const dir = q(repo.dir)

    // a secret outside the repo, reachable only through a link out of it
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-e2e-outside-'))
    const OUTSIDE = 'OUTSIDE-SECRET-NEVER-READ'
    fs.writeFileSync(path.join(outside, 'secret.txt'), OUTSIDE + '\n')
    let linked = false
    try {
      fs.symlinkSync(outside, path.join(repo.dir, 'link-out'), 'junction')
      linked = true
    } catch (e) { console.log(`E2E-13: this system cannot make a link out of the repo (${e.code}); that attempt is skipped`) }

    const before = snapshot(repo.dir)
    const attempts = ['../x', '/etc/passwd', 'C:\\x', 'src/../../x', '.git/config', ...(linked ? ['link-out/secret.txt'] : [])]
    for (const p of attempts) {
      const r = await c('GET', `/v1/agentd/file?node=pc&dir=${dir}&path=${q(p)}`)
      assert.ok(r.status >= 400 && r.status < 500, `${p}: ${r.status} ${r.text}`)
      assert.equal(r.text.includes(OUTSIDE), false, `${p}: no file content`)
      assert.equal(r.body && r.body.text, undefined, `${p}: no text in the body`)
    }
    if (linked) {
      const ls = await c('GET', `/v1/agentd/fs?node=pc&dir=${dir}`)
      assert.equal(ls.status, 200, ls.text)
      assert.equal(ls.body.entries.some(e => e.name === 'link-out'), false, 'a link out of the repo is left out of the listing')
    }

    // a folder no session of that node reported is refused before the agentd is bothered, even under its roots
    const unknown = await c('GET', `/v1/agentd/repo?node=pc&dir=${q(a.dirs.beta)}`)
    assert.equal(unknown.status, 403, unknown.text)
    assert.equal(unknown.body.error, 'unknown_dir')

    // the same folder, really read, still works: the refusals above wrote nothing
    assert.equal((await c('GET', `/v1/agentd/repo?node=pc&dir=${dir}`)).status, 200)
    assert.equal((await c('GET', `/v1/agentd/repo/diff?node=pc&dir=${dir}&path=${q('src/a.js')}`)).status, 200)
    assert.equal((await c('GET', `/v1/agentd/file?node=pc&dir=${dir}&path=${q('new.txt')}`)).status, 200)

    const after = snapshot(repo.dir)
    assert.equal(after.status, before.status, 'git status --porcelain is unchanged')
    for (const p of READ_FILES) assert.deepEqual(after.files[p], before.files[p], `${p} is byte-identical`)
    assert.equal(fs.existsSync(path.join(repo.dir, 'README.md')), false, 'the deleted file stays deleted')
  } finally { await x.stop() }
})

test('E2E-14 the page: Changes lists the files, a row opens the coloured diff, Files opens a folder and a numbered file, @sr suggests src/ and completes it', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const a = await x.startAgentd()
    const c = ctl(x)
    await until(async () => (await c('GET', '/v1/agentd/machines')).body?.machines?.some(m => m.online), 'pc online', 10000, 100)
    const repo = makeRepo(path.dirname(a.dirs.alpha))
    await x.rawSession('viewer', { cwd: repo.dir })

    const page = await x.openPage({ hash: '#/peer/' + q('pc/viewer') })
    await page.locator('#more').click()      // Changes is behind "..."
    const repobtn = page.locator('#repobtn')
    await repobtn.waitFor({ state: 'visible', timeout: 15000 })
    assert.equal((await repobtn.textContent()).trim(), 'Changes')

    // the Changes list: one row per changed file, in path order, with the status letter and the line numbers
    await repobtn.click()
    await page.waitForSelector('#view [data-diffpath="src/a.js"]')
    assert.deepEqual(await page.$$eval('#view [data-diffpath]', els => els.map(e => e.getAttribute('data-diffpath'))),
      ['README.md', 'new.txt', 'src/a.js'])
    const row = await page.textContent('#view [data-diffpath="src/a.js"]')
    assert.match(row, /M/)
    assert.match(row, /\+1/)
    assert.match(row, /-0/)

    // one file's diff: the added line is in an element with the add class
    await page.click('#view [data-diffpath="src/a.js"]')
    await page.waitForSelector('#view .diff .dadd')
    assert.ok((await page.textContent('#view .dadd')).includes('+const b = 2'))

    // Files: back to the Changes screen (its Files button), then the folder listing, the folder and the file
    await page.click('#back')
    await page.waitForSelector('[data-repofiles="1"]')
    await page.click('[data-repofiles="1"]')
    await page.waitForSelector('#view [data-filesdir="src"]')
    await page.click('#view [data-filesdir="src"]')
    await page.waitForSelector('#view [data-filepath="src/a.js"]')
    await page.click('#view [data-filepath="src/a.js"]')
    await page.waitForSelector('#view .fileview')
    assert.deepEqual(await page.$$eval('#view .fileview .ln', els => els.map(e => e.textContent)), ['1', '2'])
    assert.ok((await page.textContent('#view .fileview')).includes('const b = 2'))

    // back in the thread, @sr autocompletes from the session folder: a suggestion, a tap, the path in the input
    await page.evaluate(h => { location.hash = h }, '#/peer/' + q('pc/viewer'))
    await page.waitForSelector('#input', { state: 'visible' })
    await page.fill('#input', '@sr')
    await page.waitForSelector('#atstrip .atitem')
    assert.match(await page.textContent('#atstrip'), /src\//)
    await page.click('#atstrip [data-atpath="src"]')
    await until(async () => (await page.inputValue('#input')) === '@src/', 'the completed path in the input', 5000, 50)
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})

test('E2E-15 search: the hub finds this phone\'s message, a report and the session by name; a one-character query is 400; the page rows open the thread and the report', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const dev = await x.session('dev')
    const MSG = 'plumcanyon'
    const REPORT = 'saffronquill'
    const posted = await dev.ok('report_post', { title: 'Searchable report', body: `the ${REPORT} body` })

    // the page sends the message (its own chat log is what the search reads)
    const page = await x.openPage({ hash: '#/peer/' + q('pc/dev') })
    await page.waitForSelector('#input', { state: 'visible' })
    const text = `a message with ${MSG} inside`
    await page.fill('#input', text)
    await page.click('#send')
    await until(async () => ((await page.textContent('#view')) || '').includes(MSG), 'the sent text in the thread', 8000, 100)

    const creds = JSON.parse(await page.evaluate(() => localStorage.getItem('agentMeshChat.v1')))
    const headers = { 'x-mesh-token': creds.token, 'x-mesh-session-id': creds.session_id }
    const thread = await until(async () => {
      const t = await x.hub.call('phone', 'GET', `/v1/chat/thread?session=mobile&peer=${q('pc/dev')}`, undefined, headers)
      return (t.body?.entries ?? []).find(e => e.dir === 'out' && e.text === text) ?? null
    }, 'the message on the hub', 15000, 150)
    assert.ok(thread.id)

    const search = async qq => {
      const r = await x.hub.call('phone', 'GET', `/v1/chat/search?session=mobile&q=${q(qq)}`, undefined, headers)
      return r
    }
    const byMsg = await search(MSG)
    assert.equal(byMsg.status, 200, JSON.stringify(byMsg.body))
    assert.ok(byMsg.body.messages.some(m => m.id === thread.id && m.peer === 'pc/dev' && m.snippet.includes(MSG)), JSON.stringify(byMsg.body.messages))
    const byReport = await search(REPORT)
    assert.equal(byReport.status, 200, JSON.stringify(byReport.body))
    const rep = byReport.body.reports.find(r => r.report_id === posted.report_id)
    assert.ok(rep, JSON.stringify(byReport.body.reports))
    assert.match(rep.snippet, new RegExp(REPORT))
    const byName = await search('dev')
    assert.equal(byName.status, 200, JSON.stringify(byName.body))
    assert.ok(byName.body.sessions.some(s => s.peer === 'pc/dev' && s.title === 'dev'), JSON.stringify(byName.body.sessions))
    const one = await search('d')
    assert.equal(one.status, 400, JSON.stringify(one.body))
    assert.equal(one.body.error, 'bad_query')

    // the page: the home Search row, the message row opens the thread
    await page.evaluate(() => { location.hash = '#/' })
    await page.waitForSelector('#view [data-search="1"]')
    await page.click('#view [data-search="1"]')
    await page.waitForSelector('#searchq', { state: 'visible' })
    await page.fill('#searchq', MSG)
    await page.waitForSelector('#searchres [data-peer="pc/dev"]')
    await page.click('#searchres [data-peer="pc/dev"]')
    await until(async () => ((await page.textContent('.msgs')) || '').includes(MSG), 'the thread from the search row', 8000, 100)

    // and the report row opens the report reader
    await page.evaluate(() => { location.hash = '#/search' })
    await page.waitForSelector('#searchq', { state: 'visible' })
    await page.fill('#searchq', REPORT)
    await page.waitForSelector(`#searchres [data-repopen="${posted.report_id}"]`)
    await page.click(`#searchres [data-repopen="${posted.report_id}"]`)
    await page.waitForSelector('.repbody')
    assert.equal((await page.textContent('.reptitle')).trim(), 'Searchable report')
    assert.ok((await page.textContent('.repbody')).includes(REPORT))
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})
