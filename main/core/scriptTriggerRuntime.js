import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { CronExpressionParser } from 'cron-parser'
import { scriptReviewContents, scriptSettings } from '../../shared/scriptTrigger.js'
import { writeDurableFile } from './durableFiles.js'

const maxBytes = 512 * 1024
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function scriptRevision(task) {
  return hash(scriptReviewContents(task))
}

export function nextScriptCheck(task, now) {
  if (!task.scriptCron) return now + task.scriptIntervalSeconds * 1000
  return CronExpressionParser.parse(task.scriptCron, { currentDate: new Date(now) })
    .next()
    .getTime()
}

export function validateScriptTask(task) {
  const settings = scriptSettings(task)
  if (!task.description?.trim() || task.description.length > 65536)
    throw new Error('script_prompt_required_or_too_long')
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
  if (Object.keys(output).some((key) => !['trigger', 'data', 'nextState', 'message'].includes(key)))
    throw new Error('unknown_script_output_field')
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

function httpsOrigin(value) {
  const parsed = new URL(value)
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.href !== parsed.origin + '/'
  )
    throw new Error('https_origin_required')
  return parsed.origin
}

export async function buildGrant(options, safeStorage, privateRoot) {
  const origins = [...new Set((options.origins || []).map(httpsOrigin))]
  const grant = { origins, read: [], write: [] }
  for (const mode of ['read', 'write']) {
    for (const entry of options[mode] || []) {
      if (!path.isAbsolute(entry) || !entry.trim()) throw new Error('absolute_directory_required')
      const root = await fs.realpath(entry)
      if (
        root === path.parse(root).root ||
        !(await fs.stat(root)).isDirectory() ||
        inside(root, privateRoot) ||
        inside(privateRoot, root)
      )
        throw new Error('choose_a_dedicated_directory')
      grant[mode].push(root)
    }
  }
  if (options.token) {
    const origin = httpsOrigin(options.credentialOrigin)
    if (
      !origins.includes(origin) ||
      typeof options.token !== 'string' ||
      options.token.length > 8192 ||
      /[\r\n]/.test(options.token)
    )
      throw new Error('invalid_credential')
    if (
      !safeStorage.isEncryptionAvailable() ||
      safeStorage.getSelectedStorageBackend?.() === 'basic_text'
    )
      throw new Error('secure_storage_unavailable')
    grant.credentialOrigin = origin
    grant.ciphertext = safeStorage.encryptString(options.token).toString('base64')
  }
  return grant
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

async function fileOperation(op, args, grant, signal) {
  const [input, value] = args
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
    const target = await checkedPath(value, grant.write, true)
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

async function httpRequest(options, grant, api, signal) {
  const url = new URL(options.url)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !grant.origins.includes(url.origin)
  )
    throw new Error('https_origin_not_authorized')
  const method = options.method || 'GET'
  if (!['GET', 'POST'].includes(method)) throw new Error('unsupported_http_method')
  for (const [key, value] of Object.entries(options.query || {}))
    url.searchParams.set(key, String(value))
  const headers = new Headers(options.headers || {})
  for (const key of headers.keys()) {
    if (!['accept', 'content-type', 'accept-language'].includes(key))
      throw new Error('unsupported_http_header')
  }
  if (options.credential !== undefined) {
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
  if (method === 'POST' && options.body !== undefined) {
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
    redirect: 'error',
    cache: 'no-store'
  })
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

export function executeScript({ createWorker, settings, input, grant, api, signal, mock }) {
  const timeoutMs = settings.scriptTimeoutSeconds * 1000
  const controller = new AbortController()
  const combined = AbortSignal.any([signal, controller.signal])
  return new Promise((resolve, reject) => {
    combined.throwIfAborted()
    const worker = createWorker()
    let settled = false
    const timer = setTimeout(() => finish(new Error('script_timeout')), timeoutMs)
    const cancel = () => finish(new Error('script_cancelled'))
    signal.addEventListener('abort', cancel, { once: true })
    function finish(error, value) {
      if (settled) return
      settled = true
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
      try {
        if (message.kind === 'done')
          return finish(null, validateScriptOutput(JSON.parse(message.json)))
        if (message.kind === 'error') return finish(new Error(message.message))
        if (message.kind !== 'request') throw new Error('invalid_script_request')
        const { op, args } = JSON.parse(message.raw)
        let value
        if (input.testMode) {
          if (op !== 'http' || mock === undefined) throw new Error('mock_only_no_real_io')
          value = { ok: true, status: 200, headers: {}, data: mock }
        } else {
          value =
            op === 'http'
              ? await httpRequest(args[0], grant, api, combined)
              : await fileOperation(op, args, grant, combined)
        }
        const json = JSON.stringify({ value })
        if (json.length > 1048576) throw new Error('script_response_too_large')
        if (!settled) worker.postMessage({ id: message.id, json })
      } catch (error) {
        if (message.kind !== 'request') finish(error)
        else if (!settled)
          worker.postMessage({
            id: message.id,
            json: JSON.stringify({
              error: /^[a-z_]+$/.test(error.message) ? error.message : 'script_io_failed'
            })
          })
      }
    })
    worker.postMessage({ source: settings.script, input, timeoutMs })
  })
}
