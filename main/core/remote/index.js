import crypto from 'node:crypto'
import { startConnect } from './connect.js'


import {createBusinessProtocol} from './businessProtocol.js'

import path from 'node:path'
import {createOperationStorage} from './operationStorage.js'

import {createOperationJournal} from './operationJournal.js'

import {createRpcScheduler} from './rpcScheduler.js'
import {createAuditQueue} from './auditQueue.js'
import {createResultTransfers, RESULT_TRANSFER_CAPABILITY} from './resultTransfer.js'
import {ADAPTIVE_TRANSFER_CAPABILITY, TRANSFER_MAX_FRAME_BYTES} from './transferLimits.js'
import https from 'node:https'
import { isIP } from 'node:net'
import os from 'node:os'
import { getLanIpv4Addresses } from './lanAddresses.js'
import QRCode from 'qrcode'
import selfsigned from 'selfsigned'
import { WebSocketServer } from 'ws'
import {
  REMOTE_DEFAULT_PORT,
  REMOTE_HEALTH_PATH,
  REMOTE_MAX_DEVICES,
  REMOTE_MAX_FRAME_BYTES,
  REMOTE_MAX_REQUEST_BYTES,
  REMOTE_PAIRING_PATH,
  REMOTE_PAIRING_TTL_MS,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_SOCKET_PATH,
  decodeBase64Url,
  normalizeDisplayName,
  normalizeIdentifier,
  normalizeRemoteDevice,
  normalizeRemoteSettings,
  parseJsonBuffer,
  randomBase64Url,
  remoteError,
  sanitizeRemoteSettingsForConfig,
  sha256Base64Url,
  timingSafeEqualBase64Url
} from './protocol.js'
import {
  acceptSessionHello,
  createDesktopPairingResponse,
  createP256KeyPair,
  openDesktopPairingStart,
  publicKeyFromPrivate,
  verifyPairingProof
} from './cryptoSession.js'

const IDENTITY_STORAGE_KEY = 'remote:v2:identity'
const TLS_STORAGE_KEY = 'remote:v2:tls'
const DEVICES_STORAGE_KEY = 'remote:v2:devices'
const AUDIT_STORAGE_KEY = 'remote:v2:audit'
const PAIR_ATTEMPT_TTL_MS = 90 * 1000
const HANDSHAKE_TIMEOUT_MS = 12 * 1000
const MAX_AUDIT_ENTRIES = 200
const MAX_PAIRING_FAILURES = 5
const MAX_PAIRING_ATTEMPTS_PER_CODE = 4
const MAX_UNAUTHENTICATED_SOCKETS = 32
const MAX_AUTHENTICATED_SOCKETS = REMOTE_MAX_DEVICES * 2
const SESSION_HELLO_REPLAY_TTL_MS = 10 * 60 * 1000
const AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function nowIso() {
  return new Date().toISOString()
}

function isOpen(socket) {
  return Boolean(socket) && socket.readyState === 1
}

function safeSocketClose(socket, code = 1000, reason = '') {
  if (!socket) return
  try {
    socket.close(code, reason.slice(0, 120))
  } catch {
    try {
      socket.terminate()
    } catch {
      // ignore close races
    }
  }
}

function normalizeLanIpv4Addresses(value = []) {
  const values = Array.isArray(value) ? value : []
  return [...new Set(values
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((address) => isIP(address) === 4 && !address.startsWith('169.254.')))]
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
}


function normalizeFingerprint(value = '') {
  const normalized = String(value || '').replace(/[^a-fA-F0-9]/g, '').toUpperCase()
  if (!/^[A-F0-9]{64}$/.test(normalized)) throw remoteError('remote_certificate_invalid')
  return normalized
}

function certificateFingerprint(cert = '') {
  const parsed = new crypto.X509Certificate(cert)
  return normalizeFingerprint(parsed.fingerprint256)
}


function certificateCoversHost(cert = '', host = '') {
  const target = String(host || '').trim()
  if (!target) return false
  try {
    const parsed = new crypto.X509Certificate(cert)
    return isIP(target) ? parsed.checkIP(target) === target : parsed.checkHost(target) === target
  } catch {
    return false
  }
}

function certificateCoversLanAddresses(cert = '', addresses = getLanIpv4Addresses()) {
  const hosts = Array.isArray(addresses) ? addresses : []
  return hosts.every((host) => certificateCoversHost(cert, host))
}



function createStoppedRuntime() {
  return {
    running: false,
    enabled: false,
    host: '0.0.0.0',
    port: REMOTE_DEFAULT_PORT,
    publicEndpoint: '',
    endpoints: [],
    certificateFingerprint: '',
    desktopId: '',
    desktopPublicKey: '',
    lastError: '',
    startedAt: '',
    protocolVersion: REMOTE_PROTOCOL_VERSION
  }
}

function buildEndpoints(settings = {}, { cert = '', lanAddresses = getLanIpv4Addresses() } = {}) {
  const endpoints = []
  // A configured tunnel is authenticated by system TLS plus the application
  // identity/E2EE layer. It intentionally does not use the LAN self-signed cert.
  if (settings.publicEndpoint) endpoints.push(settings.publicEndpoint)

  const hosts = settings.host === '0.0.0.0' || settings.host === '::'
    ? (Array.isArray(lanAddresses) ? lanAddresses : [])
    : [settings.host]
  for (const host of hosts) {
    if (!certificateCoversHost(cert, host)) continue
    const endpoint = `https://${host}:${settings.port}`
    if (!endpoints.includes(endpoint)) endpoints.push(endpoint)
  }
  return endpoints
}

function statusErrorCode(error) {
  if (error?.code === 'EADDRINUSE') return 'remote_port_in_use'
  if (typeof error?.code === 'string' && error.code.startsWith('remote_')) return error.code
  return 'remote_start_failed'
}

function validatePairingCode(value) {
  const code = typeof value === 'string' ? value.replace(/\s/g, '') : ''
  if (!/^\d{6}$/.test(code)) throw remoteError('remote_pairing_invalid')
  return code
}

function normalizePairingStartInput(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw remoteError('remote_pairing_start_invalid')
  if (input.type !== 'remote.pair.start' || Number(input.v) !== REMOTE_PROTOCOL_VERSION) {
    throw remoteError('remote_pairing_start_invalid')
  }
  return {
    v: REMOTE_PROTOCOL_VERSION,
    type: 'remote.pair.start',
    pairingId: normalizeIdentifier(input.pairingId, 'pairingId', { minLength: 16, maxLength: 160 }),
    clientEphemeralPublicKey: typeof input.clientEphemeralPublicKey === 'string' ? input.clientEphemeralPublicKey.trim() : '',
    nonce: typeof input.nonce === 'string' ? input.nonce : '',
    ciphertext: typeof input.ciphertext === 'string' ? input.ciphertext : '',
    tag: typeof input.tag === 'string' ? input.tag : ''
  }
}

function normalizePairingConfirmation(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw remoteError('remote_pairing_invalid')
  if (Number(input.v) !== REMOTE_PROTOCOL_VERSION) throw remoteError('remote_protocol_version_unsupported')
  return {
    pairingId: normalizeIdentifier(input.pairingId, 'pairingId', { minLength: 16, maxLength: 160 }),
    pairingAttemptId: normalizeIdentifier(input.pairingAttemptId, 'pairingAttemptId', { minLength: 16, maxLength: 160 }),
    deviceId: normalizeIdentifier(input.deviceId, 'deviceId', { minLength: 16, maxLength: 160 }),
    deviceProof: typeof input.deviceProof === 'string' ? input.deviceProof.trim() : ''
  }
}

function parsePlainSocketMessage(raw, maxBytes = REMOTE_MAX_FRAME_BYTES) {
  const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  return parseJsonBuffer(data, { maxBytes, code: 'remote_socket_message_invalid' })
}

function createJsonResponse(response, statusCode, payload) {
  const text = JSON.stringify(payload)
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, max-age=0',
    'Content-Length': Buffer.byteLength(text)
  })
  response.end(text)
}

function createHttpError(response, error, fallback = 'remote_request_failed') {
  const code = typeof error?.code === 'string' && error.code.startsWith('remote_') ? error.code : fallback
  const statusCode = new Set([
    'remote_pairing_invalid',
    'remote_pairing_expired',
    'remote_pairing_attempt_expired',
    'remote_pairing_proof_invalid',
    'remote_pairing_already_used',
    'remote_device_limit_reached',
    'remote_protocol_version_unsupported',
    'remote_pairing_start_invalid',
    'remote_frame_auth_failed',
    'remote_request_too_large',
    'remote_identity_unavailable'
  ]).has(code) ? 400 : 500
  createJsonResponse(response, statusCode, { ok: false, error: code })
}

