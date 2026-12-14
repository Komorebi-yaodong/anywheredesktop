// Node 22+. Only POST /v1/register is exposed by the HTTPS reverse proxy.
import { createServer } from 'node:http'
import { verify } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const idPattern = /^[a-f0-9]{64}$/
const prefix = Buffer.from('302a300506032b6570032100', 'hex')
const leaseMs = 24 * 3600 * 1000

export function registrationServer(now = Date.now) {
  const leases = new Map()
  const server = createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    if (req.method !== 'POST') return reply(405, false)
    if (req.url === '/v1/authorize') {
      const id = req.headers['x-iroh-endpoint-id'] || req.headers['x-iroh-nodeid']
      return reply(200, (leases.get(id) || 0) > now())
    }
    if (req.url !== '/v1/register') return reply(404, false)
    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk.toString('latin1')
        if (body.length > 1024) return reply(413, false)
      }
      const { id, timestamp, signature } = JSON.parse(body)
      if (typeof id !== 'string' || !idPattern.test(id) || !Number.isSafeInteger(timestamp) ||
          Math.abs(now() - timestamp) > 300000 || typeof signature !== 'string' || !/^[a-f0-9]{128}$/.test(signature)) return reply(400, false)
      const message = Buffer.from(`Anywhere Connect v1\npp.141277.xyz\n${id}\n${timestamp}`)
      const key = { key: Buffer.concat([prefix, Buffer.from(id, 'hex')]), type: 'spki', format: 'der' }
      if (!verify(null, message, key, Buffer.from(signature, 'hex'))) return reply(403, false)
      if (leases.size >= 100000 && !leases.has(id)) return reply(503, false)
      leases.set(id, Math.max(leases.get(id) || 0, timestamp + leaseMs))
      return reply(200, true)
    } catch { return reply(400, false) }
  })
  const cleanup = setInterval(() => {
    for (const [id, expires] of leases) if (expires <= now()) leases.delete(id)
  }, 600000)
  cleanup.unref()
  server.once('close', () => clearInterval(cleanup))
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  registrationServer().listen(17863, '0.0.0.0')
}
