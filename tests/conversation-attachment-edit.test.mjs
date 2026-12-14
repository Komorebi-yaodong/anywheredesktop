import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { DatabaseSync } from 'node:sqlite'
import * as store from '../main/core/conversationStore.js'
import { hasLocalAttachmentPathContext } from '../packages/conversation-core/messageLinkContent.js'
import { attachmentPathPart } from '../render/window/utils/attachmentPathContext.js'
import {
  getConversationEditableText,
  replaceConversationEditableText
} from '../render/window/utils/conversationEditableText.js'
import { createConversationMutationRecovery } from '../render/window/utils/conversationDeleteRecovery.js'
import { resolveSafeConversationMutationTarget } from '../render/window/utils/conversationMessageTarget.js'

const source = (
  await fs.readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')
).replace(/\r\n/g, '\n')
function take(first, last) {
  const start = source.indexOf(first)
  const end = source.indexOf(last, start + first.length)
  assert.ok(start >= 0 && end > start, first)
  return source.slice(start, end)
}
const sections = [
  take('const handleEditMessage =', 'const handleEditStart ='),
  take('const handleEditEnd =', 'const handleSystemPromptKeydown ='),
  take('const conversationMutationRecovery =', 'const clearHistory ='),
  take('const recoverTailUserBubbleAt =', '// Recover every missing user bubble')
]
const remoteBranch = take(
  "  if (['conversation.message.edit', 'conversation.message.delete'",
  "  if (command.type !== 'conversation.send')"
)
const loadedSource = `${sections.join('\n')}\nglobalThis.edit = handleEditMessage; globalThis.editEnd = handleEditEnd;
  globalThis.remove = deleteMessage; globalThis.recoverTail = recoverTailUserBubbleAt;
  globalThis.dispatchRemoteEdit = async command => {${remoteBranch}};`
const audio = { type: 'input_audio', input_audio: { data: 'c3ludGhldGljLXZvaWNl', format: 'wav' } }
const transcript = { type: 'text', text: 'synthetic transcript', isTranscript: true }
const hint = attachmentPathPart(
  { name: 'fixture.wav', path: 'E:/synthetic-private/fixture.wav' },
  true
)
const documentPart = {
  type: 'text',
  text: 'file name:a.txt\nfile content:\nsynthetic file\nfile end'
}
const original = {
  role: 'user',
  storageId: 'audio-1',
  storageOrdinal: 1,
  content: [
    { type: 'text', text: 'before' },
    audio,
    hint,
    documentPart,
    transcript,
    { type: 'text', text: ' extra' }
  ]
}
const bubble = {
  role: 'user',
  storageId: 'audio-1',
  uiStorageId: 'ui-audio',
  id: 1,
  content: [original.content[0], audio, documentPart, transcript, original.content.at(-1)]
}
const tail = {
  role: 'assistant',
  storageId: 'answer',
  storageOrdinal: 2,
  content: 'unchanged reply'
}
const tailUi = { ...tail, id: 2, uiStorageId: 'ui-answer' }
const dirty = { role: 'user', storageId: 'dirty-tail', content: 'unchanged unsaved tail' }
const unlinked = { ...bubble, storageId: undefined }
const ref = (value) => ({ value })
const clone = (value) => structuredClone(value)
const toPlain = (value) => JSON.parse(JSON.stringify(value))

