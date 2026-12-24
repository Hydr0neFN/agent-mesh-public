#!/usr/bin/env node
// Claude Code SessionStart hook (docs/DEPLOY.md): records why this session id started. Prints nothing and never fails the session.
import { writeStartMarker } from '../lib/session-start.js'
import { meshHome } from '../lib/util.js'

let input = ''
process.stdin.on('data', d => { input += d })
process.stdin.on('end', () => {
  try {
    const { session_id, source } = JSON.parse(input)
    writeStartMarker(meshHome(), session_id, source)
  } catch (e) { process.stderr.write(`mesh-session-hook: ${e.message}\n`) }
})
