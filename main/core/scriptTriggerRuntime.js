import fs from 'node:fs/promises'
import path from 'node:path'
import { STATUS_CODES } from 'node:http'
import { createHash } from 'node:crypto'
import { CronExpressionParser } from 'cron-parser'
import { scriptConfigSnapshot, scriptSettings } from '../../shared/scriptTrigger.js'
import { writeDurableFile } from './durableFiles.js'

const maxBytes = 512 * 1024
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function scriptRevision(task) {
  return hash(scriptConfigSnapshot(task))
}

export function nextScriptCheck(task, now) {
  if (!task.scriptCron) return now + task.scriptIntervalSeconds * 1000
  return CronExpressionParser.parse(task.scriptCron, { currentDate: new Date(now) })
    .next()
    .getTime()
}

export function validateScriptTask(task) {
  const settings = scriptSettings(task)
  nextScriptCheck(settings, Date.now())
  return settings
}

export function scriptWithinHours(task, date) {
  const ranges = task.intervalTimeRanges
  if (!ranges?.length) return true
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  return ranges.some(([start, end]) => time >= start && time <= end)
}

function checkedObject(value, key, limit) {
  if (!isObject(value) || Buffer.byteLength(JSON.stringify(value)) > limit)
    throw new Error(`invalid_script_${key}`)
  return value
}

export function validateScriptOutput({ output, logs }) {
  if (!isObject(output) || typeof output.trigger !== 'boolean')
    throw new Error('script_return_trigger_boolean_required')
  if (output.message !== undefined && typeof output.message !== 'string')
    throw new Error('invalid_script_message')
  const data = checkedObject(output.data === undefined ? {} : output.data, 'data', 65536)
  if (output.nextState !== undefined) checkedObject(output.nextState, 'state', 131072)
  return {
    trigger: output.trigger,
    data,
    nextState: output.nextState,
    message: (output.message || '').slice(0, 500),
    logs: Array.isArray(logs) ? logs.slice(0, 12).map((line) => String(line).slice(0, 250)) : []
  }
}

// Keep v1 folder bindings and encrypted credentials scoped to their original source.
// New scripts can use relative paths in their own data folder without setup.
export function scriptResources(directory, id, source, record) {
  const folder = path.join(directory, 'files', hash(id))
  const sameSource = record.sourceHash
    ? record.sourceHash === hash(source ?? '')
    : record.reviewedSource === source
  const legacy = sameSource ? record.grant : undefined
  return {
    folder,
    read: legacy?.read || [],
    write: legacy?.write || [],
    credentialOrigin: legacy?.credentialOrigin,
    ciphertext: legacy?.ciphertext
  }
}

function inside(root, file) {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

// Require existing real parents; no traversal through symlinks, junctions or linked files.
async function checkedPath(input, roots, allowMissing = false) {
  if (
    typeof input !== 'string' ||
    !path.isAbsolute(input) ||
    Array.from(input).some((character) => character.charCodeAt(0) < 32)
  )
    throw new Error('absolute_path_required')
  const file = path.resolve(input)
  if (
    process.platform === 'win32' &&
    (!/^[a-z]:\\/i.test(file) ||
      file.slice(2).includes(':') ||
      file
        .split('\\')
        .some((p) => /[ .]$/.test(p) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)))
  )
    throw new Error('invalid_path')
  const root = roots.find((dir) => inside(dir, file))
  if (!root || (await fs.realpath(root)) !== root) throw new Error('directory_not_authorized')
  let cursor = root
  for (const name of path.relative(root, file).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, name)
    let info
    try {
      info = await fs.lstat(cursor)
    } catch (error) {
      if (allowMissing && error.code === 'ENOENT' && cursor === file) return { file, info: null }
      throw error
    }
    if (
      info.isSymbolicLink() ||
      (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)) ||
      !inside(root, await fs.realpath(cursor))
    )
      throw new Error('unsafe_file_target')
  }
  return { file, info: await fs.stat(file) }
}

