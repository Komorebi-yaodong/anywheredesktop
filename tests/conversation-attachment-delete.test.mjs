import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import vm from 'node:vm'
import * as store from '../main/core/conversationStore.js'
import { attachmentPathPart } from '../render/window/utils/attachmentPathContext.js'
import { createLinkedUserMessagePair } from '../render/window/utils/linkedUserMessage.js'
import { createConversationMutationRecovery } from '../render/window/utils/conversationDeleteRecovery.js'
import {
  rebindUniqueConversationLinks,
  resolveSafeConversationMutationTarget,
  resolveVerifiedStorageTarget
} from '../render/window/utils/conversationMessageTarget.js'

const pathPart = (name, dir, includePath = true) =>
  attachmentPathPart({ name, path: `E:/synthetic-${dir}/${name}` }, includePath)
const audio = (data) => ({ type: 'input_audio', input_audio: { data, format: 'wav' } })
const promptPart = { type: 'text', text: 'synthetic prompt' }
const body = [promptPart, audio('UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACAgICA')]
const pathHint = pathPart('note.wav', 'one')
const { historyMessage: original, uiMessage: bubble } = createLinkedUserMessagePair({
  storageId: 'audio-a',
  uiId: 1,
  historyContent: [...body, pathHint],
  uiContent: body
})
const withoutLink = { ...bubble, storageId: undefined }
const otherAudio = {
  ...original,
  storageId: 'audio-b',
  content: [promptPart, audio('UklGRgABAgM='), pathHint]
}
const sameAudioOtherFile = {
  ...original,
  storageId: 'audio-c',
  content: [...body, pathPart('note.wav', 'two')]
}
const pathOnly = { role: 'user', storageId: 'file-a', content: [pathPart('a.zip', 'one')] }
const pathOnlyUi = { ...pathOnly, id: 2, content: [pathPart('a.zip', 'one', false)] }
const mixedPathOnly = { ...original, content: [...original.content, ...pathOnly.content] }
const mixedUi = { ...bubble, content: [...bubble.content, ...pathOnlyUi.content] }
const unrelated = { role: 'assistant', storageId: 'answer', content: 'synthetic reply' }
const unrelatedUi = { ...unrelated, id: 3 }

assert.equal(resolveVerifiedStorageTarget([otherAudio, original], [bubble], 0), 1)
assert.equal(resolveSafeConversationMutationTarget([otherAudio, original], [withoutLink], 0), 1)
assert.equal(
  resolveSafeConversationMutationTarget([otherAudio], [bubble], 0),
  -1,
  'audio bytes must match'
)
assert.equal(
  resolveSafeConversationMutationTarget(
    [original],
    [{ ...bubble, content: [audio('UklGRgABAgM=')] }],
    0
  ),
  -1,
  'visible text must match'
)
assert.equal(resolveSafeConversationMutationTarget([mixedPathOnly], [mixedUi], 0), 0)
assert.equal(
  resolveSafeConversationMutationTarget([mixedPathOnly], [bubble], 0),
  -1,
  'a path-only file cannot quietly disappear'
)
assert.equal(resolveSafeConversationMutationTarget([pathOnly], [pathOnlyUi], 0), 0)
assert.equal(
  resolveSafeConversationMutationTarget(
    [pathOnly],
    [{ ...pathOnlyUi, content: [pathPart('b.zip', 'one', false)] }],
    0
  ),
  -1
)
assert.equal(
  resolveSafeConversationMutationTarget(
    [original],
    [{ ...bubble, content: [body[1], body[0]] }],
    0
  ),
  -1,
  'block order must match'
)
const invalidPath = {
  ...original,
  content: [...body, { ...pathHint, text: pathHint.text.replace('E:/', 'relative/') }]
}
assert.equal(
  resolveSafeConversationMutationTarget([invalidPath], [bubble], 0),
  -1,
  'non-local or malformed context remains ordinary text'
)
assert.equal(
  resolveSafeConversationMutationTarget(
    [original, unrelated, sameAudioOtherFile],
    [withoutLink, unrelatedUi],
    0
  ),
  -1,
  'a neighboring message cannot break attachment ambiguity'
)
assert.equal(
  resolveSafeConversationMutationTarget([original], [withoutLink, { ...withoutLink, id: 9 }], 0),
  -1,
  'two bubbles must not claim a single row'
)
assert.equal(
  rebindUniqueConversationLinks(
    [original, sameAudioOtherFile],
    [bubble, { ...withoutLink, id: 9 }]
  )[1].storageId,
  undefined
)

