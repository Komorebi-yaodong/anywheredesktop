import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { app } from 'electron'
import {updateConfigurationRevisions, touchWorkspaceSkills, workspaceRevisionsReady, updateWorkspaceRevision} from './remote/workspaceRevisions.js'

import { safeClone } from '../dataConverter.js'
import { fetchWithProxy, normalizeNetworkProxyConfig } from './net.js'
import { sanitizeRemoteSettingsForConfig } from './remote/protocol.js'
import {
  mergeLocalRemoteSettings,
  preserveLocalRemoteSettings,
  splitLocalRemoteSettings
} from './remote/configLocal.js'
import { scriptRevision } from './scriptTriggerRuntime.js'
import { getBuiltinServers as getBuiltinMcpServers } from './mcp_builtin.js'

import {
  getCurrentTaskDevice,
  reconcileTaskDeviceState,
  reconcileTaskDeviceStates,
  restoreTaskDeviceStates,
  removeTaskAppliedDevice as removeTaskAppliedDeviceEntry,
  serializeTasksForSharedStorage,
  setCurrentTaskDeviceEnabled
} from './task_devices.js'
import {
  get as dbGet,
  getDocumentItem,
  onDocumentWrite,
  put as dbPut,
  remove as dbRemove,
  allDocs as dbAllDocs,
  createDocIfMissing
} from './db.js'

const CONFIG_DOC_ID = 'config'
const PROMPTS_DOC_ID = 'prompts'
const PROVIDERS_DOC_ID = 'providers'
const MCP_SERVERS_DOC_ID = 'mcpServers'
const TASKS_DOC_ID = 'tasks'
const LOCAL_CONFIG_DOC_ID = 'config_local_desktop'
const CURRENT_CONFIG_VERSION = '2.6.11'
const DEFAULT_MCP_TIMEOUT_SECONDS = 120

const BACKGROUND_CACHE_DOC_ID = 'background_cache'
const BACKGROUND_CACHE_DIR_NAME = 'background_cache'

let windowChannelNotifier = null

export function setWindowChannelNotifier(notifier) {
  windowChannelNotifier = typeof notifier === 'function' ? notifier : null
}

function emitWindowChannel(channel, payload = null) {
  if (typeof windowChannelNotifier !== 'function') return

  try {
    windowChannelNotifier(channel, deepClone(payload))
  } catch (error) {
    console.error(`[data] failed to emit window channel '${channel}':`, error)
  }
}

async function notifyConfigUpdated(configOverride = null) {
  try {
    const nextConfig = configOverride && typeof configOverride === 'object'
      ? deepClone(configOverride)
      : (await getConfig()).config
    updateConfigurationRevisions(nextConfig)
    emitWindowChannel('window:configUpdated', nextConfig)
    emitWindowChannel('config-updated', nextConfig)
  } catch (error) {
    console.error('[data] failed to notify config update:', error)
  }
}


function toFileUrl(filePath) {
  return `file://${String(filePath).replace(/\\/g, '/')}`
}

function getResourceFileUrl(fileName = '') {
  const resourcePath = path.join(app.getAppPath(), 'resources', fileName)
  return toFileUrl(resourcePath)
}

function getBackgroundCacheHash(url = '') {
  return crypto.createHash('md5').update(String(url)).digest('hex')
}

async function ensureBackgroundCacheDir() {
  const cacheDir = path.join(app.getPath('userData'), BACKGROUND_CACHE_DIR_NAME)
  await fs.mkdir(cacheDir, { recursive: true })
  return cacheDir
}

function isRemoteBackgroundUrl(url = '') {
  const normalizedUrl = typeof url === 'string' ? url.trim() : ''
  if (!normalizedUrl) return false
  return !normalizedUrl.startsWith('data:') && !normalizedUrl.startsWith('file:')
}

function buildMcpCacheConfigSignature(server = {}) {
  const normalizedServer = server && typeof server === 'object' ? server : {}
  return JSON.stringify({
    type: normalizedServer.type || normalizedServer.transport || '',
    auth: normalizedServer.auth || null,
    baseUrl: normalizedServer.baseUrl || normalizedServer.url || '',
    command: normalizedServer.command || '',
    args: Array.isArray(normalizedServer.args) ? [...normalizedServer.args] : [],
    env:
      normalizedServer.env && typeof normalizedServer.env === 'object'
        ? Object.entries(normalizedServer.env).sort(([a], [b]) => String(a).localeCompare(String(b)))
        : [],
    headers:
      normalizedServer.headers && typeof normalizedServer.headers === 'object'
        ? Object.entries(normalizedServer.headers).sort(([a], [b]) => String(a).localeCompare(String(b)))
        : []
  })
}

async function pruneMcpToolCache(nextConfig = {}, previousMcpServers = {}) {
  const nextMcpServers = nextConfig?.mcpServers && typeof nextConfig.mcpServers === 'object'
    ? nextConfig.mcpServers
    : {}
  const cacheResult = await dbGet('mcp_tools_cache')
  const existingDoc = cacheResult?.ok && cacheResult.doc ? cacheResult.doc : null
  const cacheData = existingDoc?.data && typeof existingDoc.data === 'object' ? deepClone(existingDoc.data) : {}
  const nextCacheData = {}
  const affectedServerIds = []

  for (const [serverId, cachedTools] of Object.entries(cacheData)) {
    const nextServer = nextMcpServers?.[serverId]
    const previousServer = previousMcpServers?.[serverId]

    if (!nextServer || nextServer.isActive === false) {
      affectedServerIds.push(serverId)
      continue
    }

    if (
      previousServer &&
      buildMcpCacheConfigSignature(previousServer) !== buildMcpCacheConfigSignature(nextServer)
    ) {
      affectedServerIds.push(serverId)
      continue
    }

    nextCacheData[serverId] = deepClone(cachedTools)
  }

  const cacheChanged = JSON.stringify(cacheData) !== JSON.stringify(nextCacheData)

  if (!cacheChanged) {
    return { changed: false, affectedServerIds: [] }
  }

  if (Object.keys(nextCacheData).length === 0) {
    if (existingDoc?._rev) {
      await dbRemove('mcp_tools_cache', existingDoc._rev)
    }
  } else {
    await writeDocData('mcp_tools_cache', nextCacheData)
  }

  return {
    changed: true,
    affectedServerIds: [...new Set(affectedServerIds)]
  }
}

async function pruneBackgroundImageCache(nextConfig = {}) {
  const prompts = nextConfig?.prompts && typeof nextConfig.prompts === 'object' ? nextConfig.prompts : {}
  const referencedHashes = new Set()

  Object.values(prompts).forEach((promptConfig) => {
    const backgroundImage = typeof promptConfig?.backgroundImage === 'string' ? promptConfig.backgroundImage.trim() : ''
    if (isRemoteBackgroundUrl(backgroundImage)) {
      referencedHashes.add(getBackgroundCacheHash(backgroundImage))
    }
  })

  const existingDocResult = await dbGet(BACKGROUND_CACHE_DOC_ID)
  const existingDoc = existingDocResult?.ok && existingDocResult.doc ? existingDocResult.doc : null
  const cacheData = existingDoc?.data && typeof existingDoc.data === 'object' ? deepClone(existingDoc.data) : {}
  const cacheDir = await ensureBackgroundCacheDir()
  const nextCacheData = {}
  const filesToDelete = new Set()

  for (const [hash, fileName] of Object.entries(cacheData)) {
    if (referencedHashes.has(hash)) {
      nextCacheData[hash] = fileName
    } else if (typeof fileName === 'string' && fileName.trim()) {
      filesToDelete.add(fileName)
    }
  }

  try {
    const existingFiles = await fs.readdir(cacheDir)
    const retainedFileNames = new Set(Object.values(nextCacheData))
    existingFiles.forEach((fileName) => {
      if (!retainedFileNames.has(fileName)) {
        filesToDelete.add(fileName)
      }
    })
  } catch {
    // ignore cache dir scan errors
  }

  await Promise.all(
    [...filesToDelete].map(async (fileName) => {
      try {
        await fs.unlink(path.join(cacheDir, fileName))
      } catch {
        // ignore stale file cleanup errors
      }
    })
  )

  const cacheChanged = JSON.stringify(cacheData) !== JSON.stringify(nextCacheData)

  if (!cacheChanged) {
    return { changed: filesToDelete.size > 0, removedFileCount: filesToDelete.size }
  }

  if (Object.keys(nextCacheData).length === 0) {
    if (existingDoc?._rev) {
      await dbRemove(BACKGROUND_CACHE_DOC_ID, existingDoc._rev)
    }
  } else {
    await writeDocData(BACKGROUND_CACHE_DOC_ID, nextCacheData)
  }

  return {
    changed: true,
    removedFileCount: filesToDelete.size
  }
}