async function fileOperation(op, args, resources, signal) {
  const { folder } = resources
  const [name, value] = args
  if (typeof name !== 'string' || !name) throw new Error('script_path_required')
  await fs.mkdir(folder, { recursive: true })
  if ((await fs.realpath(folder)) !== folder) throw new Error('unsafe_file_target')
  const grant = { read: [folder, ...resources.read], write: [folder, ...resources.write] }
  const input = path.resolve(folder, name)
  const writing = ['writeText', 'writeJSON', 'appendText', 'mkdir'].includes(op)
  const { file, info } = await checkedPath(
    input,
    writing ? grant.write : grant.read,
    writing || op === 'exists'
  )
  signal.throwIfAborted()
  if (op === 'exists') return !!info
  if (op === 'stat')
    return { size: info.size, mtimeMs: info.mtimeMs, isDirectory: info.isDirectory() }
  if (op === 'list') {
    const entries = []
    const dir = await fs.opendir(file)
    for await (const entry of dir) {
      if (entries.length === 1000) throw new Error('script_directory_too_large')
      entries.push(entry.name)
    }
    return entries
  }
  if (op === 'mkdir') {
    if (!info) await fs.mkdir(file)
    else if (!info.isDirectory()) throw new Error('not_directory')
    return true
  }
  if (info && (!info.isFile() || info.size > maxBytes))
    throw new Error('script_file_invalid_or_too_large')
  if (op === 'readText' || op === 'readJSON') {
    const text = await fs.readFile(file, { encoding: 'utf8', signal })
    return op === 'readText' ? text : JSON.parse(text)
  }
  if (op === 'copy' || op === 'move') {
    const target = await checkedPath(path.resolve(folder, value), grant.write, true)
    if (target.info) throw new Error('destination_exists')
    if (op === 'move') await checkedPath(file, grant.write)
    signal.throwIfAborted()
    await fs.copyFile(file, target.file, fs.constants.COPYFILE_EXCL)
    if (op === 'move') {
      signal.throwIfAborted()
      const { info: current } = await checkedPath(file, grant.write)
      if (
        current.ino !== info.ino ||
        current.mtimeMs !== info.mtimeMs ||
        current.size !== info.size
      )
        throw new Error('source_changed')
      await fs.unlink(file)
    }
    return true
  }
  if (!writing) throw new Error('script_operation_not_allowed')
  let text = op === 'writeJSON' ? JSON.stringify(value, null, 2) : value
  if (typeof text !== 'string') throw new Error('script_text_required')
  if (op === 'appendText' && info) {
    await checkedPath(file, grant.read)
    text = (await fs.readFile(file, { encoding: 'utf8', signal })) + text
  }
  if (Buffer.byteLength(text) > maxBytes) throw new Error('script_file_too_large')
  signal.throwIfAborted()
  await writeDurableFile(file, text)
  return true
}

function requestAddress(url) {
  const address = new URL(url)
  address.username = ''
  address.password = ''
  address.hash = ''
  for (const key of new Set(address.searchParams.keys())) {
    if (
      /^(?:authorization|cookie|(?:access[_-]?|refresh[_-]?)?token|api[_-]?key|password|secret|signature|x-amz-signature)$/i.test(
        key
      )
    ) {
      address.searchParams.delete(key)
    }
  }
  return address.href.slice(0, 2048)
}

function mcpToolName(body) {
  if (typeof body === 'string') {
    if (!body.trimStart().startsWith('{')) return ''
    try {
      body = JSON.parse(body)
    } catch {
      return ''
    }
  }
  if (body?.method !== 'tools/call' || typeof body.params?.name !== 'string') return ''
  return body.params.name.slice(0, 256)
}

