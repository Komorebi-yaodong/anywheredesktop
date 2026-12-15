import { createHmac, timingSafeEqual, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createConnection, isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { createRequire } from 'node:module'

export const meetingAlpn = [...Buffer.from('anywhere/meet/3')]
const knockAlpn = [...Buffer.from('anywhere/knock/2')]
export const alpn = [...Buffer.from('anywhere/remote/2')]
const nativeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)

function networkSnapshot() {
  return Object.values(networkInterfaces()).flat().filter(Boolean)
    .map(item => `${item.family}:${item.address}`).sort().join('|')
}

function failureKind(error) {
  const text = `${error?.name || ''} ${error?.message || ''}`.toLowerCase()
  if (text.includes('meeting_wait') || text.includes('timed out') || text.includes('timeout')) return 'timeout'
  if (text.includes('unpaired')) return 'unauthorized'
  if (text.includes('gateway_unavailable')) return 'gateway_unavailable'
  if (text.includes('closed') || text.includes('connection lost') || text.includes('eof') || text.includes('reset') || text.includes('broken pipe')) return 'peer_closed'
  if (text.includes('write') || text.includes('send')) return 'write_failed'
  if (text.includes('read')) return 'read_failed'
  return 'other'
}

export async function meetingInfo(signal) {
  const response = await fetch('https://pp.141277.xyz/v2/info', { redirect: 'error', signal })
  if (!response.ok) throw new Error('meeting_unavailable')
  const { id, address } = await response.json()
  if (!/^[a-f0-9]{64}$/.test(id) || !/^([0-9]{1,3}\.){3}[0-9]{1,3}:7842$/.test(address)) throw new Error('meeting_invalid')
  return { id, address }
}

export function parseObserved(bytes) {
  const value = Buffer.from(bytes)
  const port = value.readUInt16BE(16)
  const mapped = value.subarray(0, 10).every(byte => byte === 0) && value[10] === 255 && value[11] === 255
  if (mapped) return `${[...value.subarray(12, 16)].join('.')}:${port}`
  const groups = Array.from({length: 8}, (_, index) => value.readUInt16BE(index * 2).toString(16))
  return `[${groups.join(':')}]:${port}`
}

export function candidateKey(secret, desktop, peer) {
  const capability = createHmac('sha256', secret).update('Anywhere Connect capability v1').digest()
  return createHmac('sha256', capability).update(`Anywhere Connect addresses v2\n${desktop}\n${peer}`).digest()
}

export function meetingProof(secret, desktop, peer) {
  const capability = createHmac('sha256', secret).update('Anywhere Connect capability v1').digest()
  return createHmac('sha256', capability).update(`Anywhere Connect meet v2\n${desktop}\n${peer}`).digest()
}

// The first 32 bytes select a live QR or a paired device, bound to the authenticated QUIC peer.
export function accessProof(secret, desktop, peer) {
  const capability = createHmac('sha256', secret).update('Anywhere Connect capability v1').digest()
  return createHmac('sha256', capability).update(`Anywhere Connect tunnel v1\n${desktop}\n${peer}`).digest()
}

