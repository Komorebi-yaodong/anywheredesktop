// Fixed-size rendezvous protocol. No relay, arbitrary destinations, or byte forwarding.
import { createServer } from 'node:http'
import { isIPv4, isIPv6 } from 'node:net'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'

const iroh = createRequire(import.meta.url)('@number0/iroh')
export const meetingAlpn = [...Buffer.from('anywhere/meet/3')]

function createLogger(diagnostics) {
  return (event, fields = {}) => {
    if (!diagnostics) return
    try {
      console.log(JSON.stringify({ time: new Date().toISOString(), component: 'anywhere-meeting', event, ...fields }))
    } catch {
      // Diagnostics must never affect rendezvous behavior.
    }
  }
}

function failureKind(error) {
  const text = `${error?.name || ''} ${error?.message || ''}`.toLowerCase()
  if (text.includes('meeting_wait') || text.includes('timed out') || text.includes('timeout')) return 'timeout'
  if (text.includes('missing_ip')) return 'missing_ip'
  if (text.includes('closed') || text.includes('connection lost') || text.includes('eof') || text.includes('reset') || text.includes('broken pipe')) return 'peer_closed'
  if (text.includes('write') || text.includes('send')) return 'write_failed'
  if (text.includes('read')) return 'read_failed'
  return 'other'
}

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

