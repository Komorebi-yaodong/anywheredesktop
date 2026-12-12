import { contextBridge, webUtils } from 'electron'
import path from 'node:path'
import { electronAPI } from '@electron-toolkit/preload'

const defaultWindowType = 'main'
let windowType = defaultWindowType
let windowSenderId = 'main'


function toPlainPayload(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

function invokeOrThrow(channel, ...args) {
  return electronAPI.ipcRenderer.invoke(channel, ...args).then((result) => {
    if (result && typeof result === 'object' && result.ok === false) {
      const message =
        (result.error && typeof result.error === 'object' && result.error.message) ||
        (typeof result.error === 'string' ? result.error : '') ||
        `IPC invoke failed: ${channel}`
      throw new Error(message)
    }
    return result
  })
}


electronAPI.ipcRenderer.on('window:init', (_event, data = {}) => {
  if (typeof data.windowType === 'string' && data.windowType) {
    windowType = data.windowType
  }

  if (typeof data.senderId === 'string' && data.senderId) {
    windowSenderId = data.senderId
  }
})

const api = {
  platform: process.platform,
  arch: process.arch,

  appWindowType: defaultWindowType,
  openWindow: (type, payload = null) => electronAPI.ipcRenderer.invoke('window:open', type, payload),

  observeRemoteConversation: (conversationId = '') => electronAPI.ipcRenderer.invoke('conversation:observeRemote', { conversationId }),
  showMainWindow: () => electronAPI.ipcRenderer.invoke('window:showMain'),
  hideMainWindow: () => electronAPI.ipcRenderer.invoke('window:hideMain'),
  listWindows: (type = '') => electronAPI.ipcRenderer.invoke('window:list', type),
  emitWindowEvent: (input) => electronAPI.ipcRenderer.invoke('window:event:emit', input),
  onWindowEvent: (callback) => {
    if (typeof callback !== 'function') return
    electronAPI.ipcRenderer.on('window:event-bus', (_event, data) => callback(data))
  },
  onWindowCallback: (callback) => {
    if (typeof callback !== 'function') return
    const listener = (_event, data) => callback(data)
    electronAPI.ipcRenderer.on('window:callback', listener)
    return () => electronAPI.ipcRenderer.removeListener('window:callback', listener)
  },
  abortSignal: (token = '') => electronAPI.ipcRenderer.send('window:signal-abort', token),
  onWindowInit: (callback) => {
    if (typeof callback !== 'function') return
    electronAPI.ipcRenderer.on('window:init', (_event, data) => callback(data))
  },
  getWindowContext: () => ({
    appWindowType: windowType,
    senderId: windowSenderId
  }),
  
  getAppVersion: () => invokeOrThrow('app:getVersion'),
  // ===== Remote v2: management-only surface. No gateway/device private key is exposed. =====
  getRemoteStatus: () => invokeOrThrow('remote:getStatus'),

  saveAndConfigureRemote: (settings = {}) =>
    invokeOrThrow('remote:saveAndConfigure', toPlainPayload(settings) || {}),
  createRemotePairing: () => invokeOrThrow('remote:createPairing'),
  listRemoteDevices: () => invokeOrThrow('remote:listDevices'),

  listRemoteControlledSessions: (input = {}) => invokeOrThrow('remote:controlledSessions', toPlainPayload(input) || {}),
  takeoverRemoteConversation: (conversationId = '', confirmed = false) => invokeOrThrow('remote:takeoverOnDesktop', {conversationId, confirmed}),
  onRemoteSessionsChanged: (callback) => {
    const listener = () => callback?.()
    electronAPI.ipcRenderer.on('remote:sessions-changed', listener)
    return () => electronAPI.ipcRenderer.removeListener('remote:sessions-changed', listener)
  },
  renameRemoteDevice: (deviceId = '', displayName = '') =>
    invokeOrThrow('remote:renameDevice', deviceId, displayName),
  revokeRemoteDevice: (deviceId = '') => invokeOrThrow('remote:revokeDevice', deviceId),
  getRemoteAuditLog: () => invokeOrThrow('remote:getAuditLog'),
  onRemoteStatusChanged: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, payload) => callback(payload)
    electronAPI.ipcRenderer.on('remote:status-changed', listener)
    return () => electronAPI.ipcRenderer.removeListener('remote:status-changed', listener)
  },
  checkLatestVersion: () => electronAPI.ipcRenderer.invoke('app:checkLatestVersion'),
  getAppUpdateStatus: () => electronAPI.ipcRenderer.invoke('app:update:getStatus'),
  checkAppUpdate: () => electronAPI.ipcRenderer.invoke('app:update:check'),
  downloadAppUpdate: () => electronAPI.ipcRenderer.invoke('app:update:download'),
  startAppUpdate: () => electronAPI.ipcRenderer.invoke('app:update:download'),
  installAppUpdate: () => electronAPI.ipcRenderer.invoke('app:update:install'),
  clearAppUpdateCache: () => electronAPI.ipcRenderer.invoke('app:update:clearCache'),