export const defaultConfig = {
  config: {
    defaultTaskModel: '',
    defaultSuperiorModel: '',
    defaultFastModel: '',
    tasks: {},
    providers: {
      '0': {
        name: 'default',
        url: 'https://api.openai.com/v1',
        api_key: '',
        apiType: 'chat_completions',
        headers: {},
        retryCount: 3,
        modelList: [],
        enable: true
      }
    },
    providerOrder: ['0'],
    providerFolders: {},
    prompts: {
      AI: {
        type: 'over',
        prompt: '你是一个AI助手',
        showMode: 'window',
        model: '',
        enable: true,
        icon: '',
        stream: true,
        temperature: 0.7,
        isTemperature: false,
        isDirectSend_file: false,
        isDirectSend_normal: true,
        isDirectSend_image: true,
        ifTextNecessary: false,
        voice: null,
        reasoning_effort: 'default',
        defaultMcpServers: [],
        defaultSkills: [],
        window_width: 580,
        window_height: 740,
        position_x: 0,
        position_y: 0,
        autoCloseOnBlur: true,
        isAlwaysOnTop: true,
        autoSaveChat: false,
        autoSaveProjectId: '',
        contextWindow: 256000,
        autoCompact: true,
        compactTriggerRatio: 0.8,
        compactKeepRounds: 3,
        compactReserveOutput: 8000
      }
    },
    settingsCardOrder: ['general', 'desktop', 'networkProxy', 'voice', 'data', 'webdav'],
    settingsCardCollapsed: {
      general: false,
      desktop: false,
      networkProxy: false,
      voice: false,
      data: false,
      webdav: false
    },
    fastWindowPosition: null,
    mcpServers: {},
    skillPath: '',
    language: 'zh',
    tags: {},
    skipLineBreak: false,
    CtrlEnterToSend: false,
    isDarkMode: false,
    themeMode: 'system',
    fix_position: false,
    isAlwaysOnTop_global: true,
    autoCloseOnBlur_global: true,
    autoSaveChat_global: false,
    // Remote v2 is disabled by default. Gateway identity/device secrets are stored separately.
    remote: {
      enabled: false,
      host: '0.0.0.0',
      port: 17860,
      publicEndpoint: ''
    },
    zoom: 1,
    webdav: {
      url: '',
      username: '',
      password: '',
      path: '/anywhere',
      data_path: '/anywhere_data',
      localChatPath: ''
    },
        desktop: {
      closeToTray: true,
      shortcuts: {
        mainToggle: 'Ctrl+Space',
        quickSummon: 'Alt+A',
        appendFollowUp: 'Alt+S',
        toggleFocusedWindowAutoClose: 'Alt+F',
        promptBindings: []
      },
      profile: {
        nickname: 'User',
        avatar: ''
      },
      guide: {
        quickStartOpened: false
      },
      quickAssistantUsage: {
        activeDates: [],
        prompts: {}
      }
    },

voiceList: [
      'alloy-👩',
      'echo-👨‍🦰清晰',
      'nova-👩清晰',
      'sage-👧年轻',
      'shimmer-👧明亮',
      'fable-😐中性',
      'coral-👩客服',
      'ash-🧔‍♂️商业',
      'ballad-👨故事',
      'verse-👨诗歌',
      'onyx-👨‍🦰新闻',
      'Zephyr-👧明亮',
      'Puck-👦欢快',
      'Charon-👦信息丰富',
      'Kore-👩坚定',
      'Fenrir-👨‍🦰易激动',
      'Leda-👧年轻',
      'Orus-👨‍🦰鉴定',
      'Aoede-👩轻松',
      'Callirrhoe-👩随和',
      'Autonoe-👩明亮',
      'Enceladus-🧔‍♂️呼吸感',
      'Iapetus-👦清晰',
      'Umbriel-👦随和',
      'Algieba-👦平滑',
      'Despina-👩平滑',
      'Erinome-👩清晰',
      'Algenib-👨‍🦰沙哑',
      'Rasalgethi-👨‍🦰信息丰富',
      'Laomedeia-👩欢快',
      'Achernar-👩轻柔',
      'Alnilam-👦坚定',
      'Schedar-👦平稳',
      'Gacrux-👩成熟',
      'Pulcherrima-👩向前',
      'Achird-👦友好',
      'Zubenelgenubi-👦休闲',
      'Vindemiatrix-👩温柔',
      'Sadachbia-👨‍🦰活泼',
      'Sadaltager-👨‍🦰博学',
      'Sulafat-👩温暖'
    ]
  }
}

function deepClone(value) {
  return safeClone(value)
}


export function isValidProviderModelKey(config = {}, modelKey = '') {
  if (!modelKey || typeof modelKey !== 'string') return false
  const separatorIndex = modelKey.indexOf('|')
  if (separatorIndex <= 0) return false

  const providerId = modelKey.slice(0, separatorIndex)
  const modelName = modelKey.slice(separatorIndex + 1)
  if (!providerId || !modelName) return false

  const provider = config?.providers?.[providerId]
  if (!provider || provider.enable === false) return false
  return Array.isArray(provider.modelList) && provider.modelList.includes(modelName)
}

export function getOrderedProviderIds(config = {}) {
  const providers = config?.providers || {}
  const folders = config?.providerFolders || {}
  const order = Array.isArray(config?.providerOrder) ? config.providerOrder.map(String) : []
  const orderedProviderIds = []
  const seen = new Set()

  const sortedFolderIds = Object.keys(folders).sort((a, b) =>
    String(folders[a]?.name || '').localeCompare(String(folders[b]?.name || ''), 'zh-CN')
  )

  sortedFolderIds.forEach((folderId) => {
    order.forEach((id) => {
      const provider = providers[id]
      if (provider && provider.folderId === folderId && !seen.has(id)) {
        orderedProviderIds.push(id)
        seen.add(id)
      }
    })
  })

  order.forEach((id) => {
    const provider = providers[id]
    if (provider && (!provider.folderId || !folders[provider.folderId]) && !seen.has(id)) {
      orderedProviderIds.push(id)
      seen.add(id)
    }
  })

  Object.keys(providers).forEach((id) => {
    if (!seen.has(id)) {
      orderedProviderIds.push(id)
      seen.add(id)
    }
  })

  return orderedProviderIds
}

export function getFirstAvailableProviderModel(config = {}) {
  const providers = config?.providers || {}
  const orderedProviderIds = getOrderedProviderIds(config)

  for (const providerId of orderedProviderIds) {
    const provider = providers[providerId]
    if (!provider || provider.enable === false || !Array.isArray(provider.modelList)) continue
    const firstModel = provider.modelList.find((modelName) => typeof modelName === 'string' && modelName.trim())
    if (firstModel) {
      return `${providerId}|${firstModel}`
    }
  }

  return ''
}

export function resolveDefaultAssistantModel(config = {}, route = 'general') {
  let candidateModel = ''

  if (route === 'superior') {
    candidateModel = config?.defaultSuperiorModel
  } else if (route === 'fast') {
    candidateModel = config?.defaultFastModel
  } else {
    candidateModel = config?.defaultTaskModel
  }

  if (isValidProviderModelKey(config, candidateModel)) {
    return candidateModel
  }

  return getFirstAvailableProviderModel(config)
}

function getLocalConfigId() {
  return LOCAL_CONFIG_DOC_ID
}

function ensureObject(value, fallback = {}) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value
  }
  return fallback
}

