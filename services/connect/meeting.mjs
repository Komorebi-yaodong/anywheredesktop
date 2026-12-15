// Fixed-size rendezvous protocol. No relay, arbitrary destinations, or byte forwarding.
import { createServer } from 'node:http'
import { isIPv4 } from 'node:net'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const iroh = createRequire(import.meta.url)('@number0/iroh')
export const meetingAlpn = [...Buffer.from('anywhere/meet/2')]

function observed(connection, initial) {
  // An endpoint may migrate to IPv6 after the initial IPv4 handshake.
  const paths = connection.paths().filter(p => p.isIp && !p.remoteAddr.startsWith('['))
  const address = paths.find(p => p.isSelected)?.remoteAddr || paths[0]?.remoteAddr || initial
  const [host, port] = (address || '').split(':')
  if (!isIPv4(host) || !Number(port)) throw new Error('missing_ipv4')
  return [...host.split('.').map(Number), Number(port) >> 8, Number(port) & 255]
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
    const host = { conn, send, count: 0 }
    const old = hosts.get(id)
    hosts.set(id, host)
    old?.conn.close(0n, [])
    try {
      await send.writeAll([1])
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
    if (!host || host.count >= 32 || pending.has(peer)) return
    const proof = await recv.readExact(32)
    const address = observed(conn, initial)
    const entry = { host }
    const answer = new Promise(resolve => { entry.accept = resolve })
    pending.set(peer, entry)
    host.count++
    const timer = setTimeout(() => entry.accept(null), 5000)
    try {
      // Only an authenticated Desktop can release its own observed address.
      await host.send.writeAll([...conn.remoteId().toBytes(), ...proof, ...address])
      const remote = await answer
      if (remote) {
        await send.writeAll(remote)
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