const mainApp = await fs.readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')
const start = mainApp.indexOf('const conversationMutationRecovery =')
const end = mainApp.indexOf('const clearHistory =', start)
assert.ok(start >= 0 && end > start)
const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-attachment-delete-'))
try {
  const create = async (fullHistory, chatShow) =>
    store.createConversation({
      dirPath,
      title: 'Synthetic attachment fixture',
      sessionData: { fullHistory, chat_show: chatShow }
    })
  const saved = await create(
    [original, pathOnly, unrelated, otherAudio],
    [bubble, pathOnlyUi, unrelatedUi]
  )
  const conversationId = saved.descriptor.conversationId
  const open = () =>
    store.openConversation({ dirPath, reference: conversationId, activeOnly: false, pageSize: 0 })
  const readRows = (databasePath, sql) => {
    const db = new DatabaseSync(databasePath, { readOnly: true })
    try {
      return db.prepare(sql).all()
    } finally {
      db.close()
    }
  }
  const allCanonical = 'SELECT * FROM messages ORDER BY ordinal'
  const first = await open()
  assert.deepEqual(
    first.sessionData.chat_show.map((row) => row.storageId),
    ['audio-a', 'file-a', 'answer']
  )
  assert.deepEqual(first.sessionData.fullHistory[0].content, original.content)
  assert.deepEqual(first.sessionData.chat_show[0].content, body)
  assert.doesNotMatch(JSON.stringify(first.sessionData.chat_show), /E:\/synthetic/)
  const request = await store.getConversationRequestMessages({ dirPath, conversationId })
  assert.match(JSON.stringify(request.messages), /E:\/synthetic-one\/note\.wav/)
  const mobile = await store.loadRemoteConversationPage({ dirPath, conversationId })
  assert.doesNotMatch(JSON.stringify(mobile.messages), /E:\/synthetic/)

  const beforeRepair = readRows(saved.databasePath, allCanonical)
  const legacy = new DatabaseSync(saved.databasePath)
  try {
    legacy
      .prepare('UPDATE ui_messages SET message_uuid = NULL WHERE ui_uuid = ?')
      .run(first.sessionData.chat_show[0].uiStorageId)
  } finally {
    legacy.close()
  }
  const old = await open()
  assert.equal(old.sessionData.chat_show[0].storageId, undefined)
  assert.equal(
    resolveSafeConversationMutationTarget(
      old.sessionData.fullHistory,
      old.sessionData.chat_show,
      0
    ),
    0
  )
  const repaired = await store.repairConversationUiLinks({ dirPath, conversationId })
  assert.equal(repaired.rebound, 1)
  assert.equal(repaired.backupCreated, true)
  assert.deepEqual(
    readRows(saved.databasePath, allCanonical),
    beforeRepair,
    'repair cannot change canonical history'
  )
  assert.equal((await open()).sessionData.chat_show[0].storageId, 'audio-a')

  // Run the actual Desktop delete handler, which is also the paired Mobile write path.
  // Use the same loaded view and state the original unlinked snapshot had.
  let queuedSave = false
  let historyReads = 0
  const state = {
    createConversationMutationRecovery,
    resolveSafeConversationMutationTarget,
    currentConversationStorage: {
      value: {
        ...old.sessionData.conversationStorage,
        dirPath,
        revision: repaired.revision,
        isPaged: true,
        loadedFromOrdinal: 1
      }
    },
    fullHistory: { value: old.sessionData.fullHistory },
    chat_show: { value: old.sessionData.chat_show },
    conversationLease: { value: {} },
    sessionMutationVersion: 0,
    collapsedMessages: { value: new Set() },
    focusedMessageIndex: { value: 0 },
    loading: { value: false },
    compacting: { value: false },
    isPreparingSend: { value: false },
    isClosingWindow: { value: false },
    activeRemoteCommand: { value: null },
    ensureConversationWriteAccess: () => true,
    ensureLocalConversationWriteAccess: () => true,
    isToolMediaMessage: () => false,
    markOutermostCanRestore() {},
    syncHistoryFromFullHistory() {},
    showDismissibleMessage: { warning: assert.fail, info: assert.fail },
    scheduleAutoSave: ({ reason }) => {
      queuedSave = reason === 'message-deleted'
    },
    window: {
      api: {
        openConversation: () => {
          historyReads++
          return open()
        }
      }
    }
  }
  vm.runInNewContext(`${mainApp.slice(start, end)}\nglobalThis.remove = deleteMessage;`, state)
  assert.equal(await state.remove(0), true)
  assert.equal(queuedSave, true)
  assert.equal(
    historyReads,
    1,
    'unlinked paged message recovers against the complete history before it is deleted'
  )
  await store.saveConversationSnapshot({
    dirPath,
    conversationId,
    sessionData: {
      ...old.sessionData,
      fullHistory: state.fullHistory.value,
      chat_show: state.chat_show.value
    }
  })
  const after = await open()
  assert.deepEqual(
    after.sessionData.chat_show.map((row) => row.storageId),
    ['file-a', 'answer']
  )
  assert.deepEqual(
    after.sessionData.fullHistory.map((row) => row.storageId),
    ['file-a', 'answer', 'audio-b']
  )
  assert.deepEqual(after.sessionData.fullHistory[2].content, otherAudio.content)
  assert.deepEqual(after.sessionData.fullHistory[0].content, pathOnly.content)

  const ambiguous = await create(
    [original, sameAudioOtherFile],
    [bubble, { ...withoutLink, id: 99 }]
  )
  const ambId = ambiguous.descriptor.conversationId
  const ambiguousRows = await store.openConversation({ dirPath, reference: ambId })
  assert.equal(ambiguousRows.sessionData.chat_show[0].storageId, 'audio-a')
  assert.equal(ambiguousRows.sessionData.chat_show[1].storageId, undefined)
  assert.equal(
    (await store.repairConversationUiLinks({ dirPath, conversationId: ambId })).changed,
    0
  )
  // A partial in-memory view might not contain the older, otherwise identical audio.
  const ambUi = ambiguousRows.sessionData.chat_show[1]
  state.currentConversationStorage.value = {
    ...ambiguousRows.sessionData.conversationStorage,
    dirPath,
    isPaged: true,
    loadedFromOrdinal: 2
  }
  state.fullHistory.value = [ambiguousRows.sessionData.fullHistory[1]]
  state.chat_show.value = [ambUi]
  state.window.api.openConversation = () =>
    store.openConversation({ dirPath, reference: ambId, activeOnly: false, pageSize: 0 })
  state.showDismissibleMessage.warning = () => {}
  await store.saveConversationSnapshot({
    dirPath,
    conversationId: ambId,
    sessionData: {
      ...ambiguousRows.sessionData,
      conversationStorage: state.currentConversationStorage.value,
      fullHistory: state.fullHistory.value,
      chat_show: state.chat_show.value
    }
  })
  const ambiguousFromDisk = await store.openConversation({
    dirPath,
    reference: ambId,
    activeOnly: false,
    pageSize: 0
  })
  assert.equal(
    ambiguousFromDisk.sessionData.chat_show[1].storageId,
    undefined,
    'tail-only save must not rebind an indistinguishable attachment'
  )
  state.currentConversationStorage.value.revision = ambiguousFromDisk.descriptor.revision
  queuedSave = false
  assert.equal(await state.remove(0), false)
  assert.equal(queuedSave, false)
  assert.equal(state.chat_show.value[0], ambUi)
} finally {
  await fs.rm(dirPath, { recursive: true, force: true })
}
console.log(
  'PASS attachment links: exact audio, hidden path, redacted file, ambiguous repair, persisted delete'
)
