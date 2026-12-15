import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRemoteConnectDiagnostics } from '../main/core/remote/connectDiagnostics.js'

const dir = await mkdtemp(path.join(tmpdir(), 'connect-diagnostics-'))
try {
  const file = path.join(dir, 'remote-connect.log')
  const log = createRemoteConnectDiagnostics({ filePath: file, maxBytes: 2000 })
  await log('MEETING_READY', { stage: 'meeting_ack', ref: 'a1b2c3d4', v4: 2, v6: 0, pathIp: true })
  await log('DIRECT_OPENED', { ref: 'deadbeef', ip: '192.0.2.1', secret: 'nope', nested: { x: 1 } })
  await log('DIRECT_FAILED', { ref: 'deadbeef', stage: 'pipe', kind: 'read_failed' })
  await log.flush()
  const lines = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(lines.length, 3)
  assert.equal(lines[0].event, 'MEETING_READY')
  assert.equal(lines[0].ref, 'a1b2c3d4')
  assert.equal(lines[0].v4, 2)
  assert.equal(lines[1].event, 'DIRECT_OPENED')
  assert.equal(lines[1].ip, undefined)
  assert.equal(lines[1].secret, undefined)
  assert.equal(lines[1].nested, undefined)
  assert.ok(lines.every(line => line.component === 'anywhere-desktop-connect'))
  assert.ok(lines.some(line => line.event === 'DIRECT_FAILED' && line.kind === 'read_failed'))

  const rotated = createRemoteConnectDiagnostics({ filePath: path.join(dir, 'small.log'), maxBytes: 150 })
  await rotated('MEETING_READY', { ref: 'a1b2c3d4' })
  await rotated('DIRECT_OPENED', { ref: 'deadbeef' })
  await rotated.flush()
  assert.equal(JSON.parse((await readFile(path.join(dir, 'small.log.1'), 'utf8')).trim()).event, 'MEETING_READY')
  console.log('PASS desktop connect diagnostics are bounded and sanitized')
} finally {
  await rm(dir, { recursive: true, force: true })
}