function resolveToggleFocusedWindowAutoCloseFallbackShortcut(shortcuts = {}, currentValue = '') {
  const occupied = new Set()

  const pushShortcut = (value = '') => {
    const normalized = typeof value === 'string' ? value.trim() : ''
    if (normalized) occupied.add(normalized)
  }

  pushShortcut(shortcuts?.mainToggle)
  pushShortcut(shortcuts?.quickSummon)
  pushShortcut(shortcuts?.appendFollowUp)

  const promptBindings = Array.isArray(shortcuts?.promptBindings) ? shortcuts.promptBindings : []
  promptBindings.forEach((item) => {
    if (item?.enabled === false) return
    pushShortcut(item?.accelerator)
  })

  const normalizedCurrent = typeof currentValue === 'string' ? currentValue.trim() : ''
  if (normalizedCurrent && !['Alt+F', 'Alt+Shift+F'].includes(normalizedCurrent)) {
    return normalizedCurrent
  }
  if (normalizedCurrent && !occupied.has(normalizedCurrent)) {
    return normalizedCurrent
  }

  if (!occupied.has('Alt+F')) return 'Alt+F'
  if (!occupied.has('Alt+Shift+F')) return 'Alt+Shift+F'
  return ''
}


function sanitizePromptBindings(bindings = []) {
  if (!Array.isArray(bindings)) {
    return {
      value: [],
      changed: true
    }
  }

  let changed = false
  const nextBindings = []

  bindings.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      changed = true
      return
    }

    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `prompt-${index}`
    const promptKey = typeof item.promptKey === 'string' ? item.promptKey.trim() : ''
    const accelerator = typeof item.accelerator === 'string' ? item.accelerator.trim() : ''
    const enabled = item.enabled !== false

    if (!promptKey || !accelerator) {
      changed = true
      return
    }

    if (id !== item.id || promptKey !== item.promptKey || accelerator !== item.accelerator || enabled !== item.enabled) {
      changed = true
    }

    nextBindings.push({
      id,
      promptKey,
      accelerator,
      enabled
    })
  })

  if (nextBindings.length !== bindings.length) {
    changed = true
  }

  return {
    value: nextBindings,
    changed
  }
}

function splitConfigForStorage(fullConfig) {
  const source = deepClone(fullConfig || {})
  const { prompts, providers, mcpServers, tasks, ...restOfConfig } = source
  const remoteSplit = splitLocalRemoteSettings(restOfConfig, defaultConfig.config.remote)
  const sharedRestOfConfig = remoteSplit.sharedConfig

  const localConfigPart = {
    skillPath: sharedRestOfConfig.skillPath || '',
    localChatPath: sharedRestOfConfig?.webdav?.localChatPath || '',
    // Remote listener addresses are machine-local. Device/TLS secrets live in the
    // remote gateway's encrypted storage and are never represented in config.
    remote: remoteSplit.remote
  }

  delete sharedRestOfConfig.skillPath
  if (sharedRestOfConfig.webdav && typeof sharedRestOfConfig.webdav === 'object') {
    delete sharedRestOfConfig.webdav.localChatPath
  }

  return {
    baseConfigPart: { config: sharedRestOfConfig },
    promptsPart: ensureObject(prompts, {}),
    providersPart: ensureObject(providers, {}),
    mcpServersPart: ensureObject(mcpServers, {}),
    tasksPart: serializeTasksForSharedStorage(tasks),
    localConfigPart
  }
}

function getBuiltinServers() {
  return getBuiltinMcpServers()
}

