// Hook-set session titles: readClaudeSession honors nameSource 'hook' and custom-title.json with by: 'hook'.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readClaudeSession } from '../lib/claude-session.js'

const tmpDir = (prefix = 'mesh-hook-title-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

const slug = cwd => String(cwd).replace(/[^A-Za-z0-9]/g, '-')

function setup({ session, customTitle } = {}) {
  const dir = tmpDir('mesh-hook-title-')
  const cwd = path.join(dir, 'work', 'proj')
  const env = { CLAUDE_CONFIG_DIR: dir }
  const sid = randomUUID()
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'sessions', 'a.json'), JSON.stringify({ pid: 4001, sessionId: sid, ...session }))
  if (customTitle !== undefined) {
    const titleDir = path.join(dir, 'projects', slug(cwd), sid)
    fs.mkdirSync(titleDir, { recursive: true })
    fs.writeFileSync(path.join(titleDir, 'custom-title.json'), JSON.stringify(customTitle))
  }
  return { sid, env, cwd }
}

test('hook-title: registry nameSource "hook" returns usable(rec.name)', () => {
  const { sid, env, cwd } = setup({ session: { nameSource: 'hook', name: 'fix-mesh' } })
  assert.equal(readClaudeSession(sid, { env, ancestors: [1], cwd }).title, 'fix-mesh')
})

test('hook-title: registry nameSource "derived" uses custom-title.json when by === "hook"', () => {
  const { sid, env, cwd } = setup({
    session: { nameSource: 'derived', name: 'claude-aa' },
    customTitle: { customTitle: 'tidy-ref', by: 'hook' },
  })
  assert.equal(readClaudeSession(sid, { env, ancestors: [1], cwd }).title, 'tidy-ref')
})

test('hook-title: registry nameSource "derived" ignores custom-title.json when by !== "hook"', () => {
  const { sid, env, cwd } = setup({
    session: { nameSource: 'derived', name: 'claude-aa' },
    customTitle: { customTitle: 'auto-title', by: 'auto' },
  })
  assert.equal(readClaudeSession(sid, { env, ancestors: [1], cwd }).title, null)
})

test('hook-title: registry nameSource "user" keeps registry name even if custom-title.json has by: "hook"', () => {
  const { sid, env, cwd } = setup({
    session: { nameSource: 'user', name: 'Mine' },
    customTitle: { customTitle: 'x-y', by: 'hook' },
  })
  assert.equal(readClaudeSession(sid, { env, ancestors: [1], cwd }).title, 'Mine')
})

test('hook-title: registry nameSource "derived" without custom-title.json returns null', () => {
  const { sid, env, cwd } = setup({ session: { nameSource: 'derived', name: 'claude-aa' } })
  assert.equal(readClaudeSession(sid, { env, ancestors: [1], cwd }).title, null)
})

test('hook-title: missing nameSource uses custom-title.json regardless of by (unchanged behaviour)', () => {
  const { sid, env, cwd } = setup({
    session: {},
    customTitle: { customTitle: 'Old', by: 'user' },
  })
  assert.equal(readClaudeSession(sid, { env, ancestors: [1], cwd }).title, 'Old')
})
