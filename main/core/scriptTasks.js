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

// Old local records contain only a last result. Never invent earlier checks or recreate cleared ones.
function recentChecks(record) {
  if (Array.isArray(record.checks)) {
    return record.checks.map((check, i) => {
      if (check.id) return check
      return { ...check, id: `legacy-${check.time}-${i}`, logs: i === 0 ? record.logs : undefined }
    })
  }
  if (!record.lastCheckAt) return []
  let outcome = 'unchanged'
  if (record.pending) outcome = 'pending'
  else if (record.failures) outcome = 'failed'
  else if (record.lastTriggerAt === record.lastCheckAt) outcome = 'triggered'
  return [
    {
      id: `legacy-${record.lastCheckAt}`,
      time: record.lastCheckAt,
      outcome,
      logs: record.logs,
      message: redactScriptSecrets(record.message || '')
    }
  ]
}

function checkSummary(entry) {
  const { id, time, manual, outcome, message } = entry
  return { id, time, manual, outcome, message, requestCount: entry.details?.requests.length }
}

function cooldownEnd(record, seconds) {
  const start = record.lastDeliveredAt ?? record.lastTriggerAt
  return start && seconds > 0 ? start + seconds * 1000 : 0
}

function afterCooldown(settings, record, candidate) {
  const until = cooldownEnd(record, settings.scriptCooldownSeconds)
  if (candidate >= until) return candidate
  // Cron slots are inclusive at the boundary, but never run between scheduled minutes.
  return settings.scriptCron ? nextScriptCheck(settings, until - 1) : until
}