function checkConfig(inputConfig) {
  const config = ensureObject(deepClone(inputConfig), {})
  let changed = false

  if (config.version !== CURRENT_CONFIG_VERSION) {
    config.version = CURRENT_CONFIG_VERSION
    changed = true
  }

  const obsoleteKeys = [
    'window_width',
    'window_height',
    'stream',
    'autoCloseOnBlur',
    'isAlwaysOnTop',
    'inputLayout',
    'tool_list',
    'promptOrder',
    'ModelsListByUser',
    'apiUrl',
    'apiKey',
    'modelList',
    'modelSelect',
    'activeProviderId',
    'showNotification'
  ]

  for (const key of obsoleteKeys) {
    if (config[key] !== undefined) {
      delete config[key]
      changed = true
    }
  }


  if (config.mcpServers && typeof config.mcpServers === 'object') {
    for (const server of Object.values(config.mcpServers)) {
      if (!server || typeof server !== 'object') continue
      const normalizedTimeout = normalizeMcpTimeoutSeconds(server.timeoutSeconds)
      if (server.timeoutSeconds !== normalizedTimeout) {
        server.timeoutSeconds = normalizedTimeout
        changed = true
      }
    }
  }

  if (config.providers && typeof config.providers === 'object') {
    for (const provider of Object.values(config.providers)) {
      if (provider && typeof provider === 'object' && provider.apiType === 'codex') {
        provider.apiType = 'responses'
        changed = true
      }
    }
  }

const rootDefaults = {
    defaultTaskModel: '',
    defaultSuperiorModel: '',
    defaultFastModel: '',
    tasks: {},
    providers: { ...defaultConfig.config.providers },
    providerOrder: [...defaultConfig.config.providerOrder],
    providerFolders: {},
    prompts: deepClone(defaultConfig.config.prompts),
    mcpServers: {},
    tags: {},
    language: 'zh',
    skipLineBreak: false,
    CtrlEnterToSend: false,
    isDarkMode: false,
    themeMode: 'system',
    fix_position: false,
    isAlwaysOnTop_global: true,
    autoCloseOnBlur_global: true,
    autoSaveChat_global: false,
    networkProxy: {
      enabled: false,
      server: '',
      bypassRules: '<local>'
    },
    // Remote v2 listens only when the user explicitly enables it in Desktop.
    // Secrets/paired-device keys are stored separately by the gateway and never in this config.
    remote: {
      enabled: false,
      host: '0.0.0.0',
      port: 17860,
      publicEndpoint: ''
    },
    zoom: 1,
    fastWindowPosition: null,
    voiceList: [...defaultConfig.config.voiceList],
    desktop: {
      closeToTray: true,
      shortcuts: {
        mainToggle: 'Ctrl+Space',
        quickSummon: 'Alt+A',
        appendFollowUp: 'Alt+S',
        toggleFocusedWindowAutoClose: 'Alt+F',
        promptBindings: []
      },
      profile: {
        nickname: 'User',
        avatar: ''
      },
      guide: {
        quickStartOpened: false
      },
      quickAssistantUsage: {
        activeDates: [],
        prompts: {}
      }
    },
    settingsCardOrder: ['general', 'desktop', 'networkProxy', 'voice', 'data', 'webdav'],
    settingsCardCollapsed: {
      general: false,
      desktop: false,
      networkProxy: false,
      voice: false,
      data: false,
      webdav: false
    },
    webdav: {
      url: '',
      username: '',
      password: '',
      path: '/anywhere',
      data_path: '/anywhere_data',
      localChatPath: ''
    },
    skillPath: ''
  }

  for (const [key, value] of Object.entries(rootDefaults)) {
    if (config[key] === undefined) {
      config[key] = deepClone(value)
      changed = true
    }
  }


  try {
    const normalizedNetworkProxy = normalizeNetworkProxyConfig(config.networkProxy)
    if (JSON.stringify(config.networkProxy) !== JSON.stringify(normalizedNetworkProxy)) {
      config.networkProxy = normalizedNetworkProxy
      changed = true
    }
  } catch {
    config.networkProxy = deepClone(rootDefaults.networkProxy)
    changed = true
  }

  try {
    const normalizedRemote = sanitizeRemoteSettingsForConfig(config.remote)
    if (JSON.stringify(config.remote) !== JSON.stringify(normalizedRemote)) {
      config.remote = normalizedRemote
      changed = true
    }
  } catch {
    config.remote = deepClone(rootDefaults.remote)
    changed = true
  }

  config.providers = ensureObject(config.providers, deepClone(defaultConfig.config.providers))
  config.prompts = ensureObject(config.prompts, deepClone(defaultConfig.config.prompts))
  config.mcpServers = ensureObject(config.mcpServers, {})
  config.tasks = ensureObject(config.tasks, {})
  config.providerFolders = ensureObject(config.providerFolders, {})
  config.tags = ensureObject(config.tags, {})

  // 为历史/缺失 headers 字段的服务商补齐空请求头配置
  for (const providerId of Object.keys(config.providers)) {
    const provider = config.providers[providerId]
    if (provider && typeof provider === 'object' && !Array.isArray(provider)) {
      if (!provider.headers || typeof provider.headers !== 'object' || Array.isArray(provider.headers)) {
        provider.headers = {}
        changed = true
      }
      const normalizedRetryCount = Number.isInteger(provider.retryCount)
        ? Math.min(Math.max(provider.retryCount, 0), 10)
        : 3
      if (provider.retryCount !== normalizedRetryCount) {
        provider.retryCount = normalizedRetryCount
        changed = true
      }
    }
  }

  if (typeof config.defaultTaskModel !== 'string') {
    config.defaultTaskModel = ''
    changed = true
  }

  if (typeof config.themeMode !== 'string' || !['system', 'dark', 'light'].includes(config.themeMode)) {
    config.themeMode = config.isDarkMode === true ? 'dark' : config.isDarkMode === false ? 'light' : 'system'
    changed = true
  }


  if (typeof config.defaultSuperiorModel !== 'string') {
    config.defaultSuperiorModel = ''
    changed = true
  }

  if (typeof config.defaultFastModel !== 'string') {
    config.defaultFastModel = ''
    changed = true
  }

  if (config.defaultTaskModel && !isValidProviderModelKey(config, config.defaultTaskModel)) {
    config.defaultTaskModel = ''
    changed = true
  }

  if (config.defaultSuperiorModel && !isValidProviderModelKey(config, config.defaultSuperiorModel)) {
    config.defaultSuperiorModel = ''
    changed = true
  }

  if (config.defaultFastModel && !isValidProviderModelKey(config, config.defaultFastModel)) {
    config.defaultFastModel = ''
    changed = true
  }



  if (typeof config.autoSaveChat_global !== 'boolean') {
    config.autoSaveChat_global = false
    changed = true
  }

  for (const [promptKey, promptConfig] of Object.entries(config.prompts)) {
    if (!promptConfig || typeof promptConfig !== 'object' || Array.isArray(promptConfig)) {
      config.prompts[promptKey] = deepClone(defaultConfig.config.prompts.AI)
      changed = true
      continue
    }

    if (typeof promptConfig.autoSaveChat !== 'boolean') {
      promptConfig.autoSaveChat = false
      changed = true
    }

    if (typeof promptConfig.autoSaveProjectId !== 'string') {
      promptConfig.autoSaveProjectId = ''
      changed = true
    }
  }



  for (const [taskId, taskConfig] of Object.entries(config.tasks)) {
    if (!taskConfig || typeof taskConfig !== 'object' || Array.isArray(taskConfig)) {
      delete config.tasks[taskId]
      changed = true
      continue
    }

    if (typeof taskConfig.autoSaveProjectId !== 'string') {
      taskConfig.autoSaveProjectId = ''
      changed = true
    }
  }


if (!Array.isArray(config.providerOrder) || config.providerOrder.length === 0) {
    config.providerOrder = Object.keys(config.providers)
    changed = true
  }

  if (!config.webdav || typeof config.webdav !== 'object') {
    config.webdav = deepClone(rootDefaults.webdav)
    changed = true
  } else {
    if (config.webdav.dataPath && !config.webdav.data_path) {
      config.webdav.data_path = config.webdav.dataPath
      delete config.webdav.dataPath
      changed = true
    }

    const webdavDefaults = {
      url: '',
      username: '',
      password: '',
      path: '/anywhere',
      data_path: '/anywhere_data',
      localChatPath: ''
    }

    for (const [key, value] of Object.entries(webdavDefaults)) {
      if (config.webdav[key] === undefined) {
        config.webdav[key] = value
        changed = true
      }
    }
  }

  if (!config.settingsCardOrder || !Array.isArray(config.settingsCardOrder)) {
    config.settingsCardOrder = ['general', 'desktop', 'networkProxy', 'voice', 'data', 'webdav']
    changed = true
  }

  if (!config.desktop || typeof config.desktop !== 'object') {
    config.desktop = deepClone(rootDefaults.desktop)
    changed = true
  } else {
    if (typeof config.desktop.closeToTray !== 'boolean') {
      config.desktop.closeToTray = true
      changed = true
    }
    if (!config.desktop.shortcuts || typeof config.desktop.shortcuts !== 'object') {
      config.desktop.shortcuts = deepClone(rootDefaults.desktop.shortcuts)
      changed = true
    } else {
      if (typeof config.desktop.shortcuts.mainToggle !== 'string' || !config.desktop.shortcuts.mainToggle.trim()) {
        config.desktop.shortcuts.mainToggle = 'Ctrl+Space'
        changed = true
      }
      if (typeof config.desktop.shortcuts.quickSummon !== 'string' || !config.desktop.shortcuts.quickSummon.trim()) {
        config.desktop.shortcuts.quickSummon = 'Alt+A'
        changed = true
      }
      if (typeof config.desktop.shortcuts.appendFollowUp !== 'string' || !config.desktop.shortcuts.appendFollowUp.trim()) {
        config.desktop.shortcuts.appendFollowUp = 'Alt+S'
        changed = true
      }

      if (typeof config.desktop.shortcuts.toggleFocusedWindowAutoClose !== 'string') {
        config.desktop.shortcuts.toggleFocusedWindowAutoClose = resolveToggleFocusedWindowAutoCloseFallbackShortcut(config.desktop.shortcuts)
        changed = true
      } else {
        const normalizedToggleShortcut = config.desktop.shortcuts.toggleFocusedWindowAutoClose.trim()
        const resolvedToggleShortcut = resolveToggleFocusedWindowAutoCloseFallbackShortcut(
          config.desktop.shortcuts,
          normalizedToggleShortcut
        )
        if (config.desktop.shortcuts.toggleFocusedWindowAutoClose !== resolvedToggleShortcut) {
          config.desktop.shortcuts.toggleFocusedWindowAutoClose = resolvedToggleShortcut
          changed = true
        }
      }
      const sanitizedPromptBindings = sanitizePromptBindings(config.desktop.shortcuts.promptBindings)
      config.desktop.shortcuts.promptBindings = sanitizedPromptBindings.value
      if (sanitizedPromptBindings.changed) {
        changed = true
      }
    }

    if (!config.desktop.profile || typeof config.desktop.profile !== 'object') {
      config.desktop.profile = deepClone(rootDefaults.desktop.profile)
      changed = true
    } else {
      if (typeof config.desktop.profile.nickname !== 'string') {
        config.desktop.profile.nickname = rootDefaults.desktop.profile.nickname
        changed = true
      } else {
        const normalizedNickname = config.desktop.profile.nickname.trim().slice(0, 12)
        if (config.desktop.profile.nickname !== normalizedNickname) {
          config.desktop.profile.nickname = normalizedNickname
          changed = true
        }
        if (!config.desktop.profile.nickname) {
          config.desktop.profile.nickname = rootDefaults.desktop.profile.nickname
          changed = true
        }
      }

      if (typeof config.desktop.profile.avatar !== 'string') {
        config.desktop.profile.avatar = rootDefaults.desktop.profile.avatar
        changed = true
      }
    }

    if (!config.desktop.quickAssistantUsage || typeof config.desktop.quickAssistantUsage !== 'object' || Array.isArray(config.desktop.quickAssistantUsage)) {
      config.desktop.quickAssistantUsage = deepClone(rootDefaults.desktop.quickAssistantUsage)
      changed = true
    }


    if (!config.desktop.guide || typeof config.desktop.guide !== 'object') {
      config.desktop.guide = {
        quickStartOpened: true
      }
      changed = true
    } else if (typeof config.desktop.guide.quickStartOpened !== 'boolean') {
      config.desktop.guide.quickStartOpened = rootDefaults.desktop.guide.quickStartOpened
      changed = true
    }
  }

  if (!config.settingsCardCollapsed || typeof config.settingsCardCollapsed !== 'object') {
    config.settingsCardCollapsed = {
      general: false,
      desktop: false,
      voice: false,
      data: false,
      webdav: false
    }
    changed = true
  }

  for (const [cardKey, cardValue] of Object.entries(rootDefaults.settingsCardCollapsed)) {
    if (typeof config.settingsCardCollapsed[cardKey] !== 'boolean') {
      config.settingsCardCollapsed[cardKey] = cardValue
      changed = true
    }
  }

  for (const promptConfig of Object.values(config.prompts)) {
    if (!promptConfig || typeof promptConfig !== 'object' || Array.isArray(promptConfig)) continue

    if (typeof promptConfig.model !== 'string') {
      promptConfig.model = ''
      changed = true
    }

    // 空模型表示智能体不绑定专属模型，运行时再回退到默认模型/首个可用模型；
    // 这里只修复“非空但已失效”的旧模型配置。
    if (promptConfig.model && !isValidProviderModelKey(config, promptConfig.model)) {
      const resolvedPromptModel = resolveDefaultAssistantModel(config)
      if (promptConfig.model !== resolvedPromptModel) {
        promptConfig.model = resolvedPromptModel
        changed = true
      }
    }
  }

  const builtinServers = getBuiltinServers()
  if (builtinServers && typeof builtinServers === 'object') {
    const mergedMcpServers = { ...config.mcpServers }
    for (const [id, server] of Object.entries(builtinServers)) {
      if (mergedMcpServers[id]) {
        mergedMcpServers[id] = {
          ...server,
          isActive: mergedMcpServers[id].isActive,
          isPersistent: mergedMcpServers[id].isPersistent
        }
      } else {
        mergedMcpServers[id] = server
        changed = true
      }
    }
    config.mcpServers = mergedMcpServers
  }

  return { config, changed }
}

