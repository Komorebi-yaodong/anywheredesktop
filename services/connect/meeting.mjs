// Fixed-size rendezvous protocol. No relay, arbitrary destinations, or byte forwarding.
import { createServer } from 'node:http'
import { isIPv4, isIPv6 } from 'node:net'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const iroh = createRequire(import.meta.url)('@number0/iroh')
export const meetingAlpn = [...Buffer.from('anywhere/meet/3')]

function encodeIp(host) {
  if (isIPv4(host)) return [...Array(10).fill(0), 255, 255, ...host.split('.').map(Number)]
  if (!isIPv6(host)) throw new Error('missing_ip')
  let normalized = host.toLowerCase()
  if (normalized.includes('.')) {
    const at = normalized.lastIndexOf(':')
    const v4 = normalized.slice(at + 1).split('.').map(Number)
    normalized = normalized.slice(0, at + 1) + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16)
  }
  const [before, after] = normalized.split('::')
  const left = before ? before.split(':') : []
  const right = after ? after.split(':') : []
  const groups = after === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
  if (groups.length !== 8) throw new Error('missing_ip')
  return groups.flatMap(group => { const value = parseInt(group, 16); return [value >> 8, value & 255] })
}

function observed(connection, initial) {
  // The selected path may be IPv6 after migration; encode both families uniformly.
  const paths = connection.paths().filter(p => p.isIp)
  const value = String(paths.find(p => p.isSelected)?.remoteAddr || paths[0]?.remoteAddr || initial || '')
  let host, port
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    host = value.slice(1, end)
    port = Number(value.slice(end + 2))
  } else {
    const at = value.lastIndexOf(':')
    host = value.slice(0, at)
    port = Number(value.slice(at + 1))
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('missing_ip')
  return [...encodeIp(host), port >> 8, port & 255]
}

export async function meeting({ seed, ip, port = 7842 }) {
  if (!isIPv4(ip) || seed.length !== 32) throw new Error('invalid_config')
  const builder = iroh.Endpoint.builder()
  builder.applyMinimal()
  builder.secretKey([...seed])
  builder.alpns([meetingAlpn])
  builder.relayMode(iroh.RelayMode.disabled())
  builder.bindAddr(`0.0.0.0:${port}`)
  const endpoint = await builder.bind()
  const bound = endpoint.boundSockets().find(value => value.startsWith('0.0.0.0:'))
  const info = { id: endpoint.id().toString(), address: `${ip}:${bound.split(':')[1]}` }
  const hosts = new Map()
  const clients = new Set()
  const pending = new Map()

  async function listenHost(id, conn, send, recv, reset, initial) {
    const host = { conn, send, count: 0, ready: false }
    const old = hosts.get(id)
    hosts.set(id, host)
    old?.conn.close(0n, [])
    try {
      await send.writeAll([1])
      host.ready = true
      while (true) {
        reset(75000)
        const type = (await recv.readExact(1))[0]
        if (type === 0) continue
        if (type !== 1) return
        const peer = Buffer.from(await recv.readExact(32)).toString('hex')
        const target = pending.get(peer)
        // A short-lived, sealed set of direct IP candidates for LAN and IPv6.
        const candidates = await recv.readExact(80)
        if (target?.host === host) target.accept([...observed(conn, initial), ...candidates])
      }
    } finally {
      if (hosts.get(id) === host) hosts.delete(id)
    }
  }

  async function meet(peer, conn, recv, send, initial) {
    const id = Buffer.from(await recv.readExact(32)).toString('hex')
    const host = hosts.get(id)
    if (!host || !host.ready || host.count >= 32 || pending.has(peer)) {
      await send.writeAll([0])
      await send.finish()
      await Promise.race([conn.closed(), new Promise(resolve => setTimeout(resolve, 1000))])
      return
    }
    const proof = await recv.readExact(32)
    const mobileCandidates = await recv.readExact(80)
    const address = observed(conn, initial)
    const entry = { host }
    const answer = new Promise(resolve => { entry.accept = resolve })
    pending.set(peer, entry)
    host.count++
    const timer = setTimeout(() => entry.accept(null), 5000)
    try {
      // Only an authenticated Desktop can release its own observed address.
      await host.send.writeAll([...conn.remoteId().toBytes(), ...proof, ...address, ...mobileCandidates])
      const remote = await answer
      if (remote) {
        await send.writeAll([1, ...remote])
        await send.finish()
        // Wait for the requester to consume the response and close its control connection.
        await conn.closed()
      }
    } finally {
      clearTimeout(timer)
      pending.delete(peer)
      host.count--
    }
  }

  async function serve(incoming) {
    const initial = (await incoming.remoteAddr()).addr
    const conn = await (await incoming.accept()).connect()
    clients.add(conn)
    let timer
    const reset = ms => {
      clearTimeout(timer)
      timer = setTimeout(() => conn.close(0n, []), ms)
    }
    reset(9000)
    try {
      const { send, recv } = await conn.acceptBi()
      const id = conn.remoteId().toString()
      const role = (await recv.readExact(1))[0]
      if (role === 1) await listenHost(id, conn, send, recv, reset, initial)
      if (role === 2) await meet(id, conn, recv, send, initial)
    } finally {
      clearTimeout(timer)
      clients.delete(conn)
      conn.close(0n, [])
    }
  }
  async function listen() {
    while (true) {
      const incoming = await endpoint.acceptNext()
      if (!incoming) return
      void serve(incoming).catch(() => {})
    }
  }
  void listen().catch(() => { process.exitCode = 1 })
  return {
    info,
    async close() {
      for (const conn of clients) conn.close(0n, [])
      await endpoint.close()
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await meeting({seed: Buffer.from(process.env.CONNECT_SEED || '', 'hex'), ip: process.env.CONNECT_IPV4})
  createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/v2/info') return res.writeHead(404).end()
    res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'})
    res.end(JSON.stringify(service.info))
  }).listen(17863, '0.0.0.0')
}
