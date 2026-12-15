import assert from 'node:assert/strict'
import { decodeAddresses } from './connect-addresses.mjs'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import net from 'node:net'
import { createRequire } from 'node:module'
import { accessProof, alpn, candidateKey, startConnect, meetingInfo, meetingAlpn, meetingProof, sealedCandidates } from '../main/core/remote/connect.js'
import { meeting } from '../services/connect/meeting.mjs'

const iroh = createRequire(import.meta.url)('@number0/iroh')
const live = process.argv.includes('--live')
const deadline = setTimeout(() => { console.error('connect timeout'); process.exit(1) }, 40000)
const registry = live ? null : await meeting({seed: randomBytes(32), ip: '127.0.0.1', port: 0})
const directory = live ? meetingInfo : async () => registry.info
const server = net.createServer(socket => socket.pipe(socket)).listen(0, '127.0.0.1')
await once(server, 'listening')
const token = randomBytes(32)
const route = await startConnect({ seed: randomBytes(32), server, directory, authorize: check => check(token), bindAddr: '0.0.0.0:0' })
const builder = iroh.Endpoint.builder()
builder.applyMinimal()
builder.bindAddr('0.0.0.0:0')
builder.relayMode(iroh.RelayMode.disabled())
const client = await builder.bind()
const peer = client.id().toString()
try {
  await route.ready
  assert.equal(route.state, 'ready')
  console.log('Desktop registered')
  const info = await directory(AbortSignal.timeout(5000))
  const host = new iroh.EndpointAddr(iroh.EndpointId.fromString(info.id), null, [info.address])
  // A query for an unregistered host receives an explicit WAIT status.
  if (!live) {
    const waiting = await client.connect(host, meetingAlpn)
    const waitStream = await waiting.openBi()
    await waitStream.send.writeAll([2, ...randomBytes(32), ...randomBytes(32)])
    assert.equal((await waitStream.recv.readExact(1))[0], 0)
    waiting.close(0n, [])
    // A proof valid for an application tunnel must not authorize address disclosure.
    const rejected = await client.connect(host, meetingAlpn)
    const stream = await rejected.openBi()
    await stream.send.writeAll([2, ...route.endpoint.id().toBytes(), ...accessProof(token, route.id, peer), ...Buffer.alloc(80)])
    await assert.rejects(stream.recv.readExact(6))
    rejected.close(0n, [])
  }
  const control = await client.connect(host, meetingAlpn)
  const { send: announce, recv: response } = await control.openBi()
  await announce.writeAll([2, ...route.endpoint.id().toBytes(), ...meetingProof(token, route.id, peer), ...sealedCandidates(client, candidateKey(token, route.id, peer))])
  assert.equal((await response.readExact(1))[0], 1)
  const remote = Buffer.from(await response.readExact(98))
  const addresses = decodeAddresses(remote, token, route.id, peer)
  assert.throws(() => decodeAddresses(remote, randomBytes(32), route.id, peer))
  console.log('address received')
  control.close(0n, [])
  const target = new iroh.EndpointAddr(route.endpoint.id(), null, addresses)
  const conn = await client.connect(target, alpn)
  assert.equal(conn.paths().some(p => p.isSelected && p.isIp), true)
  console.log('direct established')
  // Success after the directory shuts down proves no business bytes depend on it.
  await registry?.close()
  const stream = await conn.openBi()
  const send = stream.send
  const recv = stream.recv
  await send.writeAll([...accessProof(token, route.id, peer)])
  for (const length of [12, 8192, 65536, 2 * 1024 * 1024]) {
    const data = randomBytes(length)
    const [received] = await Promise.all([recv.readExact(length), send.writeAll([...data])])
    assert.deepEqual(Buffer.from(received), data)
    console.log('verified', length)
  }
  assert.equal(conn.paths().some(path => path.isRelay), false)
  console.log('PASS direct QUIC after rendezvous')
  const invalid = await conn.openBi()
  await invalid.send.writeAll([...randomBytes(33)])
  await assert.rejects(invalid.recv.readExact(1))
  await send.finish()
  conn.close(0n, [])
} finally {
  await Promise.allSettled([route.close(), client.close()])
  server.close()
  clearTimeout(deadline)
}