async function readDocData(docId, fallback) {
  const result = await dbGet(docId)
  if (!result?.ok || !result.doc) {
    return deepClone(fallback)
  }

  const docData = result.doc.data
  if (docData === undefined || docData === null) {
    return deepClone(fallback)
  }

  return deepClone(docData)
}

const confirmedDocumentWrites = new Map()
async function writeDocData(docId, data) {
  const existing = await dbGet(docId)
  // Configuration saves usually affect one document, not every split document.
  if (existing?.ok && confirmedDocumentWrites.get(docId) === existing.doc?._rev && JSON.stringify(existing.doc?.data) === JSON.stringify(data)) return {ok: true, skipped: true, doc: existing.doc}
  const nextDoc = {
    _id: docId,
    data: deepClone(data)
  }

  if (existing?.ok && existing.doc?._rev) {
    nextDoc._rev = existing.doc._rev
  }

  const result = await dbPut(nextDoc)
  if (result?.ok) confirmedDocumentWrites.set(docId, result.rev)
  return result
}

function parseKeyPath(keyPath) {
  if (typeof keyPath !== 'string' || !keyPath.trim()) {
    throw new Error('[data] keyPath is required')
  }
  return keyPath.trim().split('.').filter(Boolean)
}

function setByPath(target, pathParts, value) {
  let current = target
  for (let i = 0; i < pathParts.length - 1; i += 1) {
    const part = pathParts[i]
    if (!current[part] || typeof current[part] !== 'object') {
      current[part] = {}
    }
    current = current[part]
  }
  current[pathParts[pathParts.length - 1]] = value
}

async function ensureConfigDocsIfMissing() {
  const split = splitConfigForStorage(defaultConfig.config)

  await createDocIfMissing(CONFIG_DOC_ID, split.baseConfigPart)
  await createDocIfMissing(PROMPTS_DOC_ID, split.promptsPart)
  await createDocIfMissing(PROVIDERS_DOC_ID, split.providersPart)
  await createDocIfMissing(MCP_SERVERS_DOC_ID, split.mcpServersPart)
  await createDocIfMissing(TASKS_DOC_ID, split.tasksPart)
  await createDocIfMissing(getLocalConfigId(), split.localConfigPart)
}



function normalizeMcpTimeoutSeconds(timeoutSeconds, fallbackSeconds = DEFAULT_MCP_TIMEOUT_SECONDS) {
  const numericValue = Number(timeoutSeconds)
  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    return fallbackSeconds
  }
  return numericValue
}

async function readStoredConfigSnapshot() {
  await ensureConfigDocsIfMissing()

  const baseConfigPart = await readDocData(CONFIG_DOC_ID, { config: {} })
  const promptsPart = await readDocData(PROMPTS_DOC_ID, deepClone(defaultConfig.config.prompts))
  const providersPart = await readDocData(PROVIDERS_DOC_ID, deepClone(defaultConfig.config.providers))
  const mcpServersPart = await readDocData(MCP_SERVERS_DOC_ID, {})
  const tasksPart = await readDocData(TASKS_DOC_ID, {})
  const localPart = await readDocData(getLocalConfigId(), {
    skillPath: '',
    localChatPath: '',
    remote: deepClone(defaultConfig.config.remote)
  })

  const mergedConfig = mergeLocalRemoteSettings(
    ensureObject(baseConfigPart.config, {}),
    localPart,
    defaultConfig.config.remote
  )
  mergedConfig.prompts = ensureObject(promptsPart, deepClone(defaultConfig.config.prompts))
  mergedConfig.providers = ensureObject(providersPart, deepClone(defaultConfig.config.providers))
  mergedConfig.mcpServers = ensureObject(mcpServersPart, {})
  mergedConfig.tasks = ensureObject(tasksPart, {})

  const taskDeviceReconcile = reconcileTaskDeviceStates(mergedConfig.tasks)
  const sharedTasks = serializeTasksForSharedStorage(mergedConfig.tasks)
  if (taskDeviceReconcile.changed || JSON.stringify(tasksPart) !== JSON.stringify(sharedTasks)) {
    await writeDocData(TASKS_DOC_ID, sharedTasks)
  }
  mergedConfig.skillPath = typeof localPart.skillPath === 'string' ? localPart.skillPath : ''

  if (!mergedConfig.webdav || typeof mergedConfig.webdav !== 'object') {
    mergedConfig.webdav = {}
  }

  mergedConfig.webdav.localChatPath =
    typeof localPart.localChatPath === 'string' ? localPart.localChatPath : ''

  if (mergedConfig.mcpServers && typeof mergedConfig.mcpServers === 'object') {
    Object.values(mergedConfig.mcpServers).forEach((server) => {
      if (!server || typeof server !== 'object') return
      server.timeoutSeconds = normalizeMcpTimeoutSeconds(server.timeoutSeconds)
    })
  }

  return mergedConfig
}

function sanitizeConfigForStorage(incomingConfig = {}) {
  const plainConfig = deepClone(ensureObject(incomingConfig, {}))

  if (plainConfig.mcpServers && typeof plainConfig.mcpServers === 'object') {
    const serverToSave = {}
    const builtinIds = Object.keys(getBuiltinServers())

    for (const [id, server] of Object.entries(plainConfig.mcpServers)) {
      if (server?.type === 'builtin' || builtinIds.includes(id)) {
        serverToSave[id] = {
          id: server?.id || id,
          type: 'builtin',
          name: server?.name || id,
          isActive: Boolean(server?.isActive),
          isPersistent: Boolean(server?.isPersistent),
          timeoutSeconds: (() => {
            const numericTimeout = Number(server?.timeoutSeconds)
            return Number.isFinite(numericTimeout) && numericTimeout > 0
              ? numericTimeout
              : DEFAULT_MCP_TIMEOUT_SECONDS
          })()
        }
      } else {
        serverToSave[id] = deepClone(server)
      }
    }

    plainConfig.mcpServers = serverToSave
  }

  return plainConfig
}