getDroppedFilePath: (file) => {
    try {
      const resolvedPath = webUtils.getPathForFile(file)
      return resolvedPath || ''
    } catch {
      return ''
    }
  },

  copyText: (text) => electronAPI.ipcRenderer.invoke('system:clipboard:copyText', text),
  copyImage: (input) => electronAPI.ipcRenderer.invoke('system:clipboard:copyImage', input),
  readClipboardText: () => electronAPI.ipcRenderer.invoke('system:clipboard:readText'),
  readClipboardPayload: () => electronAPI.ipcRenderer.invoke('system:clipboard:readPayload'),
  captureSelectionPayload: () => electronAPI.ipcRenderer.invoke('system:clipboard:captureSelection'),
  showOpenDialog: (options) => electronAPI.ipcRenderer.invoke('system:dialog:open', options),
  showSaveDialog: (options) => electronAPI.ipcRenderer.invoke('system:dialog:save', options),
  shellOpenPath: (targetPath) => electronAPI.ipcRenderer.invoke('system:shell:openPath', targetPath),
  shellShowItemInFolder: (targetPath) =>
    electronAPI.ipcRenderer.invoke('system:shell:showItemInFolder', targetPath),
  shellOpenExternal: (url) => electronAPI.ipcRenderer.invoke('system:shell:openExternal', url),
  getDesktopSources: (options) => electronAPI.ipcRenderer.invoke('system:desktop:getSources', options),
  dbIsReady: () => electronAPI.ipcRenderer.invoke('db:isReady'),
  dbStats: () => electronAPI.ipcRenderer.invoke('db:stats'),
  dbGet: (id) => electronAPI.ipcRenderer.invoke('db:get', id),
  dbPut: (doc) => electronAPI.ipcRenderer.invoke('db:put', doc),
  dbRemove: (id, rev = '') => electronAPI.ipcRenderer.invoke('db:remove', id, rev),
  dbAllDocs: (options) => electronAPI.ipcRenderer.invoke('db:allDocs', options),
  dbBulkDocs: (docs) => electronAPI.ipcRenderer.invoke('db:bulkDocs', docs),
  dbPostAttachment: (input) => electronAPI.ipcRenderer.invoke('db:postAttachment', input),
  dbGetAttachment: (input) => electronAPI.ipcRenderer.invoke('db:getAttachment', input),
  dbStorageSetItem: (key, value) => electronAPI.ipcRenderer.invoke('dbStorage:setItem', key, value),
  dbStorageGetItem: (key, fallback = null) =>
    electronAPI.ipcRenderer.invoke('dbStorage:getItem', key, fallback),
  dbStorageRemoveItem: (key) => electronAPI.ipcRenderer.invoke('dbStorage:removeItem', key),
  dbStorageListKeys: () => electronAPI.ipcRenderer.invoke('dbStorage:listKeys'),
  getConfig: () => electronAPI.ipcRenderer.invoke('data:getConfig'),
  saveSetting: (keyPath, value) => electronAPI.ipcRenderer.invoke('data:saveSetting', keyPath, value),
  updateConfig: (nextConfig) => electronAPI.ipcRenderer.invoke('data:updateConfig', nextConfig),
  updateConfigWithoutFeatures: (nextConfig) =>
    electronAPI.ipcRenderer.invoke('data:updateConfigWithoutFeatures', nextConfig),
  restoreImportedConfig: (importedConfig) =>
    electronAPI.ipcRenderer.invoke('data:restoreImportedConfig', importedConfig),
  getTaskDeviceIdentity: () => electronAPI.ipcRenderer.invoke('data:getTaskDeviceIdentity'),
  setTaskDeviceEnabled: (taskId = '', enabled = false) =>
    electronAPI.ipcRenderer.invoke('data:setTaskDeviceEnabled', taskId, enabled),
  removeTaskAppliedDevice: (taskId = '', device = {}) =>
    electronAPI.ipcRenderer.invoke('data:removeTaskAppliedDevice', taskId, toPlainPayload(device) || {}),

  queryUsageStatistics: (filters = {}) => invokeOrThrow('usage:query', toPlainPayload(filters)),

  getUsageStatistics: () => invokeOrThrow('usage:snapshot'),
  importUsageStatistics: (backup) => invokeOrThrow('usage:import', toPlainPayload(backup)),
  exportMemoryData: () => electronAPI.ipcRenderer.invoke('data:exportMemoryData'),
  importMemoryData: (memories) => electronAPI.ipcRenderer.invoke('data:importMemoryData', memories),
  // Compact cache is stored separately from main config; expose for settings export/import.
  getCompactCache: () => electronAPI.ipcRenderer.invoke('compact:getCache'),
  importCompactCache: (models = {}) =>
    electronAPI.ipcRenderer.invoke('compact:importCache', toPlainPayload(models) || {}),

  coderedirect: (label = '', payload = null) =>
    electronAPI.ipcRenderer.invoke('data:coderedirect', label, payload),
  scriptTask: (action, id, input = {}) => invokeOrThrow('task:script', action, id, toPlainPayload(input)),
  runTaskNow: (taskId = '') => invokeOrThrow('data:runTaskNow', taskId),

  createChatCompletion: (params = {}) =>
    electronAPI.ipcRenderer.invoke('chat:createCompletion', params),

  getRandomItem: (list = '') => electronAPI.ipcRenderer.invoke('chat:getRandomItem', list),

  listProviderModels: (input = {}) => electronAPI.ipcRenderer.invoke('chat:listProviderModels', input),
  batchTestProviderKeys: (input = {}) => electronAPI.ipcRenderer.invoke('chat:batchTestProviderKeys', input),

  getMcpToolCache: () => electronAPI.ipcRenderer.invoke('mcp:getToolCache'),
  saveMcpToolCache: (serverId, tools = []) =>
    electronAPI.ipcRenderer.invoke('mcp:saveToolCache', serverId, toPlainPayload(tools) || []),
  initializeMcpClient: (activeServerConfigs = {}) =>
    electronAPI.ipcRenderer.invoke('mcp:initializeClient', toPlainPayload(activeServerConfigs) || {}),
  testMcpConnection: (serverConfig = {}) =>
    electronAPI.ipcRenderer.invoke('mcp:testConnection', toPlainPayload(serverConfig) || {}),
  testInvokeMcpTool: (serverConfig = {}, toolName = '', args = {}) =>
    electronAPI.ipcRenderer.invoke(
      'mcp:testInvokeTool',
      toPlainPayload(serverConfig) || {},
      toolName,
      toPlainPayload(args) || {}
    ),
  invokeMcpTool: (toolName = '', toolArgs = {}, context = null) =>
    electronAPI.ipcRenderer.invoke(
      'mcp:invokeTool',
      toolName,
      toPlainPayload(toolArgs) || {},
      toPlainPayload(context)
    ),
  closeMcpClient: () => electronAPI.ipcRenderer.invoke('mcp:closeClient'),
  mcpOAuth_getStatus: (input = {}) =>
    electronAPI.ipcRenderer.invoke('mcp:oauth:getStatus', toPlainPayload(input) || {}),
  mcpOAuth_startAuthFlow: (input = {}) =>
    electronAPI.ipcRenderer.invoke('mcp:oauth:startAuthFlow', toPlainPayload(input) || {}),
  mcpOAuth_refresh: (input = {}) =>
    electronAPI.ipcRenderer.invoke('mcp:oauth:refresh', toPlainPayload(input) || {}),
  mcpOAuth_logout: (input = {}) =>
    electronAPI.ipcRenderer.invoke('mcp:oauth:logout', toPlainPayload(input) || {}),
  mcpOAuth_saveManualClient: (input = {}) =>
    electronAPI.ipcRenderer.invoke('mcp:oauth:saveManualClient', toPlainPayload(input) || {}),

  listSkills: (skillRootPath = '') => invokeOrThrow('skill:list', skillRootPath),
  getSkillDetails: (skillRootPath = '', skillId = '') =>
    invokeOrThrow('skill:getDetails', skillRootPath, skillId),
  saveSkill: (skillRootPath = '', skillId = '', content = '') =>
    invokeOrThrow('skill:save', skillRootPath, skillId, content),
  deleteSkill: (skillRootPath = '', skillId = '') =>
    invokeOrThrow('skill:delete', skillRootPath, skillId),
  exportSkillToPackage: (skillRootPath = '', skillId = '', outputDir = '', options = {}) =>
    invokeOrThrow('skill:exportPackage', skillRootPath, skillId, outputDir, toPlainPayload(options) || {}),
  extractSkillPackage: (filePath = '') =>
    invokeOrThrow('skill:extractPackage', filePath),
  uploadSkillsToWebdav: (input = {}) => invokeOrThrow('skill:uploadToWebdav', toPlainPayload(input) || {}),
  listSkillsFromWebdav: (input = {}) => invokeOrThrow('skill:listWebdav', toPlainPayload(input) || {}),
  deleteSkillsFromWebdav: (input = {}) => invokeOrThrow('skill:deleteWebdav', toPlainPayload(input) || {}),
  pullSkillFromWebdav: (input = {}) => invokeOrThrow('skill:pullFromWebdav', toPlainPayload(input) || {}),
  getSkillToolDefinition: (skillRootPath = '', enabledSkillNames = []) =>
    invokeOrThrow('skill:getToolDefinition', skillRootPath, toPlainPayload(enabledSkillNames) || []),
  resolveSkillInvocation: (skillRootPath = '', skillName = '', toolArgsObj = {}, globalContext = null) =>
    invokeOrThrow(
      'skill:resolveInvocation',
      skillRootPath,
      skillName,
      toolArgsObj,
      globalContext
    ),
  pathJoin: (...args) => path.join(...args),
  handleFilePath: (filePath) => invokeOrThrow('file:handleFilePath', filePath),
  sendfileDirect: (filePathList) => invokeOrThrow('file:sendfileDirect', filePathList),
  saveFile: (options) => invokeOrThrow('file:saveFile', options),
  exportLocalChatFile: (filePath, options = {}) =>
    invokeOrThrow('file:exportLocalChatFile', filePath, options),

  selectDirectory: () => invokeOrThrow('file:selectDirectory'),
  listJsonFiles: (dirPath, options = {}) => invokeOrThrow('file:listJsonFiles', dirPath, toPlainPayload(options) || {}),
  readLocalFile: (filePath, options = {}) =>
    invokeOrThrow('file:readLocalFile', filePath, options),
  renameLocalFile: (oldPath, newPath) =>
    invokeOrThrow('file:renameLocalFile', oldPath, newPath),
  deleteLocalFile: (filePath) => invokeOrThrow('file:deleteLocalFile', filePath),
  writeLocalFile: (filePath, content, options = {}) =>
    invokeOrThrow('file:writeLocalFile', filePath, content, options),
  setFileMtime: (filePath, mtime) => invokeOrThrow('file:setFileMtime', filePath, mtime),
  isFileTypeSupported: (fileName) => invokeOrThrow('file:isFileTypeSupported', fileName),
  parseFileObject: (fileObj) => invokeOrThrow('file:parseFileObject', fileObj),
  copyLocalPath: (srcPath, destPath) =>
    invokeOrThrow('file:copyLocalPath', srcPath, destPath),

  readRemoteText: (url, options = {}) => invokeOrThrow('file:readRemoteText', url, options),
  readRemoteBinary: (url, options = {}) => invokeOrThrow('file:readRemoteBinary', url, options),

  readRemoteText: (url, options = {}) => invokeOrThrow('file:readRemoteText', url, options),
  readRemoteBinary: (url, options = {}) => invokeOrThrow('file:readRemoteBinary', url, options),

  readRemoteText: (url, options = {}) => invokeOrThrow('file:readRemoteText', url, options),
  readRemoteBinary: (url, options = {}) => invokeOrThrow('file:readRemoteBinary', url, options),

  ensureWebdavDirectory: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:ensureDirectory', input),
  listWebdavBackups: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:listBackups', input),
  writeWebdavBackup: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:writeBackup', input),

  writeWebdavBackupsBatch: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:writeBackupsBatch', input),
  readWebdavBackup: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:readBackup', input),
  readWebdavBackupBinary: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:readBackupBinary', input),
  listWebdavDirectory: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:listDirectory', input),
  deleteWebdavDirectoryContents: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:deleteDirectoryContents', input),

  moveWebdavFile: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:moveFile', input),
  deleteWebdavBackup: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:deleteBackup', input),
  deleteWebdavBackups: (input = {}) => electronAPI.ipcRenderer.invoke('webdav:deleteBackups', input),
  listLocalConversations: (dirPath = '') => invokeOrThrow('conversation:listLocal', dirPath),
  migrateJsonConversation: (input = {}) => invokeOrThrow('conversation:migrateJson', toPlainPayload(input)),
  createConversation: (input = {}) => invokeOrThrow('conversation:create', toPlainPayload(input)),
  openConversation: (input = {}) => invokeOrThrow('conversation:open', toPlainPayload(input)),
  loadConversationPage: (input = {}) => invokeOrThrow('conversation:loadPage', toPlainPayload(input)),
  getConversationRequestMessages: (input = {}) => invokeOrThrow('conversation:getRequestMessages', toPlainPayload(input)),
  repairConversationUiLinks: (input = {}) => invokeOrThrow('conversation:repairUiLinks', toPlainPayload(input)),

  saveConversationSnapshot: (input = {}) => invokeOrThrow('conversation:saveSnapshot', toPlainPayload(input)),
  saveConversationState: (input = {}) => invokeOrThrow('conversation:saveState', toPlainPayload(input)),
  appendConversationMessages: (input = {}) => invokeOrThrow('conversation:appendMessages', toPlainPayload(input)),
  updateConversationMessage: (input = {}) => invokeOrThrow('conversation:updateMessage', toPlainPayload(input)),
  truncateConversationMessages: (input = {}) => invokeOrThrow('conversation:truncateMessages', toPlainPayload(input)),
  deleteConversationMessages: (input = {}) => invokeOrThrow('conversation:deleteMessages', toPlainPayload(input)),
  replaceActiveConversationMessages: (input = {}) => invokeOrThrow('conversation:replaceActiveMessages', toPlainPayload(input)),
  restoreConversationCompaction: (input = {}) => invokeOrThrow('conversation:restoreCompaction', toPlainPayload(input)),

  renameConversation: (input = {}) => invokeOrThrow('conversation:rename', toPlainPayload(input)),
  deleteConversation: (input = {}) => invokeOrThrow('conversation:delete', toPlainPayload(input)),
  acquireConversationWriteLease: (input = {}) => invokeOrThrow('conversation:acquireLease', toPlainPayload(input)),
  heartbeatConversationWriteLease: (input = {}) => invokeOrThrow('conversation:heartbeatLease', toPlainPayload(input)),
  releaseConversationWriteLease: (input = {}) => invokeOrThrow('conversation:releaseLease', toPlainPayload(input)),
  createConversationSnapshot: (input = {}) => invokeOrThrow('conversation:createSnapshot', toPlainPayload(input)),
  createCloudConversationWorktree: (input = {}) => invokeOrThrow('conversation:createCloudWorktree', toPlainPayload(input)),
  uploadCloudConversationRemote: (input = {}) => invokeOrThrow('conversation:uploadCloudRemote', toPlainPayload(input)),
  importCloudConversationRemote: (input = {}) => invokeOrThrow('conversation:importCloudRemote', toPlainPayload(input)),
  openCloudConversationRemote: (input = {}) => invokeOrThrow('conversation:openCloudRemote', toPlainPayload(input)),


  openCloudConversationSnapshot: (input = {}) => invokeOrThrow('conversation:openCloudSnapshot', toPlainPayload(input)),

  readConversationSnapshot: (input = {}) => invokeOrThrow('conversation:readSnapshot', toPlainPayload(input)),
  importConversationSnapshot: (input = {}) => invokeOrThrow('conversation:importSnapshot', toPlainPayload(input)),

  getConversationDescriptor: (input = {}) => invokeOrThrow('conversation:getDescriptor', toPlainPayload(input)),

  readLocalProjects: (dirPath = '') => invokeOrThrow('projects:readLocal', dirPath),
  writeLocalProjects: (dirPath = '', data = {}) =>
    invokeOrThrow('projects:writeLocal', dirPath, toPlainPayload(data)),
  readCloudProjects: (input = {}) => invokeOrThrow('projects:readCloud', input),
  writeCloudProjects: (input = {}, data = {}) =>
    invokeOrThrow('projects:writeCloud', input, toPlainPayload(data)),
  mergeFileCloudProjects: (input = {}, assignment = {}) =>
    invokeOrThrow('projects:mergeFileCloud', input, toPlainPayload(assignment)),
  mergeProjectCloudProjects: (input = {}, project = {}) =>
    invokeOrThrow('projects:mergeProjectCloud', input, toPlainPayload(project)),
  minimizeWindow: (windowRef = '') =>
    electronAPI.ipcRenderer.invoke('window:minimize', { windowRef }),
  maximizeOrRestoreWindow: (windowRef = '') =>
    electronAPI.ipcRenderer.invoke('window:maximizeOrRestore', { windowRef }),
  closeWindow: (windowRef = '') => {
    electronAPI.ipcRenderer.send('window:close', { windowRef })
    return Promise.resolve({ ok: true, action: 'close', windowRef: windowRef || null, dispatched: true })
  },
  toggleAlwaysOnTop: (payload = {}) => {
    const input =
      typeof payload === 'boolean'
        ? { alwaysOnTop: payload }
        : payload && typeof payload === 'object'
          ? payload
          : {}

    return electronAPI.ipcRenderer.invoke('window:toggleAlwaysOnTop', input)
  },
  windowControl: (action, windowRef = '') => {
    const actionMap = {
      'minimize-window': 'window:minimize',
      minimize: 'window:minimize',
      'maximize-window': 'window:maximizeOrRestore',
      maximize: 'window:maximizeOrRestore',
      'close-window': 'window:close',
      close: 'window:close'
    }

    const channel = actionMap[action]
    if (!channel) {
      return Promise.resolve({ ok: false, error: 'unsupported_window_action', action })
    }

    if (channel === 'window:close') {
      electronAPI.ipcRenderer.send(channel, { windowRef })
      return Promise.resolve({ ok: true, action: 'close', windowRef: windowRef || null, dispatched: true })
    }

    return electronAPI.ipcRenderer.invoke(channel, { windowRef })
  },
  onAlwaysOnTopChanged: (callback) => {
    if (typeof callback !== 'function') return
    electronAPI.ipcRenderer.on('window:alwaysOnTopChanged', (_event, payload) => callback(payload))
  }
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error('[preload:main]', error)
  }
} else {
  window.electron = electronAPI
  window.api = api
}
