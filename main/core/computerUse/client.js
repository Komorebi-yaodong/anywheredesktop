import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { ComputerUseError } from './protocol.js'
import {
  getPlatformCapabilities,
  getPlatformKey,
  isWaylandSession,
  resolveAgentBinary
} from './platform.js'

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_HEALTH_TIMEOUT_MS = 15_000
const LOG_TAIL_LIMIT = 4_000

export function findFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, host, () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function abortError() {
  const error = new Error('Operation aborted')
  error.name = 'AbortError'
  return error
}

export function requestJson({
  host = '127.0.0.1',
  port,
  path: requestPath,
  method = 'GET',
  body,
  token,
  signal,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const payload =
      body === undefined || body === null ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const headers = {
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {})
    }
    let settled = false
    let request = null
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      cleanup()
      callback(value)
    }
    const onAbort = () => {
      const error = abortError()
      request?.destroy(error)
      finish(reject, error)
    }
    try {
      request = http.request(
        {
          host,
          port,
          path: requestPath,
          method,
          headers,
          timeout: timeoutMs
        },
        (response) => {
          const chunks = []
          response.on('data', (chunk) => chunks.push(chunk))
          response.on('error', (error) => finish(reject, error))
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let data = null
            if (text) {
              try {
                data = JSON.parse(text)
              } catch {
                data = null
              }
            }
            if ((response.statusCode || 500) >= 400) {
              const message = data?.error || data?.message || text || `HTTP ${response.statusCode}`
              const error = new ComputerUseError(
                String(message),
                `agent_http_${response.statusCode || 500}`
              )
              error.statusCode = response.statusCode
              finish(reject, error)
              return
            }
            finish(resolve, data)
          })
        }
      )
      request.on('timeout', () => {
        const error = new ComputerUseError(`Agent 请求超时（${timeoutMs}ms）。`, 'agent_timeout')
        request.destroy(error)
        finish(reject, error)
      })
      request.on('error', (error) => finish(reject, error))
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      if (payload) request.write(payload)
      request.end()
    } catch (error) {
      finish(reject, error)
    }
  })
}

export class ComputerUseAgent {
  constructor({
    platform = process.platform,
    arch = process.arch,
    binaryPath = '',
    resourcesPath = process.resourcesPath,
    cwd = process.cwd(),
    env = process.env,
    isPackaged = false,
    tokenDir = '',
    port = 0,
    spawnImpl = spawn,
    requestImpl = requestJson,
    logger = () => {},
    healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
    startRetries = 2
  } = {}) {
    this.platform = platform
    this.arch = arch
    this.binaryPath = binaryPath
    this.resourcesPath = resourcesPath
    this.cwd = cwd
    this.env = env
    this.isPackaged = isPackaged
    this.tokenDir = tokenDir
    this.fixedPort = port
    this.spawnImpl = spawnImpl
    this.requestImpl = requestImpl
    this.logger = logger
    this.healthTimeoutMs = healthTimeoutMs
    this.startRetries = startRetries

    this.child = null
    this.port = 0
    this.token = ''
    this.tokenFile = ''
    this.tempDir = ''
    this.health = null
    this.stdoutTail = ''
    this.stderrTail = ''
    this.startPromise = null
    this.stopping = false
  }

  get running() {
    return Boolean(this.child)
  }

  get capabilities() {
    return getPlatformCapabilities(this.platform, this.env)
  }

  resolveBinary() {
    if (this.binaryPath) {
      const exists = fs.existsSync(this.binaryPath)
      return {
        platform: this.platform,
        arch: this.arch,
        platformKey: getPlatformKey(this.platform, this.arch),
        found: exists,
        path: exists ? this.binaryPath : '',
        expectedPath: this.binaryPath,
        candidates: [this.binaryPath],
        reason: exists ? '' : `未找到指定的 Computer Use Agent：${this.binaryPath}`
      }
    }
    return resolveAgentBinary({
      platform: this.platform,
      arch: this.arch,
      resourcesPath: this.resourcesPath,
      cwd: this.cwd,
      env: this.env,
      isPackaged: this.isPackaged
    })
  }

  _appendLog(target, chunk) {
    const text = String(chunk || '')
    const next = `${this[target]}${text}`
    this[target] = next.length > LOG_TAIL_LIMIT ? next.slice(-LOG_TAIL_LIMIT) : next
  }

