import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import path from 'node:path'
import { isConversationHidden } from '../main/core/conversationVisibility.js'
import { normalizeSummonTarget } from '../main/core/conversationReferences.js'
import { agentConversationFields } from '../main/core/summonConversationReceipt.js'

const source = await readFile(new URL('../main/windowManager.js', import.meta.url), 'utf8')
const mcp = await readFile(new URL('../main/core/mcp_builtin.js', import.meta.url), 'utf8')
const section = (text, start, end) => {
  const first = text.indexOf(start)
  const last = text.indexOf(end, first + start.length)
  assert.ok(first >= 0 && last > first)
  return text.slice(first, last)
}
const finder = section(
  source,
  'export function findLocalConversationWindow',
  'export async function runTaskInConversation'
)
  .replace("await import('./core/projects.js')", 'fixtureProjects')
  .replace("await import('./core/conversationStore.js')", 'fixtureStore')
const opener = section(source, 'export async function openWindow', 'export function getWindowIds')
const normalize = section(source, 'function normalizeWindowOpenPayload', 'function resolveNumber')
const summon = section(mcp, '    summon_agent: async', '    list_agent_chats: async')
const receipt = { conversationId: 'local-conversation-fixture' }
const original = 'E:\\Fixture\\Conversations'
const alias = 'e:/fixture/CONVERSATIONS'
const junction = 'E:\\Fixture\\Junction'
const other = 'E:\\Fixture\\OtherStore'
const unknown = 'E:\\Fixture\\UnresolvedStore'
const windowId = 'tray-window'
const hiddenWindow = { isDestroyed: () => false, isVisible: () => false, __desktopHidden: true }
const locations = new Map([[windowId, { ...receipt, dirPath: original }]])
const windows = new Map([[windowId, hiddenWindow]])
const metadata = new Map([[windowId, { rendererReady: true, desktopHidden: true }]])
let creates = 0,
  reads = 0,
  reveals = 0
let requested = alias
let duringInit = null
const context = {
  path: path.win32,
  realpathSync: {
    native(dir) {
      if ([original, path.win32.resolve(alias), junction].includes(dir)) return original
      if (dir === other) return other
      throw Error('fixture path not found')
    }
  },
  normalizeConversationMetadataId: (value) => value || '',
  conversationDirectoryStore: locations,
  multiStore: windows,
  windowMetadataStore: metadata,
  getWindowByRef: (ref) => windows.get(ref),
  fixtureProjects: {
    readLocalProjects: async () => {
      reads++
      return { conversations: { [receipt.conversationId]: receipt } }
    }
  },
  fixtureStore: {
    openConversation: async () => ({
      descriptor: receipt,
      sessionData: { conversationStorage: receipt }
    })
  },
  isConversationHidden,
  normalizeSummonTarget,
  agentConversationFields,
  getAgentChatMetadata: () => ({ conversationName: '托盘会话' }),
  getConfig: async () => ({ config: { webdav: { localChatPath: requested } } }),
  revealRemoteConversationWindow(ref) {
    reveals++
    windows.get(ref).__desktopHidden = false
  },
  WINDOWS: { window: {} },
  SINGLETON_TYPES: new Set(),
  resolveEffectiveDarkMode: () => false,
  resolveDialogWindowConfig: () => ({ config: {} }),
  randomUUID: () => 'new-id',
  buildWindowInitMessage: async () => {
    duringInit?.()
  },
  createBrowserWindow() {
    creates++
    throw Error('a duplicate window would be created')
  }
}
const api = vm.runInNewContext(
  `${normalize}\n${(finder + opener).replaceAll('export ', '')}\n({ openWindow, findLocalConversationWindow, ${summon} })`,
  context
)
const open = (options) =>
  api.openWindow('window', {
    type: 'conversation',
    conversation: { descriptor: receipt, dirPath: requested },
    ...options
  })
const call = () => api.summon_agent({ conversation_id: receipt.conversationId })

for (const dir of [original, alias, junction, `  ${original}  `]) {
  requested = dir
  assert.match(await call(), new RegExp(`Window ID: ${windowId}`))
  assert.equal(reads, 0, 'an open conversation never touches history storage')
  assert.equal(creates, 0)
  assert.equal(reveals, 0)
  assert.equal(hiddenWindow.__desktopHidden, true)
}
assert.equal(api.findLocalConversationWindow(other, receipt.conversationId), '')
assert.equal(api.findLocalConversationWindow(unknown, receipt.conversationId), '')
assert.equal(api.findLocalConversationWindow(original, 'different-conversation-id'), '')

// Another caller opens and hides the target while the first call awaits renderer setup.
locations.clear()
requested = alias
duringInit = () => locations.set(windowId, { ...receipt, dirPath: original })
assert.match(await call(), new RegExp(`Window ID: ${windowId}`))
assert.equal(reads, 1)
assert.equal(creates, 0)
assert.equal(reveals, 0)
assert.equal(hiddenWindow.__desktopHidden, true)
duringInit = null
assert.equal((await open({ remoteHidden: true })).id, windowId)
assert.equal((await open({ preserveExistingVisibility: true })).id, windowId)
assert.equal(
  reveals,
  0,
  'background Mobile and scheduled opens do not activate the existing window'
)
assert.equal((await open()).id, windowId)
assert.equal(reveals, 1, 'explicit user opens can still restore the tray window')
assert.equal(hiddenWindow.__desktopHidden, false)
hiddenWindow.isDestroyed = () => true
assert.equal(api.findLocalConversationWindow(original, receipt.conversationId), '')
console.log(
  'PASS summon_agent reuses hidden tray windows across directory aliases and concurrent opens without revealing them'
)
