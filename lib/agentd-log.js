// Windows: the login task starts mesh-agentd hidden, so its stderr goes nowhere. Copy it to <home>/agentd/agentd.log, as launchd does
// on macOS (docs/MOBILE.md, "Install and update"). One old file is kept.
import fs from 'node:fs'
import path from 'node:path'

export const LOG_MAX_BYTES = 1024 * 1024

export function teeStderr(file, { stream = process.stderr, proc = process, maxBytes = LOG_MAX_BYTES, now = () => new Date() } = {}) {
  const append = text => {
    try {
      try { if (fs.statSync(file).size > maxBytes) fs.renameSync(file, file + '.1') } catch { /* no file yet */ }
      fs.appendFileSync(file, `${now().toISOString()} ${text.endsWith('\n') ? text : text + '\n'}`, { mode: 0o600 })
    } catch { /* a log line never stops the daemon */ }
  }
  try { fs.mkdirSync(path.dirname(file), { recursive: true }) } catch { /* append fails quietly */ }
  const write = stream.write.bind(stream)
  stream.write = (chunk, ...rest) => { append(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')); return write(chunk, ...rest) }
  // node prints an uncaught error past stream.write
  proc.on('uncaughtExceptionMonitor', (e, origin) => append(`[mesh-agentd] ${origin}: ${e?.stack ?? e}`))
  proc.on('exit', code => append(`[mesh-agentd] exit code ${code}`))
}
