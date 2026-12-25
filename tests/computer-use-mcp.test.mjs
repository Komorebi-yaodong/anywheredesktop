import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  ComputerUseError,
  buildActionForTool,
  buildWaitRequest,
  formatObserveResult,
  formatRunResult,
  sleepAction
} from '../main/core/computerUse/protocol.js'
import {
  getPlatformCapabilities,
  isWaylandSession,
  resolveAgentBinary
} from '../main/core/computerUse/platform.js'
import { ComputerUseAgent, requestJson } from '../main/core/computerUse/client.js'
import { getComputerUseServer, getComputerUseTools } from '../main/core/computerUse/index.js'
import { BUILTIN_LOGOS } from '../main/core/builtinLogos.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('builtin computer use server is enabled by default and platform tools are filtered', () => {
  const server = getComputerUseServer()
  assert.equal(server.id, 'builtin_computer_use')
  assert.equal(server.isActive, true)
  const win = getComputerUseTools('win32').map((tool) => tool.name)
  assert.ok(win.includes('computer_click'))
  assert.ok(win.includes('computer_open_with'))
  assert.ok(!win.includes('computer_press'))
  const linux = getComputerUseTools('linux').map((tool) => tool.name)
  assert.ok(!linux.includes('computer_open_with'))
  assert.ok(!linux.includes('computer_elements'))
  const mac = getComputerUseTools('darwin').map((tool) => tool.name)
  assert.ok(mac.includes('computer_open_with'))
  assert.ok(mac.includes('computer_elements'))
  assert.ok(mac.includes('computer_press'))
  assert.ok(mac.includes('computer_select'))
  assert.ok(mac.includes('computer_set_value'))
})

test('builtin logos are local SVG data URLs', async () => {
  for (const id of [
    'builtin_time',
    'builtin_memory',
    'builtin_betterwork',
    'builtin_computer_use'
  ]) {
    assert.match(BUILTIN_LOGOS[id], /^data:image\/svg\+xml;base64,/)
    const svg = Buffer.from(BUILTIN_LOGOS[id].split(',')[1], 'base64').toString('utf8')
    assert.match(svg, /^<svg[^>]*viewBox="0 0 64 64"/)
  }
  assert.equal(getComputerUseServer().logoUrl, BUILTIN_LOGOS.builtin_computer_use)
  const source = await fs.promises.readFile(
    path.join(root, 'main', 'core', 'mcp_builtin.js'),
    'utf8'
  )
  assert.match(source, /logoUrl: BUILTIN_LOGOS\.builtin_time/)
  assert.match(source, /logoUrl: BUILTIN_LOGOS\.builtin_memory/)
  assert.match(source, /logoUrl: BUILTIN_LOGOS\.builtin_betterwork/)
  assert.doesNotMatch(source, /api\.iconify\.design/)
})

test('builtin MCP registration is wired into mcp_builtin', async () => {
  const source = await fs.promises.readFile(
    path.join(root, 'main', 'core', 'mcp_builtin.js'),
    'utf8'
  )
  assert.match(source, /"builtin_computer_use": getComputerUseServer\(\)/)
  assert.match(source, /if \(serverId === 'builtin_computer_use'\)/)
  assert.match(source, /toolName\.startsWith\('computer_'\)/)
  assert.match(source, /shutdownComputerUse\(\)/)
})

