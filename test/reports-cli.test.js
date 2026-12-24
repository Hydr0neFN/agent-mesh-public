// Reports from outside the hub: the MCP tool report_post (session path, source "session", via "mcp") and the `mesh report` CLI
// (node-level path, source "node", via "cli"). Drives the real processes against an in-process hub; the hub side is test/reports.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startMesh, startSession, run, tmpDir, MESH_CLI, fs, path } from './acceptance/helpers.js'

const stored = m => {
  const file = path.join(m.dataDir, 'reports.jsonl')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(o => o.op === 'report').map(o => o.report) : []
}
const cli = (m, args, o = {}) => run([MESH_CLI, 'report', ...args], { env: { MESH_HUB_URL: m.nodeUrl('mac') }, ...o })
const HTML_ON_REQUEST = /html only when the owner asks for a visual layout/i

test('wording: report_post says markdown is the choice and html is only on request; so does the CLI help', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const { tools } = await s.client.listTools()
    const t = tools.find(x => x.name === 'report_post')
    assert.match(t.description, /markdown/i)
    assert.match(t.description, HTML_ON_REQUEST)
    assert.match(t.inputSchema.properties.format.description, /markdown/i)
    assert.match(t.inputSchema.properties.format.description, HTML_ON_REQUEST)
    const help = await run([MESH_CLI])
    assert.equal(help.code, 0)
    assert.match(help.stderr, /markdown is the default and the normal choice/i)
    assert.match(help.stderr, HTML_ON_REQUEST)
  } finally { await s.close(); await m.stop() }
})

test('MCP: report_post is listed, posts as the session (source session, via mcp) and repeats return existing:true', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const { tools } = await s.client.listTools()
    const t = tools.find(x => x.name === 'report_post')
    assert.ok(t, 'report_post is a tool')
    assert.deepEqual([...t.inputSchema.required].sort(), ['body', 'title'])
    assert.deepEqual(Object.keys(t.inputSchema.properties).sort(), ['body', 'dedupe_key', 'format', 'from_agent', 'images', 'kind', 'title'])
    const a = await s.ok('report_post', { title: 'Morning report', body: '# Status\n\nAll green.', kind: 'morning' })
    assert.match(a.report_id, /^rep_[a-z0-9]+$/)
    assert.equal(a.existing, false)
    const b = await s.ok('report_post', { title: 'Morning report', body: 'changed body, same title, same day' })
    assert.deepEqual([b.existing, b.report_id], [true, a.report_id], 'a derived key: the same title the same day is the first report')
    const c = await s.ok('report_post', { title: 'Page', body: '<h1>Hi</h1>', format: 'html', dedupe_key: 'page-1', from_agent: 'writer' })
    assert.equal(c.existing, false)
    const recs = stored(m)
    assert.equal(recs.length, 2)
    const ra = recs.find(r => r.report_id === a.report_id), rc = recs.find(r => r.report_id === c.report_id)
    assert.deepEqual([ra.source, ra.via, ra.format, ra.kind, ra.from_node, ra.from_session], ['session', 'mcp', 'markdown', 'morning', 'pc', 'dev'])
    assert.deepEqual([rc.format, rc.from_name, rc.dedupe_key], ['html', 'writer', 'page-1'])
    const bad = await s.call('report_post', { title: 'x', body: 'y', kind: 'weekly' })
    assert.equal(bad.isError, true)
    assert.match(bad.text, /bad_kind|kind/)
    assert.equal((await s.call('report_post', { title: 'x' })).isError, true, 'body is required')
  } finally { await s.close(); await m.stop() }
})

