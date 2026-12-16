import { loadMcpTools } from '@langchain/mcp-adapters'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { fetchWithProxy } from './net.js'
import { runWithSignal } from './settingsRequest.js'

function testTransport(config, type, signal) {
  if (type === 'stdio') {
    const { command, args, env, cwd } = config
    return new StdioClientTransport({ command, args, env, cwd, stderr: 'ignore' })
  }
  const url = new URL(config.url)
  const options = {
    authProvider: config.authProvider,
    requestInit: { headers: config.headers },
    fetch(input, init = {}) {
      const combined = init.signal ? AbortSignal.any([signal, init.signal]) : signal
      combined.throwIfAborted()
      return fetchWithProxy(input, { ...init, signal: combined })
    }
  }
  if (type === 'sse') return new SSEClientTransport(url, options)
  if (type === 'http') return new StreamableHTTPClientTransport(url, options)
  throw new Error('Unsupported MCP transport')
}

// The multi-server adapter doesn't expose its transport during getTools(). Own
// this short-lived SDK client from the start, including a stalled SSE handshake.
export async function withMcpTestTools(config, signal, useTools) {
  const connection = await openMcpConnection(config, signal)
  try {
    return await runWithSignal(signal, () => useTools(connection.tools))
  } finally {
    await connection.close()
  }
}

export async function openMcpConnection(config, signal) {
  const types = config.transport === 'http' ? ['http', 'sse'] : [config.transport]
  for (const type of types) {
    signal.throwIfAborted()
    const client = new Client({ name: 'Anywhere Desktop', version: '1.0' })
    const lifetime = new AbortController()
    const transport = testTransport(config, type, lifetime.signal)
    let retained = false
    const close = async () => {
      lifetime.abort()
      await client.close().catch(() => {})
    }
    try {
      try {
        await runWithSignal(signal, () => client.connect(transport, { signal }))
      } catch (error) {
        signal.throwIfAborted()
        // Legacy servers may only implement SSE. Never retry a tool invocation.
        if (type === 'http' && [400, 404, 405, 406, 415].includes(error?.code)) continue
        throw error
      }
      const discover = requestSignal => runWithSignal(requestSignal, () => loadMcpTools(config.id, client, {
        defaultToolTimeout: config.defaultToolTimeout
      }))
      const tools = await discover(signal)
      signal.throwIfAborted()
      // After startup the provider follows the connection, not its 15s handshake deadline.
      config.authProvider?.bindLifetime?.(lifetime.signal)
      retained = true
      return { tools, discover, close, get connected() { return Boolean(client.transport) } }
    } finally {
      if (!retained) await close()
    }
  }
}