test('protocol converts mouse, keyboard, scroll and drag actions', () => {
  assert.deepEqual(buildActionForTool('computer_click', { x: 10, y: 20 }), {
    kind: 'click',
    args: { x: 10, y: 20, button: 'left', count: 1 }
  })
  assert.deepEqual(
    buildActionForTool('computer_click', { name: '保存', count: 2, button: 'right', hold: 'ctrl' }),
    {
      kind: 'click',
      args: { button: 'right', count: 2, hold: 'ctrl', name: '保存' }
    }
  )
  assert.deepEqual(
    buildActionForTool('computer_scroll', { direction: 'up', amount: 4, x: 3, y: 4 }),
    {
      kind: 'scroll',
      args: { amount: 4, axis: 'v', x: 3, y: 4 }
    }
  )
  assert.deepEqual(buildActionForTool('computer_scroll', { direction: 'left', amount: 2 }), {
    kind: 'scroll',
    args: { amount: -2, axis: 'h' }
  })
  assert.deepEqual(buildActionForTool('computer_type', { text: '你好', window: 'w1' }), {
    kind: 'type',
    args: { text: '你好' },
    window: 'w1'
  })
  assert.deepEqual(buildActionForTool('computer_key', { keys: ['ctrl', 's'] }), {
    kind: 'keys',
    args: { combo: 'ctrl+s' }
  })
  const drag = buildActionForTool('computer_drag', { x1: 1, y1: 2, x2: 3, y2: 4 })
  assert.equal(drag.kind, 'seq')
  assert.equal(drag.args.steps.length, 10)
  assert.deepEqual(drag.args.steps[0], { kind: 'move', args: { x: 1, y: 2 } })
  assert.deepEqual(drag.args.steps[1], { kind: 'mouse_down', args: { x: 1, y: 2 } })
  assert.deepEqual(drag.args.steps[2], { kind: 'wait', args: { seconds: 0.05 } })
  assert.deepEqual(drag.args.steps.at(-1), { kind: 'mouse_up', args: { x: 3, y: 4 } })
  const points = buildActionForTool('computer_drag', {
    points: [
      { x: 1, y: 2 },
      { x: 3, y: 4 },
      { x: 5, y: 6 }
    ]
  })
  assert.equal(points.kind, 'seq')
  assert.equal(points.args.steps[1].kind, 'mouse_down')
  assert.equal(points.args.steps[2].kind, 'wait')
  assert.equal(points.args.steps.at(-1).kind, 'mouse_up')
  assert.deepEqual(buildActionForTool('computer_open_app', { name: 'notepad' }), {
    kind: 'activate_app',
    args: { app: 'notepad' }
  })
  assert.deepEqual(buildActionForTool('computer_press', { target: 'e12' }), {
    kind: 'press',
    target: 'e12',
    args: {}
  })
  assert.throws(() => buildActionForTool('computer_click', {}), ComputerUseError)
  assert.throws(() => buildActionForTool('computer_scroll', { amount: 99 }), ComputerUseError)
})

test('batch flattens actions and rejects nested or unsupported tools', () => {
  const action = buildActionForTool('computer_batch', {
    steps: [
      { tool: 'computer_click', args: { x: 1, y: 2 } },
      { tool: 'computer_type', args: { text: 'abc' } },
      { tool: 'computer_drag', args: { x1: 1, y1: 2, x2: 3, y2: 4 } }
    ]
  })
  assert.equal(action.kind, 'seq')
  assert.equal(action.args.steps.length, 12)
  const typed = buildActionForTool('computer_batch', {
    steps: [
      { tool: 'computer_type', args: { text: 'A' } },
      { tool: 'computer_key', args: { keys: 'enter' } },
      { tool: 'computer_type', args: { text: 'B' } }
    ]
  })
  assert.deepEqual(
    typed.args.steps.map((step) => step.kind),
    ['type', 'wait', 'keys', 'wait', 'type']
  )
  assert.deepEqual(typed.args.steps[1], { kind: 'wait', args: { seconds: 0.4 } })
  assert.throws(
    () =>
      buildActionForTool('computer_batch', {
        steps: [{ tool: 'computer_batch', args: { steps: [] } }]
      }),
    ComputerUseError
  )
  assert.throws(
    () =>
      buildActionForTool('computer_batch', {
        steps: [{ tool: 'computer_open_with', args: { file: 'a', app: 'b' } }]
      }),
    ComputerUseError
  )
})

test('wait request and image result formats are correct', () => {
  assert.deepEqual(buildWaitRequest({ seconds: 2 }), { mode: 'sleep', seconds: 2 })
  assert.deepEqual(buildWaitRequest({ watch: 3 }), { mode: 'watch', seconds: 3 })
  assert.deepEqual(sleepAction(1), {
    kind: 'seq',
    args: { steps: [{ kind: 'wait', args: { seconds: 1 } }] }
  })
  const image = formatObserveResult({
    image: Buffer.from('fake').toString('base64'),
    format: 'jpeg',
    screen: [1920, 1080],
    scale: 1,
    focused: 'w1',
    frontmost: 'App',
    windows: [{ id: 'w1', title: 'Test' }]
  })
  assert.equal(image.__anywhereToolResult, 'image')
  assert.equal(image.image.mimeType, 'image/jpeg')
  assert.match(image.display.text, /Desktop screenshot/)
  const run = formatRunResult({
    ok: true,
    changed: true,
    look: { image: Buffer.from('fake').toString('base64'), format: 'png', screen: [800, 600] }
  })
  assert.equal(run.__anywhereToolResult, 'image')
  assert.equal(run.image.mimeType, 'image/png')
})

