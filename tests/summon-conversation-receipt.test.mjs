import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { normalizeSummonTarget } from '../main/core/conversationReferences.js'
import {
  agentConversationFields,
  canReadSummonReceipt,
  rememberSummonCaller,
  waitForSummonValue
} from '../main/core/summonConversationReceipt.js'

const source = await readFile(new URL('../main/core/mcp_builtin.js', import.meta.url), 'utf8')
const renderer = await readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')
const manager = await readFile(new URL('../main/windowManager.js', import.meta.url), 'utf8')
const ipc = await readFile(new URL('../main/ipcHandler.js', import.meta.url), 'utf8')
const ranged = (text, from, to) => {
  const start = text.indexOf(from)
  const end = text.indexOf(to, start + from.length)
  assert.ok(start >= 0 && end > start, from)
  return text.slice(start, end)
}
const id = 'fixture-saved-conversation-01'
const refs = new Map(),
  locations = new Map(),
  metadata = new Map()
const apiSource = ranged(
  manager,
  'export function getAgentChatMetadata',
  'export function getWindowRefByWebContentsId'
)
const windowFns = vm.runInNewContext(
  `${apiSource.replace(/^export /gm, '')};({getAgentChatMetadata, getSavedSummonConversationId, updateConversationWindowMetadata})`,
  {
    multiStore: refs,
    windowMetadataStore: metadata,
    conversationDirectoryStore: locations,
    normalizeConversationMetadataId: (v) =>
      typeof v === 'string' && /^[A-Za-z0-9._:-]{16,160}$/.test(v) ? v : '',
    findLocalConversationWindow: (dirPath, id) =>
      [...locations].find(
        ([, location]) => location.dirPath === dirPath && location.conversationId === id
      )?.[0] || '',
    notifyWindowMetadataChanged() {}
  }
)
const saved = (windowId, hold = {}) =>
  windowFns.updateConversationWindowMetadata(windowId, {
    conversationId: id,
    dirPath: 'synthetic-storage',
    title: '测试会话',
    rendererReady: true,
    localConversationSaved: true,
    summonedConversationSaved: true,
    ...hold
  })
const start = ranged(source, '    summon_agent: async', '    continue_agent_chats: async')
let count = 0,
  storage = 'synthetic-storage',
  delaySave = true,
  reads = 0
const caller = {
  senderId: 'caller',
  agentCallerWindowId: 'caller',
  conversationOwnerId: 'fixture-owner'
}
const handlers = vm.runInNewContext(`({${start}})`, {
  normalizeSummonTarget,
  agentConversationFields,
  canReadSummonReceipt,
  rememberSummonCaller,
  waitForSummonValue: (args) => {
    return waitForSummonValue({ ...args, timeoutMs: 100 })
  },
  getSavedSummonConversationId: windowFns.getSavedSummonConversationId,
  getAgentChatMetadata: windowFns.getAgentChatMetadata,
  listWindows: () => [...refs.keys()].map((id) => ({ id })),
  getConfig: async () => ({
    config: { webdav: { localChatPath: storage }, prompts: { Code: {} } }
  }),
  resolveDefaultAssistantModel: () => 'synthetic',
  openSavedConversationWindow: async ({ conversationId }) => {
    assert.equal(conversationId, id)
    return 'existing'
  },
  openWindow: async (_type, data) => {
    assert.equal(data.type, 'summon')
    const windowId = `fixture-window-${++count}`
    refs.set(windowId, {
      isDestroyed: () => false,
      isVisible: () => false,
      getTitle: () => 'Fixture Agent',
      webContents: {
        executeJavaScript: async (instruction) => {
          if (instruction.includes('isBusy')) return false
          if (instruction.includes('getChatLength')) return 2
          if (instruction.includes('getOutline')) {
            reads++
            return 'Synthetic outline'
          }
          if (instruction.includes('readChatMessage')) {
            reads++
            return 'Synthetic reply'
          }
          return true
        }
      }
    })
    metadata.set(windowId, { conversationTitle: '新会话' })
    if (delaySave) setTimeout(() => saved(windowId), 12)
    return { ok: true, id: windowId }
  },
  getWindowByRef: (windowId) => refs.get(windowId),
  MAX_READ: 1000,
  MAX_READ_HARD: 2000
})
const summon = (context) =>
  handlers.summon_agent({ agent_name: 'Code', text: 'synthetic' }, context)
const output = await summon(caller)
assert.equal(
  output,
  [
    'Agent summoned successfully.',
    `conversation_id: ${id}`,
    'conversation_name: 测试会话',
    'Window ID: fixture-window-1',
    'Use read_agent_chats or continue_agent_chats with this window_id.'
  ].join('\n')
)
refs.set('existing', { isDestroyed: () => false, getTitle: () => 'Fixture Agent' })
metadata.set('existing', { conversationTitle: '已打开的会话' })
assert.equal(
  await handlers.summon_agent({ conversation_id: id }, caller),
  [
    'Existing conversation opened.',
    `conversation_id: ${id}`,
    'conversation_name: 已打开的会话',
    'Window ID: existing',
    'Use read_agent_chats or continue_agent_chats with this window_id.'
  ].join('\n')
)
const listing = () => handlers.list_agent_chats({}, { senderId: 'fixture-window-1' })
assert.ok(
  (await listing()).includes(
    [
      '- Window ID: fixture-window-1 | Agent: Fixture Agent  <-- [This is YOU]',
      `  conversation_id: ${id}`,
      '  conversation_name: 测试会话'
    ].join('\n')
  )
)
assert.match(await listing(), /Window ID: existing.*\n {2}conversation_name: 已打开的会话/)
assert.match(
  await handlers.summon_agent({ conversation_id: id, text: 'should not send' }, caller),
  /^Error:/
)
assert.equal(count, 1)
assert.equal(reads, 0, 'summon must not wait for or read the model reply')

