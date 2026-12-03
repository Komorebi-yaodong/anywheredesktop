import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { normalizeSummonTarget } from '../main/core/conversationReferences.js'
import {
  canReadSummonReceipt,
  rememberSummonCaller,
  waitForSummonConversationId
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
  'export function getSavedSummonConversationId',
  'export function getWindowRefByWebContentsId'
)
const windowFns = vm.runInNewContext(
  `${apiSource.replace(/^export /gm, '')};({getSavedSummonConversationId, updateConversationWindowMetadata})`,
  {
    multiStore: refs,
    windowMetadataStore: metadata,
    conversationDirectoryStore: locations,
    normalizeConversationMetadataId: (v) =>
      typeof v === 'string' && /^[A-Za-z0-9._:-]{16,160}$/.test(v) ? v : '',
    notifyWindowMetadataChanged() {}
  }
)
const saved = (windowId, hold = {}) =>
  windowFns.updateConversationWindowMetadata(windowId, {
    conversationId: id,
    dirPath: 'synthetic-storage',
    rendererReady: true,
    summonedConversationSaved: true,
    ...hold
  })
const start = ranged(source, '    summon_agent: async', '    continue_agent_chats: async')
let count = 0,
  storage = 'synthetic-storage',
  delaySave = true,
  waits = 0,
  reads = 0
const caller = {
  senderId: 'caller',
  agentCallerWindowId: 'caller',
  conversationOwnerId: 'fixture-owner'
}
const handlers = vm.runInNewContext(`({${start}})`, {
  normalizeSummonTarget,
  canReadSummonReceipt,
  rememberSummonCaller,
  waitForSummonConversationId: (args) => {
    waits++
    return waitForSummonConversationId({ ...args, timeoutMs: 100 })
  },
  getSavedSummonConversationId: windowFns.getSavedSummonConversationId,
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
    metadata.set(windowId, {})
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
assert.match(output, new RegExp(`fixture-window-1\\nconversation_id: ${id}`))
assert.match(
  await handlers.summon_agent({ conversation_id: id }, caller),
  new RegExp(`existing.*\\nconversation_id: ${id}`, 'i')
)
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
const before = waits
assert.match(await summon(caller), /No local conversation directory configured/)
assert.equal(waits, before)
const abort = new AbortController()
const waiter = waitForSummonConversationId({
  readId: () => '',
  isAlive: () => true,
  signal: abort.signal
})
abort.abort()
await assert.rejects(waiter, { name: 'AbortError' })
assert.equal(await waitForSummonConversationId({ readId: () => id, isAlive: () => false }), '')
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
  /\.\.\.context,\s*\/\/[^\n]*\n\s*agentCallerWindowId: frame && frame === sender\.mainFrame \? getWindowRefByWebContentsId\(sender\.id\)/
)
console.log(
  'PASS summon/read receipt: saved local ID, short wait, scope/retarget, paging, timeout and abort'
)
