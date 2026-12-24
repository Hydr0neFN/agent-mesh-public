// The receiving side of inline delivery: turn a message pointer into the body the postman writes
// into the session's pipe. The hub hands the message out with peek (unread); commit marks it read,
// and only after the write succeeded. Kept out of mcp/mesh-mcp.js so it can be tested without the
// MCP server.
import { ID_RE } from './util.js'
import { formatInline } from './inline.js'

const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp)$/i
const isImage = f => /^image\//.test(f?.type || '') || IMAGE_NAME_RE.test(String(f?.name ?? ''))

export function createInlineReader({ call, saveAttachments, cache, retryFiles, unannounced, buildResult, max, isChat = () => false } = {}) {
  const remember = (id, result) => {
    cache.set(id, result)
    if (cache.size > 200) cache.delete(cache.keys().next().value)
  }

  async function prepare(pointer) {
    if (pointer?.kind !== 'message' || typeof pointer.msg_id !== 'string' || !ID_RE.test(pointer.msg_id)) return null
    const id = pointer.msg_id
    if (cache.has(id)) return null   // already read: the pointer form tells the session to call mesh_read
    const r = await call('POST', '/v1/read', { msg_id: id, stream: true, peek: true })
    const m = r?.message
    if (!m || m.id !== id) throw new Error('hub returned a different message')
    const saved = await saveAttachments(id, m.files)
    const files = (Array.isArray(m.files) ? m.files : []).map((f, i) => ({
      path: saved.byIndex[i], name: f?.name, image: isImage(f), failed: !saved.byIndex[i],
    }))
    const { text, truncated } = formatInline({
      msgId: id,
      from: m.from_session ? `${m.from_node}/${m.from_session}` : m.from_node,
      trust: m.trust,
      replyTo: m.reply_to,
      text: m.text ?? '',
      files,
      max,
      chat: !!m.from_session && isChat(m.from_session),
    })
    const result = buildResult(m, saved)
    const markRead = async () => {
      if (r.peeked !== true) return
      try {
        await call('POST', '/v1/read', { msg_id: id, stream: true })   // stream: no inline b64 of the files again
      } catch (e) {
        if (e?.status !== 404) throw e   // already gone counts as read; anything else is retried by the postman
      }
    }
    const commit = async () => {
      await markRead()
      remember(id, result)
      if (saved.failed.length) retryFiles.set(id, { files: m.files, failed: saved.failed })
      unannounced.delete(id)
    }
    if (r.peeked !== true) {
      // an older hub ignored peek and marked the message read: cache it and let the postman send the pointer
      remember(id, result)
      if (saved.failed.length) retryFiles.set(id, { files: m.files, failed: saved.failed })
      unannounced.delete(id)
      return null   // pointer form: a failed pipe write then leaves nothing unannounced; mesh_read answers from the cache
    }
    return { line: text, truncated, commit }
  }

  return { prepare }
}
