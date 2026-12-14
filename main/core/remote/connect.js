import { createHmac, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { createRequire } from 'node:module'

export const relay = 'https://pp.141277.xyz/'
export const alpn = [...Buffer.from('anywhere/remote/2')]
const nativeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)

export async function registerNode(key, url = relay, signal) {
  const timestamp = Date.now()
  const id = key.public().toString()
  const message = Buffer.from(`Anywhere Connect v1\npp.141277.xyz\n${id}\n${timestamp}`)
  const signature = Buffer.from(key.sign([...message]).toBytes()).toString('hex')
  const response = await fetch(new URL('/v1/register', url), {
    method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
    body: JSON.stringify({ id, timestamp, signature }), signal: signal || AbortSignal.timeout(8000)
  })
  if (!response.ok || await response.text() !== 'true') throw new Error('connect_registration_failed')
}

// The first 32 bytes select a live QR or a paired device, bound to the authenticated QUIC peer.
export function accessProof(secret, desktop, peer) {
  const capability = createHmac('sha256', secret).update('Anywhere Connect capability v1').digest()
  return createHmac('sha256', capability).update(`Anywhere Connect tunnel v1\n${desktop}\n${peer}`).digest()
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

export async function startConnect({ seed, server, authorize, register = registerNode, local = false }) {
  const iroh = nativeRequire('@number0/iroh')
  const key = iroh.SecretKey.fromBytes([...seed])
  const builder = iroh.Endpoint.builder()
  builder.applyMinimal()
  builder.secretKey(key.toBytes())
  builder.alpns([alpn])
  const map = iroh.RelayMap.empty()
  map.insert({ url: relay, quicPort: 7842 })
  builder.relayMode(local ? iroh.RelayMode.disabled() : iroh.RelayMode.custom(map))
  const endpoint = await builder.bind()
  const id = endpoint.id().toString()
  const controller = new AbortController()
  const sessions = new Set()
  const sockets = new Set()
  let timer
  let failures = 0
  let refreshing = false
  async function refresh() {
    if (controller.signal.aborted || refreshing) return
    refreshing = true
    clearTimeout(timer)
    try {
      await register(key, relay, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
      if (controller.signal.aborted) return
      failures = 0
    } catch { failures++ } finally { refreshing = false }
    if (!controller.signal.aborted) {
      timer = setTimeout(refresh, failures ? Math.min(60000, 2000 * 2 ** failures) : 3600000)
      timer.unref()
    }
  }
  // Re-register after loss of the relay, including a relay restart that discarded leases.
  // N-API 1.2.0 emits (error, urls), though its declaration lists just urls.
  const home = local ? null : endpoint.watchHomeRelay((first, second) => {
    const urls = Array.isArray(first) ? first : second
    if (Array.isArray(urls) && !urls.length && !controller.signal.aborted && !refreshing) {
      clearTimeout(timer)
      timer = setTimeout(refresh, 5000)
      timer.unref()
    }
  })
  if (!local) void refresh()

  async function serve(stream, connection) {
    const { recv, send } = stream
    const deadline = setTimeout(() => recv.stop(1n).catch(() => {}), 10000)
    try {
      const proof = Buffer.from(await recv.readExact(32))
      clearTimeout(deadline)
      const peer = connection.remoteId().toString()
      const allowed = await authorize(secret => timingSafeEqual(proof, accessProof(secret, id, peer)))
      if (!allowed || controller.signal.aborted || !server.listening) throw new Error('unpaired')
      const { address, port } = server.address()
      const host = address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '::1' : address
      // Only the currently owned HTTPS listener; never accept a destination from a peer.
      const socket = createConnection({ host, port })
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      await pipeTls({ recv, send }, socket)
    } catch {
      await Promise.allSettled([recv.stop(1n), send.reset(1n)])
    } finally { clearTimeout(deadline) }
  }
  async function handle(incoming) {
    const connection = await (await incoming.accept()).connect()
    if (controller.signal.aborted) return connection.close(0n, [])
    sessions.add(connection)
    try {
      while (!controller.signal.aborted) {
        const stream = await connection.acceptBi()
        void serve(stream, connection).catch(() => {})
      }
    } finally { sessions.delete(connection) }
  }
  async function listen() {
    while (!controller.signal.aborted) {
      const incoming = await endpoint.acceptNext()
      if (!incoming) return
      void handle(incoming).catch(() => {})
    }
  }
  void listen().catch(() => {})
  return {
    id, endpoint,
    async close() {
      controller.abort()
      await home?.stop().catch(() => {})
      clearTimeout(timer)
      for (const socket of sockets) socket.destroy()
      for (const connection of sessions) connection.close(0n, [])
      await endpoint.close()
    }
  }
}