async function persistConfigSnapshot(config, options = {}) {
  const plainConfig = sanitizeConfigForStorage(config)
  const previousMcpServers = ensureObject(options.previousMcpServers, {})
  const skipNotify = options.notify === false
  const skipCachePrune = options.pruneCaches === false
  const split = splitConfigForStorage(plainConfig)

  await Promise.all([
    writeDocData(CONFIG_DOC_ID, split.baseConfigPart),
    writeDocData(PROMPTS_DOC_ID, split.promptsPart),
    writeDocData(PROVIDERS_DOC_ID, split.providersPart),
    writeDocData(MCP_SERVERS_DOC_ID, split.mcpServersPart),
    writeDocData(TASKS_DOC_ID, split.tasksPart),
    writeDocData(getLocalConfigId(), split.localConfigPart)
  ])

  let mcpPruneResult = null
  if (!skipCachePrune) {
    [mcpPruneResult] = await Promise.all([
      pruneMcpToolCache(plainConfig, previousMcpServers),
      pruneBackgroundImageCache(plainConfig)
    ])
  }

  if (mcpPruneResult?.changed) {
    for (const serverId of mcpPruneResult.affectedServerIds || []) {
      emitWindowChannel('window:mcpCacheUpdated', {
        serverId,
        reason: 'config-pruned',
        emitReloadSuggested: false
      })
      emitWindowChannel('mcp-cache-updated', {
        serverId,
        reason: 'config-pruned',
        emitReloadSuggested: false
      })
    }
  }


  reconcileTaskDeviceStates(plainConfig.tasks)

  if (!skipNotify) {
    await notifyConfigUpdated(plainConfig)
  }

  return {
    success: true,
    config: deepClone(plainConfig)
  }
}


export async function getConfig() {
  const storedConfig = await readStoredConfigSnapshot()
  const previousMcpServers =
    storedConfig?.mcpServers && typeof storedConfig.mcpServers === 'object' ? deepClone(storedConfig.mcpServers) : {}
  const { config: checkedConfig, changed } = checkConfig(storedConfig)

  if (changed) {
    await persistConfigSnapshot(checkedConfig, {
      previousMcpServers
    })
  }

  if (!workspaceRevisionsReady()) updateConfigurationRevisions(checkedConfig)
  return {
    config: deepClone(checkedConfig)
  }
}

export async function saveSetting(keyPath, value) {
  await ensureConfigDocsIfMissing()

  let normalizedValue = deepClone(value)


  if (keyPath === 'networkProxy') {
    try {
      normalizedValue = normalizeNetworkProxyConfig(normalizedValue)
    } catch (error) {
      return {
        success: false,
        message: error?.message || 'network_proxy_server_invalid'
      }
    }
  }

  if (keyPath === 'skillPath' || keyPath === 'webdav.localChatPath' || keyPath === 'remote') {
    const localDoc = await readDocData(getLocalConfigId(), {
      skillPath: '',
      localChatPath: '',
      remote: deepClone(defaultConfig.config.remote)
    })

    if (keyPath === 'skillPath') {
      localDoc.skillPath = normalizedValue || ''
    } else if (keyPath === 'webdav.localChatPath') {
      localDoc.localChatPath = normalizedValue || ''
    } else {
      try {
        localDoc.remote = sanitizeRemoteSettingsForConfig(normalizedValue)
      } catch (error) {
        return {
          success: false,
          message: error?.message || 'remote_config_invalid'
        }
      }
    }

    const writeResult = await writeDocData(getLocalConfigId(), localDoc)
    if (writeResult?.ok) {
      await notifyConfigUpdated()
    }
    return {
      success: Boolean(writeResult?.ok),
      message: writeResult?.ok ? '' : writeResult?.message || 'save local setting failed'
    }
  }

  const pathParts = parseKeyPath(keyPath)
  const rootKey = pathParts[0]

  if (rootKey === 'prompts' || rootKey === 'providers' || rootKey === 'mcpServers' || rootKey === 'tasks') {
    const docIdMap = {
      prompts: PROMPTS_DOC_ID,
      providers: PROVIDERS_DOC_ID,
      mcpServers: MCP_SERVERS_DOC_ID,
      tasks: TASKS_DOC_ID
    }

    const docId = docIdMap[rootKey]
    const docData = await readDocData(docId, {})

    if (pathParts.length < 3) {
      return {
        success: false,
        message: `invalid keyPath for ${rootKey}: ${keyPath}`
      }
    }

    const [, objectKey, ...rest] = pathParts
    if (!docData[objectKey] || typeof docData[objectKey] !== 'object') {
      docData[objectKey] = {}
    }

    setByPath(docData[objectKey], rest, normalizedValue)
    const writeResult = await writeDocData(docId, docData)
    if (writeResult?.ok) {
      await notifyConfigUpdated()
    }

    return {
      success: Boolean(writeResult?.ok),
      message: writeResult?.ok ? '' : writeResult?.message || 'save setting failed'
    }
  }

  const configDocData = await readDocData(CONFIG_DOC_ID, { config: {} })
  const configRoot = ensureObject(configDocData.config, {})
  setByPath(configRoot, pathParts, normalizedValue)
  configDocData.config = configRoot

  const writeResult = await writeDocData(CONFIG_DOC_ID, configDocData)
  if (writeResult?.ok) {
    await notifyConfigUpdated()
  }

  return {
    success: Boolean(writeResult?.ok),
    message: writeResult?.ok ? '' : writeResult?.message || 'save setting failed'
  }
}

export async function updateConfigWithoutFeatures(newConfig) {
  const source = ensureObject(newConfig, {})
  const incomingConfig = ensureObject(source.config, {})
  const storedConfig = await readStoredConfigSnapshot()
  const previousMcpServers =
    storedConfig?.mcpServers && typeof storedConfig.mcpServers === 'object' ? deepClone(storedConfig.mcpServers) : {}
  // Remote listener settings are local-machine-only and must not be overwritten by
  // normal full-config saves or imported/shared config snapshots.
  const nextConfig = preserveLocalRemoteSettings(
    incomingConfig,
    storedConfig,
    defaultConfig.config.remote
  )

  return persistConfigSnapshot(nextConfig, {
    previousMcpServers
  })
}

export async function updateConfig(newConfig) {
  return updateConfigWithoutFeatures(newConfig)
}

export async function restoreImportedConfig(importedConfig = {}) {
  const importedRoot = ensureObject(deepClone(importedConfig), {})
  const currentResult = await getConfig()
  const currentConfig = ensureObject(currentResult?.config, {})

  restoreTaskDeviceStates(importedRoot.tasks, currentConfig.tasks)
  const mergedConfig = {
    ...currentConfig,
    ...importedRoot
  }

  if (Object.prototype.hasOwnProperty.call(importedRoot, 'desktop')) {
    mergedConfig.desktop = importedRoot.desktop
  } else {
    mergedConfig.desktop = deepClone(currentConfig.desktop)
  }

  if (Object.prototype.hasOwnProperty.call(importedRoot, 'settingsCardOrder')) {
    mergedConfig.settingsCardOrder = importedRoot.settingsCardOrder
  } else {
    mergedConfig.settingsCardOrder = deepClone(currentConfig.settingsCardOrder)
  }

  if (Object.prototype.hasOwnProperty.call(importedRoot, 'settingsCardCollapsed')) {
    mergedConfig.settingsCardCollapsed = importedRoot.settingsCardCollapsed
  } else {
    mergedConfig.settingsCardCollapsed = deepClone(currentConfig.settingsCardCollapsed)
  }

  if (!Object.prototype.hasOwnProperty.call(importedRoot, 'skillPath')) {
    mergedConfig.skillPath = currentConfig.skillPath
  }

  if (
    Object.prototype.hasOwnProperty.call(importedRoot, 'webdav') &&
    importedRoot.webdav &&
    typeof importedRoot.webdav === 'object' &&
    !Array.isArray(importedRoot.webdav)
  ) {
    mergedConfig.webdav = {
      ...(currentConfig.webdav && typeof currentConfig.webdav === 'object' ? currentConfig.webdav : {}),
      ...importedRoot.webdav
    }
  }

  if (
    !importedRoot.webdav ||
    typeof importedRoot.webdav !== 'object' ||
    Array.isArray(importedRoot.webdav) ||
    !Object.prototype.hasOwnProperty.call(importedRoot.webdav, 'localChatPath')
  ) {
    if (!mergedConfig.webdav || typeof mergedConfig.webdav !== 'object' || Array.isArray(mergedConfig.webdav)) {
      mergedConfig.webdav = {}
    }
    mergedConfig.webdav.localChatPath = currentConfig?.webdav?.localChatPath || ''
  }

  return updateConfigWithoutFeatures({ config: mergedConfig })
}

