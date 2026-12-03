import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { serializeError, serializeIpcPayload } from '../main/dataConverter.js'

const source = await readFile(new URL('../main/ipcHandler.js', import.meta.url), 'utf8')
const routes = new Map()
const listeners = new Map()
const calls = []
const lookups = []
const notifications = []

// Register the real IPC handlers, replacing imports with isolated dependencies.
// Do not put the window lookup in the module globals: production injects it below.
const register = vm.runInNewContext(
  source.replace(/^import [^\r\n]+/gm, '').replace(/^export /gm, '') + '\nregisterIpcHandlers',
  {
    AbortController,
    BrowserWindow: { fromWebContents: () => null },
    ipcMain: {
      handle: (channel, handler) => routes.set(channel, handler),
      on: (channel, handler) => listeners.set(channel, handler)
    },
    app: { getPath: () => 'synthetic-user-data' },
    path,
    serializeError,
    serializeIpcPayload,
    createUsageStore: () => ({}),
    createConversationMetadataRouter: () => ({}),
    setUsageRecordSink() {}
  }
)
register({
  getWindowRefByWebContentsId(id) {
    lookups.push(id)
    return id === 42 ? 'registered-window' : null
  },
  remoteGateway: {},
  dataApi: { getConfig: async () => ({ config: {} }) },
  mcpApi: {
    async invokeMcpTool(tool, args, signal, context) {
      calls.push({ tool, args, signal, context })
      if (typeof context?.onUpdate === 'function') context.onUpdate('synthetic progress')
      if (tool === 'synthetic_wait') {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      }
      return { result: 'synthetic result' }
    }
  },
  skillApi: {
    resolveSkillInvocation: async () => ({
      __isForkRequest: true,
      subAgentArgs: { task: 'synthetic' }
    })
  }
})

const frame = {
  url: 'file:///synthetic-window.html',
  executeJavaScript: async () => 'data:image/png;base64,SYNTHETIC'
}
const sender = {
  id: 42,
  mainFrame: frame,
  isDestroyed: () => false,
  send: (...args) => notifications.push(structuredClone(args))
}
const event = { sender, senderFrame: frame }
const input = {
  senderId: 'existing-session-key',
  agentCallerWindowId: 'untrusted',
  conversationOwnerId: 'owner'
}
const ordinary = routes.get('mcp:invokeTool')
const live = routes.get('mcp:invokeToolLive')
assert.equal((await ordinary(event, 'get_current_time', {}, input)).result, 'synthetic result')
assert.equal(
  (await live(event, 'get_current_time', {}, { context: input, callbackToken: 'progress' })).result,
  'synthetic result'
)
assert.equal(calls.length, 2, 'both registered routes must reach the tool implementation')
assert.equal(calls[0].signal, null)
assert.equal(calls[1].signal.aborted, false)
assert.deepEqual(notifications, [
  ['window:callback', { token: 'progress', payload: 'synthetic progress' }]
])
for (const { context } of calls) {
  assert.equal(context.agentCallerWindowId, 'registered-window')
  assert.equal(context.senderId, 'existing-session-key')
  assert.equal(context.conversationOwnerId, 'owner')
}
assert.equal(input.agentCallerWindowId, 'untrusted', 'do not mutate the incoming context')
assert.equal(
  (await calls[0].context.optimizeSubAgentImage({}, null)).dataUrl,
  'data:image/png;base64,SYNTHETIC'
)

assert.equal(
  (await live({ sender, senderFrame: {} }, 'get_current_time', {}, { context: input })).result,
  'synthetic result'
)
assert.equal(calls.at(-1).context.agentCallerWindowId, '', 'a subframe cannot claim an identity')
assert.equal(
  (
    await live(
      { sender: { ...sender, id: 9 }, senderFrame: frame },
      'get_current_time',
      {},
      { context: input }
    )
  ).result,
  'synthetic result'
)
assert.equal(calls.at(-1).context.agentCallerWindowId, '', 'unregistered senders get no identity')
assert.equal((await live(event, 'get_current_time')).result, 'synthetic result')
assert.equal(calls.at(-1).context, null)

const pending = live(event, 'synthetic_wait', {}, { context: input, signalToken: 'wait' })
listeners.get('window:signal-abort')(event, 'wait')
assert.equal((await pending).result, 'synthetic result')
assert.equal(calls.at(-1).signal.aborted, true)

for (const [channel, context] of [
  ['skill:resolveInvocation', input],
  ['skill:resolveInvocationLive', { context: input }]
]) {
  assert.equal(
    (await routes.get(channel)(event, 'synthetic-directory', 'synthetic-skill', {}, context))
      .result,
    'synthetic result'
  )
  assert.equal(calls.at(-1).tool, 'sub_agent')
  assert.equal(calls.at(-1).context.agentCallerWindowId, 'registered-window')
}
assert.deepEqual(lookups, [42, 42, 9, 42, 42, 42])
console.log(
  'PASS registered standard/live MCP and Skill routes: real tool dispatch, caller identity, progress and cancellation'
)
