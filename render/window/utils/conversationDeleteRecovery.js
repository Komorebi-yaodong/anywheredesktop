import {
  rebindUniqueConversationLinks,
  resolveSafeConversationMutationTarget
} from './conversationMessageTarget.js'

const fingerprint = (message) => {
  const calls = [message?.tool_calls, message?.toolCalls].map((list) =>
    Array.isArray(list) ? list.map((call) => call?.id) : null
  )
  return [
    message?.role,
    message?.content,
    calls,
    message?.storageId,
    message?.snapshotId,
    message?.tool_call_id,
    message?.toolCallId,
    message?.sourceToolCallId,
    message?.origin
  ]
}
const historyFingerprint = (full) =>
  JSON.stringify(full.map((message) => [message?.storageOrdinal, fingerprint(message)]))
const uiFingerprint = (ui) =>
  JSON.stringify(ui.map((message) => [message?.uiStorageId || message?.id, fingerprint(message)]))

// One read at a time. Coalesce identical retries only, never an unrelated edit/delete.
export function createConversationMutationRecovery({
  getState,
  canMutate,
  readHistory,
  apply,
  mutate,
  onFailure
}) {
  let active = null
  const recover = (target, authorization = null, action = { type: 'delete' }) => {
    if (active) {
      return active.target === target &&
        active.authorization === authorization &&
        active.action.type === action.type &&
        active.action.content === action.content
        ? active.promise
        : Promise.resolve(false)
    }
    const initial = getState()
    const storage = initial.storage ? { ...initial.storage } : null
    const capturedHistory = historyFingerprint(initial.full)
    const capturedUi = uiFingerprint(initial.ui)
    const valid = () => {
      const state = getState()
      return (
        canMutate(authorization) &&
        state.storage?.conversationId === storage?.conversationId &&
        state.storage?.dirPath === storage?.dirPath &&
        state.storage?.revision === storage?.revision &&
        state.storage?.isPaged === storage?.isPaged &&
        state.storage?.loadedFromOrdinal === storage?.loadedFromOrdinal &&
        state.lease === initial.lease &&
        state.version === initial.version &&
        state.ui.includes(target) &&
        historyFingerprint(state.full) === capturedHistory &&
        uiFingerprint(state.ui) === capturedUi
      )
    }
    const promise = (async () => {
      if (!valid()) return false
      const opened = await readHistory(storage)
      if (!valid()) return false
      const state = getState()
      const persisted = opened?.sessionData?.fullHistory || []
      if (Number(opened?.descriptor?.revision) !== Number(state.storage?.revision))
        throw new Error('conversation_revision_conflict')
      const paging = state.storage?.isPaged === true
      const lower = Number(state.storage?.loadedFromOrdinal) || 0
      const known = new Set(state.full.map((message) => message?.storageId).filter(Boolean))
      // Only prepend rows outside the loaded canonical window. Never resurrect a locally
      // deleted/edited row inside the window or replace unsaved assistant/user messages.
      const prefix = paging
        ? persisted.filter(
            (message) =>
              message.role !== 'system' &&
              Number(message.storageOrdinal) < lower &&
              !known.has(message.storageId)
          )
        : []
      const merged = [
        ...state.full.filter((message) => message.role === 'system'),
        ...prefix,
        ...state.full.filter((message) => message.role !== 'system')
      ]
      // Compaction can exclude earlier canonical rows from the live transcript.
      // Only the storage-level repair can establish a new path-projected link in that case.
      const options = {
        allowUnlinkedAttachmentProjection: !merged.some((message) => message?.role === 'compaction')
      }
      const rebound = rebindUniqueConversationLinks(merged, state.ui, options)
      const index = state.ui.indexOf(target)
      if (resolveSafeConversationMutationTarget(merged, rebound, index, options) < 0) return false
      if (!valid()) return false
      apply({
        fullHistory: merged,
        uiMessages: rebound,
        loadedFromOrdinal: paging
          ? merged.find((message) => message.role !== 'system')?.storageOrdinal || lower
          : null
      })
      return await mutate(index, authorization, action)
    })()
      .catch(() => false)
      .then((result) => {
        if (!result && valid()) onFailure?.(action)
        return result
      })
      .finally(() => {
        active = null
      })
    active = { target, authorization, action, promise }
    return promise
  }
  return { recover, isRecovering: () => Boolean(active) }
}
