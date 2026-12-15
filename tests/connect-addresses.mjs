import { createDecipheriv } from 'node:crypto'
import { candidateKey } from '../main/core/remote/connect.js'

// Mirror the native mobile decoder. Only a verified peer may disclose private candidates.
export function decodeAddresses(reply, secret, desktop, peer) {
  const cipher = createDecipheriv('aes-256-gcm', candidateKey(secret, desktop, peer), reply.subarray(6, 18))
  cipher.setAuthTag(reply.subarray(70))
  const local = Buffer.concat([cipher.update(reply.subarray(18, 70)), cipher.final()])
  const result = []
  function addV4(bytes, offset) {
    const port = bytes.readUInt16BE(offset + 4)
    if (port) result.push(`${[...bytes.subarray(offset, offset + 4)].join('.')}:${port}`)
  }
  addV4(reply, 0)
  addV4(local, 0)
  addV4(local, 6)
  for (const offset of [12, 30]) {
    const port = local.readUInt16BE(offset + 16)
    if (!port) continue
    const groups = Array.from({length: 8}, (_, n) => local.readUInt16BE(offset + n * 2).toString(16))
    result.push(`[${groups.join(':')}]:${port}`)
  }
  return result
}
