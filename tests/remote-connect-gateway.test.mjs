import assert from 'node:assert/strict'
import { decodeAddresses } from './connect-addresses.mjs'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import net from 'node:net'
import https from 'node:https'
import { WebSocket } from 'ws'
import { createRemoteGateway } from '../main/core/remote/index.js'
import { accessProof, alpn, candidateKey, startConnect, meetingAlpn, meetingInfo, meetingProof, sealedCandidates } from '../main/core/remote/connect.js'
import { createP256KeyPair, createPairingStartEnvelope, completeDevicePairing, createSessionHello, completeSessionHello } from '../main/core/remote/cryptoSession.js'

const iroh = createRequire(import.meta.url)('@number0/iroh')
const live = process.argv.includes('--live')
const dir = await mkdtemp(path.join(tmpdir(), 'connect-fixture-'))
const records = new Map()
let route
let lan = '127.0.0.2'
const diagnostics = []
const gateway = createRemoteGateway({
  app: {getPath: () => dir, getName: () => 'Fixture'},
  safeStorage: {isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString()},
  dbStorageGetItem: async (key, fallback) => ({value: records.get(key) ?? fallback}),
  dbStorageSetItem: async (key, value) => records.set(key, structuredClone(value)),
  getLanAddresses: () => [lan],
  connectDiagnostics: (event, fields) => diagnostics.push({ event, fields }),
  openConnect: async options => {
    route = await startConnect({...options, directory: live ? meetingInfo : null, bindAddr: '0.0.0.0:0'})
    return route
  }
})
const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const finder = net.createServer()
const config = {remote: {enabled: true, host: '127.0.0.1', port: await listen(finder), smartConnect: true}}
await new Promise(resolve => finder.close(resolve))
const deadline = setTimeout(() => {console.error('timeout'); process.exit(1)}, 75000)
const deviceId = 'synthetic-android-0000001'
const device = createP256KeyPair()
const key = iroh.SecretKey.generate()
const builder = iroh.Endpoint.builder()
builder.applyMinimal()
builder.secretKey(key.toBytes())
builder.relayMode(iroh.RelayMode.disabled())
const client = await builder.bind()
let connection
let proof
const loopback = net.createServer(socket => {
  socket.on('error', () => socket.destroy())
  const forward = async () => {
    const stream = await connection.openBi()
    const send = stream.send
    const recv = stream.recv
    await send.writeAll([...proof])
    const upload = async () => {
      for await (const data of socket) await send.writeAll([...data])
      await send.finish()
    }
    const download = async () => {
      while (!socket.destroyed) {
        const part = await recv.read(32768)
        if (!part.length) break
        socket.write(Buffer.from(part))
      }
      socket.end()
    }
    await Promise.all([upload(), download()])
  }
  void forward().catch(() => socket.destroy())
})
const port = await listen(loopback)
async function dial(secret) {
  let address = route.endpoint.addr()
  if (live) {
    await route.ready
    const info = await meetingInfo(AbortSignal.timeout(5000))
    const directory = new iroh.EndpointAddr(iroh.EndpointId.fromString(info.id), null, [info.address])
    const control = await client.connect(directory, meetingAlpn)
    const {send, recv} = await control.openBi()
    const auth = meetingProof(Buffer.from(secret, 'base64url'), route.id, key.public().toString())
    await send.writeAll([2, ...route.endpoint.id().toBytes(), ...auth, ...sealedCandidates(client, candidateKey(Buffer.from(secret, 'base64url'), route.id, key.public().toString()))])
    assert.equal((await recv.readExact(1))[0], 1)
    const data = Buffer.from(await recv.readExact(98))
    control.close(0n, [])
    const addresses = decodeAddresses(data, Buffer.from(secret, 'base64url'), route.id, key.public().toString())
    address = new iroh.EndpointAddr(route.endpoint.id(), null, addresses)
  }
  connection = await client.connect(address, alpn)
  proof = accessProof(Buffer.from(secret, 'base64url'), route.id, key.public().toString())
}
try {
  await gateway.configure(config)
  await route.waitReady()
  assert.equal(gateway.getStatus().smartReady, true)
  const pair = await gateway.createPairing()
  const qr = JSON.parse(pair.qrPayload)
  assert.equal(qr.p, route.id)
  const {cert} = JSON.parse(Buffer.from(records.get('remote:v2:tls').encryptedPem, 'base64').toString())
  const post = (stage, data) => new Promise((resolve, reject) => {
    const req = https.request({hostname: '127.0.0.1', ca: cert, port, agent: false, method: 'POST', path: `/api/v2/pair/${stage}`, headers: {'content-type': 'application/json'}}, res => {
      let text = ''
      res.on('data', chunk => { text += chunk })
      res.on('end', () => res.statusCode === 201 ? resolve(JSON.parse(text)) : reject(new Error(`pair ${res.statusCode}`)))
    })
    req.on('error', reject)
    req.end(JSON.stringify(data))
  })
  await dial(qr.c)
  const ephemeral = createP256KeyPair()
  const context = {pairingId: qr.i, pairingChallenge: qr.c, desktopId: qr.d}
  const common = {context, clientEphemeralPrivateKey: ephemeral.privateKey, desktopPublicKey: qr.k}
  const start = await post('start', createPairingStartEnvelope({...common, pairingCode: pair.pairingCode,
    device: {deviceId, publicKey: device.publicKey, displayName: 'Synthetic', platform: 'android', appVersion: 'test', deviceModel: 'fixture'}}))
  const paired = completeDevicePairing({...common, desktopProof: start.desktopProof, serverEphemeralPublicKey: start.serverEphemeralPublicKey,
    devicePrivateKey: device.privateKey, devicePublicKey: device.publicKey})
  await post('confirm', {v: 2, deviceId, pairingId: qr.i, pairingAttemptId: start.pairingAttemptId, deviceProof: paired.deviceProof})
  await new Promise(resolve => setTimeout(resolve, 100))
  if (live) {
    assert.ok(diagnostics.some(item => item.event === 'MEETING_READY'))
    assert.ok(diagnostics.some(item => item.event === 'OFFER_RECEIVED'))
  }
  assert.ok(diagnostics.some(item => item.event === 'DIRECT_OPENED'))
  assert.ok(diagnostics.some(item => item.event === 'DIRECT_PROOF_OK'))
  assert.ok(diagnostics.some(item => item.event === 'GATEWAY_CONNECTED'))
  console.log('PASS pinned TLS pairing')
  connection.close(0n, [])
  await gateway.stop()
  lan = '127.0.0.3'
  assert.equal((await gateway.configure(config)).certificateFingerprint, pair.certificateFingerprint)
  assert.equal(qr.p, route.id)
  await dial(paired.rootSecret)
  const ws = new WebSocket(`wss://127.0.0.1:${port}/api/v2/socket`, {ca: cert})
  await once(ws, 'open')
  const hello = createSessionHello({rootSecret: paired.rootSecret, deviceId, desktopId: qr.d})
  let session
  const welcome = new Promise((resolve, reject) => {
    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw)
        if (!session) session = completeSessionHello({state: hello.state, accept: msg, expectedDeviceId: deviceId, expectedDesktopId: qr.d})
        else resolve(session.decrypt(msg))
      } catch (error) { reject(error) }
    })
  })
  ws.send(JSON.stringify(hello.hello))
  const event = await welcome
  assert.equal(event.event, 'remote.welcome')
  assert.equal(event.payload.connectId, qr.p)
  const closed = once(ws, 'close')
  await gateway.revokeDevice(deviceId)
  await closed
  const denied = await connection.openBi()
  await denied.send.writeAll([...proof, 0])
  await assert.rejects(denied.recv.readExact(1))
  console.log('PASS changed LAN, restart, WSS encrypted welcome, revocation')
} finally {
  loopback.close()
  await gateway.stop()
  await client.close()
  clearTimeout(deadline)
  await rm(dir, {recursive: true, force: true})
}