export function sealedCandidates(endpoint, key) {
  const plain = Buffer.alloc(52)
  const local = Object.values(networkInterfaces()).flat().filter(item => !item.internal)
  const addresses = endpoint.addr().directAddresses()
  const v4 = addresses.filter(value => isIPv4(value.split(':')[0]))
  const v6 = addresses.filter(value => /^\[[23][0-9a-f]{3}:/i.test(value))
  for (const [index, value] of v4.slice(0, 2).entries()) {
    const [ip, port] = value.split(':')
    if (!local.some(item => item.address === ip)) continue
    plain.set(ip.split('.').map(Number), index * 6)
    plain.writeUInt16BE(Number(port), index * 6 + 4)
  }
  for (const [index, value] of v6.slice(0, 2).entries()) {
    const [ip, port] = value.slice(1).split(']:')
    const [left, right] = ip.split('::').map(side => side ? side.split(':') : [])
    const groups = right ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left
    const offset = 12 + index * 18
    groups.forEach((group, n) => plain.writeUInt16BE(parseInt(group, 16), offset + 2 * n))
    plain.writeUInt16BE(Number(port), offset + 16)
  }
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
}

/** Decrypt a peer's sealed candidate block. Invalid blocks are ignored, never trusted as identity. */
export function openCandidates(bytes, key) {
  const block = Buffer.from(bytes)
  if (block.length !== 80) throw new Error('candidate_block_invalid')
  const decipher = createDecipheriv('aes-256-gcm', key, block.subarray(0, 12))
  decipher.setAuthTag(block.subarray(64, 80))
  const plain = Buffer.concat([decipher.update(block.subarray(12, 64)), decipher.final()])
  const addresses = []
  const portAt = offset => plain.readUInt16BE(offset)
  for (const offset of [0, 6]) {
    const port = portAt(offset + 4)
    if (port) addresses.push(`${[...plain.subarray(offset, offset + 4)].join('.')}:${port}`)
  }
  for (const offset of [12, 30]) {
    const port = portAt(offset + 16)
    if (!port) continue
    const groups = Array.from({ length: 8 }, (_, index) => plain.readUInt16BE(offset + index * 2).toString(16))
    addresses.push(`[${groups.join(':')}]:${port}`)
  }
  return addresses
}

async function pipeTls(stream, socket) {
  const { send, recv } = stream
  const closed = new AbortController()
  socket.once('close', () => closed.abort())
  socket.on('error', () => socket.destroy())
  const upload = async () => {
    for await (const chunk of socket) await send.writeAll([...chunk])
    await send.finish()
  }
  const download = async () => {
    while (!socket.destroyed) {
      const bytes = await recv.read(65536)
      if (!bytes.length) break
      if (!socket.write(Buffer.from(bytes))) await once(socket, 'drain', { signal: closed.signal })
    }
    socket.end()
  }
  try {
    const ended = () => { void recv.stop(0n).catch(() => {}) }
    socket.once('close', ended)
    await Promise.all([upload(), download()])
  } finally {
    socket.destroy()
    await recv.stop(0n).catch(() => {})
  }
}

export async function startConnect({ seed, server, authorize, directory = meetingInfo, onStateChange = () => {}, onDiagnostic = () => {}, bindAddr = '' }) {
  const iroh = nativeRequire('@number0/iroh')
  const key = iroh.SecretKey.fromBytes([...seed])
  const builder = iroh.Endpoint.builder()
  builder.applyMinimal()
  builder.secretKey(key.toBytes())
  builder.alpns([alpn])
  // No relay transport exists on this endpoint, even during path migration.
  builder.relayMode(iroh.RelayMode.disabled())
  if (bindAddr) builder.bindAddr(bindAddr)
  const endpoint = await builder.bind()
  const id = endpoint.id().toString()
  const diagnose = (event, fields = {}) => { try { onDiagnostic?.(event, fields) } catch { /* diagnostics cannot break transport */ } }
  const controller = new AbortController()
  const sessions = new Set()
  const sockets = new Set()
  let timer
  let control
  let failures = 0
  let networkTimer
  let state = 'preparing'
  let readyResolve
  let waiters = new Set()
  const ready = new Promise(resolve => { readyResolve = resolve })
  const notifyState = () => {
    try { onStateChange(state) } catch { /* status listeners cannot break transport */ }
  }
  const setState = (next) => {
    if (state === next) return
    state = next
    notifyState()
  }
  const resolveReady = () => {
    setState('ready')
    readyResolve?.()
    readyResolve = null
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
    waiters.clear()
  }
  const waitReady = (timeoutMs = 8000) => {
    if (state === 'ready') return Promise.resolve()
    if (state === 'closed') return Promise.reject(Object.assign(new Error('connect_closed'), { code: 'remote_connect_closed' }))
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          waiters.delete(waiter)
          reject(Object.assign(new Error('connect_preparing'), { code: 'remote_connect_preparing' }))
        }, timeoutMs)
      }
      waiters.add(waiter)
    })
  }

  async function announce() {
    let heartbeat
    let current
    let stage = 'directory'
    setState('preparing')
    diagnose('MEETING_CONNECTING')
    try {
      const info = await directory(AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]))
      if (controller.signal.aborted) return
      stage = 'meeting_connect'
      const address = new iroh.EndpointAddr(iroh.EndpointId.fromString(info.id), null, [info.address])
      current = await endpoint.connect(address, meetingAlpn)
      control = current
      stage = 'meeting_ack'
      const {send, recv} = await current.openBi()
      await send.writeAll([1])
      if ((await recv.readExact(1))[0] !== 1) throw new Error('meeting_not_ready')
      failures = 0
      resolveReady()
      diagnose('MEETING_READY')
      heartbeat = setInterval(() => {
        send.writeAll([0]).catch(() => control?.close(0n, []))
      }, 20000)
      heartbeat.unref()
      while (!controller.signal.aborted) {
        stage = 'offer_wait'
        const offer = Buffer.from(await recv.readExact(162))
        diagnose('OFFER_RECEIVED')
        const peer = offer.subarray(0, 32).toString('hex')
        const proof = offer.subarray(32, 64)
        let addressKey
        stage = 'offer_authorize'
        const allowed = await authorize(secret => {
          if (!timingSafeEqual(proof, meetingProof(secret, id, peer))) return false
          addressKey = candidateKey(secret, id, peer)
          return true
        })
        if (!allowed) { diagnose('OFFER_REJECTED'); continue }
        diagnose('OFFER_AUTHORIZED')
        stage = 'offer_respond'
        const remote = parseObserved(offer.subarray(64, 82))
        let peerCandidates = []
        try { peerCandidates = openCandidates(offer.subarray(82, 162), addressKey) } catch { diagnose('OFFER_CANDIDATES_INVALID') }
        const targets = [...new Set([remote, ...peerCandidates])]
        const target = new iroh.EndpointAddr(iroh.EndpointId.fromString(peer), null, targets)
        // Probe every authenticated candidate; the selected path may be IPv4 or IPv6.
        diagnose('KNOCK_SENT', { v4: targets.filter(value => !value.startsWith('[')).length, v6: targets.filter(value => value.startsWith('[')).length })
        void endpoint.connect(target, knockAlpn).then(c => { diagnose('KNOCK_CONNECTED'); c.close(0n, []) }).catch(() => diagnose('KNOCK_FAILED'))
        await send.writeAll([1, ...offer.subarray(0, 32), ...sealedCandidates(endpoint, addressKey)])
        diagnose('CANDIDATES_SENT')
      }
    } catch (error) {
      // A changed network invalidates the observed address. Re-announce the same identity.
      if (!controller.signal.aborted) diagnose('MEETING_FAILED', { stage, kind: failureKind(error) })
      failures++
    } finally {
      clearInterval(heartbeat)
      if (control === current) {
        current?.close(0n, [])
        control = null
      }
      if (!controller.signal.aborted) {
        setState('preparing')
        timer = setTimeout(announce, Math.min(30000, 1000 * 2 ** Math.min(failures, 5)))
        timer.unref()
      }
    }
  }
  if (directory) {
    let snapshot = networkSnapshot()
    networkTimer = setInterval(() => {
      const next = networkSnapshot()
      if (next === snapshot) return
      snapshot = next
      diagnose('NETWORK_CHANGED')
      failures = 0
      control?.close(0n, [])
      for (const connection of sessions) connection.close(0n, [])
    }, 5000)
    networkTimer.unref?.()
    void announce()
  } else {
    setState('ready')
    readyResolve?.()
    readyResolve = null
  }

  async function serve(stream, connection, ref) {
    const { recv, send } = stream
    const deadline = setTimeout(() => recv.stop(1n).catch(() => {}), 10000)
    let stage = 'proof'
    try {
      const proof = Buffer.from(await recv.readExact(32))
      clearTimeout(deadline)
      const peer = connection.remoteId().toString()
      const allowed = await authorize(secret => timingSafeEqual(proof, accessProof(secret, id, peer)))
      if (!allowed) { diagnose('DIRECT_PROOF_REJECTED', { ref }); throw new Error('unpaired') }
      diagnose('DIRECT_PROOF_OK', { ref })
      if (controller.signal.aborted || !server.listening) throw new Error('gateway_unavailable')
      stage = 'gateway'
      const { address, port } = server.address()
      const host = address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '::1' : address
      // Only the currently owned HTTPS listener; never accept a destination from a peer.
      const socket = createConnection({ host, port })
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.once('connect', () => diagnose('GATEWAY_CONNECTED', { ref }))
      stage = 'pipe'
      diagnose('DIRECT_STREAM_ACCEPTED', { ref })
      await pipeTls({ recv, send }, socket)
      diagnose('DIRECT_CLOSED', { ref })
    } catch (error) {
      diagnose('DIRECT_FAILED', { ref, stage, kind: failureKind(error) })
      await Promise.allSettled([recv.stop(1n), send.reset(1n)])
    } finally { clearTimeout(deadline) }
  }
  async function handle(incoming) {
    const ref = randomBytes(4).toString('hex')
    let connection
    try {
      connection = await (await incoming.accept()).connect()
    } catch (error) {
      diagnose('DIRECT_FAILED', { ref, stage: 'accept', kind: failureKind(error) })
      throw error
    }
    if (controller.signal.aborted) return connection.close(0n, [])
    sessions.add(connection)
    diagnose('DIRECT_OPENED', { ref })
    try {
      while (!controller.signal.aborted) {
        const stream = await connection.acceptBi()
        void serve(stream, connection, ref).catch(() => {})
      }
    } finally { sessions.delete(connection); diagnose('DIRECT_CONNECTION_CLOSED', { ref }) }
  }
  async function listen() {
    while (!controller.signal.aborted) {
      const incoming = await endpoint.acceptNext()
      if (!incoming) return
      void handle(incoming).catch(() => {})
    }
  }
  void listen().catch(error => diagnose('DIRECT_LISTENER_FAILED', { kind: failureKind(error) }))
  return {
    id, endpoint, ready, waitReady,
    get state() { return state },
    isReady: () => state === 'ready',
    async close() {
      controller.abort()
      clearInterval(networkTimer)
      control?.close(0n, [])
      clearTimeout(timer)
      setState('closed')
      for (const waiter of waiters) {
        clearTimeout(waiter.timer)
        waiter.reject(Object.assign(new Error('connect_closed'), { code: 'remote_connect_closed' }))
      }
      waiters.clear()
      for (const socket of sockets) socket.destroy()
      for (const connection of sessions) connection.close(0n, [])
      await endpoint.close()
    }
  }
}