async function httpRequest(options, grant, api, signal, request) {
  const url = new URL(options.url)
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('invalid_http_url')
  const method = String(options.method || 'GET').toUpperCase()
  for (const [key, value] of Object.entries(options.query || {}))
    url.searchParams.set(key, String(value))
  request.address = requestAddress(url)
  request.tool = mcpToolName(options.body)
  const headers = new Headers(options.headers || {})
  // Electron drops User-Agent on net.fetch. Use the same header bridge as other Desktop requests.
  if (headers.has('user-agent') && api.userAgentHeader) {
    headers.set(api.userAgentHeader, headers.get('user-agent'))
    headers.delete('user-agent')
  }
  if (!headers.has('authorization') && options.credential !== undefined) {
    if (
      options.credential !== 'default' ||
      !grant.ciphertext ||
      grant.credentialOrigin !== url.origin
    )
      throw new Error('credential_not_authorized')
    const token = api.safeStorage.decryptString(Buffer.from(grant.ciphertext, 'base64'))
    headers.set('Authorization', `Bearer ${token}`)
  }
  let body
  if (options.body !== undefined) {
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  }
  signal.throwIfAborted()
  const response = await api.fetch(url.href, {
    method,
    headers,
    body,
    signal,
    credentials: 'omit',
    redirect: 'follow',
    cache: 'no-store'
  })
  signal.throwIfAborted()
  request.status = response.status
  request.statusText = (response.statusText || STATUS_CODES[response.status] || '').slice(0, 90)
  const reader = response.body?.getReader()
  let size = 0
  const chunks = []
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new Error('script_response_too_large')
    }
    chunks.push(value)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  let data = text
  try {
    data = JSON.parse(text)
  } catch {
    /* Plain text is supported. */
  }
  const type = response.headers.get('content-type')
  return { ok: response.ok, status: response.status, headers: { 'content-type': type }, data }
}

