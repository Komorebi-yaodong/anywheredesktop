import crypto from 'node:crypto'
import { createExpiryTimer } from './expiryTimer.js'
import {remoteError} from './protocol.js'
import {structuredPage} from './contentBlocks.js'

// Leave room for view/runtime/RPC metadata, escaping and base64url expansion.
const PAGE_BYTES = 160 * 1024
const CACHE_BYTES = 64 * 1024 * 1024
const TTL_MS = 5 * 60 * 1000
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8')
export function createHistoryPager() {
  const refs = new Map()
  const { prune } = createExpiryTimer(refs, key => refs.delete(key))
  function deferred(message, deviceId, conversationId) {
    const text = JSON.stringify(message.payload)
    const sha256 = crypto.createHash('sha256').update(text).digest('hex')
    const key = crypto.createHash('sha256').update(`${deviceId}:${conversationId}:${message.uiMessageId}:${sha256}`).digest('hex')
    prune()
    if (!refs.has(key)) {
      if ([...refs.values()].reduce((sum, entry) => sum + entry.bytes, 0) + Buffer.byteLength(text) > CACHE_BYTES) throw remoteError('remote_history_cache_full')
      refs.set(key, {deviceId, conversationId, text, sha256, bytes: Buffer.byteLength(text), expires: Date.now() + TTL_MS})
    }
    refs.get(key).expires = Date.now() + TTL_MS
    prune()
    // This placeholder is also a transcript row. Keep only the already sanitized,
    // bounded presentation metadata needed to classify it before hydration.
    const {origin, sourceToolCallId, answerStage, startTime, endTime, responseStartedAt, compaction} = message.payload
    return {...message, payload: {origin, sourceToolCallId, answerStage, startTime, endTime, responseStartedAt, compaction,
      content: '[正在完整加载长消息…]', reasoningContent: '', summary: '', summaryPrefix: '', timestamp: message.payload.timestamp || '', completedTimestamp: message.payload.completedTimestamp || '', aiName: message.payload.aiName || '', voiceName: '', status: message.payload.status || '', toolCalls: [],
      fullPayload: {id: key, totalChars: text.length, sha256}}}
  }
  function page(value, deviceId, conversationId) {
    const selected = []
    // Oversized page metadata is handled by the negotiated result transfer.
    // It must not force every tiny message into a fullPayload reference.
    const metadataBytes = Math.max(bytes({...value, messages: []}), bytes(structuredPage({...value, messages: []})))
    const messageBase = metadataBytes > PAGE_BYTES ? {...value, tasks: []} : value
    const size = messages => Math.max(bytes({...messageBase, messages}), bytes(structuredPage({...messageBase, messages})))
    for (let index = value.messages.length - 1; index >= 0; index--) {
      let message = value.messages[index]
      if (size([message]) > PAGE_BYTES) message = deferred(message, deviceId, conversationId)
      if (selected.length && size([message, ...selected]) > PAGE_BYTES) break
      selected.unshift(message)
    }
    const trimmed = selected.length < value.messages.length
    const hasMore = trimmed || value.page.hasMore
    return {...value, messages: selected, page: {...value.page, hasMore, nextBeforeUiOrder: hasMore ? selected[0]?.order ?? value.page.nextBeforeUiOrder : null}}
  }
  function payload({deviceId, params}) {
    if (!params || Object.keys(params).some(key => !['conversationId', 'id', 'offset'].includes(key))) throw remoteError('remote_parameter_unknown')
    prune()
    const entry = refs.get(params.id)
    if (!entry || entry.deviceId !== deviceId || entry.conversationId !== params.conversationId) throw remoteError('remote_history_part_expired')
    const offset = params.offset
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= entry.text.length) throw remoteError('remote_history_range_invalid')
    // One immutable result snapshot, read through the negotiated adaptive byte
    // channel. Very large/escaped payloads use bounded snapshot segments, not a
    // second fixed 16K/256K character transport nested inside that channel.
    let length = Math.min(entry.text.length - offset, 8 * 1024 * 1024)
    let result
    do {
      const text = entry.text.slice(offset, offset + length)
      result = {id: params.id, offset, totalChars: entry.text.length, sha256: entry.sha256, text, nextOffset: offset + text.length}
      if (bytes(result) <= 31 * 1024 * 1024) break
      length = Math.max(1, Math.floor(length / 2))
    } while (length > 0)
    entry.expires = Date.now() + TTL_MS
    return result
  }
  return {page, payload}
}
