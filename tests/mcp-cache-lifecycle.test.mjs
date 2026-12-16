import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setTimeout as wait } from 'node:timers/promises'
import { createMcpSlot } from '../main/core/mcpPool.js'

// No user configuration, subprocess, network or credential access.
const fixtures = {
  './mcp_builtin.js': 'export const getBuiltinTools = async () => [], invokeBuiltinTool = () => {}',
  './mcp_oauth_store.js': 'export const loadTokens = async () => null',
  './mcp_oauth_provider.js': 'export const isUnauthorizedError = () => false',
  './mcp_oauth_cb.js': 'export const unused = true',
  './mcpTestClient.js': `export const withMcpTestTools = () => {}; export const openMcpConnection = (...args) => globalThis.fixtureOpen(...args)`
}
const hook = registerHooks({
  resolve(id, context, next) {
    if (Object.hasOwn(fixtures, id)) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(fixtures[id]) }
    return next(id, context)
  }
})
const { initializeMcpClient, closeMcpClient, invokeMcpTool } = await import('../main/core/mcp.js')
hook.deregister()
const gate = Promise.withResolvers()
const cached = [{ name: 'hello', inputSchema: { type: 'object' } }]
const live = [{ name: 'hello', schema: { type: 'object' }, call: async () => 'ok' }]
let opened = 0
let closed = 0
const failures = []
globalThis.fixtureOpen = async ({ id }, signal) => {
  opened++
  if (id === 'bad') throw new Error('offline')
  if (id === 'slow') await gate.promise
  if (id === 'cancel') await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  return { tools: live, connected: true, discover: async () => live, close: async () => { closed++ } }
}
const config = { transport: 'http', url: 'https://example.invalid', isPersistent: true }
const options = { sessionKey: 'one', onFailure: id => failures.push(id), checked: { slow: Date.now() } }
const init = (configs, cache, opts = options) => initializeMcpClient(configs, cache, null, opts)
try {
  const ready = await Promise.race([
    init({ slow: config, bad: config }, { slow: cached, bad: cached }),
    wait(500, null, { ref: false })
  ])
  assert.equal(ready.openaiFormattedTools.length, 2)
  const calls = [1, 2].map(() => invokeMcpTool('hello', {}, null, { senderId: 'one' }))
  gate.resolve()
  assert.deepEqual(await Promise.all(calls), ['ok', 'ok'])
  assert.deepEqual(failures, [], 'cached tools survive a background prewarm failure')
  await init({ slow: config }, { slow: cached })
  assert.equal(opened, 2, 'unchanged configuration and parallel calls reuse the handshake')
  const other = await init({ slow: config }, { slow: cached }, { ...options, sessionKey: 'two' })
  assert.equal(other.openaiFormattedTools.length, 1)
  assert.equal(await invokeMcpTool('hello', {}, null, { senderId: 'two' }), 'ok')
  assert.equal(opened, 3, 'persistent connections are window scoped')
  const disabled = await init({ slow: { ...config, toolCacheOverride: [{ name: 'hello', enabled: false }] } }, { slow: cached })
  assert.equal(disabled.openaiFormattedTools.length, 0)
  await assert.rejects(invokeMcpTool('hello', {}, null, { senderId: 'one' }), /disabled/)
  await init({ slow: { ...config, url: 'https://changed.invalid' } }, {})
  assert.equal(closed, 1)
  const controller = new AbortController()
  const cold = init({ cancel: config, fast: config, bad: config }, {}, { ...options, signal: controller.signal })
  await wait(15)
  controller.abort()
  const result = await cold
  assert.deepEqual(result.successfulServerIds, ['fast'])
  assert.deepEqual(result.failedServerIds.sort(), ['bad', 'cancel'])
  let refreshes = 0
  const slot = createMcpSlot({ key: 'ttl', open: async () => globalThis.fixtureOpen(config), persist: async () => { refreshes++ } })
  try {
    slot.configure({ cacheMinutes: 1 }, Date.now())
    slot.start()
    await wait(20)
    assert.equal(refreshes, 0)
    slot.configure({ cacheMinutes: 1 }, Date.now() - 61_000)
    slot.start()
    await wait(30)
    assert.equal(refreshes, 1)
  } finally { await slot.close() }
  console.log('PASS cached fast path, reuse, isolation, disables, failure selection, cold cancel, expiry')
} finally {
  gate.resolve()
  await Promise.all(['one', 'two'].map(closeMcpClient))
  delete globalThis.fixtureOpen
}
