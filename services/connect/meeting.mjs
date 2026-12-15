// Fixed-size rendezvous protocol. No relay, arbitrary destinations, or byte forwarding.
import { createServer } from 'node:http'
import { createHmac } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const iroh = createRequire(import.meta.url)('@number0/iroh')
export const meetingAlpn = [...Buffer.from('anywhere/meet/3')]
const SECURITY_WINDOW_MS = 60_000
const SECURITY_FAILURE_LIMIT = 30
const SECURITY_BAN_STEPS = [0, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000]
const SECURITY_QUIET_MS = 30 * 60_000
const SECURITY_MAX_ENTRIES = 8192

function parseRemoteAddress(value) {
  if (typeof value !== 'string' || !value) return null
  let host, port
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    if (end < 0) return null
    host = value.slice(1, end)
    port = Number(value.slice(end + 2))
  } else {
    const at = value.lastIndexOf(':')
    if (at < 0) return null
    host = value.slice(0, at)
    port = Number(value.slice(at + 1))
  }
  host = String(host).toLowerCase()
  if (host.startsWith('::ffff:') && isIPv4(host.slice(7))) host = host.slice(7)
  if ((!isIPv4(host) && !isIPv6(host)) || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { key: host, port }
}

function failureKind(error) {
  const text = `${error?.name || ''} ${error?.message || ''}`.toLowerCase()
  if (text.includes('timed out') || text.includes('timeout')) return 'timeout'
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
  const securityStats = new Map()
  let securityLastSweep = 0

  const securityLog = (event, fields) => {
    try {
      console.log(JSON.stringify({ time: new Date().toISOString(), component: 'anywhere-meeting', event, ...fields }))
    } catch {}
  }

  const securityIpTag = key => createHmac('sha256', seed).update(key).digest('hex').slice(0, 16)

  function pruneSecurity(now, force = false) {
    if (!force && now - securityLastSweep < 60_000) return
    securityLastSweep = now
    for (const [key, entry] of securityStats) {
      if (entry.banUntil <= now && now - entry.lastSeenAt >= SECURITY_QUIET_MS) securityStats.delete(key)
    }
    if (force) {
      while (securityStats.size >= SECURITY_MAX_ENTRIES) securityStats.delete(securityStats.keys().next().value)
    }
  }

  function securityEntry(key, now) {
    let entry = securityStats.get(key)
    if (!entry) {
      pruneSecurity(now, securityStats.size >= SECURITY_MAX_ENTRIES)
      entry = { failures: 0, windowStart: now, lastFailureAt: 0, lastSeenAt: now, banUntil: 0, level: 0 }
      securityStats.set(key, entry)
    }
    return entry
  }

  function isBanned(key) {
    const entry = securityStats.get(key)
    if (!entry) return false
    const now = Date.now()
    if (entry.banUntil > now) {
      entry.lastSeenAt = now
      return true
    }
    if (entry.banUntil) entry.banUntil = 0
    return false
  }

  function recordFailure(key, role, stage, kind) {
    if (!key) return
    const now = Date.now()
    const entry = securityEntry(key, now)
    if (now - entry.lastFailureAt > SECURITY_QUIET_MS) entry.level = 0
    if (now - entry.windowStart >= SECURITY_WINDOW_MS) {
      entry.windowStart = now
      entry.failures = 0
    }
    entry.failures += 1
    entry.lastFailureAt = now
    entry.lastSeenAt = now
    if (entry.failures < SECURITY_FAILURE_LIMIT) return
    entry.level = Math.min(entry.level + 1, SECURITY_BAN_STEPS.length - 1)
    const banMs = SECURITY_BAN_STEPS[entry.level]
    entry.banUntil = now + banMs
    entry.failures = 0
    entry.windowStart = now
    securityLog(entry.level === 1 ? 'SECURITY_BAN' : 'SECURITY_BAN_EXTENDED', {
      ipHash: securityIpTag(key),
      role,
      stage,
      kind,
      failures: SECURITY_FAILURE_LIMIT,
      windowSec: SECURITY_WINDOW_MS / 1000,
      banSec: banMs / 1000,
      level: entry.level
    })
  }

  async function listenHost(id, conn, send, recv, reset, initial, session) {
    const host = { conn, send, count: 0, ready: false }
    const old = hosts.get(id)
    hosts.set(id, host)
    old?.conn.close(0n, [])
    try {
      session.stage = 'host_ack'
      await send.writeAll([1])
      host.ready = true
      while (true) {
        reset(75000)
        session.stage = 'host_wait_control'
        const type = (await recv.readExact(1))[0]
        if (type === 0) continue
        if (type !== 1) {
          recordFailure(session.sourceKey, 'host', session.stage, 'protocol_invalid')
          return
        }
        session.stage = 'host_offer_peer'
        const peer = Buffer.from(await recv.readExact(32)).toString('hex')
        const target = pending.get(peer)
        // A short-lived, sealed set of direct IP candidates for LAN and IPv6.
        session.stage = 'host_offer_candidates'
        const candidates = await recv.readExact(80)
        if (target?.host === host) target.accept([...observed(conn, initial), ...candidates])
      }
    } finally {
      if (hosts.get(id) === host) hosts.delete(id)
    }
  }

  async function meet(peer, conn, recv, send, initial, session) {
    session.stage = 'mobile_target'
    const id = Buffer.from(await recv.readExact(32)).toString('hex')
    const host = hosts.get(id)
    if (!host || !host.ready || host.count >= 32 || pending.has(peer)) {
      await send.writeAll([0])
      await send.finish()
      await Promise.race([conn.closed(), new Promise(resolve => setTimeout(resolve, 1000))])
      return
    }
    session.stage = 'mobile_proof'
    const proof = await recv.readExact(32)
    session.stage = 'mobile_candidates'
    const mobileCandidates = await recv.readExact(80)
    session.stage = 'mobile_address'
    const address = observed(conn, initial)
    const entry = { host }
    const answer = new Promise(resolve => { entry.accept = resolve })
    pending.set(peer, entry)
    host.count++
    const timer = setTimeout(() => entry.accept(null), 5000)
    try {
      session.stage = 'host_offer_send'
      // Only an authenticated Desktop can release its own observed address.
      await host.send.writeAll([...conn.remoteId().toBytes(), ...proof, ...address, ...mobileCandidates])
      session.stage = 'host_answer'
      const remote = await answer
      if (remote) {
        session.stage = 'mobile_ready_send'
        await send.writeAll([1, ...remote])
        await send.finish()
        // Wait for the requester to consume the response and close its control connection.
        session.stage = 'mobile_await_close'
        await conn.closed()
      }
    } finally {
      clearTimeout(timer)
      pending.delete(peer)
      host.count--
    }
  }

  async function serve(incoming) {
    let conn
    let timer
    let session
    try {
      const remote = await incoming.remoteAddr()
      const source = remote.kind === 'ip' ? parseRemoteAddress(remote.addr) : null
      session = { sourceKey: source?.key || null, role: 'unknown', stage: 'remote_addr' }
      if (source && isBanned(source.key)) {
        try { await incoming.refuse() } catch {}
        return
      }
      const initial = remote.addr || ''
      session.stage = 'accept'
      conn = await (await incoming.accept()).connect()
      clients.add(conn)
      const reset = ms => {
        clearTimeout(timer)
        timer = setTimeout(() => conn.close(0n, []), ms)
      }
      reset(9000)
      session.stage = 'accept_bi'
      const { send, recv } = await conn.acceptBi()
      const id = conn.remoteId().toString()
      session.stage = 'role'
      const role = (await recv.readExact(1))[0]
      if (role === 1) {
        session.role = 'host'
        await listenHost(id, conn, send, recv, reset, initial, session)
      } else if (role === 2) {
        session.role = 'mobile'
        await meet(id, conn, recv, send, initial, session)
      } else {
        recordFailure(session.sourceKey, 'unknown', session.stage, 'protocol_invalid')
        return
      }
      session.stage = 'done'
    } catch (error) {
      if (session) {
        const kind = failureKind(error)
        if (session.role !== 'unknown' && kind !== 'timeout' && kind !== 'peer_closed') {
          recordFailure(session.sourceKey, session.role, session.stage, kind)
        }
      }
      throw error
    } finally {
      clearTimeout(timer)
      if (conn) {
        clients.delete(conn)
        conn.close(0n, [])
      }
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