  _prepareToken() {
    const baseDir = this.tokenDir || os.tmpdir()
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 })
    this.tempDir = fs.mkdtempSync(path.join(baseDir, 'anywhere-computer-use-'))
    this.token = crypto.randomBytes(24).toString('hex')
    this.tokenFile = path.join(this.tempDir, 'agent.token')
    fs.writeFileSync(this.tokenFile, `${this.token}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      fs.chmodSync(this.tokenFile, 0o600)
    } catch {
      // Windows 不依赖 POSIX 权限位；文件位于当前用户临时目录。
    }
  }

  _cleanupToken() {
    const dir = this.tempDir
    this.tempDir = ''
    this.tokenFile = ''
    this.token = ''
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // 清理失败不影响主流程。
      }
    }
  }

  _spawnAgent(binary, port) {
    const args = ['--port', String(port), '--token-file', this.tokenFile]
    const child = this.spawnImpl(binary, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...this.env,
        ANYWHERE_COMPUTER_PARENT: String(process.pid),
        ANYWHERE_COMPUTER_NO_MIC: '1',
        ANYWHERE_COMPUTER_PANEL: '0'
      }
    })
    this.child = child
    this.stdoutTail = ''
    this.stderrTail = ''
    child.stdout?.on('data', (chunk) => this._appendLog('stdoutTail', chunk))
    child.stderr?.on('data', (chunk) => this._appendLog('stderrTail', chunk))
    child.once('error', (error) => {
      this.logger(`[computer-use] agent process error: ${error.message}`)
    })
    child.once('exit', (code, signal) => {
      if (this.child === child) this.child = null
      this.logger(`[computer-use] agent exited code=${code ?? ''} signal=${signal ?? ''}`)
    })
    return child
  }

  async _waitForHealth(child) {
    const deadline = Date.now() + this.healthTimeoutMs
    let lastError = null
    while (Date.now() < deadline) {
      if (this.child !== child || child.exitCode != null) {
        const detail = (this.stderrTail || this.stdoutTail || '').trim()
        throw new ComputerUseError(
          `Computer Use Agent 启动后退出。${detail ? `\n${detail}` : ''}`,
          'agent_exited'
        )
      }
      try {
        const health = await this.requestImpl({
          port: this.port,
          path: '/health',
          method: 'GET',
          token: this.token,
          timeoutMs: 1_000
        })
        if (health?.ok) return health
      } catch (error) {
        lastError = error
      }
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    const detail = (this.stderrTail || this.stdoutTail || '').trim()
    throw new ComputerUseError(
      `Computer Use Agent 健康检查超时。${lastError?.message ? ` ${lastError.message}` : ''}${detail ? `\n${detail}` : ''}`,
      'agent_health_timeout'
    )
  }

  async _startOnce() {
    const resolved = this.resolveBinary()
    if (!resolved.found) {
      throw new ComputerUseError(resolved.reason || '未找到 Computer Use Agent。', 'binary_missing')
    }
    if (isWaylandSession(this.platform, this.env)) {
      throw new ComputerUseError(
        'Linux Wayland 会话暂不支持，需要 X11/Xorg 会话。',
        'wayland_unsupported'
      )
    }
    if (this.platform === 'darwin' && this.arch !== 'arm64') {
      throw new ComputerUseError(
        '当前 macOS Computer Use Agent 仅提供 Apple Silicon（arm64）构建。',
        'unsupported_platform'
      )
    }
    if (this.platform !== 'win32' && this.platform !== 'darwin' && this.platform !== 'linux') {
      throw new ComputerUseError(`不支持的平台：${this.platform}`, 'unsupported_platform')
    }
    this._prepareToken()
    this.port = this.fixedPort || (await findFreePort())
    this.stopping = false
    this.logger(`[computer-use] starting ${resolved.path} on 127.0.0.1:${this.port}`)
    const child = this._spawnAgent(resolved.path, this.port)
    this.health = await this._waitForHealth(child)
    return this.health
  }

  async start() {
    if (this.child && this.health) return this.health
    if (this.startPromise) return this.startPromise
    this.startPromise = (async () => {
      let lastError = null
      const attempts = Math.max(1, this.startRetries + 1)
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (this.stopping)
          throw new ComputerUseError('Computer Use Agent 已停止。', 'agent_stopped')
        try {
          return await this._startOnce()
        } catch (error) {
          lastError = error
          this._stopChild()
          this._cleanupToken()
          if (
            ['binary_missing', 'wayland_unsupported', 'unsupported_platform'].includes(error?.code)
          )
            break
          if (attempt + 1 < attempts) {
            this.logger(
              `[computer-use] start attempt ${attempt + 1} failed: ${error?.message || error}`
            )
            await new Promise((resolve) => setTimeout(resolve, 200))
          }
        }
      }
      throw lastError || new ComputerUseError('Computer Use Agent 启动失败。', 'agent_start_failed')
    })().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  async ensureStarted() {
    if (!this.child || !this.health) await this.start()
    return this.health
  }

  async request(
    method,
    requestPath,
    body,
    { signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}
  ) {
    await this.ensureStarted()
    if (!this.port || !this.token) {
      throw new ComputerUseError('Computer Use Agent 尚未启动。', 'agent_not_started')
    }
    return await this.requestImpl({
      port: this.port,
      path: requestPath,
      method,
      body,
      token: this.token,
      signal,
      timeoutMs
    })
  }

  async healthCheck() {
    return await this.request('GET', '/health', undefined, { timeoutMs: 5_000 })
  }

  async observe({ format = 'jpeg', width = 0, elements = false, signal } = {}) {
    const query = new URLSearchParams()
    query.set('format', format === 'png' ? 'png' : 'jpeg')
    if (Number.isFinite(Number(width)) && Number(width) > 0) {
      query.set('width', String(Math.round(Number(width))))
    }
    if (elements) query.set('elements', '1')
    return await this.request('GET', `/observe?${query.toString()}`, undefined, {
      signal,
      timeoutMs: 20_000
    })
  }

  async runAction(
    action,
    { settle = true, look = true, signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}
  ) {
    return await this.request('POST', '/run', { action, settle, look }, { signal, timeoutMs })
  }

  async waitForChange(seconds, { signal } = {}) {
    const watch = Math.max(0.1, Math.min(60, Number(seconds) || 1))
    return await this.request(
      'POST',
      '/run',
      { watch },
      {
        signal,
        timeoutMs: Math.max(DEFAULT_REQUEST_TIMEOUT_MS, Math.ceil((watch + 10) * 1000))
      }
    )
  }

  async focus() {
    return await this.request('GET', '/focus', undefined, { timeoutMs: 5_000 })
  }

  async settled() {
    return await this.request('GET', '/settled', undefined, { timeoutMs: 10_000 })
  }

  async near(x, y, reach, budget) {
    const query = new URLSearchParams({
      x: String(Math.round(Number(x) || 0)),
      y: String(Math.round(Number(y) || 0)),
      reach: String(Math.max(0, Math.round(Number(reach) || 0)))
    })
    if (budget !== undefined && budget !== null)
      query.set('budget', String(Math.round(Number(budget))))
    return await this.request('GET', `/near?${query.toString()}`, undefined, { timeoutMs: 5_000 })
  }

  async elementAt(x, y) {
    const query = new URLSearchParams({
      x: String(Math.round(Number(x) || 0)),
      y: String(Math.round(Number(y) || 0))
    })
    return await this.request('GET', `/element?${query.toString()}`, undefined, {
      timeoutMs: 5_000
    })
  }

  _stopChild() {
    const child = this.child
    this.child = null
    this.health = null
    if (!child) return
    try {
      child.kill()
    } catch {
      // 忽略已经退出的进程。
    }
    if (this.platform === 'win32' && child.pid) {
      const timer = setTimeout(() => {
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore'
          })
          killer.unref?.()
        } catch {
          // 忽略清理失败。
        }
      }, 800)
      timer.unref?.()
    }
  }

  stop() {
    this.stopping = true
    this._stopChild()
    this._cleanupToken()
    this.port = 0
  }

  async status() {
    if (this.child && this.health) {
      return {
        running: true,
        available: true,
        platform: this.platform,
        arch: this.arch,
        capabilities: this.capabilities,
        health: this.health,
        binary: this.resolveBinary().path
      }
    }
    const resolved = this.resolveBinary()
    return {
      running: false,
      available: resolved.found && this.capabilities.supported,
      platform: this.platform,
      arch: this.arch,
      capabilities: this.capabilities,
      binary: resolved.path,
      expectedPath: resolved.expectedPath,
      reason:
        resolved.reason || (this.capabilities.supported ? '' : this.capabilities.warnings[0] || '')
    }
  }
}