delaySave = false
const late = await summon(caller)
assert.match(late, /fixture-window-2/)
assert.doesNotMatch(late, new RegExp(id))
assert.match(late, /conversation_name: 新会话\nWindow ID: fixture-window-2/)
const outline = (context) =>
  handlers.read_agent_chats({ window_id: 'fixture-window-2', offset: 10, length: 7 }, context)
assert.equal(await outline(caller), 'outline')
saved('fixture-window-2')
assert.equal(await outline(caller), `conversation_id: ${id}\n\noutline`)
assert.equal(
  await handlers.read_agent_chats({ window_id: 'fixture-window-2', message_index: -1 }, caller),
  `conversation_id: ${id}\n\nSynthetic reply`
)
assert.equal(await outline({ ...caller, agentCallerWindowId: 'another-caller' }), 'outline')
assert.equal(await outline({ ...caller, conversationOwnerId: 'fresh-conversation' }), 'outline')
assert.equal(await outline({ senderId: 'caller', conversationOwnerId: 'fixture-owner' }), 'outline')
assert.equal(
  await outline({ ...caller, senderId: 'fixture-window-2' }).then((v) =>
    v.startsWith('[System Error]')
  ),
  true
)
saved('fixture-window-2', { summonedConversationSaved: false })
assert.equal(await outline(caller), 'outline')
saved('fixture-window-2', { conversationId: '', dirPath: '' })
assert.equal(locations.has('fixture-window-2'), false)
assert.equal(await outline(caller), 'outline')
assert.match(
  await handlers.read_agent_chats({ window_id: 'missing-window' }, caller),
  /closed or does not exist/
)

storage = ''
const withoutLocal = await summon(caller)
assert.match(withoutLocal, /conversation_name: 新会话\nWindow ID: fixture-window-3/)
assert.match(withoutLocal, /No local conversation directory configured/)
assert.doesNotMatch(withoutLocal, /\nconversation_id:/)
assert.doesNotMatch(await listing(), /\n {2}conversation_id:/)
storage = 'synthetic-storage'
const addWindow = (windowId, hold) => {
  refs.set(windowId, { isDestroyed: () => false, getTitle: () => 'Fixture Agent' })
  metadata.set(windowId, {})
  saved(windowId, hold)
}
addWindow('cloud-window', {
  conversationId: 'cloud-conversation-fixture',
  localConversationSaved: false,
  title: '云端会话'
})
addWindow('other-store', {
  conversationId: 'other-store-conversation-id',
  dirPath: 'different-storage',
  title: '另一个目录'
})
addWindow('malformed-id', { conversationId: 'window', title: '异常 ID' })
addWindow('local-window', {
  conversationId: 'other-local-conversation-id',
  summonedConversationSaved: false,
  title: '本地名称\n第二段'
})
const more = await listing()
assert.match(more, /Window ID: cloud-window.*\n {2}conversation_name: 云端会话/)
assert.match(more, /Window ID: other-store.*\n {2}conversation_name: 另一个目录/)
assert.match(more, /Window ID: malformed-id.*\n {2}conversation_name: 异常 ID/)
assert.match(
  more,
  /Window ID: local-window.*\n {2}conversation_id: other-local-conversation-id\n {2}conversation_name: 本地名称 第二段/
)
assert.doesNotMatch(
  more,
  /cloud-conversation-fixture|other-store-conversation-id|different-storage|conversation_id: window/
)
saved('local-window', {
  conversationId: 'other-local-conversation-id',
  localConversationSaved: false,
  title: '已删除'
})
assert.doesNotMatch(await listing(), /other-local-conversation-id/)

const abort = new AbortController()
const waiter = waitForSummonValue({
  readValue: () => '',
  isAlive: () => true,
  signal: abort.signal
})
abort.abort()
await assert.rejects(waiter, { name: 'AbortError' })
assert.equal(await waitForSummonValue({ readValue: () => id, isAlive: () => false }), '')
assert.match(
  renderer,
  /summonedConversationSaved: Boolean\(summonConversationOwnerId && summonConversationOwnerId === conversationOwnerId\.value[\s\S]{0,250}storageMode === 'local' && !remoteConversationDeleted\.value/
)
assert.match(
  renderer,
  /data\.type === "summon"\) \{\s*summonConversationOwnerId = ensureConversationOwnerId\(\)/
)
assert.match(
  ipc,
  /\.\.\.context,\s*\/\/[^\n]*\n\s*agentCallerWindowId: frame && frame === sender\.mainFrame \? resolveWindowRef\(sender\.id\)/
)
console.log(
  'PASS summon/read receipt: saved local ID, short wait, scope/retarget, paging, timeout and abort'
)