test('CLI: `mesh report --title T file.md` posts a markdown report as a node-level job (source node, via cli); prints "report <id>"', async () => {
  const m = await startMesh({ pages: false })
  try {
    const dir = tmpDir('mesh-report-cli-')
    const f = path.join(dir, 'morning.md')
    fs.writeFileSync(f, '# Morning\n\nAll green.\n')
    const r = await cli(m, ['--title', 'Morning report', '--kind', 'morning', '--project', '/work/a', '--from', 'cron-box', f])
    assert.equal(r.code, 0, r.stderr)
    const id = /^report (rep_[a-z0-9]+)$/m.exec(r.stdout)?.[1]
    assert.ok(id, r.stdout)
    const [rec] = stored(m)
    assert.deepEqual([rec.report_id, rec.format, rec.source, rec.via, rec.kind, rec.from_node, rec.from_session, rec.from_name, rec.project, rec.body],
      [id, 'markdown', 'node', 'cli', 'morning', 'mac', null, 'cron-box', '/work/a', '# Morning\n\nAll green.\n'])
    const again = await cli(m, ['--title', 'Morning report', '--from', 'cron-box', '--project', '/work/a', f])
    assert.equal(again.code, 0, again.stderr)
    assert.equal(again.stdout.trim(), `report ${id} (already posted)`)
    assert.equal(stored(m).length, 1)
  } finally { await m.stop() }
})

test('CLI: "-" reads the body from stdin; --body takes text; a .html file is html with --format auto; --format overrides; --via and --key', async () => {
  const m = await startMesh({ pages: false })
  try {
    const dir = tmpDir('mesh-report-cli-')
    const html = path.join(dir, 'page.html'), htm = path.join(dir, 'page.HTM'), txt = path.join(dir, 'note.txt')
    fs.writeFileSync(html, '<h1>Report</h1>'); fs.writeFileSync(htm, '<p>x</p>'); fs.writeFileSync(txt, 'plain')
    const inStdin = await cli(m, ['--title', 'From stdin', '-'], { input: 'line one\nline two\n' })
    assert.equal(inStdin.code, 0, inStdin.stderr)
    const inline = await cli(m, ['--title', 'Inline', '--body', 'just text', '--via', 'cron', '--key', 'inline-1'])
    assert.equal(inline.code, 0, inline.stderr)
    const h1 = await cli(m, ['--title', 'Html file', html])
    const h2 = await cli(m, ['--title', 'Htm file', htm])
    const t1 = await cli(m, ['--title', 'Txt file', txt])
    const forced = await cli(m, ['--title', 'Forced', '--format', 'html', '-'], { input: '<b>x</b>' })
    const md = await cli(m, ['--title', 'Forced md', '--format', 'markdown', html])
    for (const r of [h1, h2, t1, forced, md]) assert.equal(r.code, 0, r.stderr)
    const by = Object.fromEntries(stored(m).map(r => [r.title, r]))
    assert.deepEqual([by['From stdin'].body, by['From stdin'].format, by['From stdin'].via], ['line one\nline two\n', 'markdown', 'cli'])
    assert.deepEqual([by.Inline.body, by.Inline.via, by.Inline.dedupe_key, by.Inline.from_name], ['just text', 'cron', 'inline-1', 'mac'])
    assert.deepEqual([by['Html file'].format, by['Htm file'].format, by['Txt file'].format, by.Forced.format, by['Forced md'].format], ['html', 'html', 'markdown', 'html', 'markdown'])
  } finally { await m.stop() }
})

test('CLI: usage errors exit 2 without posting (no title, no body, bad kind or format, body twice); a hub error exits 1 with its message', async () => {
  const m = await startMesh({ pages: false })
  try {
    for (const args of [['x.md'], ['--title', 'T'], ['--title', 'T', '--kind', 'weekly', '--body', 'b'], ['--title', 'T', '--format', 'pdf', '--body', 'b'], ['--title', 'T', '--body', 'b', '-'], ['--title', 'T', '--bogus', '1', '--body', 'b']]) {
      const r = await cli(m, args)
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`)
      assert.match(r.stderr, /usage:/)
    }
    assert.equal(stored(m).length, 0)
    const missing = await cli(m, ['--title', 'T', path.join(tmpDir('mesh-report-cli-'), 'nope.md')])
    assert.equal(missing.code, 1)
    assert.match(missing.stderr, /cannot read/)
    const rejected = await cli(m, ['--title', 'T', '--via', 'Bad Via', '--body', 'b'])
    assert.equal(rejected.code, 1)
    assert.match(rejected.stderr, /via/)
    const stranger = await run([MESH_CLI, 'report', '--title', 'T', '--body', 'b'], { env: { MESH_HUB_URL: m.nodeUrl('stranger') } })
    assert.notEqual(stranger.code, 0, 'a node that is not on the allowlist cannot post')
    assert.equal(stored(m).length, 0)
  } finally { await m.stop() }
})
