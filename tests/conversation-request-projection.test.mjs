import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createConversation, openConversation } from '../main/core/conversationStore.js'

const source = (
  await readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')
).replaceAll('\r\n', '\n')
const slice = (start, end) => {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from)
  assert.ok(from >= 0 && to > from, start)
  return source.slice(from, to)
}
const ref = (value) => ({ value })
let cloned = 0
let nextId = 0
let storeReads = 0
const c = vm.createContext({
  deepCloneSafe: (value) => {
    cloned++
    return structuredClone(value)
  },
  createConversationStorageId: () => `synthetic-id-${++nextId}`,
  DEFAULT_SUMMARY_PREFIX: 'Summary',
  fullHistory: ref([]),
  chat_show: ref([]),
  currentSystemPrompt: ref(''),
  currentConversationStorage: ref(null),
  messageIdCounter: ref(1),
  sourcePromptConfig: ref({}),
  projectCascadeToHistory: () => {
    throw new Error('a loaded canonical transcript must not be rebuilt')
  },
  getSessionRequestConfigStatePatch: () => ({ model: 'synthetic', currentPromptConfig: {} }),
  getSessionMetadata: () => ({}),
  ensureConversationOwnerId: () => 'synthetic-owner',
  normalizePendingInputBuffer: (value) => value,
  normalizeSubAgentSummary: (value) => value,
  pendingRemoteConfigPatch: ref(null),
  CODE: ref('Fixture'),
  basic_msg: ref(''),
  isInit: ref(true),
  autoCloseOnBlur: ref(false),
  prompt: ref('draft remains'),
  fileList: ref([]),
  pendingAppendBuffer: ref([]),
  taskList: ref([]),
  subAgentTasks: ref([]),
  subAgentDetails: ref({}),
  compactArchives: ref([]),
  compactConfig: ref({}),
  window: {
    api: {
      getConversationRequestMessages: async () => {
        storeReads++
        return {
          messages: [
            { role: 'system', content: 'old prompt on disk' },
            { role: 'user', content: 'stored prefix', storageOrdinal: 1 },
            { role: 'user', content: 'stale saved tail', storageOrdinal: 2 }
          ]
        }
      }
    }
  }
})
vm.runInContext(
  [
    slice('const toRequestMessageFromFullHistory =', 'const reloadConversationWindowFromStore ='),
    slice('const findActiveConversationToolResult =', '// Keep edit mapping'),
    slice('const getOutermostCompactionIndexIn =', '// This computed intentionally'),
    slice('const rehydrateHistoryToolsIfNeeded =', 'const getOutermostCompactionIndex ='),
    slice('let systemPromptRevision =', 'const persistRemoteTranscript ='),
    slice('const buildMissingToolAbortMessages =', '// A tool/response already'),
    slice('const getSessionDataAsObject =', 'const saveSessionToCloud ='),
    `Object.assign(globalThis, {appendFullHistory, replaceFullHistory, buildRequestHistoryForCurrentConversation,
    findActiveConversationToolResult, buildMissingToolAbortMessages, restoreConversationSystemPrompt,
    setSessionSystemPromptOnly, getSessionDataAsObject});`
  ].join('\n'),
  c
)
assert.doesNotMatch(
  source,
  /\b(?:const history\s*=\s*ref|history\.value|syncHistoryFromFullHistory)\b/
)
const call = (id) => ({
  id,
  type: 'function',
  function: { name: 'synthetic_tool', arguments: '{}' }
})
const user = {
  role: 'user',
  storageId: 'synthetic-user',
  storageOrdinal: 2,
  content: [
    { type: 'text', text: 'current tail' },
    { type: 'text', text: 'Local attachment path: fixtures/a.png' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } }
  ]
}

