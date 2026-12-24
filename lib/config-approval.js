// Passkey-signed config approval, agent side: local proposal files and the approved assertion file.
// Pure helpers, no hub calls. Layout (MESH_HOME/pending-config/):
//   <id>.json            meta (the 8 keys of the design; the broker and the hub validate them, we only require a plain object)
//   <id>.patch           unified diff, UTF-8, at most MAX_PATCH_BYTES
//   <id>.assertion.json  written by config_status once approved: exactly credential_id, authenticatorData, clientDataJSON, signature
import fs from 'node:fs'
import path from 'node:path'

export const ID_RE = /^cfg_[a-z0-9]{8,32}$/
export const MAX_PATCH_BYTES = 262144
export const MAX_ASSERTION_FIELD = 4096
export const ASSERTION_KEYS = ['credential_id', 'authenticatorData', 'clientDataJSON', 'signature']
const B64URL_RE = /^[A-Za-z0-9_-]+$/

export const PENDING_DIR = home => path.join(home, 'pending-config')

function checkId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('id must match ^cfg_[a-z0-9]{8,32}$')
  return id
}

function readFile(file, what) {
  try { return fs.readFileSync(file) } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`no ${what} at ${file}`)
    throw new Error(`cannot read ${what} ${file}: ${e.message}`)
  }
}

export function readProposal(home, id) {
  checkId(id)
  const dir = PENDING_DIR(home)
  const metaFile = path.join(dir, `${id}.json`), patchFile = path.join(dir, `${id}.patch`)
  let meta
  try { meta = JSON.parse(readFile(metaFile, 'proposal meta').toString('utf8')) } catch (e) {
    if (/^no proposal meta|^cannot read/.test(e.message)) throw e
    throw new Error(`proposal meta ${metaFile} is not valid JSON`)
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error(`proposal meta ${metaFile} must be a JSON object`)
  const raw = readFile(patchFile, 'proposal patch')
  if (raw.length > MAX_PATCH_BYTES) throw new Error(`proposal patch is ${raw.length} bytes, the limit is ${MAX_PATCH_BYTES}`)
  let patch
  try { patch = new TextDecoder('utf-8', { fatal: true }).decode(raw) } catch { throw new Error(`proposal patch ${patchFile} is not valid UTF-8`) }
  return { meta, patch }
}

// Validates exactly the 4 keys (extra keys are an error, never copied), then writes <id>.assertion.json mode 0600 via temp file + rename.
export function writeAssertion(home, id, assertion) {
  checkId(id)
  if (!assertion || typeof assertion !== 'object' || Array.isArray(assertion)) throw new Error('the hub sent no assertion object')
  const keys = Object.keys(assertion)
  const extra = keys.filter(k => !ASSERTION_KEYS.includes(k))
  if (extra.length) throw new Error(`the hub's assertion has unexpected keys: ${extra.slice(0, 5).join(', ')}`)
  const clean = {}
  for (const k of ASSERTION_KEYS) {
    const v = assertion[k]
    if (typeof v !== 'string' || !v) throw new Error(`the hub's assertion lacks ${k}`)
    if (v.length > MAX_ASSERTION_FIELD) throw new Error(`the hub's assertion field ${k} is too long`)
    if (!B64URL_RE.test(v)) throw new Error(`the hub's assertion field ${k} is not base64url`)
    clean[k] = v
  }
  const dir = PENDING_DIR(home)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, `${id}.assertion.json`), tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(clean), { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
  return file
}