export async function exportMemoryData() {
  const result = await dbAllDocs({ includeDocs: true })
  const rows = Array.isArray(result?.rows) ? result.rows : []

  return rows
    .map((row) => row?.doc)
    .filter((doc) => doc && typeof doc._id === 'string' && doc._id.startsWith('anywhere_mem_'))
    .map((doc) => deepClone(doc))
}

// Keep timestamps beside data, not in the public serverId -> tools[] map.
export async function getMcpCacheSnapshot(configs = {}) {
  const { doc } = await dbGet('mcp_tools_cache')
  const tools = doc?.data || {}
  const checked = doc?.checked || {}
  for (const [id, config] of Object.entries(configs)) {
    const fingerprint = doc?.sources?.[id]
    if (fingerprint && fingerprint !== mcpSource(config)) {
      delete tools[id]
      delete checked[id]
    }
  }
  return { tools, checked }
}

function mcpSource(config) {
  return crypto.createHash('sha256').update(buildMcpCacheConfigSignature(config)).digest('hex')
}

export async function getMcpToolCache() {
  const result = await dbGet('mcp_tools_cache')
  if (!result?.ok || !result.doc) {
    return {}
  }

  const cache = result.doc?.data
  if (!cache || typeof cache !== 'object') {
    return {}
  }

  return deepClone(cache)
}

// Serialize merging writes, including creation of the first cache document (no _rev yet).
let cacheWrites = Promise.resolve()
export function saveMcpToolCache(serverId, tools = [], options = {}) {
  const write = cacheWrites.then(() => persistMcpTools(serverId, tools, options))
  cacheWrites = write.catch(() => {})
  return write
}

async function persistMcpTools(serverId, tools, options) {
  if (typeof serverId !== 'string' || !serverId.trim()) {
    throw new Error('[data] serverId is required')
  }

  const normalizedId = serverId.trim()
  const normalizedTools = Array.isArray(tools) ? deepClone(tools) : []
  const emitEvent = options?.emitEvent !== false
  const reason = typeof options?.reason === 'string' && options.reason.trim()
    ? options.reason.trim()
    : 'manual'
  const maxRetries = Number.isInteger(options?.maxRetries) && options.maxRetries > 0
    ? options.maxRetries
    : 3

  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    if (options.config && options.config.transport !== 'builtin') {
      const saved = (await readDocData(MCP_SERVERS_DOC_ID, {}))[normalizedId]
      if (!saved || saved.isActive === false ||
          buildMcpCacheConfigSignature(saved) !== buildMcpCacheConfigSignature(options.config)) {
        return { success: false, skipped: true }
      }
    }
    const existing = await dbGet('mcp_tools_cache')
    options?.signal?.throwIfAborted()
    const latestData = existing?.ok && existing.doc?.data && typeof existing.doc.data === 'object'
      ? deepClone(existing.doc.data)
      : {}
    const previousTools = latestData[normalizedId]
    const checked = { ...existing.doc?.checked }
    const sources = { ...existing.doc?.sources }
    const source = options.config ? mcpSource(options.config) : null
    if (source && sources[normalizedId] && sources[normalizedId] !== source) delete checked[normalizedId]
    if (options.discovered && source) sources[normalizedId] = source
    if (options.discovered && !source) delete sources[normalizedId]
    const previousCheck = checked[normalizedId] || 0
    if (previousTools && options.config && options.previousCheck !== undefined && previousCheck !== options.previousCheck) {
      return { success: true, skipped: true, tools: previousTools, checkedAt: previousCheck }
    }
    if (options.config && Array.isArray(previousTools)) {
      const enabled = new Map(previousTools.map(tool => [tool.name, tool.enabled !== false]))
      for (const tool of normalizedTools) {
        if (enabled.has(tool.name)) tool.enabled = enabled.get(tool.name)
      }
    }
    if (options.discovered) checked[normalizedId] = Date.now()

    let isSame = false
    try {
      isSame = JSON.stringify(previousTools ?? []) === JSON.stringify(normalizedTools)
    } catch {
      isSame = false
    }

    if (isSame && !options.discovered) {
      return {
        success: true,
        id: normalizedId,
        tools: normalizedTools,
        skipped: true,
        reason
      }
    }

    latestData[normalizedId] = normalizedTools
    const doc = {
      _id: 'mcp_tools_cache',
      checked,
      sources,
      data: latestData
    }

    if (existing?.ok && existing.doc?._rev) {
      doc._rev = existing.doc._rev
    }

    const putResult = await dbPut(doc)

    if (putResult?.ok) {
      if (emitEvent && (!isSame || reason === 'manual' && options.discovered)) {
        const payload = {
          serverId: normalizedId,
          reason,
          emitReloadSuggested: reason !== 'auto-bootstrap'
        }
        emitWindowChannel('window:mcpCacheUpdated', payload)
        emitWindowChannel('mcp-cache-updated', payload)
      }

      return {
        success: true,
        id: normalizedId,
        tools: normalizedTools,
        checkedAt: checked[normalizedId],
        reason
      }
    }

    const message = String(putResult?.message || putResult?.error || '').toLowerCase()
    const isConflict = message.includes('conflict') || message.includes('revision') || putResult?.name === 'conflict'

    if (!isConflict || attempt === maxRetries - 1) {
      return {
        success: false,
        id: normalizedId,
        tools: normalizedTools,
        reason,
        message: putResult?.message || putResult?.error || 'save mcp tool cache failed'
      }
    }
  }

  return {
    success: false,
    id: normalizedId,
    tools: normalizedTools,
    reason,
    message: 'save mcp tool cache retry exhausted'
  }
}






export function notifySkillsUpdated() {
  touchWorkspaceSkills()
  emitWindowChannel('window:skillsUpdated')
  emitWindowChannel('skills-updated')
}

export async function getUser() {
  const configResult = await getConfig()
  const config = configResult?.config && typeof configResult.config === 'object' ? configResult.config : {}
  const profile = config?.desktop?.profile && typeof config.desktop.profile === 'object'
    ? config.desktop.profile
    : {}

  const rawNickname = typeof profile.nickname === 'string' ? profile.nickname.trim() : ''
  const nickname = rawNickname.slice(0, 12) || 'User'
  const rawAvatar = typeof profile.avatar === 'string' ? profile.avatar.trim() : ''
  const avatar = rawAvatar || getResourceFileUrl('user.png')

  return {
    avatar,
    nickname
  }
}

export async function savePromptWindowSettings(promptKey, settings = {}) {  if (typeof promptKey !== 'string' || !promptKey.trim()) {
    const result = {
      success: false,
      message: 'promptKey is required'
    }    return result
  }

  const normalizedPromptKey = promptKey.trim()
  const nextSettings = safeClone(settings || {})
  const configResult = await getConfig()
  const currentFullConfig = configResult?.config && typeof configResult.config === 'object' ? configResult.config : {}

  if (!currentFullConfig.prompts || typeof currentFullConfig.prompts !== 'object') {
    currentFullConfig.prompts = {}
  }

  if (!currentFullConfig.prompts[normalizedPromptKey] || typeof currentFullConfig.prompts[normalizedPromptKey] !== 'object') {
    const result = {
      success: false,
      message: `Prompt '${normalizedPromptKey}' not found`
    }
    return result
  }

  currentFullConfig.prompts[normalizedPromptKey] = {
    ...currentFullConfig.prompts[normalizedPromptKey],
    ...nextSettings
  }

  await updateConfigWithoutFeatures({ config: currentFullConfig })

  const result = {
    success: true,
    message: ''
  }
  return result
}

export function getTaskDeviceIdentity() {
  return getCurrentTaskDevice()
}