function makeFixture({
  full = [original, tail],
  ui = [bubble, tailUi],
  readHistory,
  storage = {}
} = {}) {
  let reads = 0
  const notices = [],
    saves = [],
    outcomes = []
  const c = {
    createConversationMutationRecovery,
    resolveSafeConversationMutationTarget,
    replaceConversationEditableText,
    hasLocalAttachmentPathContext,
    currentConversationStorage: ref({
      conversationId: 'fixture',
      dirPath: 'synthetic',
      revision: 3,
      ...storage
    }),
    fullHistory: ref(clone(full)),
    chat_show: ref(clone(ui)),
    conversationLease: ref({}),
    sessionMutationVersion: 1,
    prompt: ref('unchanged draft'),
    collapsedMessages: ref(new Set()),
    focusedMessageIndex: ref(null),
    loading: ref(false),
    activeAssistantTurnMeta: null, systemPromptRevision: 0,
    controlTransferPending: ref(false), desktopTakeoverPending: ref(false),
    compacting: ref(false),
    isPreparingSend: ref(false),
    isClosingWindow: ref(false),
    isMcpLoading: ref(false),
    activeRemoteCommand: ref(null),
    remoteHiddenWriter: ref(false),
    remoteCommandExecutionPromise: null,
    ensureConversationWriteAccess: () => !c.lost,
    ensureLocalConversationWriteAccess: () => !c.lost,
    showDismissibleMessage: {
      warning: (text) => notices.push(text),
      success: (text) => notices.push(text),
      info() {}
    },
    markOutermostCanRestore() {},
    editingMessageId: { value: null },
    isToolMediaMessage: () => false,
    scheduleAutoSave: ({ reason }) => {
      saves.push(reason)
      c.sessionMutationVersion++
    },
    persistRemoteTranscript: async (reason) => {
      saves.push(reason)
      return true
    },
    emitRemoteRendererEvent: (event, _command, payload) => {
      if (event === 'conversation.operation.failed') outcomes.push({ event, payload })
    },
    finalizeRemoteCommand: (event, _command, payload) => outcomes.push({ event, payload }),
    syncAutoCloseOnBlurListener() {},
    flushAppendBuffer: async () => {},
    nextTick: async () => {},
    reaskAI: assert.fail,
    window: {
      api: {
        openConversation: async () => {
          reads++
          return (
            readHistory?.() ?? {
              descriptor: { revision: 3 },
              sessionData: { fullHistory: clone([original, tail]) }
            }
          )
        }
      }
    }
  }
  vm.runInNewContext(loadedSource, c)
  return { c, notices, saves, outcomes, reads: () => reads }
}
const sent = (c, text = 'edited prose') => ({
  type: 'conversation.message.edit',
  uiMessageId: 'ui-audio',
  conversationId: c.currentConversationStorage.value.conversationId,
  content: text
})
function assertEdited(c, text) {
  const row = c.fullHistory.value.find((item) => item.storageId === 'audio-1')
  assert.equal(getConversationEditableText(row.content), text)
  assert.deepEqual(toPlain(row.content.slice(1)), [audio, hint, documentPart, transcript])
  assert.equal(c.chat_show.value[0].storageId, 'audio-1')
  assert.deepEqual(toPlain(c.chat_show.value[0].content.slice(1)), [
    audio,
    documentPart,
    transcript
  ])
  assert.equal(c.prompt.value, 'unchanged draft')
}

assert.equal(getConversationEditableText([documentPart, transcript, audio]), '')
assert.equal(getConversationEditableText(documentPart.text), '')
assert.equal(
  getConversationEditableText({ type: 'text', text: 'file name: is prose' }),
  'file name: is prose'
)
const local = makeFixture()
await local.c.editEnd({ id: 1, action: 'save', content: 'local edit' })
assertEdited(local.c, 'local edit')
assert.deepEqual(local.saves, ['message-edited'])
assert.equal(local.reads(), 0)
assert.equal(
  local.c.recoverTail(0),
  false,
  'must not recreate an edited bubble by exposing model-only paths'
)

const remote = makeFixture({
  full: [tail, dirty],
  ui: [unlinked, tailUi, { ...dirty, id: 3 }],
  storage: { isPaged: true, loadedFromOrdinal: 2 }
})
await remote.c.dispatchRemoteEdit(sent(remote.c, 'mobile edit'))
assert.equal(remote.outcomes[0]?.event, 'conversation.operation.completed')
assert.deepEqual(remote.saves, ['remote-message-operation'])
assert.equal(remote.reads(), 1)
assertEdited(remote.c, 'mobile edit')
assert.deepEqual(remote.c.fullHistory.value.at(-1), dirty)
assert.equal(remote.c.currentConversationStorage.value.loadedFromOrdinal, 1)

// With no original prose the canonical history still has a trailing path block.
const voiceOnly = makeFixture({
  full: [{ ...original, content: [audio, hint] }, tail],
  ui: [{ ...bubble, content: [audio] }, tailUi]
})
assert.equal(await voiceOnly.c.edit(0, 'first caption'), true)
assert.equal(await voiceOnly.c.edit(0, 'updated caption'), true)
assert.deepEqual(toPlain(voiceOnly.c.fullHistory.value[0].content), [
  { type: 'text', text: 'updated caption' },
  audio,
  hint
])
assert.deepEqual(toPlain(voiceOnly.c.chat_show.value[0].content), [
  { type: 'text', text: 'updated caption' },
  audio
])

const duplicateUiId = makeFixture({ ui: [bubble, { ...tailUi, uiStorageId: bubble.uiStorageId }] })
await duplicateUiId.c.dispatchRemoteEdit(sent(duplicateUiId.c, 'ambiguous UI ID'))
assert.equal(duplicateUiId.outcomes[0]?.payload.code, 'remote_message_not_found')
assert.deepEqual(duplicateUiId.saves, [])
assert.equal(
  getConversationEditableText(duplicateUiId.c.chat_show.value[0].content),
  'before extra'
)

