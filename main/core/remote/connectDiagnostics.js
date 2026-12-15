import fs from 'node:fs'
import path from 'node:path'

const MAX_BYTES = 512 * 1024
const ALLOWED_FIELDS = new Set(['ref', 'stage', 'kind', 'v4', 'v6', 'pathIp', 'status', 'elapsedMs', 'authorized'])

function cleanField(key, value) {
  if (!ALLOWED_FIELDS.has(key)) return undefined
  if (key === 'ref') return typeof value === 'string' && /^[a-f0-9]{8}$/.test(value) ? value : undefined
  if (key === 'stage' || key === 'kind') return typeof value === 'string' && /^[a-z_]{1,40}$/.test(value) ? value : undefined
  if (key === 'pathIp' || key === 'authorized') return typeof value === 'boolean' ? value : undefined
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Local, bounded JSONL diagnostics. Never receives secrets, addresses or peer identifiers. */
export function createRemoteConnectDiagnostics({ filePath, maxBytes = MAX_BYTES } = {}) {
  let tail = Promise.resolve()
  function record(event, fields = {}) {
    if (!filePath) return tail
    const name = typeof event === 'string' ? event.replace(/[^A-Z0-9_]/g, '').slice(0, 64) : ''
    if (!name) return tail
    const entry = { time: new Date().toISOString(), component: 'anywhere-desktop-connect', event: name }
    for (const [key, value] of Object.entries(fields || {})) {
      const clean = cleanField(key, value)
      if (clean !== undefined) entry[key] = clean
    }
    const line = `${JSON.stringify(entry)}\n`
    tail = tail.then(async () => {
      try {
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
        try {
          const stat = await fs.promises.stat(filePath)
          if (stat.size + Buffer.byteLength(line) > maxBytes) {
            await fs.promises.rm(`${filePath}.1`, { force: true })
            await fs.promises.rename(filePath, `${filePath}.1`)
          }
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        await fs.promises.appendFile(filePath, line, { encoding: 'utf8', mode: 0o600 })
      } catch {
        // Diagnostics must never affect connectivity.
      }
    })
    return tail
  }
  record.flush = () => tail
  return record
}