export async function setTaskDeviceEnabled(taskId = '', enabled = false) {
  const normalizedTaskId = typeof taskId === 'string' ? taskId.trim() : ''
  if (!normalizedTaskId) throw new Error('task_id_required')

  const configResult = await getConfig()
  const config = ensureObject(configResult?.config, {})
  const task = config?.tasks?.[normalizedTaskId]
  if (!task || typeof task !== 'object') throw new Error('task_not_found')

  setCurrentTaskDeviceEnabled(task, enabled === true)
  if (task.enabled && task.triggerType !== 'script') task.lastRunTime = Date.now()
  return updateConfigWithoutFeatures({ config })
}

export async function removeTaskAppliedDevice(taskId = '', device = {}) {
  const normalizedTaskId = typeof taskId === 'string' ? taskId.trim() : ''
  if (!normalizedTaskId) throw new Error('task_id_required')

  const configResult = await getConfig()
  const config = ensureObject(configResult?.config, {})
  const task = config?.tasks?.[normalizedTaskId]
  if (!task || typeof task !== 'object') throw new Error('task_not_found')

  removeTaskAppliedDeviceEntry(task, device)
  return updateConfigWithoutFeatures({ config })
}


export function onTasksChanged(listener) {
  return onDocumentWrite(id => {
    if (id === TASKS_DOC_ID) listener()
  })
}

// dbGet already returns an isolated snapshot. Keep history out of the scheduler cache.
export async function getSchedulerTasks() {
  const result = await dbGet(TASKS_DOC_ID)
  if (result.error === 'not_found') return {}
  if (!result.ok || !result.doc?.data) throw new Error('task_snapshot_unavailable')
  const tasks = result.doc.data
  for (const [id, task] of Object.entries(tasks)) {
    if (!task || typeof task !== 'object' || Array.isArray(task)) {
      delete tasks[id]
      continue
    }
    delete task.history
    if (task.triggerType === 'script') {
      reconcileTaskDeviceState(task)
      // Keep just the fingerprint; the runner checks a fresh single-task snapshot.
      tasks[id] = { triggerType: 'script', enabled: task.enabled, scheduleRevision: scriptRevision(task) }
    } else {
      delete task.script
      delete task.description
    }
  }
  return tasks
}

// Both heartbeat editors share the normal task document and device grants.
export async function mutateBotTasks(change) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await dbGet(TASKS_DOC_ID)
    if (!existing?.ok) throw new Error('无法读取任务配置')
    const tasks = existing.doc.data
    reconcileTaskDeviceStates(tasks)
    change(tasks)
    const stored = serializeTasksForSharedStorage(tasks)
    const result = await dbPut({...existing.doc, data: stored})
    if (result.ok) {
      updateWorkspaceRevision('tasks', [stored])
      await notifyConfigUpdated()
      return
    }
    if (result.error !== 'conflict') break
  }
  throw new Error('任务配置保存失败，请刷新重试')
}

export async function getScriptTask(id) {
  const task = await getDocumentItem(TASKS_DOC_ID, id)
  if (!task || typeof task !== 'object') return null
  reconcileTaskDeviceState(task)
  return task
}

export async function isTaskDeleted(id) {
  const result = await dbGet(TASKS_DOC_ID)
  const tasks = result?.doc?.data
  return result?.ok === true && tasks && typeof tasks === 'object' && !Array.isArray(tasks) && !Object.hasOwn(tasks, id)
}

export async function recordTaskSchedulerRuns(updates = []) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await dbGet(TASKS_DOC_ID).then(result => result?.ok ? result.doc : null)
    if (!existing) return {success: true, skipped: true}
    const tasks = JSON.parse(JSON.stringify(existing.data || {}))
    for (const [id, update] of updates) {
      const task = tasks[id]
      if (!task || typeof task !== 'object') continue
      if (update.scriptRevision && (task.triggerType !== 'script' || scriptRevision(task) !== update.scriptRevision)) continue
      task.lastRunTime = update.lastRunTime
      task.lastRunSlotKey = update.lastRunSlotKey
      if (update.single && task.triggerType === 'single' && task.singleDate === update.singleDate && task.singleTime === update.singleTime) setCurrentTaskDeviceEnabled(task, false)
    }
    reconcileTaskDeviceStates(tasks)
    const stored = serializeTasksForSharedStorage(tasks)
    if (JSON.stringify(existing.data) === JSON.stringify(stored)) return {success: true, skipped: true}
    const result = await dbPut({...existing, data: stored})
    if (result?.ok) {
      updateWorkspaceRevision('tasks', [stored])
      await notifyConfigUpdated()
      return {success: true}
    }
    if (result?.name !== 'conflict' && result?.error !== 'conflict') throw new Error('task_scheduler_receipt_save_failed')
  }
  throw new Error('task_scheduler_receipt_conflict')
}

export async function addTaskHistory(taskId, logEntry) {
  if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('task_id_required')
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await dbGet(TASKS_DOC_ID).then(result => result?.ok ? result.doc : null)
    const tasks = JSON.parse(JSON.stringify(existing?.data || {}))
    const task = tasks[taskId]
    if (!task || typeof task !== 'object') throw new Error('task_not_found')
    const history = Array.isArray(task.history) ? task.history : []
    if (logEntry?.requestId && history.some(entry => entry.requestId === logEntry.requestId)) return {success: true, duplicate: true}
    task.history = [JSON.parse(JSON.stringify(logEntry)), ...history].slice(0, 50)
    const result = await dbPut({...existing, data: tasks})
    if (result?.ok) {
      updateWorkspaceRevision('tasks', [tasks])
      return {success: true, historyCount: task.history.length}
    }
    if (result?.name !== 'conflict' && result?.error !== 'conflict') throw new Error('task_history_save_failed')
  }
  throw new Error('task_history_conflict')
}

export async function getCachedBackgroundImage(url = '') {
  if (typeof url !== 'string' || !url.trim()) return null

  const cacheDoc = await readDocData(BACKGROUND_CACHE_DOC_ID, {})
  const hash = getBackgroundCacheHash(url)
  const fileName = cacheDoc?.[hash]
  if (!fileName) return null

  const filePath = path.join(await ensureBackgroundCacheDir(), fileName)

  try {
    return await fs.readFile(filePath)
  } catch {
    return null
  }
}

export async function cacheBackgroundImage(url = '') {
  if (typeof url !== 'string' || !url.trim()) {
    return {
      success: false,
      message: 'url is required'
    }
  }

  const response = await fetchWithProxy(url)
  if (!response.ok) {
    throw new Error(`Failed to fetch background image: ${response.status} ${response.statusText}`)
  }

  const arrayBuffer = await response.arrayBuffer()
  const buffer = Buffer.from(arrayBuffer)
  const contentType = response.headers.get('content-type') || 'image/png'
  const extensionMap = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/svg+xml': '.svg'
  }
  const ext = extensionMap[contentType.toLowerCase()] || '.img'
  const hash = getBackgroundCacheHash(url)
  const fileName = `${hash}${ext}`
  const cacheDir = await ensureBackgroundCacheDir()
  const filePath = path.join(cacheDir, fileName)
  await fs.writeFile(filePath, buffer)

  const cacheDoc = await readDocData(BACKGROUND_CACHE_DOC_ID, {})
  cacheDoc[hash] = fileName
  await writeDocData(BACKGROUND_CACHE_DOC_ID, cacheDoc)

  return {
    success: true,
    fileName,
    size: buffer.byteLength
  }
}

export async function importMemoryData(memories) {
  if (!Array.isArray(memories) || memories.length === 0) {
    return {
      success: true,
      imported: 0,
      skipped: 0
    }
  }

  let imported = 0
  let skipped = 0

  for (const mem of memories) {
    const memoryDoc = ensureObject(mem, null)
    if (!memoryDoc || typeof memoryDoc._id !== 'string' || !memoryDoc._id.startsWith('anywhere_mem_')) {
      skipped += 1
      continue
    }

    const existing = await dbGet(memoryDoc._id)
    const nextDoc = deepClone(memoryDoc)

    if (existing?.ok && existing.doc?._rev) {
      nextDoc._rev = existing.doc._rev
    } else {
      delete nextDoc._rev
    }

    const putResult = await dbPut(nextDoc)
    if (putResult?.ok) {
      imported += 1
    } else {
      skipped += 1
    }
  }

  return {
    success: true,
    imported,
    skipped
  }
}