for (const mode of [
  'audio mismatch',
  'ambiguous prefix',
  'stale revision',
  'storage revision advanced',
  'control lost',
  'changed audio during read'
]) {
  let finishRead
  const gate = new Promise((resolve) => {
    finishRead = resolve
  })
  const other = {
    ...original,
    storageId: 'audio-other',
    content: [
      ...original.content.slice(0, 2),
      attachmentPathPart({ name: 'fixture.wav', path: 'E:/synthetic-other/fixture.wav' }, true),
      ...original.content.slice(3)
    ]
  }
  const badAudio = {
    ...original,
    content: original.content.map((part) =>
      part === audio
        ? { ...audio, input_audio: { ...audio.input_audio, data: 'ZGlmZmVyZW50' } }
        : part
    )
  }
  const f = makeFixture({
    full: mode === 'audio mismatch' ? [badAudio, tail] : [original, tail],
    ui: [mode === 'audio mismatch' ? bubble : unlinked, tailUi],
    storage: { isPaged: true, loadedFromOrdinal: mode === 'ambiguous prefix' ? 2 : 1 },
    readHistory: () => gate
  })
  if (mode === 'ambiguous prefix') f.c.fullHistory.value[0].storageOrdinal = 2
  const pending = f.c.edit(0, 'must not edit')
  assert.equal(f.reads(), 1)
  const same = f.c.edit(0, 'must not edit')
  assert.equal(same, pending)
  assert.equal(await f.c.edit(0, 'different edit'), false)
  assert.equal(await f.c.remove(0), false, 'delete must not consume the result of an edit recovery')
  if (mode === 'control lost') f.c.lost = true
  if (mode === 'storage revision advanced') f.c.currentConversationStorage.value.revision++
  if (mode === 'changed audio during read')
    f.c.fullHistory.value[0].content[1].input_audio.data = 'Y2hhbmdlZA=='
  const before = toPlain([f.c.fullHistory.value, f.c.chat_show.value])
  const persisted =
    mode === 'ambiguous prefix'
      ? [other, { ...original, storageOrdinal: 2 }, tail]
      : [original, tail]
  finishRead({
    descriptor: { revision: mode === 'stale revision' ? 4 : 3 },
    sessionData: { fullHistory: clone(persisted) }
  })
  assert.equal(await pending, false, mode)
  assert.deepEqual(toPlain([f.c.fullHistory.value, f.c.chat_show.value]), before, mode)
  assert.deepEqual(f.saves, [])
}

const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-attachment-edit-'))
try {
  const created = await store.createConversation({
    dirPath,
    title: 'Synthetic editable attachment',
    sessionData: { fullHistory: [original, tail], chat_show: [bubble, tailUi] }
  })
  const conversationId = created.descriptor.conversationId
  const db = new DatabaseSync(created.databasePath)
  try {
    db.prepare('UPDATE ui_messages SET message_uuid=NULL WHERE ui_uuid=?').run('ui-audio')
  } finally {
    db.close()
  }
  const open = () =>
    store.openConversation({ dirPath, reference: conversationId, activeOnly: false, pageSize: 0 })
  const opened = await open()
  const f = makeFixture({
    full: opened.sessionData.fullHistory,
    ui: opened.sessionData.chat_show,
    readHistory: open,
    storage: {
      ...opened.sessionData.conversationStorage,
      dirPath,
      revision: opened.descriptor.revision,
      isPaged: true,
      loadedFromOrdinal: 1
    }
  })
  await f.c.editEnd({ id: f.c.chat_show.value[0].id, action: 'save', content: 'persisted prose' })
  assertEdited(f.c, 'persisted prose')
  assert.equal(f.reads(), 1)
  await store.saveConversationSnapshot({
    dirPath,
    conversationId,
    sessionData: {
      ...opened.sessionData,
      fullHistory: f.c.fullHistory.value,
      chat_show: f.c.chat_show.value
    }
  })
  const reopened = await open()
  assert.equal(reopened.sessionData.chat_show[0].storageId, 'audio-1')
  assert.deepEqual(reopened.sessionData.fullHistory[0].content, f.c.fullHistory.value[0].content)
  assert.doesNotMatch(JSON.stringify(reopened.sessionData.chat_show), /synthetic-private/)
} finally {
  await fs.rm(dirPath, { recursive: true, force: true })
}
console.log(
  'PASS attachment edit: shared identity/recovery, Desktop and Mobile handling, exact media, no path disclosure, SQLite reopen'
)
