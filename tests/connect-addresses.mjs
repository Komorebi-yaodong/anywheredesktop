import { createDecipheriv } from 'node:crypto'
import { candidateKey, parseObserved } from '../main/core/remote/connect.js'

// Mirror the native mobile decoder. Only a verified peer may disclose private candidates.
export function decodeAddresses(reply, secret, desktop, peer) {
  const sealed = reply.subarray(18)
  const cipher = createDecipheriv('aes-256-gcm', candidateKey(secret, desktop, peer), sealed.subarray(0, 12))
  cipher.setAuthTag(sealed.subarray(64))
  const local = Buffer.concat([cipher.update(sealed.subarray(12, 64)), cipher.final()])
  const result = [parseObserved(reply.subarray(0, 18))]
  function addV4(bytes, offset) {
    const port = bytes.readUInt16BE(offset + 4)
    if (port) result.push(`${[...bytes.subarray(offset, offset + 4)].join('.')}:${port}`)
  }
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
