import { createMcpSlot } from './mcpPool.js'
import { getBuiltinTools, invokeBuiltinTool } from './mcp_builtin.js'
import * as oauthStore from './mcp_oauth_store.js'
import * as oauthProvider from './mcp_oauth_provider.js'
import * as oauthCb from './mcp_oauth_cb.js'
import { openMcpConnection, withMcpTestTools } from './mcpTestClient.js'
import { runWithSignal } from './settingsRequest.js'

const sessionRuntimes = new Map()

const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/

function sanitizeToolName(rawName, fallbackPrefix = 'tool') {
  const source = typeof rawName === 'string' ? rawName.trim() : ''
  const baseName = source || fallbackPrefix
  const sanitized = baseName
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')

  return sanitized || fallbackPrefix
}

function ensureUniqueToolAlias(alias, usedAliases, fallbackPrefix = 'tool') {
  const safeBase = sanitizeToolName(alias, fallbackPrefix)
  let candidate = safeBase
  let index = 2

  while (usedAliases.has(candidate)) {
    candidate = `${safeBase}_${index}`
    index += 1
  }

  usedAliases.add(candidate)
  return candidate
}

function findCachedToolEntry(cachedTools = [], rawName = '', aliasName = '') {
  if (!Array.isArray(cachedTools) || cachedTools.length === 0) return null

  return cachedTools.find((tool) => {
    if (!tool || typeof tool !== 'object') return false
    return tool.name === rawName
      || tool.alias === aliasName
      || tool.rawName === rawName
      || tool.originalName === rawName
      || (aliasName && tool.name === aliasName)
  }) || null
}

function buildCachedToolRecord(tool, oldTool = null, aliasName = '') {
  const rawName = typeof tool?.name === 'string'
    ? tool.name
    : (typeof oldTool?.rawName === 'string' ? oldTool.rawName : '')

  return {
    name: rawName || aliasName,
    alias: aliasName || (typeof oldTool?.alias === 'string' ? oldTool.alias : ''),
    rawName: rawName || (typeof oldTool?.rawName === 'string' ? oldTool.rawName : ''),
    originalName: rawName || (typeof oldTool?.originalName === 'string' ? oldTool.originalName : ''),
    displayName: rawName || (typeof oldTool?.displayName === 'string' ? oldTool.displayName : aliasName),
    description: tool?.description,
    inputSchema: tool?.inputSchema || tool?.schema || {},
    enabled: oldTool ? (oldTool.enabled ?? true) : true
  }
}

function normalizeTransportType(transport = '') {
  const streamableHttpRegex = /^streamable[\s_-]?http$/i
  if (streamableHttpRegex.test(transport)) {
    return 'http'
  }
  return transport
}

function getSessionKey(sessionKey = 'global') {
  if (typeof sessionKey === 'string' && sessionKey.trim()) {
    return sessionKey.trim()
  }
  return 'global'
}

function createSessionRuntime() {
  return {
    slots: new Map(),
    generation: 0,
    fullToolInfoMap: new Map(),
    currentlyConnectedServerIds: new Set()
  }
}

function getSessionRuntime(sessionKey = 'global', createIfMissing = true) {
  const normalizedKey = getSessionKey(sessionKey)
  if (!sessionRuntimes.has(normalizedKey) && createIfMissing) {
    sessionRuntimes.set(normalizedKey, createSessionRuntime())
  }
  return sessionRuntimes.get(normalizedKey)
}

async function teardownSessionRuntime(sessionKey = 'global') {
  const normalizedKey = getSessionKey(sessionKey)
  const runtime = getSessionRuntime(normalizedKey, false)
  if (!runtime) return

  sessionRuntimes.delete(normalizedKey)
  runtime.generation++
  runtime.fullToolInfoMap.clear()
  await Promise.allSettled([...runtime.slots.values()].map(slot => slot.close()))
}

/**
 * 预处理 stdio 配置：
 * 1) 兼容 command 写成一整行（含参数）
 * 2) 保留并扩展 env，避免 Electron 环境 PATH 不完整
 */