export async function meeting({ seed, ip, port = 7842, diagnostics = process.env.CONNECT_DIAGNOSTICS !== '0' }) {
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
  const log = createLogger(diagnostics)
  log('SERVICE_STARTED')

  async function listenHost(id, conn, send, recv, reset, initial, session) {
    const host = { conn, send, count: 0, ready: false, ref: session.ref }
    const old = hosts.get(id)
    hosts.set(id, host)
    old?.conn.close(0n, [])
    if (old) log('HOST_REPLACED', { ref: session.ref, previousRef: old.ref })
    try {
      session.stage = 'host_ack'
      await send.writeAll([1])
      host.ready = true
      log('HOST_REGISTERED', { ref: session.ref, hosts: hosts.size })
      while (true) {
        reset(75000)
        session.stage = 'host_wait_control'
        const type = (await recv.readExact(1))[0]
        if (type === 0) continue
        if (type !== 1) {
          log('HOST_PROTOCOL_INVALID', { ref: session.ref, frame: type })
          return
        }
        session.stage = 'host_offer_peer'
        const peer = Buffer.from(await recv.readExact(32)).toString('hex')
        session.stage = 'host_offer_candidates'
        const target = pending.get(peer)
        // A short-lived, sealed set of direct IP candidates for LAN and IPv6.
        const candidates = await recv.readExact(80)
        if (target?.host === host) {
          log('HOST_OFFER_RECEIVED', { ref: session.ref, peerRef: target.ref })
          target.accept([...observed(conn, initial), ...candidates])
        } else {
          log('HOST_OFFER_IGNORED', { ref: session.ref, pending: Boolean(target) })
        }
      }
    } finally {
      if (hosts.get(id) === host) hosts.delete(id)
      log('HOST_DISCONNECTED', { ref: session.ref, registered: host.ready, activeQueries: host.count, hosts: hosts.size })
    }
  }

  async function meet(peer, conn, recv, send, initial, session) {
    session.stage = 'mobile_target'
    const id = Buffer.from(await recv.readExact(32)).toString('hex')
    const host = hosts.get(id)
    if (!host || !host.ready || host.count >= 32 || pending.has(peer)) {
      const reason = !host ? 'host_absent' : !host.ready ? 'host_not_ready' : host.count >= 32 ? 'host_busy' : 'duplicate_pending'
      log('MOBILE_WAIT', { ref: session.ref, reason })
      await send.writeAll([0])
      await send.finish()
      await Promise.race([conn.closed(), new Promise(resolve => setTimeout(resolve, 1000))])
      return
    }
    log('MOBILE_QUERY', { ref: session.ref, hostRef: host.ref, hostActive: host.count, pending: pending.size })
    session.stage = 'mobile_proof'
    const proof = await recv.readExact(32)
    session.stage = 'mobile_candidates'
    const candidates = await recv.readExact(80)
    session.stage = 'mobile_address'
    const address = observed(conn, initial)
    const entry = { host, ref: session.ref }
    const answer = new Promise(resolve => { entry.accept = resolve })
    pending.set(peer, entry)
    host.count++
    const timer = setTimeout(() => entry.accept(null), 5000)
    try {
      session.stage = 'host_offer_send'
      // Only an authenticated Desktop can release its own observed address.
      await host.send.writeAll([...conn.remoteId().toBytes(), ...proof, ...address, ...candidates])
      log('HOST_OFFER_SENT', { ref: host.ref, peerRef: session.ref })
      session.stage = 'host_answer'
      const remote = await answer
      if (remote) {
        session.stage = 'mobile_ready_send'
        await send.writeAll([1, ...remote])
        await send.finish()
        log('MOBILE_READY_SENT', { ref: session.ref, hostRef: host.ref })
        // Wait for the requester to consume the response and close its control connection.
        session.stage = 'mobile_await_close'
        await conn.closed()
        session.stage = 'done'
      } else {
        log('MOBILE_OFFER_TIMEOUT', { ref: session.ref, hostRef: host.ref, waitedMs: 5000 })
      }
    } finally {
      clearTimeout(timer)
      pending.delete(peer)
      host.count--
    }
  }

  async function serve(incoming, session) {
    let timer
    let conn
    const reset = ms => {
      clearTimeout(timer)
      timer = setTimeout(() => conn?.close(0n, []), ms)
    }
    try {
      session.stage = 'incoming'
      const initial = (await incoming.remoteAddr()).addr
      session.stage = 'accept'
      conn = await (await incoming.accept()).connect()
      clients.add(conn)
      session.stage = 'accept_bi'
      reset(9000)
      const { send, recv } = await conn.acceptBi()
      session.stage = 'role'
      const id = conn.remoteId().toString()
      const role = (await recv.readExact(1))[0]
      session.role = role === 1 ? 'host' : role === 2 ? 'mobile' : 'invalid'
      log('CONNECTION_OPENED', { ref: session.ref, role: session.role })
      if (role === 1) await listenHost(id, conn, send, recv, reset, initial, session)
      if (role === 2) await meet(id, conn, recv, send, initial, session)
      session.stage = 'done'
    } catch (error) {
      log('CONNECTION_FAILED', { ref: session.ref, role: session.role, stage: session.stage, kind: failureKind(error) })
      throw error
    } finally {
      clearTimeout(timer)
      if (conn) {
        clients.delete(conn)
        conn.close(0n, [])
        log('CONNECTION_CLOSED', { ref: session.ref, role: session.role, stage: session.stage, elapsedMs: Math.round(performance.now() - session.startedAt) })
      }
    }
  }
  async function listen() {
    while (true) {
      const incoming = await endpoint.acceptNext()
      if (!incoming) return
      const session = { ref: randomBytes(6).toString('hex'), role: 'unknown', stage: 'queued', startedAt: performance.now() }
      void serve(incoming, session).catch(() => {})
    }
  }
  void listen().catch(error => {
    log('LISTENER_STOPPED', { kind: failureKind(error) })
    process.exitCode = 1
  })
  return {
    info,
    async close() {
      log('SERVICE_CLOSING')
      for (const conn of clients) conn.close(0n, [])
      await endpoint.close()
      log('SERVICE_CLOSED')
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await meeting({seed: Buffer.from(process.env.CONNECT_SEED || '', 'hex'), ip: process.env.CONNECT_IPV4})
  const log = createLogger(process.env.CONNECT_DIAGNOSTICS !== '0')
  createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/v2/info') return res.writeHead(404).end()
    log('HTTP_INFO', { status: 200 })
    res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'})
    res.end(JSON.stringify(service.info))
  }).listen(17863, '0.0.0.0')
}
