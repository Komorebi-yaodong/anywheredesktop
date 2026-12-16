import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import path from 'node:path'
import { serializeError, serializeIpcPayload } from '../main/dataConverter.js'
import { runWithSignal, settingsRequestError } from '../main/core/settingsRequest.js'

// Exercise actual SDK requests against loopback, without opening browsers or loading user data.
const fakeElectron = `
  import { EventEmitter } from 'node:events'
  export const net = { fetch: globalThis.fetch }, app = {}, session = {}
  export const shell = { openExternal: async () => {} }
  export class BrowserWindow extends EventEmitter {
    static instances = []
    constructor() { super(); this.webContents = new EventEmitter(); BrowserWindow.instances.push(this) }
    async loadURL() {}
    isDestroyed() { return !!this.closed }
    destroy() { this.closed = true; this.emit('closed') }
  }
`
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === 'electron') return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(fakeElectron)}` }
    return next(id, context)
  }
})
const { BrowserWindow, shell } = await import('electron')
const oauth = await import('../main/core/mcp_oauth_cb.js')
const chatApi = await import('../main/core/chat.js')
const { withMcpTestTools } = await import('../main/core/mcpTestClient.js')
hooks.deregister()

const routes = new Map()
const listeners = new Map()
const source = await readFile(new URL('../main/ipcHandler.js', import.meta.url), 'utf8')
const register = vm.runInNewContext(
  source.replace(/^import [^\r\n]+/gm, '').replace(/^export /gm, '') + '\nregisterIpcHandlers',
  {
    AbortController, DOMException, clearTimeout, setTimeout, runWithSignal, settingsRequestError,
    ipcMain: {
      handle: (channel, handler) => routes.set(channel, handler),
      on: (channel, handler) => listeners.set(channel, handler)
    },
    app: { getPath: () => 'synthetic' }, path, serializeError, serializeIpcPayload,
    createUsageStore: () => ({}), createConversationMetadataRouter: () => ({}), setUsageRecordSink() {}
  }
)
let cacheWrites = 0
const stale = Promise.withResolvers()
register({
  chatApi, remoteGateway: {},
  dataApi: { getMcpToolCache: async () => ({}), saveMcpToolCache: async () => { cacheWrites++ } },
  mcpApi: { connectAndFetchTools: () => stale.promise }
})
const progress = []
const sender = Object.assign(new EventEmitter(), {
  id: 7, isDestroyed: () => false, send: (_, event) => progress.push(event)
})
const event = { sender }
const cancel = token => listeners.get('window:signal-abort')(event, token)
const invoke = (channel, ...args) => routes.get(channel)(event, ...args)
const server = createServer()
const waiting = new EventEmitter()
const closed = new Set()
let batches = 0
server.on('request', async (req, res) => {
  if (req.url === '/error/models') {
    res.writeHead(502).end('<html>' + 'synthetic'.repeat(25000))
    return
  }
  if (req.url === '/mcp') {
    if (req.method !== 'POST') return res.writeHead(405).end()
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, method, params } = JSON.parse(body)
    if (method === 'notifications/initialized') return res.writeHead(202).end()
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
      : { tools: [{ name: 'fixture', inputSchema: { type: 'object', properties: {} } }] }
    if (method !== 'tools/call') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
      return
    }
  }
  if (req.url.endsWith('/chat/completions')) batches++
  if (req.url === '/slow/models') res.writeHead(200).write('{')
  if (req.url === '/sse') res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': waiting\n\n')
  res.on('close', () => closed.add(req.url))
  waiting.emit(req.url)
})
const deadline = AbortSignal.timeout(12_000)
const waitFor = url => once(waiting, url, { signal: deadline })
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const models = 'chat:listProviderModels'
  const failed = await invoke(models, { baseUrl: `${base}/error` }, 'error')
  assert.equal(failed.error.code, '502')
  assert.ok(JSON.stringify(failed).length < 150)
  const reading = waitFor('/slow/models')
  const slow = invoke(models, { baseUrl: `${base}/slow` }, 'slow')
  await reading
  listeners.get('window:signal-abort')({ sender: { id: 8 } }, 'slow')
  assert.equal((await invoke(models, {}, 'slow')).error.code, 'REQUEST_BUSY')
  await delay(25)
  cancel('slow')
  assert.equal((await slow).cancelled, true)

  const started = waitFor('/chat/completions')
  const batch = invoke('chat:batchTestProviderKeys', {
    baseUrl: base, apiKeys: Array(36).fill('fixture'), model: 'fixture', retryCount: 0
  }, 'batch')
  await started
  cancel('batch')
  assert.equal((await batch).cancelled, true)
  assert.equal(progress.length, 0)
  assert.equal(sender.listenerCount('destroyed'), 0)

  const test = invoke('mcp:testConnection', { id: 'fixture' }, 'mcp')
  sender.emit('destroyed')
  assert.equal((await test).cancelled, true)
  stale.resolve([])
  await delay(0)
  assert.equal(cacheWrites, 0, 'late tool discovery must not commit its cache')

  for (const transport of ['http', 'sse']) {
    const controller = new AbortController()
    const url = transport === 'http' ? '/mcp' : '/sse'
    const started = waitFor(url)
    const request = withMcpTestTools({ id: 'fixture', transport, url: base + url }, controller.signal,
      tools => tools[0].call({}, { signal: controller.signal }))
    const rejected = assert.rejects(request, { name: 'AbortError' })
    await started
    controller.abort()
    await rejected
  }
  while (!['/slow/models', '/chat/completions', '/mcp', '/sse'].every(url => closed.has(url))) {
    await delay(10, null, { signal: deadline })
  }
  assert.ok(batches <= 32, 'queued keys must not start after cancellation')
  console.log('PASS model body cancellation, error bounds, batch stop, isolated IPC, no late cache, MCP HTTP + SSE disconnect')

  const options = { expectedState: 'test-state', authorizeUrl: 'https://example.invalid/' }
  const controller = new AbortController()
  const signal = controller.signal
  const loopback = await oauth.startLoopbackCallback({ ...options, signal })
  const pending = oauth.runAuthFlowWithFallback({ ...options, loopback, signal })
  await delay(0)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(loopback.server.listening, false)
  assert.equal(BrowserWindow.instances.length, 0)
  const retry = await oauth.startLoopbackCallback(options)
  const retryResult = oauth.runAuthFlowWithFallback({ ...options, loopback: retry })
  const response = await fetch(`${retry.redirectUri}?state=test-state&code=synthetic`)
  assert.equal(response.status, 200)
  assert.equal((await retryResult).code, 'synthetic')
  const denied = await oauth.startLoopbackCallback(options)
  const denial = assert.rejects(oauth.runAuthFlowWithFallback({ ...options, loopback: denied }), /OAuth error/)
  await fetch(`${denied.redirectUri}?state=test-state&error=access_denied`)
  await denial
  assert.equal(BrowserWindow.instances.length, 0)
  shell.openExternal = async () => { throw new Error('no external handler') }
  const fallback = new AbortController()
  const login = oauth.runAuthFlowWithFallback({ ...options, signal: fallback.signal })
  while (!BrowserWindow.instances.length) await delay(5, null, { signal: deadline })
  fallback.abort()
  await assert.rejects(login, { name: 'AbortError' })
  assert.equal(BrowserWindow.instances[0].closed, true)
  console.log('PASS OAuth cancel, loopback cleanup, immediate retry, denial without second popup, fallback cleanup')
} finally {
  server.close()
  server.closeAllConnections()
}