c.replaceFullHistory(
  Array.from({ length: 4000 }, (_, i) => ({ role: 'user', content: `fixture-${i}` }))
)
assert.equal(cloned, 4000, 'replace takes ownership once, not once plus a request projection')
c.appendFullHistory(user)
assert.equal(cloned, 4001, 'one append must not clone the rest of the transcript')
c.replaceFullHistory([user])
c.chat_show.value = [
  { id: 9, role: 'user', content: 'current tail' },
  { id: 10, role: 'assistant', isPreparing: true }
]
c.currentConversationStorage.value = {
  conversationId: 'synthetic-page',
  dirPath: 'synthetic-only',
  isPaged: true,
  loadedFromOrdinal: 2
}
c.restoreConversationSystemPrompt('default on reopen')
let outgoing = await c.buildRequestHistoryForCurrentConversation()
assert.equal(storeReads, 1)
assert.deepEqual(
  Array.from(outgoing, (m) => m.role),
  ['system', 'user', 'user']
)
assert.equal(outgoing[0].content, 'default on reopen')
assert.equal(outgoing[1].content, 'stored prefix')
assert.equal(outgoing[2].content[1].text, user.content[1].text)
assert.equal(outgoing[2].storageOrdinal, undefined)
outgoing[2].content[2].image_url.url = 'changed in provider DTO'
assert.equal(c.fullHistory.value.at(-1).content[2].image_url.url, user.content[2].image_url.url)
assert.equal(c.chat_show.value.find((m) => m.id === 9).content, 'current tail')

c.setSessionSystemPromptOnly('edited prompt')
c.restoreConversationSystemPrompt('not authoritative')
assert.equal((await c.buildRequestHistoryForCurrentConversation())[0].content, 'edited prompt')
c.setSessionSystemPromptOnly('')
c.restoreConversationSystemPrompt('must not restore an explicit empty prompt')
assert.equal((await c.buildRequestHistoryForCurrentConversation())[0].content, '')
c.setSessionSystemPromptOnly('edited prompt')
c.currentConversationStorage.value = null
c.appendFullHistory(
  { role: 'tool', tool_call_id: 'old-call', content: 'archived' },
  { role: 'compaction', summary: 'checkpoint' },
  { role: 'assistant', tool_calls: [call('done'), call('pending')] },
  { role: 'tool', tool_call_id: 'done', content: 'ready' }
)
assert.equal(c.findActiveConversationToolResult('old-call'), null)
assert.equal(c.findActiveConversationToolResult('done').content, 'ready')
const missing = c.buildMissingToolAbortMessages()
assert.deepEqual(
  Array.from(missing, (m) => m.tool_call_id),
  ['pending']
)
c.appendFullHistory(...missing)
assert.equal(c.buildMissingToolAbortMessages().length, 0)
outgoing = await c.buildRequestHistoryForCurrentConversation()
assert.deepEqual(
  Array.from(outgoing, (m) => m.role),
  ['system', 'user', 'assistant', 'tool', 'tool']
)
assert.equal(outgoing[1].content, 'Summary\ncheckpoint')
assert.deepEqual(
  Array.from(outgoing.slice(3), (m) => m.tool_call_id),
  ['done', 'pending']
)
assert.equal(
  c.fullHistory.value.some((m) => m.tool_call_id === 'old-call'),
  true
)
assert.match(
  source,
  /preflightSystemPromptRevision === systemPromptRevision \? firstRequestMessages : null/
)

const beforeSave = cloned
const snapshot = c.getSessionDataAsObject()
assert.equal(cloned, beforeSave, 'SQLite serialization must not regenerate the request DTO')
assert.equal(Object.hasOwn(snapshot, 'history'), false)
assert.equal(
  snapshot.chat_show.some((m) => m.isPreparing),
  false
)
assert.equal(snapshot.promptDraft, 'draft remains')
const exported = c.getSessionDataAsObject({ includeLegacyHistory: true })
assert.equal(JSON.stringify(exported.history), JSON.stringify(outgoing))
const root = await mkdtemp(path.join(os.tmpdir(), 'anywhere-on-demand-history-'))
try {
  const created = await createConversation({
    dirPath: root,
    title: 'Synthetic projection',
    sessionData: snapshot
  })
  const opened = await openConversation({
    dirPath: root,
    reference: created.descriptor.conversationId,
    activeOnly: false,
    pageSize: 0
  })
  assert.equal(
    opened.sessionData.fullHistory.find((m) => m.role === 'system').content,
    'edited prompt'
  )
  assert.equal(
    opened.sessionData.fullHistory.find((m) => m.tool_call_id === 'done').content,
    'ready'
  )
  assert.equal(
    opened.sessionData.fullHistory.find((m) => m.storageId === 'synthetic-user').content[2]
      .image_url.url,
    user.content[2].image_url.url
  )
  assert.equal(
    opened.sessionData.fullHistory.some((m) => m.tool_call_id === 'old-call'),
    true
  )
} finally {
  await rm(root, { recursive: true, force: true })
}
console.log(
  'PASS transient history: no eager cloning, current system prompt, paged tail, compaction/tools, legacy JSON and SQLite reopen'
)
