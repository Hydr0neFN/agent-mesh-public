// On-disk storage for message attachments: <state dir>/blobs/<32 hex>, one file per attachment. The
// message records only hold references ({ name, size, blob }); the bytes never go into the JSON
// state. This module only does the file bookkeeping and byte accounting; which blobs are still
// wanted (message not expired) and what to evict under quota pressure is decided by the hub.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { BLOB_ID_RE, sniffImage } from '../lib/util.js'

export function createBlobStore({ dir, logger = () => {} }) {
  fs.mkdirSync(dir, { recursive: true })
  let used = 0       // committed bytes + bytes reserved for uploads in flight

  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f)
    if (BLOB_ID_RE.test(f)) { try { used += fs.statSync(p).size } catch { /* gone */ } }
    else if (f.startsWith('tmp-')) { try { fs.unlinkSync(p) } catch { /* ignore */ } }   // an upload the previous process never finished
  }

  const file = id => (BLOB_ID_RE.test(String(id)) ? path.join(dir, id) : null)

  return {
    dir,
    used: () => used,
    newId: () => crypto.randomBytes(16).toString('hex'),
    file,
    tmpFile: id => path.join(dir, `tmp-${id}`),
    reserve(n) { used += n },
    release(n) { used = Math.max(0, used - n) },
    // an upload finished: its temp file becomes the blob (the reservation already counted its bytes)
    commit(id, reserved, actual) {
      fs.renameSync(path.join(dir, `tmp-${id}`), file(id))
      used += actual - reserved
    },
    abort(id, reserved) {
      try { fs.unlinkSync(path.join(dir, `tmp-${id}`)) } catch { /* not created */ }
      used = Math.max(0, used - reserved)
    },
    putBuffer(buf) {
      const id = this.newId()
      fs.writeFileSync(file(id), buf)
      used += buf.length
      return id
    },
    size(id) { try { return fs.statSync(file(id)).size } catch { return null } },
    remove(id) {
      const p = file(id)
      if (!p) return 0
      try { const n = fs.statSync(p).size; fs.unlinkSync(p); used = Math.max(0, used - n); return n } catch { return 0 }
    },
    // image/png | image/jpeg | image/gif | image/webp | null, from the first bytes of the file
    sniff(id) {
      let fd
      try {
        fd = fs.openSync(file(id), 'r')
        const buf = Buffer.alloc(16)
        const n = fs.readSync(fd, buf, 0, 16, 0)
        return sniffImage(buf.subarray(0, n))
      } catch { return null } finally { if (fd !== undefined) try { fs.closeSync(fd) } catch { /* ignore */ } }
    },
    list() {
      const out = []
      for (const f of fs.readdirSync(dir)) {
        if (!BLOB_ID_RE.test(f)) continue
        try { const st = fs.statSync(path.join(dir, f)); out.push({ id: f, size: st.size, mtimeMs: st.mtimeMs }) } catch { /* gone */ }
      }
      return out
    },
  }
}
