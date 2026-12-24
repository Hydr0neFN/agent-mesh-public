// postman.log is shared by every session's MCP server: append-only, size rotation by rename, no in-place rewrite
// (lib/rotating-log.js). Two writers must not lose a line.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpDir } from './helpers.js'
import { appendRotating, oneLine, MAX_LOG_LINE } from '../lib/rotating-log.js'

const WRITER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'rotating-log-writer.js')
const COUNT = 500
const MAX_BYTES = 16 * 1024      // 1000 lines of 20 bytes: 20 KB, one rotation at most

const linesOf = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [])
const child = (file, tag) => new Promise((resolve, reject) => {
  const c = spawn(process.execPath, [WRITER, file, String(MAX_BYTES), tag, String(COUNT)], { stdio: ['ignore', 'ignore', 'pipe'] })
  let err = ''
  c.stderr.on('data', d => { err += d })
  c.on('close', code => (code === 0 ? resolve() : reject(new Error(`writer ${tag} exited ${code}: ${err}`))))
})
const expectAll = (got, tags) => {
  const have = new Set(got)
  const lost = []
  for (const tag of tags) for (let i = 0; i < COUNT; i++) { const l = `${tag}-${String(i).padStart(4, '0')} xxxxxxxxxxxx`; if (!have.has(l)) lost.push(l) }
  assert.deepEqual(lost, [], `${lost.length} lost lines`)
}

test('two writer processes: every line of both is in postman.log or postman.log.1 (one rotation, nothing lost)', async () => {
  const file = path.join(tmpDir('mesh-plog-'), 'postman.log')
  await Promise.all([child(file, 'A'), child(file, 'B')])
  assert.ok(fs.existsSync(`${file}.1`), 'it rotated')
  assert.ok(fs.statSync(file).size <= MAX_BYTES, 'the live file is below the limit again')
  const all = [...linesOf(`${file}.1`), ...linesOf(file)]
  expectAll(all, ['A', 'B'])
  assert.equal(all.length, 2 * COUNT, 'no duplicates, no torn lines')
})

test('two interleaved writers in one process: nothing lost, order within a writer kept', () => {
  const file = path.join(tmpDir('mesh-plog-'), 'postman.log')
  for (let i = 0; i < COUNT; i++) for (const tag of ['A', 'B']) appendRotating({ file, maxBytes: MAX_BYTES }, `${tag}-${String(i).padStart(4, '0')} xxxxxxxxxxxx`)
  const all = [...linesOf(`${file}.1`), ...linesOf(file)]
  expectAll(all, ['A', 'B'])
  for (const tag of ['A', 'B']) {
    const mine = all.filter(l => l.startsWith(`${tag}-`))
    assert.deepEqual(mine, [...mine].sort())
  }
})

test('an older postman.log.1 is replaced by the next rotation', () => {
  const file = path.join(tmpDir('mesh-plog-'), 'postman.log')
  fs.writeFileSync(`${file}.1`, 'old generation\n')
  for (let i = 0; i < 40; i++) appendRotating({ file, maxBytes: 200 }, `line ${i} ${'x'.repeat(20)}`)
  assert.ok(!linesOf(`${file}.1`).includes('old generation'))
  assert.ok(linesOf(`${file}.1`).length > 0)
})

test('a failing rename does not throw and the line is still written (postman.log.1 is a directory)', () => {
  const file = path.join(tmpDir('mesh-plog-'), 'postman.log')
  fs.mkdirSync(`${file}.1`)
  for (let i = 0; i < 30; i++) assert.doesNotThrow(() => appendRotating({ file, maxBytes: 100 }, `line ${i} ${'x'.repeat(20)}`))
  const lines = linesOf(file)
  assert.equal(lines.length, 30, 'nothing rewritten, nothing lost: it simply keeps growing')
  assert.equal(lines.at(-1).split(' ')[1], '29')
  assert.ok(fs.statSync(`${file}.1`).isDirectory())
})

test('a lock of a writer that died: a fresh one holds the rotation back, an old one is removed', () => {
  const file = path.join(tmpDir('mesh-plog-'), 'postman.log')
  const lock = `${file}.lock`
  const add = () => appendRotating({ file, maxBytes: 100 }, 'x'.repeat(60))
  fs.writeFileSync(lock, '')
  for (let i = 0; i < 4; i++) add()
  assert.ok(!fs.existsSync(`${file}.1`), 'another writer holds the lock: no rename')
  assert.equal(linesOf(file).length, 4, 'and no line is lost')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lock, old, old)
  add()                            // removes the old lock
  add()                            // rotates
  assert.equal(linesOf(`${file}.1`).length, 6)
  assert.ok(!fs.existsSync(lock), 'the lock is gone after the rotation')
})

test('never throws when the file cannot be written (the directory is a file)', () => {
  const dir = tmpDir('mesh-plog-')
  const blocker = path.join(dir, 'blocker')
  fs.writeFileSync(blocker, 'x')
  assert.doesNotThrow(() => assert.equal(appendRotating({ file: path.join(blocker, 'postman.log'), maxBytes: 100 }, 'x'), false))
})

test('oneLine: whitespace collapsed, cut to 500 characters', () => {
  assert.equal(oneLine('a\n b\t\tc'), 'a b c')
  assert.equal(oneLine('x'.repeat(2000)).length, MAX_LOG_LINE)
  assert.equal(MAX_LOG_LINE, 500)
})