test('platform capabilities and binary resolution report Wayland and missing binaries', () => {
  assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'wayland' }), true)
  assert.equal(getPlatformCapabilities('linux', { XDG_SESSION_TYPE: 'wayland' }).supported, false)
  assert.equal(getPlatformCapabilities('win32', {}).elementActions, false)
  assert.equal(getPlatformCapabilities('darwin', {}).elementActions, true)
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anywhere-cu-test-'))
  try {
    const missing = resolveAgentBinary({
      platform: 'win32',
      arch: 'x64',
      cwd: tempDir,
      env: {},
      isPackaged: false
    })
    assert.equal(missing.found, false)
    const targetDir = path.join(tempDir, 'resources', 'computer-use', 'win-x64')
    fs.mkdirSync(targetDir, { recursive: true })
    const target = path.join(targetDir, 'anywhere-computer-agent.exe')
    fs.writeFileSync(target, 'fake')
    const found = resolveAgentBinary({
      platform: 'win32',
      arch: 'x64',
      cwd: tempDir,
      env: {},
      isPackaged: false
    })
    assert.equal(found.found, true)
    assert.equal(found.path, target)
    const unsupported = resolveAgentBinary({
      platform: 'darwin',
      arch: 'x64',
      cwd: tempDir,
      env: {},
      isPackaged: false
    })
    assert.equal(unsupported.found, false)
    assert.match(unsupported.reason, /Apple Silicon/)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('requestJson sends bearer token and surfaces agent errors', async () => {
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer secret') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'a token is needed' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const ok = await requestJson({ port, path: '/health', token: 'secret' })
    assert.deepEqual(ok, { ok: true, path: '/health' })
    await assert.rejects(
      () => requestJson({ port, path: '/health', token: 'wrong' }),
      (error) => error instanceof ComputerUseError && /token is needed/.test(error.message)
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('ComputerUseAgent starts a local sidecar, observes, runs actions and stops cleanly', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anywhere-cu-sidecar-'))
  const fakeAgent = path.join(tempDir, 'fake-agent.mjs')
  fs.writeFileSync(
    fakeAgent,
    `
    import fs from 'node:fs'
    import http from 'node:http'
    const args = process.argv.slice(2)
    const port = Number(args[args.indexOf('--port') + 1])
    const tokenFile = args[args.indexOf('--token-file') + 1]
    const token = fs.readFileSync(tokenFile, 'utf8').trim()
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer ' + token) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'a token is needed' }))
        return
      }
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (req.url.startsWith('/health')) {
          res.end(JSON.stringify({ ok: true, platform: 'fake', routes: ['GET /observe', 'POST /run'] }))
        } else if (req.url.startsWith('/observe')) {
          res.end(JSON.stringify({
            image: Buffer.from('fake-image').toString('base64'),
            format: 'jpeg',
            screen: [100, 100],
            scale: 1,
            focused: 'w1',
            frontmost: 'Fake',
            windows: []
          }))
        } else if (req.url === '/run') {
          res.end(JSON.stringify({ ok: true, changed: true, action: body.action }))
        } else {
          res.end(JSON.stringify({ ok: true }))
        }
      })
    })
    server.listen(port, '127.0.0.1')
    process.on('SIGTERM', () => server.close(() => process.exit(0)))
  `
  )
  const agent = new ComputerUseAgent({
    platform: process.platform,
    arch: process.arch,
    binaryPath: fakeAgent,
    tokenDir: tempDir,
    spawnImpl: (binary, args, options) => spawn(process.execPath, [binary, ...args], options),
    healthTimeoutMs: 5000,
    startRetries: 0
  })
  try {
    const health = await agent.ensureStarted()
    assert.equal(health.ok, true)
    const observation = await agent.observe({ format: 'jpeg' })
    assert.equal(observation.image, Buffer.from('fake-image').toString('base64'))
    const result = await agent.runAction(buildActionForTool('computer_click', { x: 1, y: 2 }))
    assert.equal(result.ok, true)
    assert.equal(result.action.kind, 'click')
  } finally {
    agent.stop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
