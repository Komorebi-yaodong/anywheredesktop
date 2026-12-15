import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import net from 'node:net'
import { startConnect } from '../main/core/remote/connect.js'
import { meeting } from '../services/connect/meeting.mjs'

const registry = await meeting({ seed: randomBytes(32), ip: '127.0.0.1', port: 0 })
const server = net.createServer(socket => socket.pipe(socket)).listen(0, '127.0.0.1')
await once(server, 'listening')
let releaseDirectory
const directoryGate = new Promise(resolve => { releaseDirectory = resolve })
const route = await startConnect({
  seed: randomBytes(32),
  server,
  directory: async () => {
    await directoryGate
    return registry.info
  },
  authorize: () => true,
  bindAddr: '0.0.0.0:0'
})
try {
  assert.equal(route.state, 'preparing')
  assert.equal(route.isReady(), false)
  let ready = false
  const waiting = route.waitReady(3000).then(() => { ready = true })
  assert.equal(ready, false)
  releaseDirectory()
  await waiting
  assert.equal(route.state, 'ready')
  assert.equal(route.isReady(), true)
  console.log('PASS rendezvous readiness waits for the host ACK')
} finally {
  await route.close()
  await registry.close()
  server.close()
}