export function createRemoteGateway({
  app,
  safeStorage,
  dbStorageGetItem,
  dbStorageSetItem,
  getAppVersion = () => '',
  getDesktopDisplayName = async () => '',
  conversationReadService = null,
  getConversationMedia = null,
  sessionManager = null,
  uploadManager = null,
  businessConfigService = null,
  mobileWorkspaceService = null,
  remoteManagementService = null,
  usageService = null,
  onStatusChanged = null,
  onPairingCreated = null,
  getLanAddresses = getLanIpv4Addresses,
  openConnect = startConnect,
  connectDiagnostics = null,
  logger = console
} = {}) {
  if (!app || typeof app.getPath !== 'function') throw new Error('remote_app_required')
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function') throw new Error('remote_safe_storage_required')
  if (typeof dbStorageGetItem !== 'function' || typeof dbStorageSetItem !== 'function') throw new Error('remote_storage_required')


  let server = null
  let webSocketServer = null
  let runtime = createStoppedRuntime()
  let configuredSettings = { enabled: false, host: '0.0.0.0', port: REMOTE_DEFAULT_PORT, publicEndpoint: '' }
  let operationQueue = Promise.resolve()
  let pairingQueue = Promise.resolve()
  let identityCache = null
  let smartRoute = null
  let tlsCache = null
  const pairings = new Map()
  const pairingAttempts = new Map()
  const socketContexts = new WeakMap()
  const activeSocketsByDeviceId = new Map()
  let activeSessionManager = sessionManager

  const operationStorage = createOperationStorage({
    directory: path.join(app.getPath('userData'), 'remote-operations'),
    encrypt: encryptLocalSecret, decrypt: decryptLocalSecret,
    loadLegacy: async () => {const value = await storageGet('remote:operations:v1', null); return value ? JSON.parse(decryptLocalSecret(value.encrypted)) : null},
    markMigrated: async () => {const result = await dbStorageSetItem('remote:operations:v1', {encrypted: encryptLocalSecret(JSON.stringify({version: 2}))}); if (result?.ok === false) throw remoteError('remote_operation_storage_failed')}
  })
  const operationJournal = createOperationJournal(operationStorage)
  const businessProtocol = createBusinessProtocol({readService: conversationReadService, getManager: () => activeSessionManager,
    operations: operationJournal, dispatch: dispatchLegacy})

  const resultTransfers = createResultTransfers()


  const seenSessionHelloNonces = new Map()
  let unauthenticatedSocketCount = 0

  function log(level, message, details = null) {
    const writer = logger?.[level] || logger?.log
    try {
      if (details === null || details === undefined) writer?.call(logger, `[remote-v2] ${message}`)
      else writer?.call(logger, `[remote-v2] ${message}`, details)
    } catch {
      // never fail a remote operation because logging failed
    }
  }

  function queue(operation) {
    const next = operationQueue.then(operation, operation)
    operationQueue = next.catch(() => {})
    return next
  }

  function notifyStatus() {
    if (typeof onStatusChanged !== 'function') return
    try {
      onStatusChanged(getStatus())
    } catch {
      // renderer teardown cannot break the gateway
    }
  }

  function queuePairing(operation) {
    const next = pairingQueue.then(operation, operation)
    pairingQueue = next.catch(() => {})
    return next
  }

  async function desktopDisplayName() {
    try {
      const configured = normalizeDisplayName(await getDesktopDisplayName(), '')
      if (configured) return configured
    } catch {
      // A display label must never block pairing.
    }
    const host = normalizeDisplayName(os.hostname(), '')
    return host || 'Anywhere Desktop'
  }


  function getCapabilities() {
    const capabilities = ['remote.ping', 'remote.status.get', 'remote.device.self.get', 'remote.image.binary.v1', RESULT_TRANSFER_CAPABILITY, ADAPTIVE_TRANSFER_CAPABILITY]

    capabilities.push('remote.contract.negotiate')
    if (businessProtocol.available()) capabilities.push('conversation.control.get', 'conversation.view.get', 'conversation.changes.get', 'operation.get', 'resource.get', 'command.submit', 'operation.status.get', 'operation.status.batch', 'transfer.request')
    if (conversationReadService) {

      if (typeof conversationReadService.historyPayload === 'function') capabilities.push('conversation.history.payload.get')
      capabilities.push('conversation.list', 'conversation.messages.list', 'conversation.windows.list')
      if (typeof getConversationMedia === 'function') capabilities.push('conversation.media.get')
    }
    if (activeSessionManager) {
      capabilities.push(
        'remote.device.profile.update',
        'conversation.assistants.list', 'conversation.create',
        'conversation.send', 'conversation.queue.list', 'conversation.queue.remove', 'conversation.choice.submit',
        'conversation.cancel', 'conversation.release', 'conversation.open', 'conversation.opened.list', 'conversation.takeover', 'conversation.handoff', 'conversation.close', 'conversation.showOnDesktop', 'conversation.request.get',
        'conversation.message.fork', 'conversation.message.edit', 'conversation.message.delete', 'conversation.message.reask',
        'conversation.rename', 'conversation.delete',
        'conversation.config.get', 'conversation.config.patch', 'conversation.context.refresh', 'conversation.compact', 'conversation.compact.cancel'
      )
    }
    if (typeof activeSessionManager?.setConversationProject === 'function') capabilities.push('conversation.project.set')
    if (activeSessionManager?.supportsContextUsage === true) capabilities.push('conversation.context.usage.v1')

    if (uploadManager) capabilities.push('attachment.begin', 'attachment.chunk', 'attachment.complete', 'attachment.abort')
    if (businessConfigService) capabilities.push('business.config.get', 'business.config.replace')
    if (typeof usageService?.get === 'function') capabilities.push('workspace.usage.get')

    if (mobileWorkspaceService) capabilities.push(
      'workspace.bootstrap.get', 'workspace.avatar.get', 'workspace.assistants.list', 'workspace.assistant.get', 'workspace.assistant.patch',
      'workspace.agent.catalog', 'workspace.agent.get', 'workspace.agent.mutate', 'workspace.agent.routes.mutate', 'workspace.agent.tags.mutate',
      'workspace.provider.catalog', 'workspace.provider.get', 'workspace.provider.mutate', 'workspace.provider.folders.mutate', 'workspace.provider.order.mutate', 'workspace.provider.models.fetch',
      'workspace.project.create', 'workspace.project.update', 'workspace.project.remove', 'workspace.management.catalog.get', 'workspace.management.details.get', 'workspace.management.patch'
    )
    if (typeof mobileWorkspaceService?.settingsRevision === 'function') capabilities.push('workspace.settings.revision.get')

    if (remoteManagementService) capabilities.push('management.catalog', 'management.mutate')

    return capabilities
  }

  function assertSecureStorage() {
    if (!safeStorage.isEncryptionAvailable()) throw remoteError('remote_secure_storage_unavailable')
  }

  function encryptLocalSecret(value) {
    assertSecureStorage()
    return safeStorage.encryptString(String(value)).toString('base64')
  }

  function decryptLocalSecret(value) {
    assertSecureStorage()
    if (typeof value !== 'string' || !value) throw remoteError('remote_secure_record_invalid')
    try {
      return safeStorage.decryptString(Buffer.from(value, 'base64'))
    } catch {
      throw remoteError('remote_secure_record_invalid')
    }
  }

  async function storageGet(key, fallback) {
    const result = await dbStorageGetItem(key, fallback)
    return result?.value === undefined ? clone(fallback) : result.value
  }

  async function storageSet(key, value) {
    await dbStorageSetItem(key, value)
  }

  async function getIdentity() {
    if (identityCache) return identityCache
    const stored = await storageGet(IDENTITY_STORAGE_KEY, null)
    if (stored && typeof stored === 'object') {
      try {
        const privateKey = JSON.parse(decryptLocalSecret(stored.encryptedPrivateKey))
        const desktopId = normalizeIdentifier(stored.desktopId, 'desktopId', { minLength: 16, maxLength: 160 })
        const publicKey = typeof stored.publicKey === 'string' ? stored.publicKey : ''
        const derivedPublicKey = publicKeyFromPrivate(privateKey)
        if (!timingSafeEqualBase64Url(publicKey, derivedPublicKey)) throw remoteError('remote_identity_unavailable')
        identityCache = { desktopId, publicKey, privateKey }
        return identityCache
      } catch (error) {
        if (error?.code === 'remote_secure_record_invalid') throw error
        throw remoteError('remote_identity_unavailable')
      }
    }

    const pair = createP256KeyPair()
    identityCache = {
      desktopId: randomBase64Url(24),
      publicKey: pair.publicKey,
      privateKey: pair.privateKey
    }
    await storageSet(IDENTITY_STORAGE_KEY, {
      version: REMOTE_PROTOCOL_VERSION,
      desktopId: identityCache.desktopId,
      publicKey: identityCache.publicKey,
      encryptedPrivateKey: encryptLocalSecret(JSON.stringify(identityCache.privateKey)),
      createdAt: nowIso()
    })
    return identityCache
  }

  async function generateTlsMaterial(lanAddresses = getLanAddresses()) {
    assertSecureStorage()
    const safeLanAddresses = Array.isArray(lanAddresses) ? lanAddresses : []
    const altNames = [
      { type: 2, value: 'localhost' },
      { type: 7, ip: '127.0.0.1' },
      ...safeLanAddresses.map((ip) => ({ type: 7, ip }))
    ]
    const generated = await selfsigned.generate(
      [{ name: 'commonName', value: 'Anywhere Desktop Remote v2' }],
      {
        algorithm: 'sha256',
        keySize: 2048,
        extensions: [
          { name: 'basicConstraints', cA: false },
          { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
          { name: 'extKeyUsage', serverAuth: true },
          { name: 'subjectAltName', altNames }
        ]
      }
    )
    const key = typeof generated?.private === 'string' ? generated.private : generated?.privateKey
    const cert = generated?.cert
    if (typeof key !== 'string' || typeof cert !== 'string') throw remoteError('remote_certificate_generate_failed')
    const material = { key, cert, fingerprint: certificateFingerprint(cert) }
    await storageSet(TLS_STORAGE_KEY, {
      version: REMOTE_PROTOCOL_VERSION,
      encryptedPem: encryptLocalSecret(JSON.stringify({ key, cert })),
      createdAt: nowIso()
    })
    tlsCache = material
    return material
  }

  async function getTlsMaterial(lanAddresses = getLanAddresses()) {
    if (tlsCache) return tlsCache
    const stored = await storageGet(TLS_STORAGE_KEY, null)
    if (stored && typeof stored === 'object') {
      try {
        const decoded = JSON.parse(decryptLocalSecret(stored.encryptedPem))
        const key = typeof decoded?.key === 'string' ? decoded.key : ''
        const cert = typeof decoded?.cert === 'string' ? decoded.cert : ''
        if (!key || !cert) throw remoteError('remote_secure_record_invalid')
        tlsCache = { key, cert, fingerprint: certificateFingerprint(cert) }
        return tlsCache
      } catch (error) {
        log('warn', 'stored TLS material unavailable; regenerating certificate', { code: error?.code || 'unknown' })
      }
    }
    return generateTlsMaterial(lanAddresses)
  }

  async function refreshTlsForCurrentLanIfSafe(lanAddresses = getLanAddresses()) {
    const current = await getTlsMaterial(lanAddresses)
    if (certificateCoversLanAddresses(current.cert, lanAddresses)) return current
    const devices = await readDevices()
    // Preserve existing device pins. Uncovered LAN addresses will be filtered out.
    if (devices.devices.length > 0) return current
    const rotated = await generateTlsMaterial(lanAddresses)
    await appendAudit('remote.tls.rotated', { result: 'lan_address_changed' })
    return rotated
  }

  async function authorizeStream(matches) {
    for (const pairing of pairings.values()) {
      if (pairing.expiresAtMs > Date.now() && matches(Buffer.from(pairing.pairingChallenge, 'base64url'))) return true
    }
    const { devices } = await readDevices()
    for (const device of devices) {
      const secret = getRootSecret(device)
      try { if (matches(secret)) return true } finally { secret.fill(0) }
    }
    return false
  }

  async function configureConnect(enabled) {
    if (!enabled) {
      const old = smartRoute
      smartRoute = null
      await old?.close().catch(() => {})
      return
    }
    if (smartRoute) return
    try {
      const key = 'remote:connect:seed:v1'
      const stored = await storageGet(key, null)
      const seed = stored ? Buffer.from(decryptLocalSecret(stored), 'base64url') : crypto.randomBytes(32)
      if (!stored) await storageSet(key, encryptLocalSecret(seed.toString('base64url')))
      smartRoute = await openConnect({ seed, server, authorize: authorizeStream, onDiagnostic: connectDiagnostics, onStateChange: () => { try { notifyStatus() } catch { /* status listener */ } } })
    } catch {
      log('warn', 'smart connection unavailable', { code: 'remote_connect_unavailable' })
    }
  }

  async function refreshPairingTransport() {
    const lanAddresses = getLanAddresses()
    const previousFingerprint = runtime.certificateFingerprint
    const tls = await refreshTlsForCurrentLanIfSafe(lanAddresses)
    if (tls.fingerprint !== previousFingerprint) {
      // Serialize with pair/start and pair/confirm, so no device can acquire the
      // old pin between the empty-device check and this secure-context switch.
      server.setSecureContext({ key: tls.key, cert: tls.cert })
      pairings.clear()
      for (const attempt of pairingAttempts.values()) zeroPairingAttempt(attempt)
      pairingAttempts.clear()
      server.closeIdleConnections?.()
    }
    const endpoints = buildEndpoints(configuredSettings, { cert: tls.cert, lanAddresses })
    const uncoveredLan = !certificateCoversLanAddresses(tls.cert, lanAddresses)
    runtime = { ...runtime, endpoints, certificateFingerprint: tls.fingerprint,
      lastError: uncoveredLan && !smartRoute ? 'remote_certificate_lan_address_changed' : '' }
    notifyStatus()
    if (!endpoints.length && !smartRoute) throw remoteError(uncoveredLan
      ? 'remote_certificate_lan_address_changed' : 'remote_endpoint_unavailable')
  }

  async function readDevices() {
    const stored = await storageGet(DEVICES_STORAGE_KEY, { version: REMOTE_PROTOCOL_VERSION, devices: [] })
    const source = stored && typeof stored === 'object' ? stored : {}
    return {
      version: REMOTE_PROTOCOL_VERSION,
      devices: Array.isArray(source.devices) ? source.devices.filter((item) => item && typeof item === 'object') : []
    }
  }

  let deviceMutationTail = Promise.resolve()
  function mutateDevices(change) {
    const next = deviceMutationTail.catch(() => {}).then(async () => change(await readDevices()))
    deviceMutationTail = next.catch(() => {})
    return next
  }


  async function writeDevices(data) {
    const devices = Array.isArray(data?.devices) ? data.devices.slice(0, REMOTE_MAX_DEVICES) : []
    await storageSet(DEVICES_STORAGE_KEY, { version: REMOTE_PROTOCOL_VERSION, devices })
  }

  function recentAuditEntries(entries = []) {
    const cutoff = Date.now() - AUDIT_RETENTION_MS
    return (Array.isArray(entries) ? entries : []).filter((entry) => {
      const timestamp = Date.parse(String(entry?.at || ''))
      return Number.isFinite(timestamp) && timestamp >= cutoff
    }).slice(0, MAX_AUDIT_ENTRIES)
  }

  const auditQueue = createAuditQueue({
    load: async () => (await storageGet(AUDIT_STORAGE_KEY, {entries: []}))?.entries || [],
    save: entries => storageSet(AUDIT_STORAGE_KEY, {version: REMOTE_PROTOCOL_VERSION, entries}),
    filter: recentAuditEntries, maxEntries: MAX_AUDIT_ENTRIES
  })

  function appendAudit(type, details = {}) {
    auditQueue.append({
      at: nowIso(), type: String(type || 'remote.unknown').slice(0, 80),
      deviceId: typeof details.deviceId === 'string' ? details.deviceId.slice(0, 160) : '',
      deviceName: typeof details.deviceName === 'string' ? normalizeDisplayName(details.deviceName).slice(0, 80) : '',
      deviceModel: typeof details.deviceModel === 'string' ? normalizeDisplayName(details.deviceModel, '').slice(0, 80) : '',
      appVersion: typeof details.appVersion === 'string' ? normalizeDisplayName(details.appVersion, '').slice(0, 80) : '',
      result: typeof details.result === 'string' ? details.result.slice(0, 80) : '',
      meta: details.meta && typeof details.meta === 'object' ? clone(details.meta) : {}
    })
  }

  function publicDevice(device) {
    const sockets = activeSocketsByDeviceId.get(device.deviceId)
    return {
      deviceId: device.deviceId,
      displayName: normalizeDisplayName(device.displayName),
      platform: normalizeDisplayName(device.platform, 'unknown').slice(0, 40),
      deviceModel: normalizeDisplayName(device.deviceModel, '').slice(0, 80),
      appVersion: typeof device.appVersion === 'string' ? device.appVersion : '',
      createdAt: typeof device.createdAt === 'string' ? device.createdAt : '',
      lastSeenAt: typeof device.lastSeenAt === 'string' ? device.lastSeenAt : '',
      online: Boolean(sockets?.size)
    }
  }

  async function getDevice(deviceId) {
    const normalizedId = normalizeIdentifier(deviceId, 'deviceId', { minLength: 16, maxLength: 160 })
    const data = await readDevices()
    return data.devices.find((device) => device.deviceId === normalizedId) || null
  }

  function getRootSecret(device) {
    const serialized = decryptLocalSecret(device?.encryptedRootSecret)
    return decodeBase64Url(serialized, 'device.rootSecret', { minBytes: 32, maxBytes: 32 })
  }

  async function touchDevice(deviceId, encryptedRootSecret) {
    return mutateDevices(async data => {
    const index = data.devices.findIndex((device) => device.deviceId === deviceId)
    if (index < 0 || data.devices[index].encryptedRootSecret !== encryptedRootSecret) return
    data.devices[index] = { ...data.devices[index], lastSeenAt: nowIso() }
    await writeDevices(data)
    })
  }


  async function updateDeviceProfile(deviceId, params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw remoteError('remote_parameter_invalid')
    const allowed = new Set(['platform', 'deviceModel', 'appVersion'])
    if (Object.keys(params).some((key) => !allowed.has(key))) throw remoteError('remote_parameter_unknown')
    return mutateDevices(async data => {
    const index = data.devices.findIndex((device) => device.deviceId === deviceId)
    if (index < 0) throw remoteError('remote_device_not_found')
    const current = data.devices[index]
    const next = {
      ...current,
      platform: Object.hasOwn(params, 'platform') ? normalizeDisplayName(params.platform, 'unknown').slice(0, 40) : current.platform,
      deviceModel: Object.hasOwn(params, 'deviceModel') ? normalizeDisplayName(params.deviceModel, '').slice(0, 80) : current.deviceModel,
      appVersion: Object.hasOwn(params, 'appVersion') ? normalizeDisplayName(params.appVersion, '').slice(0, 80) : current.appVersion
    }
    if (['platform', 'deviceModel', 'appVersion'].every(key => current[key] === next[key])) return {ok: true, device: publicDevice(current)}
    data.devices.splice(index, 1, next)
    await writeDevices(data)
    return { ok: true, device: publicDevice(next) }
    })
  }

  function zeroPairingAttempt(attempt) {
    try {
      attempt?.rootSecret?.fill?.(0)
      attempt?.transcript?.fill?.(0)
    } catch {
      // best effort secret cleanup
    }
  }

  function cleanupExpiredPairings() {
    const now = Date.now()
    for (const [pairingId, pairing] of pairings) {
      if (!pairing || pairing.expiresAtMs <= now) pairings.delete(pairingId)
    }
    for (const [attemptId, attempt] of pairingAttempts) {
      if (!attempt || attempt.expiresAtMs <= now) {
        zeroPairingAttempt(attempt)
        pairingAttempts.delete(attemptId)
      }
    }
    for (const [nonceKey, expiresAtMs] of seenSessionHelloNonces) {
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) seenSessionHelloNonces.delete(nonceKey)
    }
  }

  function closeDeviceSockets(deviceId, code = 4001, reason = 'device_revoked') {
    const sockets = activeSocketsByDeviceId.get(deviceId)
    if (!sockets) return
    for (const socket of [...sockets]) safeSocketClose(socket, code, reason)
    activeSocketsByDeviceId.delete(deviceId)
  }

  function removeSocketContext(socket) {
    const context = socketContexts.get(socket)
    if (!context) return
    context.closed = true

    resultTransfers.clearOwner(context)
    if (context.handshakeTimer) clearTimeout(context.handshakeTimer)
    if (context.authenticated) {
      const sockets = activeSocketsByDeviceId.get(context.device?.deviceId)
      if (sockets) {
        sockets.delete(socket)
        if (sockets.size === 0) activeSocketsByDeviceId.delete(context.device.deviceId)
      }
      try {
        context.session?.close?.()
      } catch {
        // ignore session close races
      }
    } else {
      unauthenticatedSocketCount = Math.max(0, unauthenticatedSocketCount - 1)
    }
    socketContexts.delete(socket)
    notifyStatus()
  }

  function sendPlain(socket, payload) {
    if (!isOpen(socket)) return false
    try {
      const text = JSON.stringify(payload)
      const context = socketContexts.get(socket)
      if (Buffer.byteLength(text) > (context?.adaptiveTransfers ? TRANSFER_MAX_FRAME_BYTES : REMOTE_MAX_FRAME_BYTES)) return false
      socket.send(text)
      return true
    } catch {
      return false
    }
  }

  function broadcastEncryptedEvent(event, payload = {}) {

    businessProtocol.notify(event, payload)
    const eventName = typeof event === 'string' ? event.trim().slice(0, 120) : ''
    if (!eventName) return { ok: false, sent: 0 }
    let sent = 0
    for (const sockets of activeSocketsByDeviceId.values()) {
      for (const socket of [...sockets]) {
        const context = socketContexts.get(socket)
        if (!context?.authenticated || !context.session || !isOpen(socket)) continue
        if (sendEncrypted(socket, context, { kind: 'event', event: eventName, payload })) {
          sent += 1
        } else {
          safeSocketClose(socket, 1011, 'encrypted_event_send_failed')
        }
      }
    }
    return { ok: true, sent }
  }


  function sendEncrypted(socket, context, payload) {
    if (!isOpen(socket) || !context?.session) return false
    let frame
    try {
      frame = context.session.encrypt(payload)
    } catch (error) {
      if (!['remote_payload_size_invalid', 'remote_canonical_value_invalid'].includes(error?.code)) return false
      if (payload.kind !== 'event') return false
      // Local DTO size/encoding failures never invalidate a healthy AEAD stream.
      // New peers fetch the immutable original; old peers use existing invalidations.
      let transfer
      try {
        if (context.resultTransfers && error.code === 'remote_payload_size_invalid') transfer = resultTransfers.put(context, payload)
        const refresh = {conversationId: typeof payload.payload?.conversationId === 'string' ? payload.payload.conversationId : '',
          requestId: typeof payload.payload?.requestId === 'string' ? payload.payload.requestId : ''}
        frame = context.session.encrypt(transfer
          ? {kind: 'event', event: 'remote.transfer.ready', payload: {transfer}}
          : {kind: 'event', event: 'conversation.windows.changed', payload: refresh})
      } catch {
        // Capacity limits are recoverable by the existing read/invalidation path.
        if (transfer) resultTransfers.release(context, {id: transfer.id})
        try {frame = context.session.encrypt({kind: 'event', event: 'conversation.windows.changed', payload: {}})} catch {return false}
      }
    }
    return sendPlain(socket, frame)
  }

  function sendRpcResult(socket, context, requestId, result, largeTransfer = false, snapshot = false) {
    if (!isOpen(socket) || !context?.session) return false

    if (snapshot) {
      const transfer = resultTransfers.put(context, result)
      try {return sendPlain(socket, context.session.encrypt({kind: 'response', requestId, ok: true, transfer}))}
      catch (error) {resultTransfers.release(context, {id: transfer.id}); throw error}
    }
    let frame
    try {
      frame = context.session.encrypt({ kind: 'response', requestId, ok: true, result }, {largeTransfer: context.adaptiveTransfers && largeTransfer})
    } catch (error) {
      // DTO encoding/size failures happen before the send sequence is committed.
      // Reject this RPC only. Transport/crypto session failures still fail closed.
      if (error?.code === 'remote_payload_size_invalid' && context.resultTransfers) {
        const transfer = resultTransfers.put(context, result)
        try {frame = context.session.encrypt({kind: 'response', requestId, ok: true, transfer})}
        catch (failure) {resultTransfers.release(context, {id: transfer.id}); throw failure}
        return sendPlain(socket, frame)
      }
      const code = error?.code === 'remote_payload_size_invalid'
        ? 'remote_response_too_large'
        : error?.code === 'remote_canonical_value_invalid'
          ? 'remote_response_invalid'
          : ''
      if (!code) return false
      // Use the existing RPC error path so the failure is not recorded as ok.
      throw remoteError(code)
    }
    // Never try an error response once a frame has consumed a sequence and
    // delivery is uncertain; that would create a gap on the same session.
    return sendPlain(socket, frame)
  }


  function sendEncryptedEventToDevice(deviceId = '', event, payload = {}) {

    if (typeof payload.requestId === 'string' && typeof payload.conversationId === 'string') {
      try {
        const progress = activeSessionManager?.getRequest({deviceId, params: {requestId: payload.requestId}})
        if (progress?.terminal) operationJournal.update(deviceId, payload.requestId, progress).catch(() => {})
      } catch { /* non-operation notifications */ }
    }

    businessProtocol.notify(event, payload, deviceId)
    const normalizedDeviceId = normalizeIdentifier(deviceId, 'deviceId', { minLength: 16, maxLength: 160 })
    const eventName = typeof event === 'string' ? event.trim().slice(0, 120) : ''
    if (!eventName) return { ok: false, sent: 0 }
    const sockets = activeSocketsByDeviceId.get(normalizedDeviceId)
    let sent = 0
    for (const socket of sockets ? [...sockets] : []) {
      const context = socketContexts.get(socket)
      if (!context?.authenticated || !context.session || !isOpen(socket)) continue
      if (sendEncrypted(socket, context, { kind: 'event', event: eventName, payload })) {
        sent += 1
      } else {
        safeSocketClose(socket, 1011, 'encrypted_event_send_failed')
      }
    }
    return { ok: true, sent }
  }


  function getStatus() {
    const devicesOnline = [...activeSocketsByDeviceId.values()].filter((sockets) => sockets.size > 0).length
    const lanAddresses = normalizeLanIpv4Addresses(getLanAddresses())
    const certificateCoveredLanAddresses = runtime.running && runtime.certificateFingerprint
      ? lanAddresses.filter((address) => certificateCoversHost(tlsCache?.cert || '', address))
      : []
    return {
      ...clone(runtime),
      ...clone(configuredSettings),
      // Runtime values win for a live listener; configured settings remain useful while stopped.
      ...(runtime.running ? {
        host: runtime.host,
        port: runtime.port,
        publicEndpoint: runtime.publicEndpoint,
        endpoints: runtime.endpoints
      } : {}),
      running: runtime.running,
      enabled: configuredSettings.enabled,
      devicesOnline,
      smartReady: smartRoute?.state === 'ready',
      // UI-facing, read-only diagnostics: these never affect the QR endpoint
      // selection nor the persisted Remote configuration.
      lanAddresses,
      certificateCoveredLanAddresses,
      configuredSettings: sanitizeRemoteSettingsForConfig(configuredSettings),
      protocolVersion: REMOTE_PROTOCOL_VERSION
    }
  }

  async function createPairing() {
    if (!runtime.running) throw remoteError(runtime.lastError || 'remote_gateway_not_running')
    cleanupExpiredPairings()
    if (configuredSettings.smartConnect) {
      if (!smartRoute) await configureConnect(true)
      if (smartRoute) {
        try { await smartRoute.waitReady(12000) } catch { /* use available LAN/Tunnel route */ }
      }
    }
    await refreshPairingTransport()
    const smartReady = Boolean(configuredSettings.smartConnect && smartRoute?.state === 'ready')
    const identity = await getIdentity()
    const desktopName = await desktopDisplayName()
    const pairingId = randomBase64Url(24)
    const pairingCode = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
    const pairingChallenge = randomBase64Url(32)
    const expiresAtMs = Date.now() + REMOTE_PAIRING_TTL_MS
    const endpoint = runtime.endpoints[0] || (smartReady && `https://connect.invalid/${smartRoute.id}`)
    if (!endpoint) throw remoteError('remote_connect_preparing')

    const pairingPayload = {
      v: REMOTE_PROTOCOL_VERSION,
      desktopId: identity.desktopId,
      desktopName,
      endpoint,
      endpoints: [...runtime.endpoints],
      pairingId,
      pairingChallenge,
      certificateFingerprint: runtime.certificateFingerprint,
      desktopIdentityPublicKey: identity.publicKey,
      expiresAt: new Date(expiresAtMs).toISOString()
    }
    // Compact public QR format. Every security binding remains present; optional
    // endpoint alternatives and explanatory data stay out of the optical payload.
    const payload = {
      v: pairingPayload.v,
      d: pairingPayload.desktopId,
      n: pairingPayload.desktopName,
      e: pairingPayload.endpoint,
      ...(smartReady && { p: smartRoute.id }),
      // Fallbacks are emitted only from runtime.endpoints: LAN addresses are
      // certificate-covered and public Tunnel addresses keep system TLS.
      endpoints: pairingPayload.endpoints,
      i: pairingPayload.pairingId,
      c: pairingPayload.pairingChallenge,
      f: pairingPayload.certificateFingerprint,
      k: pairingPayload.desktopIdentityPublicKey,
      x: pairingPayload.expiresAt
    }

    pairings.set(pairingId, {
      pairingId,
      pairingCodeHash: sha256Base64Url(pairingCode),
      pairingChallenge,
      desktopName,
      endpoint,
      expiresAtMs,
      failureCount: 0,
      attemptCount: 0
    })
    await appendAudit('remote.pairing.created', { result: 'ok' })
    if (typeof onPairingCreated === 'function') {
      try {
        onPairingCreated(clone(pairingPayload))
      } catch {
        // Test/diagnostic observer failures cannot affect the production pairing flow.
      }
    }

    const qrDataUrl = await QRCode.toDataURL(JSON.stringify(payload), {
      // The P-256 identity makes the public payload intentionally dense. Keep
      // enough module pixels for phone cameras instead of shrinking a 320px QR.
      errorCorrectionLevel: 'M',
      margin: 4,
      width: 1024,
      color: { dark: '#000000', light: '#ffffff' }
    })

    return {
      ok: true,
      endpoint,
      endpoints: [...runtime.endpoints],
      pairingCode: `${pairingCode.slice(0, 3)} ${pairingCode.slice(3)}`,
      qrDataUrl,
      qrPayload: JSON.stringify(payload),
      expiresAt: payload.x,
      certificateFingerprint: runtime.certificateFingerprint,
      desktopIdentityPublicKey: identity.publicKey
    }
  }

  async function beginPairing(input) {
    cleanupExpiredPairings()
    const envelope = normalizePairingStartInput(input)
    const pairing = pairings.get(envelope.pairingId)
    if (!pairing || pairing.expiresAtMs <= Date.now()) throw remoteError('remote_pairing_expired')

    const identity = await getIdentity()
    let request
    try {
      request = openDesktopPairingStart({
        desktopPrivateKey: identity.privateKey,
        desktopPublicKey: identity.publicKey,
        context: {
          pairingId: envelope.pairingId,
          pairingChallenge: pairing.pairingChallenge,
          desktopId: identity.desktopId
        },
        input: envelope
      })
    } catch (error) {
      pairing.failureCount = Number(pairing.failureCount || 0) + 1
      if (pairing.failureCount >= MAX_PAIRING_FAILURES) pairings.delete(envelope.pairingId)
      throw error?.code ? error : remoteError('remote_pairing_invalid')
    }

    let pairingCode = ''
    try {
      pairingCode = validatePairingCode(request.pairingCode)
      const isCodeValid = timingSafeEqualBase64Url(pairing.pairingCodeHash, sha256Base64Url(pairingCode))
      const isChallengeValid = timingSafeEqualBase64Url(
        sha256Base64Url(pairing.pairingChallenge),
        sha256Base64Url(request.pairingChallenge)
      )
      if (!isCodeValid || !isChallengeValid) throw remoteError('remote_pairing_invalid')
      request.device = normalizeRemoteDevice(request.device)
    } catch (error) {
      pairing.failureCount = Number(pairing.failureCount || 0) + 1
      if (pairing.failureCount >= MAX_PAIRING_FAILURES) pairings.delete(envelope.pairingId)
      throw error?.code ? error : remoteError('remote_pairing_invalid')
    }
    if (Number(pairing.attemptCount || 0) >= MAX_PAIRING_ATTEMPTS_PER_CODE) {
      throw remoteError('remote_pairing_attempt_limit_reached')
    }

    const devices = await readDevices()
    const existing = devices.devices.find((device) => device.deviceId === request.device.deviceId)
    if (!existing && devices.devices.length >= REMOTE_MAX_DEVICES) {
      throw remoteError('remote_device_limit_reached')
    }

    const response = createDesktopPairingResponse({
      desktopPrivateKey: identity.privateKey,
      desktopPublicKey: identity.publicKey,
      devicePublicKey: request.device.publicKey,
      clientEphemeralPublicKey: envelope.clientEphemeralPublicKey,
      context: {
        pairingId: envelope.pairingId,
        pairingChallenge: pairing.pairingChallenge,
        desktopId: identity.desktopId
      }
    })

    const attemptId = randomBase64Url(24)
    const expiresAtMs = Math.min(pairing.expiresAtMs, Date.now() + PAIR_ATTEMPT_TTL_MS)
    pairing.attemptCount = Number(pairing.attemptCount || 0) + 1
    pairingAttempts.set(attemptId, {
      attemptId,
      pairingId: envelope.pairingId,
      device: request.device,
      rootSecret: response.secrets.rootSecret,
      transcript: response.secrets.transcript,
      expiresAtMs
    })

    return {
      v: REMOTE_PROTOCOL_VERSION,
      pairingAttemptId: attemptId,
      desktopId: identity.desktopId,
      desktopName: normalizeDisplayName(pairing.desktopName, 'Anywhere Desktop'),
      desktopIdentityPublicKey: identity.publicKey,
      serverEphemeralPublicKey: response.serverEphemeralPublicKey,
      desktopProof: response.desktopProof,
      transcriptHash: response.transcriptHash,
      certificateFingerprint: runtime.certificateFingerprint,
      expiresAt: new Date(expiresAtMs).toISOString()
    }
  }

  async function confirmPairing(input) {
    cleanupExpiredPairings()
    const confirmation = normalizePairingConfirmation(input)
    const pairing = pairings.get(confirmation.pairingId)
    if (!pairing || pairing.expiresAtMs <= Date.now()) throw remoteError('remote_pairing_expired')
    const attempt = pairingAttempts.get(confirmation.pairingAttemptId)
    if (!attempt || attempt.expiresAtMs <= Date.now()) throw remoteError('remote_pairing_attempt_expired')
    if (attempt.pairingId !== confirmation.pairingId || attempt.device.deviceId !== confirmation.deviceId) {
      throw remoteError('remote_pairing_invalid')
    }
    if (!verifyPairingProof({
      rootSecret: attempt.rootSecret,
      transcript: attempt.transcript,
      role: 'device',
      proof: confirmation.deviceProof
    })) {
      pairingAttempts.delete(confirmation.pairingAttemptId)
      zeroPairingAttempt(attempt)
      throw remoteError('remote_pairing_proof_invalid')
    }

    // Consume before any awaited storage write. A second concurrent confirm cannot reuse this proof.
    pairingAttempts.delete(confirmation.pairingAttemptId)
    const persistedRootSecret = attempt.rootSecret.toString('base64url')
    const identity = await getIdentity()
    const nextDevice = await mutateDevices(async devices => {
    const existingIndex = devices.devices.findIndex((device) => device.deviceId === attempt.device.deviceId)
    const createdAt = existingIndex >= 0 ? devices.devices[existingIndex].createdAt || nowIso() : nowIso()
    const nextDevice = {
      ...(existingIndex >= 0 ? devices.devices[existingIndex] : {}),
      ...attempt.device,
      rootSecretVersion: REMOTE_PROTOCOL_VERSION,
      encryptedRootSecret: encryptLocalSecret(persistedRootSecret),
      createdAt,
      lastSeenAt: nowIso()
    }
    if (existingIndex >= 0) devices.devices.splice(existingIndex, 1, nextDevice)
    else devices.devices.push(nextDevice)
    await writeDevices(devices)
    return nextDevice
    })

    pairings.delete(attempt.pairingId)
    for (const [attemptId, candidate] of pairingAttempts) {
      if (candidate?.pairingId !== attempt.pairingId) continue
      pairingAttempts.delete(attemptId)
      zeroPairingAttempt(candidate)
    }
    zeroPairingAttempt(attempt)
    closeDeviceSockets(nextDevice.deviceId, 4002, 'device_repaired')

    activeSessionManager?.authorizeDevice?.(nextDevice.deviceId)

    await appendAudit('remote.device.paired', {
      deviceId: nextDevice.deviceId, deviceName: nextDevice.displayName,
      deviceModel: nextDevice.deviceModel, appVersion: nextDevice.appVersion, result: 'ok'
    })
    notifyStatus()

    return {
      v: REMOTE_PROTOCOL_VERSION,
      desktopId: identity.desktopId,
      desktopName: normalizeDisplayName(pairing.desktopName, 'Anywhere Desktop'),
      device: publicDevice(nextDevice),
      certificateFingerprint: runtime.certificateFingerprint,
      desktopIdentityPublicKey: identity.publicKey
    }
  }

  async function handleHttp(request, response) {
    try {
      const parsed = new URL(request.url || '/', 'https://localhost')
      if (request.method === 'GET' && parsed.pathname === REMOTE_HEALTH_PATH) {
        createJsonResponse(response, 200, {
          ok: true,
          service: 'anywhere-desktop-remote',
          protocolVersion: REMOTE_PROTOCOL_VERSION
        })
        return
      }

      if (request.method === 'POST' && parsed.pathname === `${REMOTE_PAIRING_PATH}/start`) {
        const body = await readJsonRequest(request)
        const result = await queuePairing(() => beginPairing(body))
        createJsonResponse(response, 201, { ok: true, ...result })
        return
      }

      if (request.method === 'POST' && parsed.pathname === `${REMOTE_PAIRING_PATH}/confirm`) {
        const body = await readJsonRequest(request)
        const result = await queuePairing(() => confirmPairing(body))
        createJsonResponse(response, 201, { ok: true, ...result })
        return
      }

      createJsonResponse(response, 404, { ok: false, error: 'remote_not_found' })
    } catch (error) {
      createHttpError(response, error)
    }
  }

  async function readJsonRequest(request) {
    const chunks = []
    let total = 0
    for await (const chunk of request) {
      total += chunk.length
      if (total > REMOTE_MAX_REQUEST_BYTES) throw remoteError('remote_request_too_large')
      chunks.push(chunk)
    }
    return parseJsonBuffer(Buffer.concat(chunks), { maxBytes: REMOTE_MAX_REQUEST_BYTES })
  }

  async function dispatchLegacy(context, requestId, method, params) {
    let result
    switch (method) {
        case 'remote.ping':
          result = { at: nowIso() }
          break
        case 'remote.status.get':
          result = {
            status: getStatus(),
            device: publicDevice(context.device),
            capabilities: getCapabilities()
          }
          break
        case 'remote.device.self.get':
          result = { device: publicDevice(context.device) }
          break

        case 'remote.device.profile.update':
          result = await updateDeviceProfile(context.device.deviceId, params)
          context.device = { ...context.device, ...result.device }
          break
        case 'management.catalog':
          if (!remoteManagementService) throw remoteError('remote_method_unavailable')
          result = await remoteManagementService.catalog({params})
          break
        case 'management.mutate':
          if (!remoteManagementService) throw remoteError('remote_method_unavailable')
          result = await remoteManagementService.mutate({deviceId: context.device.deviceId, requestId, params})
          break

        case 'workspace.usage.get':
          if (!context.capabilities.includes('workspace.usage.get') || typeof usageService?.get !== 'function') throw remoteError('remote_method_unavailable')
          result = await usageService.get({params})
          break

        case 'workspace.settings.revision.get':
          if (!context.capabilities.includes('workspace.settings.revision.get') || typeof mobileWorkspaceService?.settingsRevision !== 'function') throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.settingsRevision({params})
          break

        case 'workspace.bootstrap.get':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.bootstrap({ params })
          break
        case 'workspace.avatar.get':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.avatarGet({ params })
          break
        case 'workspace.assistants.list':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.assistantList({ params })
          break
        case 'workspace.assistant.get':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.assistantGet({ params })
          break
        case 'workspace.assistant.patch':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.mutate({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'workspace.agent.catalog':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.agentCatalog({ params })
          break
        case 'workspace.agent.get':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.agentGet({ params })
          break
        case 'workspace.agent.mutate':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.agentMutate({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'workspace.agent.routes.mutate':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.agentRoutesMutate({ deviceId: context.device.deviceId, requestId, params })
          break

        case 'workspace.agent.tags.mutate':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.agentTagsMutate({ deviceId: context.device.deviceId, requestId, params })
          break

        case 'workspace.provider.catalog':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.providerCatalog({ params })
          break
        case 'workspace.provider.get':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.providerGet({ params })
          break
        case 'workspace.provider.mutate':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.providerMutate({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'workspace.provider.folders.mutate':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.providerFoldersMutate({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'workspace.provider.order.mutate':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.providerOrderMutate({ deviceId: context.device.deviceId, requestId, params })
          break

        case 'workspace.provider.models.fetch':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.providerModelsFetch({ params })
          break

        case 'workspace.project.create':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.projectCreate({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'workspace.project.update':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.projectUpdate({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'workspace.project.remove':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.projectRemove({ deviceId: context.device.deviceId, requestId, params })
          break

        case 'workspace.management.catalog.get':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.managementCatalog({ params })
          break

        case 'workspace.management.patch':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.managementPatch({ deviceId: context.device.deviceId, requestId, params })
          break

        case 'workspace.management.details.get':
          if (!mobileWorkspaceService) throw remoteError('remote_method_unavailable')
          result = await mobileWorkspaceService.managementDetails({ params })
          break


        case 'business.config.get':
          if (!businessConfigService) throw remoteError('remote_method_unavailable')
          result = await businessConfigService.get({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'business.config.replace':
          if (!businessConfigService) throw remoteError('remote_method_unavailable')
          result = await businessConfigService.replace({ deviceId: context.device.deviceId, requestId, params })
          break


        case 'attachment.begin':
          if (!uploadManager) throw remoteError('remote_method_unavailable')
          result = await uploadManager.begin({ deviceId: context.device.deviceId, requestId, params, adaptive: context.adaptiveTransfers })
          break
        case 'attachment.chunk':
          if (!uploadManager) throw remoteError('remote_method_unavailable')
          result = Buffer.isBuffer(params.data)
            ? await uploadManager.chunkBytes({deviceId: context.device.deviceId, params: {uploadId: params.uploadId, index: params.index}, data: params.data, adaptive: context.adaptiveTransfers})
            : await uploadManager.chunk({ deviceId: context.device.deviceId, params, adaptive: context.adaptiveTransfers })
          break
        case 'attachment.complete':
          if (!uploadManager) throw remoteError('remote_method_unavailable')
          result = await uploadManager.complete({ deviceId: context.device.deviceId, params })
          break
        case 'attachment.abort':
          if (!uploadManager) throw remoteError('remote_method_unavailable')
          result = await uploadManager.abort({ deviceId: context.device.deviceId, params })
          break

        case 'conversation.assistants.list':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.listAssistants({ deviceId: context.device.deviceId, params })
          break
        case 'conversation.create':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.createConversation({ deviceId: context.device.deviceId, requestId, params })
          break


        case 'conversation.list':
          if (!conversationReadService) throw remoteError('remote_method_unavailable')
          result = await conversationReadService.listConversations(params)
          break
        case 'conversation.messages.list':
          if (!conversationReadService) throw remoteError('remote_method_unavailable')
          result = await conversationReadService.listMessages({ deviceId: context.device.deviceId, params })
          break
        case 'conversation.media.get':
          if (typeof getConversationMedia !== 'function') throw remoteError('remote_method_unavailable')
          result = await getConversationMedia({ deviceId: context.device.deviceId, params, adaptive: context.adaptiveTransfers })
          break

        case 'conversation.windows.list':
          if (!conversationReadService) throw remoteError('remote_method_unavailable')
          result = conversationReadService.getWindows(params)
          break
        case 'conversation.queue.list':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = activeSessionManager.listSendQueue({ deviceId: context.device.deviceId, params })
          break
        case 'conversation.queue.remove':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = activeSessionManager.removeQueuedSend({ deviceId: context.device.deviceId, params })
          break


        case 'conversation.choice.submit':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.submitChoice({ deviceId: context.device.deviceId, params })
          break


        case 'conversation.send':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.send({
            deviceId: context.device.deviceId,
            requestId,
            params
          })
          break
        case 'conversation.cancel':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.cancel({
            deviceId: context.device.deviceId,
            requestId,
            params
          })
          break
        case 'conversation.release':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.release({ deviceId: context.device.deviceId, params })
          break

        case 'conversation.open':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.openForMobile({ deviceId: context.device.deviceId, params })
          break

        case 'conversation.opened.list':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          await activeSessionManager.reconcileDeletedSessions?.()
          result = activeSessionManager.openedSessions({ deviceId: context.device.deviceId, params })
          break
        case 'conversation.takeover':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.takeover({ deviceId: context.device.deviceId, params })
          break
        case 'conversation.handoff':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.handoff({ deviceId: context.device.deviceId, params })
          break
        case 'conversation.close':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.closeConversation({ deviceId: context.device.deviceId, params })
          break


        case 'conversation.context.refresh':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.refreshContext({ deviceId: context.device.deviceId, requestId, params })
          break

        case 'conversation.compact':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.compact({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'conversation.compact.cancel':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.cancelCompact({ deviceId: context.device.deviceId, requestId, params })
          break

        case 'conversation.config.get':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.getConfig({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'conversation.config.patch':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.patchConfig({ deviceId: context.device.deviceId, requestId, params })
          break

        case 'conversation.project.set':
          if (typeof activeSessionManager?.setConversationProject !== 'function') throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.setConversationProject({deviceId: context.device.deviceId, requestId, params})
          break

        case 'conversation.rename':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.renameConversation({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'conversation.delete':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.deleteConversation({ deviceId: context.device.deviceId, requestId, params })
          break


        case 'conversation.message.fork':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.forkMessage({deviceId: context.device.deviceId, requestId, params})
          break
        case 'conversation.message.edit':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.editMessage({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'conversation.message.delete':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.deleteMessage({ deviceId: context.device.deviceId, requestId, params })
          break
        case 'conversation.message.reask':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = await activeSessionManager.reaskMessage({ deviceId: context.device.deviceId, requestId, params })
          break

        case 'conversation.request.get':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = activeSessionManager.getRequest({ deviceId: context.device.deviceId, params })
          break

        case 'conversation.showOnDesktop':
          if (!activeSessionManager) throw remoteError('remote_method_unavailable')
          result = activeSessionManager.showOnDesktop({ params })
          break
        default:
          throw remoteError('remote_method_unavailable')
    }
    return result
  }

  async function handleEncryptedRpc({ socket, context, request }) {
    const requestId = normalizeIdentifier(request.requestId, 'requestId', { minLength: 8, maxLength: 160 })

    const method = typeof request.method === 'string' ? request.method.trim() : ''
    const params = request.params && typeof request.params === 'object' && !Array.isArray(request.params) ? request.params : {}

    try {
      let result
      switch (method) {

        case 'remote.image.binary.negotiate':
          if (!uploadManager || !context.capabilities.includes('attachment.chunk') || Object.keys(params).length) throw remoteError('remote_method_unavailable')
          context.binaryUploads = true
          result = {ok: true}
          break
        case 'remote.transfer.negotiate':
          if (!Array.isArray(params.capabilities) || params.capabilities.length < 1 || params.capabilities.length > 2 || !params.capabilities.includes(RESULT_TRANSFER_CAPABILITY) || new Set(params.capabilities).size !== params.capabilities.length || params.capabilities.some(value => ![RESULT_TRANSFER_CAPABILITY, ADAPTIVE_TRANSFER_CAPABILITY].includes(value)) || Object.keys(params).length !== 1) throw remoteError('remote_parameter_invalid')
          context.resultTransfers = true
          if (params.capabilities.includes(ADAPTIVE_TRANSFER_CAPABILITY)) {context.adaptiveTransfers = true; context.session.enableAdaptiveTransfers()}
          result = {capabilities: [RESULT_TRANSFER_CAPABILITY, ...(context.adaptiveTransfers ? [ADAPTIVE_TRANSFER_CAPABILITY] : [])] }
          break
        case 'remote.transfer.chunk':
          if (!context.resultTransfers) throw remoteError('remote_method_unavailable')
          result = resultTransfers.chunk(context, params)
          break
        case 'remote.transfer.release':
          if (!context.resultTransfers) throw remoteError('remote_method_unavailable')
          result = resultTransfers.release(context, params)
          break


        case 'transfer.request':
          result = await businessProtocol.transfer(context, requestId, params)
          break

        case 'resource.get':
          result = await businessProtocol.resource(context, requestId, params)
          break
        case 'command.submit':
          result = await businessProtocol.command(context, params)
          break
        case 'operation.status.batch':
          result = await businessProtocol.operationStatuses(context, params)
          break
        case 'operation.status.get':
          result = await businessProtocol.operationStatus(context, params)
          break

        case 'remote.contract.negotiate':
          result = businessProtocol.negotiate(context, params)
          break
        case 'conversation.history.payload.get':
          if (!context.resultTransfers || !context.adaptiveTransfers || typeof conversationReadService?.historyPayload !== 'function') throw remoteError('remote_method_unavailable')
          result = conversationReadService.historyPayload({deviceId: context.device.deviceId, params})
          break


        case 'conversation.control.get':
          result = businessProtocol.control(context, params)
          break

        case 'conversation.view.get':
          result = await businessProtocol.view(context, params)
          break
        case 'conversation.changes.get':
          result = businessProtocol.changes(context, params)
          break
        case 'operation.get':
          result = businessProtocol.operation(context, params)
          break
        default:
          result = await dispatchLegacy(context, requestId, method, params)
      }


      if (!sendRpcResult(socket, context, requestId, result, method === 'remote.transfer.chunk' || method === 'conversation.media.get' || method === 'resource.get' && params.resource === 'conversation.media.get', method === 'conversation.history.payload.get')) {
        safeSocketClose(socket, 1011, 'response_send_failed')
        return
      }
      await appendAudit('remote.rpc', { deviceId: context.device.deviceId, result: 'ok', meta: { method } })
    } catch (error) {

      const rawCode = typeof error?.code === 'string' ? error.code : typeof error?.message === 'string' ? error.message : ''
      const code = rawCode.startsWith('remote_')
        ? rawCode
        : rawCode === 'conversation_not_found'
          ? 'remote_conversation_not_found'
          : 'remote_request_failed'
      if (!sendEncrypted(socket, context, {
        kind: 'response',
        requestId,
        ok: false,
        error: { code }
      })) {
        safeSocketClose(socket, 1011, 'error_response_send_failed')
        return
      }
      await appendAudit('remote.rpc', { deviceId: context.device.deviceId, result: code, meta: { method } })
    }
  }

  async function authenticateSocket(socket, context, hello) {
    if (context.closed || context.authenticating || context.authenticated) {
      throw remoteError('remote_session_state_invalid')
    }
    context.authenticating = true
    let helloReplayKey = ''
    let helloReplayExpiry = 0
    try {
      const deviceId = normalizeIdentifier(hello?.deviceId, 'deviceId', { minLength: 16, maxLength: 160 })
      const clientNonce = typeof hello?.clientNonce === 'string' ? hello.clientNonce : ''
      decodeBase64Url(clientNonce, 'clientNonce', { minBytes: 16, maxBytes: 64 })
      cleanupExpiredPairings()
      helloReplayKey = `${deviceId}:${clientNonce}`
      if (seenSessionHelloNonces.has(helloReplayKey)) throw remoteError('remote_session_hello_replayed')
      helloReplayExpiry = Date.now() + SESSION_HELLO_REPLAY_TTL_MS
      // Reserve before any awaited lookup. Concurrent sockets cannot race the same hello.
      seenSessionHelloNonces.set(helloReplayKey, helloReplayExpiry)

      const device = await getDevice(deviceId)
      if (!device) throw remoteError('remote_device_not_found')
      const identity = await getIdentity()
      const rootSecretBuffer = getRootSecret(device)
      let accepted
      try {
        accepted = acceptSessionHello({
          rootSecret: rootSecretBuffer,
          hello,
          expectedDeviceId: device.deviceId,
          expectedDesktopId: identity.desktopId
        })
      } finally {
        rootSecretBuffer.fill(0)
      }
      if (!sendPlain(socket, accepted.accept)) throw remoteError('remote_session_accept_send_failed')

      if (context.handshakeTimer) clearTimeout(context.handshakeTimer)

      context.authenticated = true

      context.capabilities = getCapabilities()
      context.device = device
      context.session = accepted.session
      unauthenticatedSocketCount = Math.max(0, unauthenticatedSocketCount - 1)
      closeDeviceSockets(device.deviceId, 4002, 'device_session_replaced')
      const sockets = activeSocketsByDeviceId.get(device.deviceId) || new Set()
      sockets.add(socket)
      activeSocketsByDeviceId.set(device.deviceId, sockets)

      if (!sendEncrypted(socket, context, {
        kind: 'event',
        event: 'remote.welcome',
        payload: {
          protocolVersion: REMOTE_PROTOCOL_VERSION,
          desktopId: identity.desktopId,
          device: publicDevice(device),
          connectId: smartRoute?.id || null,
          capabilities: getCapabilities()
        }
      })) {
        throw remoteError('remote_welcome_send_failed')
      }

      notifyStatus()
      // Security admission is complete. Non-essential persistence must not hold
      // the welcome/handshake, and a storage error must not kill a valid session.
      setImmediate(() => {
        touchDevice(device.deviceId, device.encryptedRootSecret).catch(() => {})
        appendAudit('remote.session.opened', {
          deviceId: device.deviceId, deviceName: device.displayName,
          deviceModel: device.deviceModel, appVersion: device.appVersion, result: 'ok'
        })
      })
    } catch (error) {
      if (!context.authenticated && helloReplayKey && seenSessionHelloNonces.get(helloReplayKey) === helloReplayExpiry) {
        seenSessionHelloNonces.delete(helloReplayKey)
      }
      throw error
    } finally {
      context.authenticating = false
    }
  }

  async function handleSocketMessage(socket, raw, binary = false) {
    const context = socketContexts.get(socket)
    if (!context) return
    try {
      if (binary && (!context.authenticated || !context.binaryUploads)) throw remoteError('remote_binary_not_negotiated')
      const message = binary ? null : parsePlainSocketMessage(raw, context.adaptiveTransfers ? TRANSFER_MAX_FRAME_BYTES : REMOTE_MAX_FRAME_BYTES)
      if (!context.authenticated) {
        await authenticateSocket(socket, context, message)
        return
      }

      const request = binary ? context.session.decryptBinary(raw) : context.session.decrypt(message)

      if (request.kind !== 'request') throw remoteError('remote_request_invalid')
      // Validate admission while still in the ordered frame lane. Negotiation
      // executes synchronously before its first await; business completion does not.
      normalizeIdentifier(request.requestId, 'requestId', {minLength: 8, maxLength: 160})
      void Promise.resolve(context.rpcScheduler.schedule(request, () => {
        if (context.closed) {if (binary) request.params.params.data.fill(0);return}
        if (binary) {
          const bytes = request.params.params.data
          if (context.binaryInFlight + bytes.length > 8 * 1024 * 1024) {bytes.fill(0);throw remoteError('remote_transfer_capacity')}
          context.binaryInFlight += bytes.length
          return handleEncryptedRpc({socket, context, request}).finally(() => {context.binaryInFlight -= bytes.length;bytes.fill(0)})
        }
        return handleEncryptedRpc({socket, context, request})
      })).catch(() => {if (!context.closed) safeSocketClose(socket, 1011, 'rpc_dispatch_failed')})
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'remote_socket_error'

      log('warn', 'socket message rejected', { code, deviceId: context.device?.deviceId || '' })
      if (context.authenticated) {
        sendEncrypted(socket, context, { kind: 'event', event: 'remote.error', payload: { code } })
      }
      context.closed = true
      safeSocketClose(socket, 4003, code)
    }
  }

  function attachWebSocketHandlers(wss) {
    wss.on('connection', (socket, request) => {
      if (unauthenticatedSocketCount >= MAX_UNAUTHENTICATED_SOCKETS) {
        safeSocketClose(socket, 1013, 'too_many_pending_connections')
        return
      }
      const activeCount = [...activeSocketsByDeviceId.values()].reduce((count, sockets) => count + sockets.size, 0)
      if (activeCount >= MAX_AUTHENTICATED_SOCKETS) {
        safeSocketClose(socket, 1013, 'too_many_connections')
        return
      }

      const context = {

        binaryInFlight: 0,
        incomingBytes: 0,
        closed: false,
        authenticated: false,
        authenticating: false,
        device: null,
        session: null,
        messageQueue: Promise.resolve(),

        rpcScheduler: createRpcScheduler(),
        remoteAddress: typeof request?.socket?.remoteAddress === 'string' ? request.socket.remoteAddress : ''
      }
      unauthenticatedSocketCount += 1
      context.handshakeTimer = setTimeout(() => {
        if (!context.authenticated) safeSocketClose(socket, 4008, 'session_handshake_timeout')
      }, HANDSHAKE_TIMEOUT_MS)
      socketContexts.set(socket, context)

      socket.on('message', (raw, isBinary) => {

        if (isBinary && (!context.authenticated || !context.binaryUploads)) {safeSocketClose(socket, 1003, 'binary_frames_not_supported'); return}
        if (isBinary && raw.length > 2 * 1024 * 1024 + 2048 || context.incomingBytes + raw.length > 32 * 1024 * 1024) {safeSocketClose(socket, 1009, 'remote_payload_size_invalid');return}
        context.incomingBytes += raw.length
        // Only authentication/decryption/admission share this lane. Business
        // completion must not delay the next AEAD sequence check or heartbeat.
        context.messageQueue = context.messageQueue
          .then(async () => {
            try {if (!context.closed) await handleSocketMessage(socket, raw, isBinary)}
            finally {context.incomingBytes -= raw.length}
          })
          .catch(() => {})
      })
      socket.on('close', () => removeSocketContext(socket))
      socket.on('error', () => removeSocketContext(socket))
    })

    wss.on('wsClientError', (_error, socket) => {
      try {
        socket.destroy()
      } catch {
        // ignore malformed upgrade races
      }
    })
  }

  async function startServer(settings) {
    assertSecureStorage()
    const lanAddresses = getLanAddresses()
    const [identity, tls] = await Promise.all([getIdentity(), refreshTlsForCurrentLanIfSafe(lanAddresses)])
    await uploadManager?.initialize?.()
    const nextServer = https.createServer({ key: tls.key, cert: tls.cert }, handleHttp)
    const nextWebSocketServer = new WebSocketServer({
      noServer: true,
      maxPayload: TRANSFER_MAX_FRAME_BYTES,
      perMessageDeflate: false
    })
    attachWebSocketHandlers(nextWebSocketServer)

    nextServer.on('upgrade', (request, socket, head) => {
      try {
        const parsed = new URL(request.url || '/', 'wss://localhost')
        if (parsed.pathname !== REMOTE_SOCKET_PATH) {
          socket.destroy()
          return
        }
        nextWebSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
          nextWebSocketServer.emit('connection', webSocket, request)
        })
      } catch {
        socket.destroy()
      }
    })

    await new Promise((resolve, reject) => {
      const onError = (error) => {
        nextServer.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        nextServer.off('error', onError)
        resolve()
      }
      nextServer.once('error', onError)
      nextServer.once('listening', onListening)
      nextServer.listen(settings.port, settings.host)
    })

    server = nextServer
    webSocketServer = nextWebSocketServer
    await configureConnect(settings.smartConnect)

    activeSessionManager?.resume?.()
    runtime = {
      running: true,
      enabled: true,
      host: settings.host,
      port: settings.port,
      publicEndpoint: settings.publicEndpoint,
      endpoints: buildEndpoints(settings, { cert: tls.cert, lanAddresses }),
      certificateFingerprint: tls.fingerprint,
      desktopId: identity.desktopId,
      desktopPublicKey: identity.publicKey,
      lastError: '',
      startedAt: nowIso(),
      protocolVersion: REMOTE_PROTOCOL_VERSION
    }
    await appendAudit('remote.gateway.started', { result: 'ok', meta: { host: settings.host, port: settings.port } })
    notifyStatus()
  }

  async function stopNow({ clearEnabled = false } = {}) {

    cleanupExpiredPairings()
    pairings.clear()
    for (const attempt of pairingAttempts.values()) zeroPairingAttempt(attempt)
    pairingAttempts.clear()

    for (const deviceId of [...activeSocketsByDeviceId.keys()]) closeDeviceSockets(deviceId, 4000, 'gateway_stopped')
    // Invalidate pending commands before waiting for writer cleanup. Socket disconnect alone
    // must not stop accepted turns, but explicit gateway shutdown must cancel them.
    try {
      await activeSessionManager?.closeAll?.()
      await uploadManager?.stop?.()
    } catch (error) {
      activeSessionManager?.resume?.()
      throw error
    }

    await configureConnect(false)
    const closingWss = webSocketServer
    const closingServer = server
    webSocketServer = null
    server = null
    unauthenticatedSocketCount = 0

    resultTransfers.clear()

    if (closingWss) {
      try {
        closingWss.clients.forEach((socket) => safeSocketClose(socket, 4000, 'gateway_stopped'))
        closingWss.close()
      } catch {
        // ignore close race
      }
    }
    if (closingServer) {
      await new Promise((resolve) => {
        try {
          closingServer.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }

    if (clearEnabled) configuredSettings = { ...configuredSettings, enabled: false }
    runtime = {
      ...createStoppedRuntime(),
      host: configuredSettings.host,
      port: configuredSettings.port,
      publicEndpoint: configuredSettings.publicEndpoint,
      enabled: configuredSettings.enabled,
      protocolVersion: REMOTE_PROTOCOL_VERSION
    }
    notifyStatus()
  }

  async function configureNow(config = {}) {
    const settings = normalizeRemoteSettings(config)
    const previousSettings = configuredSettings
    configuredSettings = { ...settings }
    const sameListener = runtime.running && runtime.host === settings.host && runtime.port === settings.port
    if (!settings.enabled) {
      try {
        await stopNow({ clearEnabled: true })
      } catch (error) {
        configuredSettings = previousSettings
        throw error
      }
      return getStatus()
    }

    if (sameListener) {
      const previousConnectId = smartRoute?.id
      await configureConnect(settings.smartConnect)
      if (previousConnectId !== smartRoute?.id) {
        broadcastEncryptedEvent('remote.connect.changed', { connectId: smartRoute?.id || null })
      }
      const lanAddresses = getLanAddresses()
      const tls = await getTlsMaterial(lanAddresses)
      activeSessionManager?.resume?.()

      runtime = {
        ...runtime,
        enabled: true,
        publicEndpoint: settings.publicEndpoint,
        endpoints: buildEndpoints(settings, { cert: tls.cert, lanAddresses }),
        lastError: ''
      }
      notifyStatus()
      return getStatus()
    }

    await stopNow()
    try {
      await startServer(settings)
    } catch (error) {
      await uploadManager?.stop?.().catch?.(() => {})
      runtime = {
        ...createStoppedRuntime(),
        enabled: true,
        host: settings.host,
        port: settings.port,
        publicEndpoint: settings.publicEndpoint,
        endpoints: buildEndpoints(settings, { cert: tlsCache?.cert || '' }),
        lastError: statusErrorCode(error),
        protocolVersion: REMOTE_PROTOCOL_VERSION
      }
      log('error', 'gateway startup failed', { code: runtime.lastError })
      notifyStatus()
    }
    return getStatus()
  }

  async function listDevices() {
    const data = await readDevices()
    return {
      ok: true,
      devices: data.devices.map(publicDevice).sort((left, right) => String(right.lastSeenAt).localeCompare(String(left.lastSeenAt)))
    }
  }

  async function revokeDevice(deviceId) {
    const normalizedId = normalizeIdentifier(deviceId, 'deviceId', { minLength: 16, maxLength: 160 })
    const {removed, removedDevice} = await mutateDevices(async data => {
    const removedDevice = data.devices.find((device) => device.deviceId === normalizedId)
    const nextDevices = data.devices.filter((device) => device.deviceId !== normalizedId)
    const removed = nextDevices.length !== data.devices.length
    if (removed) await writeDevices({ version: REMOTE_PROTOCOL_VERSION, devices: nextDevices })
    return {removed, removedDevice}
    })
    if (removed) {
      closeDeviceSockets(normalizedId, 4001, 'device_revoked')

      await activeSessionManager?.revokeDevice?.(normalizedId)
      await uploadManager?.cleanupDevice?.(normalizedId)

      await appendAudit('remote.device.revoked', {
        deviceId: normalizedId, deviceName: normalizeDisplayName(removedDevice?.displayName),
        deviceModel: removedDevice?.deviceModel, appVersion: removedDevice?.appVersion, result: 'ok'
      })
      notifyStatus()
    }
    return { ok: true, removed, deviceId: normalizedId }
  }

  async function renameDevice(deviceId, displayName) {
    const normalizedId = normalizeIdentifier(deviceId, 'deviceId', { minLength: 16, maxLength: 160 })
    const normalizedName = normalizeDisplayName(displayName, '')
    if (!normalizedName) throw remoteError('remote_device_name_required')
    const device = await mutateDevices(async data => {
    const index = data.devices.findIndex((device) => device.deviceId === normalizedId)
    if (index < 0) throw remoteError('remote_device_not_found')
    data.devices[index] = { ...data.devices[index], displayName: normalizedName }
    await writeDevices(data)
    return data.devices[index]
    })
    await appendAudit('remote.device.renamed', { deviceId: normalizedId, result: 'ok' })
    notifyStatus()
    return { ok: true, device: publicDevice(device) }
  }

  async function getAuditLog() {

    await auditQueue.flush()
    const stored = await storageGet(AUDIT_STORAGE_KEY, { version: REMOTE_PROTOCOL_VERSION, entries: [] })
    const devices = await readDevices()
    const profiles = new Map(devices.devices.map((device) => [device.deviceId, {
      deviceName: normalizeDisplayName(device.displayName),
      deviceModel: normalizeDisplayName(device.deviceModel, '').slice(0, 80),
      appVersion: normalizeDisplayName(device.appVersion, '').slice(0, 80)
    }]))
    const labels = {
      'remote.device.paired': '新手机已配对',
      'remote.device.revoked': '已撤销设备',
      'remote.device.renamed': '已更新设备名称',
      'remote.session.opened': '手机已连接'
    }
    const entries = recentAuditEntries(stored?.entries)
      .filter((entry) => Object.hasOwn(labels, entry.type))
    // A revoked device is no longer in the active map. Reuse its most recent
    // retained public profile so older connection records remain informative.
    const historicProfiles = new Map()
    for (const entry of entries) {
      if (!entry.deviceId || historicProfiles.has(entry.deviceId)) continue
      historicProfiles.set(entry.deviceId, {
        deviceName: normalizeDisplayName(entry.deviceName, ''),
        deviceModel: normalizeDisplayName(entry.deviceModel, '').slice(0, 80),
        appVersion: normalizeDisplayName(entry.appVersion, '').slice(0, 80)
      })
    }
    return {
      ok: true,
      entries: entries.map((entry) => {
        const profile = profiles.get(entry.deviceId) || historicProfiles.get(entry.deviceId) || {
          deviceName: normalizeDisplayName(entry.deviceName, ''),
          deviceModel: normalizeDisplayName(entry.deviceModel, '').slice(0, 80),
          appVersion: normalizeDisplayName(entry.appVersion, '').slice(0, 80)
        }
        return { at: entry.at, action: labels[entry.type], ...profile }
      })
    }
  }

  return {
    configure: (config = {}) => queue(() => configureNow(config)),
    stop: () => queue(() => stopNow({ clearEnabled: false })),
    getStatus,

    setUsageService: service => {usageService = service},

    getPublicSettings: () => sanitizeRemoteSettingsForConfig(configuredSettings),
    broadcastEvent: (event, payload = {}) => broadcastEncryptedEvent(event, payload),
    sendEventToDevice: (deviceId, event, payload = {}) => sendEncryptedEventToDevice(deviceId, event, payload),
    setSessionManager: (nextSessionManager = null) => {
      activeSessionManager = nextSessionManager && typeof nextSessionManager === 'object' ? nextSessionManager : null
      return { ok: true, capabilities: getCapabilities() }
    },
    handleRendererEvent: (input = {}) => activeSessionManager?.handleRendererEvent(input) || { ok: false, error: 'remote_session_manager_unavailable' },
    handleWindowClosed: (windowRef = '') => activeSessionManager?.handleWindowClosed(windowRef) || { ok: true },
    createPairing: () => queue(() => queuePairing(() => createPairing())),
    listDevices,
    revokeDevice: (deviceId) => queue(() => revokeDevice(deviceId)),
    renameDevice: (deviceId, displayName) => queue(() => renameDevice(deviceId, displayName)),
    getAuditLog,
    // Pairing endpoints are intentionally internal to the HTTPS request handler.
    // Exporting no direct secret/root-key API prevents accidental IPC exposure.
    get protocolVersion() {
      return REMOTE_PROTOCOL_VERSION
    },
    get appVersion() {
      return String(getAppVersion?.() || '')
    }
  }
}