// Keep cursors and checks local. Configuration edits do not reset a cursor.
function localView(record, revision) {
  return {
    revision,
    lastError: redactScriptSecrets(record.lastError || ''),
    lastErrorAt: record.lastErrorAt ?? null,
    state: record.state ?? {},
    checks: recentChecks(record).slice(0, 8).map(checkSummary),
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
  let scheduleListener = null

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
    const record = await read(id)
    const view = localView(record, scriptRevision(task))
    view.aiHistory = Array.isArray(task.history) ? task.history.slice(0, 8) : []
    const until = cooldownEnd(record, task.scriptCooldownSeconds)
    view.cooldownUntil = until > now() ? until : null
    const next = due.get(id)
    if (Number.isFinite(next)) view.nextCheckAt = next
    if (!task.enabled || view.pending) view.nextCheckAt = null
    return { ...view, running: active.has(id) }
  }
  // The settings page polls only short summaries. Full local diagnostics are loaded on demand.
  async function runLog(id, checkId) {
    await current(id)
    const record = await read(id)
    const checks = recentChecks(record)
    const selected = (checkId && checks.find((item) => item.id === checkId)) || checks[0]
    return {
      checks: checks.map(checkSummary),
      selected: selected ?? null,
      lastError: redactScriptSecrets(record.lastError || ''),
      lastErrorAt: record.lastErrorAt ?? null,
      lastErrorId: record.lastErrorId ?? null
    }
  }
  async function summary(id) {
    const {
      lastCheckAt,
      lastTriggerAt,
      nextCheckAt,
      cooldownUntil,
      lastErrorAt,
      failures,
      pending,
      running
    } = await status(id)
    return {
      lastCheckAt,
      lastTriggerAt,
      nextCheckAt,
      cooldownUntil,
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
  async function clearChecks(id) {
    return exclusively(id, async () => {
      await current(id)
      const record = await read(id)
      await save(id, {
        ...record,
        checks: [],
        logs: [],
        lastError: '',
        lastErrorAt: null,
        lastErrorId: null,
        message: ''
      })
      return true
    })
  }
  async function changeState(id, revision, action, eventId) {
    return exclusively(id, async () => {
      const task = await current(id, revision)
      const record = await read(id)
      if (record.pending && record.pending.id !== eventId) throw new Error('pending_event_mismatch')
      const checks = recentChecks(record)
      if (record.pending && action === 'ack') {
        record.state = record.pending.state
        record.lastTriggerAt = record.pending.at
        record.lastDeliveredAt = record.pending.at
        delete record.pending
      } else if (record.pending && action === 'discard') {
        delete record.pending
      } else throw new Error('invalid_script_state_action')
      record.checks = checks.map((item) =>
        item.outcome === 'pending' && item.time === record.lastCheckAt
          ? { ...item, outcome: action === 'ack' ? 'triggered' : 'discarded', message: '' }
          : item
      )
      record.nextCheckAt = null
      record.message = ''
      record.logs = []
      await save(id, record)
      due.delete(id)
      scheduleListener?.()
      return localView(record, scriptRevision(task))
    })
  }
  async function evaluate(id, task, settings, record, signal, details) {
    const time = now()
    const input = {
      task: { id, name: task.name },
      ...(task.qqBot ? {bot: api.botPending?.(id, task)} : {}),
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
      diagnostics: details,
      onRequestError: (reason) => {
        record.lastError = reason
        record.lastErrorAt = now()
      }
    })
    if (output.trigger) details.stage = 'prompt'
    const prompt = output.trigger
      ? renderScriptPrompt(task.description, output.data, input.task, time)
      : ''
    return { ...output, prompt }
  }
  async function run(id, revision, force = false) {
    return exclusively(id, async (signal) => {
      const task = await current(id, revision, !force)
      // A manual run can start immediately after an edit, before the scheduler sees it.
      if (known.get(id) !== revision) {
        known.set(id, revision)
        due.delete(id)
      }
      if (task.enabled) runningChecks.add(id)
      const record = await runtimeRecord(id, task)
      if (record.pending) {
        due.set(id, Infinity)
        throw new Error('resolve_pending_delivery_first')
      }
      const at = now()
      const previousChecks = recentChecks(record).slice(0, 49)
      const checkId = randomUUID()
      const details = { stage: 'schedule', requests: [], logs: [] }
      const saveCheck = (result, outcome) => {
        const entry = {
          id: checkId,
          details: { ...details, durationMs: Math.max(0, now() - at) },
          time: at,
          manual: force,
          outcome,
          message: redactScriptSecrets(result.message || '').slice(0, 300)
        }
        if (
          outcome === 'failed' ||
          details.requests.some((request) => request.error && !request.method.startsWith('fs.'))
        ) {
          result.lastErrorId = checkId
        }
        return save(id, { ...result, checks: [entry, ...previousChecks] })
      }
      let settings
      try {
        settings = validateScriptTask(task)
      } catch (error) {
        // Save accepts edits as written; schedule parse errors belong in the run log.
        const message = redactScriptSecrets(error.message).slice(0, 300)
        due.set(id, Infinity)
        await saveCheck(
          {
            ...record,
            message,
            lastError: message,
            lastErrorAt: at,
            lastCheckAt: at,
            failures: 1,
            nextCheckAt: null,
            logs: []
          },
          'failed'
        )
        throw Object.assign(new Error(message), { checkId })
      }
      if (!force && !due.has(id)) {
        const startOfMinute = Math.floor(at / 60000) * 60000
        const firstDue = settings.scriptCron
          ? Math.max(record.nextCheckAt || 0, nextScriptCheck(settings, startOfMinute - 1))
          : (record.nextCheckAt ?? at)
        due.set(id, afterCooldown(settings, record, firstDue))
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
      let intent
      try {
        details.stage = 'script'
        const output = await evaluate(id, task, settings, record, signal, details)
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
          details.stage = 'delivery'
          const eventId = randomUUID()
          // Persist intent before dispatch. A crash or lost receipt cannot result in an automatic replay.
          const pending = { id: eventId, at, state }
          intent = { ...next, pending, message: '等待投递确认' }
          await saveCheck(intent, 'pending')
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
          next.lastDeliveredAt = now()
          next.nextCheckAt = nextTime()
        }
        // A manual check may run during cooldown, but an empty result never shortens it.
        next.nextCheckAt = afterCooldown(settings, next, next.nextCheckAt)
        next.state = state
        details.stage = 'complete'
        await saveCheck(next, output.trigger ? 'triggered' : 'unchanged')
        due.set(id, next.nextCheckAt)
        if (output.trigger) await api.recordRun?.(id, revision, at).catch(() => {})
        return { success: true, triggered: output.trigger, message: next.message, checkId }
      } catch (error) {
        if (dispatched) {
          due.set(id, Infinity)
          // Keep the same pending id and uncommitted cursor if no receipt arrived.
          if (details.stage === 'delivery') {
            const cause = redactScriptSecrets(error.message || 'task_dispatch_unknown').slice(
              0,
              300
            )
            await saveCheck(
              {
                ...intent,
                lastError: cause,
                lastErrorId: checkId,
                lastErrorAt: now(),
                message: cause
              },
              'pending'
            ).catch(() => {})
          }
          throw Object.assign(new Error('script_delivery_needs_review'), { checkId })
        }
        const failureMessage = redactScriptSecrets(error.message || 'script_failed').slice(0, 300)
        record.lastError = failureMessage
        record.lastErrorAt = now()
        const failures = (record.failures || 0) + 1
        const retryAt = Math.max(
          nextTime(),
          now() + Math.min(300, 5 * 2 ** Math.min(failures - 1, 6)) * 1000
        )
        const retrySlot = settings.scriptCron ? nextScriptCheck(settings, retryAt - 1) : retryAt
        const nextCheckAt = afterCooldown(settings, record, retrySlot)
        await saveCheck(
          {
            ...record,
            lastCheckAt: at,
            failures,
            nextCheckAt,
            logs: details.logs,
            message: failureMessage
          },
          'failed'
        )
        due.set(id, nextCheckAt)
        throw Object.assign(new Error(failureMessage), { checkId })
      }
    }).finally(() => {
      runningChecks.delete(id)
      if (force && !closed) scheduleListener?.()
    })
  }
  function tick(tasks, projected = false) {
    if (closed) return
    for (const [id, revision] of known) {
      const task = tasks[id]
      const changed =
        task?.triggerType !== 'script' ||
        (projected ? task.scheduleRevision : scriptRevision(task)) !== revision
      if (changed || !task.enabled) {
        if (changed || runningChecks.has(id)) active.get(id)?.abort()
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
    let earliest = Infinity
    for (const [id, task] of Object.entries(tasks)) {
      if (task?.triggerType !== 'script') continue
      if (!active.has(id) && !known.has(id)) {
        known.set(id, projected ? task.scheduleRevision : scriptRevision(task))
      }
      if (!task.enabled) continue
      const deadline = due.get(id) ?? 0
      if (deadline > now()) earliest = Math.min(earliest, deadline)
      else if (!active.has(id)) queued.add(id)
    }
    for (const id of queued) {
      if (active.size >= 3) break
      queued.delete(id)
      if (active.has(id) || !tasks[id]?.enabled || tasks[id].triggerType !== 'script') continue
      void run(id, known.get(id)).catch(() => {
        if (!due.has(id) || due.get(id) <= now()) due.set(id, now() + 30000)
      })
    }
    // Re-evaluate promptly while an async check is establishing its next deadline.
    if (active.size || queued.size) earliest = Math.min(earliest, now() + 1000)
    return earliest
  }
  function setScheduleListener(listener) {
    scheduleListener = listener
  }
  function stop() {
    closed = true
    scheduleListener = null
    for (const controller of active.values()) controller.abort()
    queued.clear()
  }
  return { tick, stop, status, summary, runLog, clearChecks, changeState, run, setScheduleListener }
}
