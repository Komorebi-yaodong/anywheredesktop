import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeDurableFile } from './durableFiles.js'
import { renderScriptPrompt } from '../../shared/scriptTrigger.js'
import {
  scriptResources,
  redactScriptSecrets,
  executeScript,
  hash,
  nextScriptCheck,
  scriptRevision,
  scriptWithinHours,
  validateScriptTask
} from './scriptTriggerRuntime.js'

let instance
export function setScriptTasks(service) {
  instance = service
}
export function scriptTasks() {
  if (!instance) throw new Error('script_service_not_ready')
  return instance
}

// Keep cursors and the last check local. Configuration edits do not reset a cursor.
function localView(record, revision) {
  return {
    revision,
    lastError: redactScriptSecrets(record.lastError || ''),
    lastErrorAt: record.lastErrorAt ?? null,
    state: record.state ?? {},
    lastCheckAt: record.lastCheckAt ?? null,
    lastTriggerAt: record.lastTriggerAt ?? null,
    nextCheckAt: record.nextCheckAt ?? null,
    message: redactScriptSecrets(record.message || ''),
    failures: record.failures || 0,
    pending: record.pending?.id || '',
    logs: (record.logs || []).map(redactScriptSecrets)
  }
}

export function createScriptTasks({
  directory,
  createWorker,
  api,
  getTask,
  deliver,
  now = Date.now
}) {
  const active = new Map()
  const known = new Map()
  const runningChecks = new Set()
  const due = new Map()
  const queued = new Set()
  const file = (id) => path.join(directory, `${hash(id)}.json`)
  let closed = false

  async function read(id) {
    try {
      return JSON.parse(await fs.readFile(file(id), 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return {}
      throw error
    }
  }
  const save = (id, record) =>
    writeDurableFile(file(id), JSON.stringify(record), (bytes) => JSON.parse(bytes.toString()))
  function exclusively(id, work) {
    if (closed || active.has(id)) throw new Error('script_busy')
    const controller = new AbortController()
    active.set(id, controller)
    return Promise.resolve()
      .then(() => work(controller.signal))
      .finally(() => active.delete(id))
  }
  async function current(id, revision, requireEnabled = false) {
    const task = await getTask(id)
    if (
      closed ||
      task?.triggerType !== 'script' ||
      (revision && scriptRevision(task) !== revision) ||
      (requireEnabled && !task.enabled)
    ) {
      throw new Error('script_task_changed_or_disabled')
    }
    return task
  }
  async function status(id) {
    const task = await current(id)
    const view = localView(await read(id), scriptRevision(task))
    const next = due.get(id)
    if (Number.isFinite(next)) view.nextCheckAt = next
    if (!task.enabled || view.pending) view.nextCheckAt = null
    return { ...view, running: active.has(id) }
  }
  async function summary(id) {
    const { lastCheckAt, lastTriggerAt, nextCheckAt, lastErrorAt, failures, pending, running } =
      await status(id)
    return {
      lastCheckAt,
      lastTriggerAt,
      nextCheckAt,
      lastErrorAt,
      failures,
      pending: !!pending,
      running
    }
  }
  async function runtimeRecord(id, task) {
    const record = await read(id)
    const grant = scriptResources(directory, id, task.script, record)
    // A v1 state file may have retained a second plaintext copy of the full script.
    delete record.reviewedSource
    record.grant = grant
    record.sourceHash = hash(task.script ?? '')
    if (record.revision !== scriptRevision(task)) record.nextCheckAt = null
    record.revision = scriptRevision(task)
    return record
  }
  async function changeState(id, revision, action, eventId) {
    return exclusively(id, async () => {
      const task = await current(id, revision)
      const record = await read(id)
      if (record.pending && record.pending.id !== eventId) throw new Error('pending_event_mismatch')
      if (record.pending && action === 'ack') {
        record.state = record.pending.state
        record.lastTriggerAt = record.pending.at
        delete record.pending
      } else if (record.pending && action === 'discard') {
        delete record.pending
      } else throw new Error('invalid_script_state_action')
      record.nextCheckAt = null
      record.message = ''
      record.logs = []
      await save(id, record)
      due.delete(id)
      return localView(record, scriptRevision(task))
    })
  }
  async function evaluate(id, task, settings, record, signal) {
    const time = now()
    const input = {
      task: { id, name: task.name },
      now: time,
      state: record.state ?? {},
      firstRun: !Object.hasOwn(record, 'state'),
      lastCheckAt: record.lastCheckAt ?? null,
      lastTriggerAt: record.lastTriggerAt ?? null,
      cwd: record.grant.folder
    }
    const output = await executeScript({
      settings,
      createWorker,
      input,
      signal,
      api,
      grant: record.grant,
      onRequestError: (reason) => {
        record.lastError = reason
        record.lastErrorAt = now()
      }
    })
    const prompt = output.trigger
      ? renderScriptPrompt(task.description, output.data, input.task, time)
      : ''
    return { ...output, prompt }
  }
  async function run(id, revision, force = false) {
    return exclusively(id, async (signal) => {
      const task = await current(id, revision, !force)
      if (task.enabled) runningChecks.add(id)
      const record = await runtimeRecord(id, task)
      if (record.pending) {
        due.set(id, Infinity)
        throw new Error('resolve_pending_delivery_first')
      }
      const at = now()
      let settings
      try {
        settings = validateScriptTask(task)
      } catch (error) {
        // Save accepts edits as written; schedule parse errors belong in the run log.
        const message = redactScriptSecrets(error.message).slice(0, 300)
        due.set(id, Infinity)
        await save(id, {
          ...record,
          message,
          lastError: message,
          lastErrorAt: at,
          lastCheckAt: at,
          failures: 1,
          nextCheckAt: null,
          logs: []
        })
        throw new Error(message)
      }
      if (!force && !due.has(id)) {
        const startOfMinute = Math.floor(at / 60000) * 60000
        const firstDue = settings.scriptCron
          ? Math.max(record.nextCheckAt || 0, nextScriptCheck(settings, startOfMinute - 1))
          : (record.nextCheckAt ?? at)
        due.set(id, firstDue)
      }
      if (!force && settings.scriptCron && due.get(id) < Math.floor(at / 60000) * 60000) {
        due.set(id, nextScriptCheck(settings, Math.floor(at / 60000) * 60000 - 1))
      }
      if (!force && at < due.get(id)) return
      const nextTime = () => nextScriptCheck(settings, now())
      if (!force && !scriptWithinHours(settings, new Date(at))) {
        due.set(id, nextTime())
        return
      }
      const ensureLive = async () => {
        signal.throwIfAborted()
        await current(id, revision, !force || task.enabled)
        signal.throwIfAborted()
      }
      let dispatched = false
      try {
        const output = await evaluate(id, task, settings, record, signal)
        await ensureLive()
        const state = output.nextState ?? record.state ?? {}
        const next = {
          ...record,
          lastCheckAt: at,
          logs: output.logs,
          message: output.message,
          failures: 0,
          nextCheckAt: nextTime()
        }
        if (output.trigger) {
          const eventId = randomUUID()
          // Persist intent before dispatch. A crash or lost receipt cannot result in an automatic replay.
          const pending = { id: eventId, at, state }
          await save(id, { ...next, pending, message: '等待投递确认' })
          await ensureLive()
          dispatched = true
          const result = await deliver(id, {
            revision,
            eventId,
            prompt: output.prompt,
            manual: force
          })
          if (!result?.success) {
            if (
              result?.reason !== 'task_receipt_timeout' &&
              result?.reason !== 'task_dispatch_unknown'
            )
              dispatched = false
            throw new Error(result?.reason || 'task_delivery_failed')
          }
          next.lastTriggerAt = at
          next.nextCheckAt = Math.max(nextTime(), now() + settings.scriptCooldownSeconds * 1000)
          if (settings.scriptCron && next.nextCheckAt > nextTime())
            next.nextCheckAt = nextScriptCheck(settings, next.nextCheckAt - 1)
        }
        next.state = state
        await save(id, next)
        due.set(id, next.nextCheckAt)
        if (output.trigger) await api.recordRun?.(id, revision, at).catch(() => {})
        return { success: true, triggered: output.trigger, message: next.message }
      } catch (error) {
        if (dispatched) {
          due.set(id, Infinity)
          throw new Error('script_delivery_needs_review')
        }
        const failureMessage = redactScriptSecrets(error.message || 'script_failed').slice(0, 300)
        record.lastError = failureMessage
        record.lastErrorAt = now()
        const failures = (record.failures || 0) + 1
        const retryAt = Math.max(
          nextTime(),
          now() + Math.min(300, 5 * 2 ** Math.min(failures - 1, 6)) * 1000
        )
        const nextCheckAt = settings.scriptCron ? nextScriptCheck(settings, retryAt - 1) : retryAt
        await save(id, {
          ...record,
          lastCheckAt: at,
          failures,
          nextCheckAt,
          logs: [],
          message: failureMessage
        })
        due.set(id, nextCheckAt)
        throw new Error(failureMessage)
      }
    }).finally(() => runningChecks.delete(id))
  }
  function tick(tasks) {
    if (closed) return
    for (const [id, revision] of known) {
      const task = tasks[id]
      if (
        !task ||
        task.triggerType !== 'script' ||
        !task.enabled ||
        scriptRevision(task) !== revision
      ) {
        if (
          !task ||
          task.triggerType !== 'script' ||
          scriptRevision(task) !== revision ||
          runningChecks.has(id)
        )
          active.get(id)?.abort()
        queued.delete(id)
        due.delete(id)
        if (!active.has(id)) {
          known.delete(id)
          // A missing config snapshot is not proof of deletion. Recheck the task doc first.
          if (!task && api.confirmDeleted) {
            void exclusively(id, async () => {
              if (await api.confirmDeleted(id)) await fs.rm(file(id), { force: true })
            }).catch(() => {})
          }
        }
      }
    }
    for (const [id, task] of Object.entries(tasks)) {
      if (task?.triggerType !== 'script') continue
      if (!active.has(id)) known.set(id, scriptRevision(task))
      if (task.enabled && !active.has(id) && (due.get(id) ?? 0) <= now()) queued.add(id)
    }
    for (const id of queued) {
      if (active.size >= 3) break
      queued.delete(id)
      if (active.has(id) || !tasks[id]?.enabled || tasks[id].triggerType !== 'script') continue
      void run(id, known.get(id)).catch(() => {
        if (!due.has(id) || due.get(id) <= now()) due.set(id, now() + 30000)
      })
    }
  }
  function stop() {
    closed = true
    for (const controller of active.values()) controller.abort()
    queued.clear()
  }
  return { tick, stop, status, summary, changeState, run }
}
