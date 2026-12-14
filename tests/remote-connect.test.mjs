import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import net from 'node:net'
import { createRequire } from 'node:module'
import { accessProof, alpn, startConnect, registerNode, relay } from '../main/core/remote/connect.js'
import { registrationServer } from '../services/connect/register.mjs'

const iroh = createRequire(import.meta.url)('@number0/iroh')
const live = process.argv.includes('--live')
const deadline = setTimeout(() => { console.error('connect timeout'); process.exit(1) }, 40000)
const registry = registrationServer().listen(0, '127.0.0.1')
const server = net.createServer(socket => socket.pipe(socket)).listen(0, '127.0.0.1')
await Promise.all([once(registry, 'listening'), once(server, 'listening')])
const local = `http://127.0.0.1:${registry.address().port}`
const key = iroh.SecretKey.generate()
const allowed = async () => (await fetch(local + '/v1/authorize', {method: 'POST', headers: {'X-Iroh-Endpoint-Id': key.public().toString()}})).json()
assert.equal(await allowed(), false)
await registerNode(key, local)
assert.equal(await allowed(), true)
const token = randomBytes(32)
const route = await startConnect({ seed: randomBytes(32), server, local: !live, authorize: check => check(token) })
const builder = iroh.Endpoint.builder()
builder.applyMinimal()
builder.secretKey(key.toBytes())
if (live) {
  await registerNode(key)
  builder.relayMode(iroh.RelayMode.customFromUrls([relay]))
} else builder.relayMode(iroh.RelayMode.disabled())
const client = await builder.bind()
try {
  if (live) {
    console.log('registered')
    await Promise.all([route.endpoint.online().then(() => console.log('Desktop online')), client.online().then(() => console.log('Mobile online'))])
    console.log('both online')
  }
  const address = live ? new iroh.EndpointAddr(route.endpoint.id(), relay, []) : route.endpoint.addr()
  const conn = await client.connect(address, alpn)
  const stream = await conn.openBi()
  const send = stream.send
  const recv = stream.recv
  const peer = key.public().toString()
  await send.writeAll([...accessProof(token, route.id, peer)])
  for (const length of [12, 8192, 65536]) {
    const data = randomBytes(length)
    await send.writeAll([...data])
    assert.deepEqual(Buffer.from(await recv.readExact(length)), data)
  }
  console.log('PASS QUIC tunnel', conn.paths().filter(p => p.isSelected).map(p => p.isRelay ? 'relay' : 'direct'))
  const invalid = await conn.openBi()
  await invalid.send.writeAll([...randomBytes(33)])
  await assert.rejects(invalid.recv.readExact(1))
  await send.finish()
  conn.close(0n, [])
} finally {
  await Promise.allSettled([route.close(), client.close()])
  registry.close()
  server.close()
  clearTimeout(deadline)
}
