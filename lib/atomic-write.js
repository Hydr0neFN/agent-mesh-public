// Atomic file write helper and single-line log formatter shared by self-update and worker approval.
import fs from 'node:fs'
import path from 'node:path'

export const oneLine = text => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)

export function writeAtomic(file, text, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmp, 0o600) } catch { /* best effort */ }
    }
    try {
      fs.renameSync(tmp, file)
    } catch (e) {
      if (process.platform === 'win32' && (e.code === 'EPERM' || e.code === 'EACCES')) {
        try { fs.chmodSync(file, 0o600) } catch { /* best effort */ }
        fs.renameSync(tmp, file)
      } else {
        throw e
      }
    }
    if (process.platform !== 'win32') {
      try { fs.chmodSync(file, mode) } catch { /* best effort */ }
    }
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* best effort */ }
    throw e
  }
}