// When the model edits source, it sees stable opaque placeholders, not inline bearer values.
const bearerPattern = /\bBearer[ \t]+([^\s"'`,;}]+)/gi
export function maskScriptSource(source) {
  let index = 0
  return (source || '').replace(bearerPattern, () => `Bearer __LOCAL_BEARER_${index++}__`)
}

export function restoreScriptSource(source, original = '') {
  if (typeof source !== 'string') throw new Error('script_source_required')
  const tokens = Array.from(original.matchAll(bearerPattern), (match) => match[1])
  return source.replace(/__LOCAL_BEARER_(\d+)__/g, (_, index) => {
    if (!tokens[index]) throw new Error('unknown_script_credential')
    return tokens[index]
  })
}

export function redactScriptSecrets(text) {
  return String(text)
    .replace(bearerPattern, 'Bearer [redacted]')
    .replace(
      /((?:authorization|x-api-key|api[_-]?key|token|cookie)["']?\s*[:=]\s*["']?)[^\r\n"'`,;}]+/gi,
      '$1[redacted]'
    )
}

// Keep the protocol failure separate from the transport status (a tool may fail over HTTP 200).
function responseError(response) {
  const { data, ok, status } = response
  if (!ok) return `HTTP ${status}`
  if (data?.jsonrpc !== '2.0') return ''
  if (data.error) return `JSON-RPC ${Number(data.error.code) || 'error'}`
  return data.result?.isError === true ? 'MCP tool error' : ''
}

function ioError(error) {
  const message = String(error?.message || '')
  if (/^[a-z_]+$/.test(message)) return message
  if (error instanceof SyntaxError) return 'invalid_json'
  const code = error?.cause?.code || error?.code
  return (
    message.match(/net::ERR_[A-Z_]+/)?.[0] ||
    String(code).match(/^[A-Z_]+$/)?.[0] ||
    (message && redactScriptSecrets(message).slice(0, 240)) ||
    'script_io_failed'
  )
}

export function executeScript({
  createWorker,
  settings,
  input,
  grant,
  api,
  signal,
  onRequestError,
  diagnostics = { requests: [], logs: [] }
}) {
  const timeoutMs = settings.scriptTimeoutSeconds * 1000
  const controller = new AbortController()
  const combined = AbortSignal.any([signal, controller.signal])
  return new Promise((resolve, reject) => {
    combined.throwIfAborted()
    const worker = createWorker()
    let settled = false
    let requestFailure = ''
    function reportFailure(reason) {
      requestFailure = reason
      onRequestError?.(reason)
    }
    const timer = setTimeout(() => finish(new Error('script_timeout')), timeoutMs)
    const cancel = () => finish(new Error('script_cancelled'))
    signal.addEventListener('abort', cancel, { once: true })
    function finish(error, value) {
      if (settled) return
      settled = true
      for (const item of diagnostics.requests) {
        if (item.durationMs !== undefined) continue
        item.durationMs = Math.max(0, Date.now() - item.time)
        item.error = error?.message === 'script_timeout' ? 'script_timeout' : 'script_cancelled'
      }
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      controller.abort()
      void worker.terminate()
      if (error) reject(error)
      else resolve(value)
    }
    worker.on('error', () => finish(new Error('script_worker_error')))
    worker.on('exit', () => finish(new Error('script_worker_exited')))
    worker.on('message', async (message) => {
      if (settled) return
      let request
      try {
        if (message.kind === 'log') {
          diagnostics.logs.push(redactScriptSecrets(message.line))
          return
        }
        if (message.kind === 'done') {
          const output = validateScriptOutput(JSON.parse(message.json))
          output.message = redactScriptSecrets(output.message)
          output.logs = diagnostics.logs
          diagnostics.output = {
            trigger: output.trigger,
            message: output.message,
            fields: Object.keys(output.data)
              .slice(0, 32)
              .map((key) => key.slice(0, 80))
          }
          // A caught request exception is not evidence of a successful empty poll.
          // A script that explicitly handled the response may return its own nextState.
          if (requestFailure && !output.trigger && output.nextState === undefined) {
            diagnostics.stage = 'request'
            const detail = output.message.includes(requestFailure) ? output.message : requestFailure
            throw new Error(redactScriptSecrets(detail))
          }
          return finish(null, output)
        }
        if (message.kind === 'error') {
          if (diagnostics.requests.some((item) => item.error === message.message))
            diagnostics.stage = 'request'
          return finish(new Error(redactScriptSecrets(message.message)))
        }
        if (message.kind !== 'request') throw new Error('invalid_script_request')
        const { op, args } = JSON.parse(message.raw)
        const http = op === 'http'
        request = {
          time: Date.now(),
          method: http
            ? String(args[0]?.method || 'GET')
                .toUpperCase()
                .slice(0, 32)
            : `fs.${op}`,
          address: http ? '' : String(args[0] ?? '').slice(0, 1024)
        }
        if (op === 'copy' || op === 'move')
          request.address += ` → ${String(args[1] ?? '').slice(0, 1024)}`
        diagnostics.requests.push(request)
        let value
        if (http) {
          value = await httpRequest(args[0], grant, api, combined, request)
          if (settled) return
          const failure = responseError(value)
          if (failure) {
            reportFailure(failure)
            const reason =
              value.data?.error?.message ??
              (value.data?.result?.isError ? value.data.result.content?.[0]?.text : null)
            request.error =
              typeof reason === 'string' && reason
                ? `${failure}: ${redactScriptSecrets(reason).slice(0, 240)}`
                : failure
          }
        } else {
          value = await fileOperation(op, args, grant, combined)
          if (settled) return
        }
        const json = JSON.stringify({ value })
        if (json.length > 1048576) throw new Error('script_response_too_large')
        if (!settled) worker.postMessage({ id: message.id, json })
      } catch (error) {
        if (message.kind !== 'request') return finish(error)
        if (settled) return
        const reason = ioError(error)
        if (request) {
          request.error = reason
          if (!request.method.startsWith('fs.')) reportFailure(reason)
        }
        worker.postMessage({ id: message.id, json: JSON.stringify({ error: reason }) })
      } finally {
        if (request) request.durationMs ??= Math.max(0, Date.now() - request.time)
      }
    })
    worker.postMessage({ source: settings.script, input, timeoutMs })
  })
}