function preprocessStdioConfig(config = {}) {
  const result = { ...config }
  const transport = normalizeTransportType(result.transport || result.type || '')

  if (transport !== 'stdio') {
    return result
  }

  // 兼容："npx -y mcp-remote" / "C:\Program Files\nodejs\node.exe" -e ...
  if (result.command && result.command.includes(' ') && (!result.args || result.args.length === 0)) {
    const parts = result.command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)
    if (parts && parts.length > 0) {
      result.command = parts[0].replace(/^["']|["']$/g, '')
      result.args = parts.slice(1).map((arg) => arg.replace(/^["']|["']$/g, ''))
    }
  }

  if (result.env && typeof result.env === 'object') {
    if (Object.keys(result.env).length === 0) {
      delete result.env
    } else {
      result.env = { ...process.env, ...result.env }
    }
  }

  return result
}

async function prepareStdioAuthEnv(serverConfig = {}) {
  const auth = serverConfig?.auth && typeof serverConfig.auth === 'object' ? serverConfig.auth : null
  if (!auth || auth.type !== 'oauth' || !auth.oauth) return undefined

  const serverId = serverConfig.id
  if (!serverId) return undefined

  const tokens = await oauthStore.loadTokens(serverId)
  if (!tokens || !tokens.access_token) return undefined
  if (oauthStore.isExpired(tokens.expires_at)) {
    const error = new Error(`OAuth token expired for ${serverId}`)
    error.needsReauth = true
    error.authExpired = true
    throw error
  }

  const mapping = Array.isArray(auth.oauth.envMapping) && auth.oauth.envMapping.length > 0
    ? auth.oauth.envMapping
    : ['OAUTH_TOKEN', 'MCP_OAUTH_TOKEN']

  const env = {}
  for (const key of mapping) env[key] = tokens.access_token
  if (tokens.expires_at) env.OAUTH_EXPIRES_AT = String(tokens.expires_at)
  return env
}

async function applyStdioAuthEnv(runtimeConfig, id, sourceConfig = {}) {
  const transportType = normalizeTransportType(runtimeConfig.transport || runtimeConfig.type || sourceConfig?.transport || sourceConfig?.type || '')
  if (transportType !== 'stdio') return runtimeConfig

  const stdioEnv = await prepareStdioAuthEnv({ id, ...(sourceConfig || {}) })
  if (stdioEnv) runtimeConfig.env = { ...(runtimeConfig.env || {}), ...stdioEnv }
  return runtimeConfig
}

function normalizeMcpTimeoutSeconds(timeoutSeconds, fallbackSeconds = 120) {
  const numericValue = Number(timeoutSeconds)
  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    return fallbackSeconds
  }
  return numericValue
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((acc, key) => {
      const item = stableValue(value[key])
      if (item !== undefined) acc[key] = item
      return acc
    }, {})
  }
  return value
}

function buildOAuthRuntimeConfig(id, config = {}, options = {}) {
  const sourceConfig = { ...config }
  delete sourceConfig.toolCacheOverride
  const resolvedTransport = normalizeTransportType(sourceConfig.transport || sourceConfig.type || '')
  const preprocessed = preprocessStdioConfig({
    ...sourceConfig,
    transport: resolvedTransport
  })
  const auth = sourceConfig.auth && typeof sourceConfig.auth === 'object' ? sourceConfig.auth : null
  const useConfiguredTimeout = options.useConfiguredTimeout !== false
  const normalizedTimeoutSeconds = normalizeMcpTimeoutSeconds(preprocessed.timeoutSeconds)
  const runtimeConfig = {
    id,
    ...preprocessed,
    transport: resolvedTransport
  }

  delete runtimeConfig.timeoutSeconds
  delete runtimeConfig.timeout

  if (useConfiguredTimeout) {
    runtimeConfig.defaultToolTimeout = normalizedTimeoutSeconds * 1000
  } else {
    delete runtimeConfig.defaultToolTimeout
  }

  if (auth && auth.type === 'oauth' && (resolvedTransport === 'http' || resolvedTransport === 'sse')) {
    runtimeConfig.authProvider = oauthProvider.buildOAuthClientProvider(id, sourceConfig, {
      signal: options.signal, interactive: !options.signal && !options.background
    })
  }

  if (auth && auth.type === 'bearer' && auth.bearerToken) {
    runtimeConfig.headers = { ...(runtimeConfig.headers || {}), Authorization: `Bearer ${auth.bearerToken}` }
  }

  delete runtimeConfig.auth
  return runtimeConfig
}

async function buildServerConfig(id, config = {}, options = {}) {
  const runtimeConfig = buildOAuthRuntimeConfig(id, config, options)
  return await applyStdioAuthEnv(runtimeConfig, id, config)
}

export async function ensureMcpAuthenticated(id, serverConfig = {}, signal) {
  const auth = serverConfig?.auth && typeof serverConfig.auth === 'object' ? serverConfig.auth : null
  if (!auth || auth.type !== 'oauth') return false

  const transportType = normalizeTransportType(serverConfig.transport || serverConfig.type || '')
  if (transportType === 'stdio') {
    throw new Error(`Interactive OAuth login is not supported for stdio servers (${id}) in this release.`)
  }

  const serverUrl = serverConfig.url || serverConfig.baseUrl
  if (!serverUrl) throw new Error(`OAuth login requires a server url for ${id}`)

  const seedProvider = oauthProvider.buildOAuthClientProvider(id, serverConfig)
  const state = typeof seedProvider.state === 'function' ? await seedProvider.state() : undefined
  signal?.throwIfAborted()
  const loopback = await oauthCb.startLoopbackCallback({ expectedState: state, port: 0, signal })
  const liveProvider = oauthProvider.buildOAuthClientProvider(id, serverConfig, {
    redirectUri: loopback.redirectUri,
    signal,
    state
  })

  let authorizeUrl = null
  liveProvider.redirectToAuthorization = async (url) => {
    authorizeUrl = String(url)
    try {
      const parsed = new URL(String(url))
      const nextState = parsed.searchParams.get('state')
      if (nextState && typeof liveProvider._getPendingState === 'function' && liveProvider._getPendingState() !== nextState) {
        liveProvider._getPendingState = () => nextState
      }
    } catch {
      // ignore malformed urls here; a clearer error is thrown below if needed
    }
  }

  try {
    const { auth: sdkAuth } = oauthProvider.loadSdkAuth()
    try {
      signal?.throwIfAborted()
      const result = await sdkAuth(liveProvider, { serverUrl, fetchFn: oauthProvider.authFetch(signal) })
      if (result === 'AUTHORIZED') return true
    } catch (error) {
      if (!oauthProvider.isUnauthorizedError(error)) throw error
    }

    const expectedState = typeof liveProvider._getPendingState === 'function'
      ? liveProvider._getPendingState()
      : state
    if (!authorizeUrl) {
      throw new Error(`OAuth authorization URL was not generated for ${id}`)
    }

    const params = await oauthCb.runAuthFlowWithFallback({
      authorizeUrl,
      expectedState,
      preferredPort: 0,
      signal,
      loopback
    })

    signal?.throwIfAborted()
    await oauthProvider.finishAuthFlow({
      signal,
      provider: liveProvider,
      serverConfig,
      transport: null,
      callbackParams: params,
      serverUrl
    })
    return true
  } finally {
    if (loopback?.cleanup) loopback.cleanup()
  }
}

export async function getMcpAuthStatus(serverId, serverConfig = {}) {
  const auth = serverConfig?.auth && typeof serverConfig.auth === 'object' ? serverConfig.auth : null
  if (!auth || auth.type === 'none') return { configured: false, authenticated: false, type: 'none' }
  if (auth.type === 'bearer') return { configured: Boolean(auth.bearerToken), authenticated: Boolean(auth.bearerToken), type: 'bearer' }

  if (auth.type === 'oauth') {
    const tokens = await oauthStore.loadTokens(serverId)
    const clientInfo = await oauthStore.loadClientInfo(serverId)
    const dcrSupported = !auth.oauth || auth.oauth.useDcr !== false
    const expired = tokens ? oauthStore.isExpired(tokens.expires_at) : false
    return {
      type: 'oauth',
      configured: Boolean(auth.oauth),
      authenticated: Boolean(tokens && tokens.access_token),
      expired,
      expiresAt: tokens ? tokens.expires_at : undefined,
      scope: tokens ? tokens.scope : undefined,
      dcrSupported,
      hasClient: Boolean(clientInfo || auth.oauth?.clientId)
    }
  }

  return { configured: false, authenticated: false, type: 'none' }
}

function sanitizeToolsForCache(tools = [], oldToolsCache = [], serverId = '') {
  return tools.map((tool) => {
    const aliasName = sanitizeToolName(tool?.name, serverId || 'tool')
    const oldTool = findCachedToolEntry(oldToolsCache, tool?.name, aliasName)
    return buildCachedToolRecord(tool, oldTool, aliasName)
  })
}

function getToolEnabledState(cachedToolsMap, serverId, toolName, aliasName = '') {
  if (cachedToolsMap && cachedToolsMap[serverId]) {
    const cachedTool = findCachedToolEntry(cachedToolsMap[serverId], toolName, aliasName)
    return cachedTool ? (cachedTool.enabled ?? true) : true
  }
  return true
}

function getEffectiveToolsMap(activeServerConfigs = {}, cachedToolsMap = {}) {
  const effectiveToolsMap = { ...(cachedToolsMap || {}) }

  for (const [id, config] of Object.entries(activeServerConfigs || {})) {
    if (Array.isArray(config?.toolCacheOverride)) {
      const overrides = new Map(config.toolCacheOverride.map(tool => [tool.name, tool.enabled !== false]))
      const states = new Map((cachedToolsMap[id] || []).map(tool => [tool.name, tool.enabled !== false]))
      for (const [name, enabled] of overrides) states.set(name, enabled)
      effectiveToolsMap[id] = Array.from(states, ([name, enabled]) => ({ name, enabled }))
    }
  }

  return effectiveToolsMap
}

function getToolFetchKey(id, config = {}) {
  const normalizedConfig = {
    id,
    transport: config.transport || config.type || '',
    command: config.command || '',
    args: Array.isArray(config.args) ? [...config.args] : [],
    url: config.url || config.baseUrl || '',
    env: config.env && typeof config.env === 'object' ? Object.entries(config.env).sort(([a], [b]) => a.localeCompare(b)) : [],
    headers: config.headers && typeof config.headers === 'object' ? Object.entries(config.headers).sort(([a], [b]) => a.localeCompare(b)) : [],
    auth: stableValue(config.auth || null),
    isPersistent: Boolean(config.isPersistent),
    timeoutSeconds: normalizeMcpTimeoutSeconds(config.timeoutSeconds)
  }

  return JSON.stringify(normalizedConfig)
}

function registerToolsToMap(runtime, { id, config, tools, isPersistent, isBuiltin, enabledToolsMap = {}, includeInstance = false }) {
  const usedAliases = new Set(
    [...runtime.fullToolInfoMap.values()]
      .map((toolInfo) => toolInfo?.aliasName)
      .filter(Boolean)
  )

  for (const [index, tool] of tools.entries()) {
    const rawName = typeof tool?.rawName === 'string'
      ? tool.rawName
      : (typeof tool?.originalName === 'string' ? tool.originalName : tool?.name)
    const preferredAlias = tool?.alias || tool?.aliasName || tool?.name || `${id}_tool_${index + 1}`
    const aliasName = ensureUniqueToolAlias(preferredAlias, usedAliases, id || 'tool')

    runtime.fullToolInfoMap.set(aliasName, {
      instance: includeInstance ? tool : undefined,
      schema: tool?.schema || tool?.inputSchema,
      description: tool?.description,
      isPersistent,
      sourceServerId: id,
      serverConfig: { id, ...config },
      isBuiltin,
      enabled: getToolEnabledState(enabledToolsMap, id, rawName, aliasName),
      aliasName,
      rawName,
      originalName: rawName,
      displayName: tool?.displayName || rawName || aliasName
    })
  }

  runtime.currentlyConnectedServerIds.add(id)
}

/**
 * 独立连接并获取工具列表
 * 用于测试连接，以及无缓存时的临时连接获取
 */
export async function connectAndFetchTools(id, config = {}, signal = AbortSignal.timeout(15_000)) {
  signal.throwIfAborted()
  if (config.transport === 'builtin' || config.type === 'builtin') {
    return getBuiltinTools(id, { configPrompts: config.prompts, currentAgentName: config.currentAgentName })
  }
  const server = await buildServerConfig(id, config, { useConfiguredTimeout: false, signal })
  return withMcpTestTools(server, signal, tools => tools)
}

export async function initializeMcpClient(activeServerConfigs = {}, cachedToolsMap = {}, saveCacheCallback = null, options = {}) {
  const sessionKey = getSessionKey(options.sessionKey)
  const runtime = getSessionRuntime(sessionKey, true)
  const generation = ++runtime.generation
  const enabledToolsMap = getEffectiveToolsMap(activeServerConfigs, cachedToolsMap)
  const failedServerIds = []
  const entries = Object.entries(activeServerConfigs).filter(([, config]) => config && config.isActive !== false)
  const keys = new Map(entries.map(([id, config]) => [id, getToolFetchKey(id, config)]))
  for (const [id, slot] of runtime.slots) {
    if (slot.key !== keys.get(id)) {
      runtime.slots.delete(id)
      void slot.close().catch(() => {})
    }
  }
  const definitions = await Promise.all(entries.map(async ([id, config]) => {
    const cached = cachedToolsMap[id]
    const builtin = (config.transport || config.type) === 'builtin'
    try {
      if (builtin) {
        const tools = await connectAndFetchTools(id, config)
        const rows = sanitizeToolsForCache(tools, cached, id)
        if (saveCacheCallback) Promise.resolve(saveCacheCallback(id, rows, { emitEvent: false, reason: 'auto-bootstrap', config, discovered: true })).catch(() => {})
        return tools
      }
      let slot = runtime.slots.get(id)
      if (!slot) {
        slot = createMcpSlot({
          key: keys.get(id),
          async open(signal) {
            const server = await buildServerConfig(id, config, { signal, background: true })
            return openMcpConnection(server, signal)
          },
          async persist(tools, previousCheck, signal) {
            const rows = sanitizeToolsForCache(tools, [], id)
            return saveCacheCallback?.(id, rows, {
              config, previousCheck, signal, discovered: true, reason: 'discovery'
            })
          },
          failed(error) {
            if (runtime.slots.get(id) !== slot || slot.hasCache) return
            runtime.slots.delete(id)
            runtime.currentlyConnectedServerIds.delete(id)
            void slot.close().catch(() => {})
            for (const [alias, info] of runtime.fullToolInfoMap) {
              if (info.sourceServerId === id) runtime.fullToolInfoMap.delete(alias)
            }
            options.onFailure?.(id, Boolean(error?.needsReauth || oauthProvider.isUnauthorizedError(error)))
          }
        })
        runtime.slots.set(id, slot)
      }
      slot.hasCache = Array.isArray(cached) && cached.length > 0
      slot.onRefresh = (slotKey, tools) => {
        if (runtime.slots.get(id) !== slot || slot.key !== slotKey || runtime.generation !== generation) return
        const current = runtime.fullToolInfoMap
        const next = new Map()
        runtime.fullToolInfoMap = next
        runtime.currentlyConnectedServerIds.clear()
        for (const [serverId, serverConfig] of entries) {
          const existing = [...current.values()].filter(info => info.sourceServerId === serverId)
          if (serverId === id) {
            registerToolsToMap(runtime, { id, config: serverConfig, tools, enabledToolsMap, isPersistent: Boolean(serverConfig.isPersistent), isBuiltin: false })
          } else if (existing.length) {
            for (const [alias, info] of current) if (info.sourceServerId === serverId) next.set(alias, info)
            runtime.currentlyConnectedServerIds.add(serverId)
          }
        }
        options.onRefresh?.(id)
      }
      slot.configure(config, options.checked?.[id])
      if (Array.isArray(cached) && (cached.length || options.checked?.[id])) return cached
      return await slot.refresh(options.signal)
    } catch (error) {
      if (error?.needsReauth || oauthProvider.isUnauthorizedError(error)) options.onFailure?.(id, true)
      failedServerIds.push(id)
      return null
    }
  }))
  if (generation !== runtime.generation) throw new Error('MCP initialization superseded')
  const previous = runtime.fullToolInfoMap
  runtime.fullToolInfoMap = new Map()
  runtime.currentlyConnectedServerIds.clear()
  entries.forEach(([id, config], index) => {
    const slot = runtime.slots.get(id)
    const tools = definitions[index]
    if (!tools || (!slot && (config.transport || config.type) !== 'builtin')) {
      if (tools) failedServerIds.push(id)
      runtime.slots.delete(id)
      slot?.close().catch(() => {})
      return
    }
    registerToolsToMap(runtime, {
      id, config, tools, enabledToolsMap, isPersistent: Boolean(config.isPersistent), isBuiltin: !slot
    })
    if (slot) slot.hasCache = true
    slot?.start()
  })
  // Preserve identity-based grants only for unchanged bindings.
  for (const [alias, info] of runtime.fullToolInfoMap) {
    const old = previous.get(alias)
    if (old && old.sourceServerId === info.sourceServerId && old.rawName === info.rawName &&
        old.enabled === info.enabled && old.isBuiltin === info.isBuiltin &&
        getToolFetchKey(old.sourceServerId, old.serverConfig) === keys.get(info.sourceServerId) &&
        JSON.stringify(old.schema) === JSON.stringify(info.schema)) {
      Object.assign(old, info)
      runtime.fullToolInfoMap.set(alias, old)
    }
  }
  return {
    openaiFormattedTools: buildOpenaiFormattedTools(sessionKey),
    // Request-only prompt hints. Use actual enabled built-in origins, never an external name match.
    promptCapabilities: [...new Set([...runtime.fullToolInfoMap.values()]
      .filter(info => info.isBuiltin && info.schema && info.enabled !== false)
      .map(info => info.sourceServerId === 'builtin_memory' && info.rawName === 'get_memory_summary' ? 'builtin_memory'
        : info.sourceServerId === 'builtin_superagent' && info.rawName === 'sub_agent' ? 'sub_agent' : '')
      .filter(Boolean))],
    // Identify the built-in by origin, not its alias (an external tool may share its name).
    builtinAgentListToolName: [...runtime.fullToolInfoMap.entries()].find(([, info]) =>
      info.isBuiltin && info.serverConfig?.id === 'builtin_superagent'
      && info.rawName === 'list_agents' && info.enabled !== false && info.schema)?.[0] || '',
    successfulServerIds: [...runtime.currentlyConnectedServerIds],
    failedServerIds
  }
}

// Refresh metadata only: no client teardown, schema persistence or conversation-history writes.
export async function refreshMemoryTools(sessionKey = 'global') {
  const runtime = getSessionRuntime(getSessionKey(sessionKey), false)
  const entries = [...(runtime?.fullToolInfoMap.entries() || [])].filter(([, info]) =>
    info.isBuiltin && info.serverConfig?.id === 'builtin_memory' && info.rawName === 'get_memory_summary')
  if (!entries.length) return []
  const tools = await getBuiltinTools('builtin_memory')
  const description = tools.find(tool => tool.name === 'get_memory_summary').description
  return entries.map(([name, info]) => {
    info.description = description
    return { name, description }
  })
}


function buildOpenaiFormattedTools(sessionKey = 'global') {
  const runtime = getSessionRuntime(sessionKey, false)
  if (!runtime) return []

  const formattedTools = []

  for (const [, toolInfo] of runtime.fullToolInfoMap.entries()) {
    if (!toolInfo.schema || toolInfo.enabled === false) {
      continue
    }

    const exportedName = toolInfo.aliasName || sanitizeToolName(toolInfo.rawName || toolInfo.displayName || 'tool')
    if (!TOOL_NAME_PATTERN.test(exportedName)) {
      continue
    }

    formattedTools.push({
      type: 'function',
      function: {
        name: exportedName,
        description: toolInfo.description,
        parameters: toolInfo.schema
      }
    })
  }

  return formattedTools
}

/**
 * 统一工具调用入口
 */
export function resolveSubAgentTool(toolName, context) {
  const info = getSessionRuntime(getSessionKey(context?.senderId), false)?.fullToolInfoMap.get(toolName)
  return info && info.enabled !== false && info.schema &&
    !(info.isBuiltin && info.sourceServerId === 'builtin_superagent') ? info : null
}

export async function invokeMcpTool(toolName, toolArgs, signal, context = null, subAgentBinding = null) {
  const sessionKey = getSessionKey(context?.senderId)
  const runtime = getSessionRuntime(sessionKey, false)
  const toolInfo = runtime?.fullToolInfoMap.get(toolName)
  if (subAgentBinding && resolveSubAgentTool(toolName, context) !== subAgentBinding) {
    throw new Error('Tool is no longer available to this Sub-Agent.')
  }
  const resolvedToolName = toolInfo?.rawName || toolInfo?.originalName || toolInfo?.displayName || toolName

  if (!toolInfo) {

    try {
      return await invokeBuiltinTool(toolName, toolArgs, signal, context)
    } catch {
      throw new Error(`Tool "${toolName}" not found.`)
    }
  }

  if (toolInfo.enabled === false) {
    throw new Error(`Tool "${toolInfo.displayName || toolName}" has been disabled.`)
  }

  if (toolInfo.isBuiltin) {
    return await invokeBuiltinTool(resolvedToolName, toolArgs, signal, context)
  }

  if (toolInfo.isPersistent && toolInfo.instance) {
    const toolTimeoutMs = normalizeMcpTimeoutSeconds(toolInfo?.serverConfig?.timeoutSeconds) * 1000
    return await toolInfo.instance.call(toolArgs, { signal, timeout: toolTimeoutMs })
  }

  const timeout = normalizeMcpTimeoutSeconds(toolInfo.serverConfig.timeoutSeconds) * 1000
  const slot = runtime.slots.get(toolInfo.sourceServerId)
  const stillEnabled = () => {
    const current = runtime.fullToolInfoMap.get(toolName)
    return Boolean(current && current.enabled !== false)
  }
  if (!slot) throw new Error('MCP 服务尚未就绪')
  if (toolInfo.isPersistent) return slot.invoke(resolvedToolName, toolArgs, signal, timeout, stillEnabled)
  const deadline = AbortSignal.timeout(Math.min(2_147_483_647, Math.round(timeout)))
  const request = signal ? AbortSignal.any([deadline, signal]) : deadline
  const server = await buildServerConfig(toolInfo.sourceServerId, toolInfo.serverConfig, { signal: request })
  return withMcpTestTools(server, request, tools => {
    const target = tools.find(tool => tool.name === resolvedToolName)
    if (!target || !stillEnabled()) throw new Error('MCP 工具已变更，请刷新后重试')
    return target.call(toolArgs, { signal: request, timeout })
  })
}

/**
 * 独立连接并执行工具
 * 用于设置界面测试具体工具调用
 */
export async function connectAndInvokeTool(id, config, toolName, toolArgs, context = null, upstream) {
  const timeout = Math.min(2_147_483_647, Math.round(normalizeMcpTimeoutSeconds(config.timeoutSeconds) * 1000))
  const deadline = AbortSignal.timeout(timeout)
  const signal = upstream ? AbortSignal.any([upstream, deadline]) : deadline
  return runWithSignal(signal, async () => {
    if (config.transport === 'builtin' || config.type === 'builtin') {
      return invokeBuiltinTool(toolName, toolArgs, signal, context)
    }
    const server = await buildServerConfig(id, config, { signal })
    return withMcpTestTools(server, signal, tools => {
      const normalized = sanitizeToolName(toolName, id || 'tool')
      const target = tools.find(tool => tool.name === toolName || tool.name === `${id}_${toolName}` ||
        sanitizeToolName(tool.name, id || 'tool') === normalized)
      if (!target) throw new Error('MCP tool not found')
      return target.call(toolArgs, { signal, timeout })
    })
  })
}

export async function refreshMcpOAuth(serverId, serverConfig = {}, signal) {
  await oauthProvider.refreshOAuthTokens(serverId, serverConfig, signal)
  signal?.throwIfAborted()
  return getMcpAuthStatus(serverId, serverConfig)
}

export async function logoutMcpOAuth(serverId) {
  await oauthStore.clearTokens(serverId)
  await oauthStore.clearCodeVerifier(serverId)
  return { success: true }
}

export async function saveMcpOAuthManualClient(serverId, clientId, clientSecret = '') {
  if (!serverId) throw new Error('serverId is required')
  if (!clientId) throw new Error('clientId is required')
  await oauthStore.saveClientInfo(serverId, {
    client_id: clientId,
    client_secret: clientSecret || undefined
  })
  return { success: true }
}


export async function closeMcpClient(options = {}) {
  const sessionKey = getSessionKey(typeof options === 'string' ? options : options?.sessionKey)
  await teardownSessionRuntime(sessionKey)
  return { ok: true, sessionKey }
}
