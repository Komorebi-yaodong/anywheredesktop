import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeDurableFile } from './durableFiles.js'
import {
  renderScriptPrompt,
  scriptReviewContents,
  scriptSettings
} from '../../shared/scriptTrigger.js'
import {
  buildGrant,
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

function localView(record, revision) {
  const { grant, ...status } = record
  return {
    approved: !!grant && revision === record.revision,
    revision,
    reviewedSource: record.reviewedSource || '',
    permissions: {
      origins: grant?.origins || [],
      read: grant?.read || [],
      write: grant?.write || [],
      credentialOrigin: grant?.credentialOrigin || ''
    },
    state: status.state ?? {},
    lastCheckAt: status.lastCheckAt ?? null,
    lastTriggerAt: status.lastTriggerAt ?? null,
    nextCheckAt: status.nextCheckAt ?? null,
    message: status.message || '',
    failures: status.failures || 0,
    pending: status.pending?.id || '',
    logs: status.logs || []
  }
}

// Local approval and cursors never enter config sync, renderer task snapshots or model context.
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
  let testing = 0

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
    if (!task.enabled || !view.approved || view.pending) view.nextCheckAt = null
    return { ...view, review: scriptReviewContents(task), running: active.has(id) }
  }
  async function summary(id) {
    const { approved, lastCheckAt, lastTriggerAt, nextCheckAt, failures, pending, running } =
      await status(id)
    return {
      approved,
      lastCheckAt,
      lastTriggerAt,
      nextCheckAt,
      failures,
      pending: !!pending,
      running
    }
  }
  async function approve(id, revision, options) {
    return exclusively(id, async () => {
      const task = await current(id, revision)
      validateScriptTask(task)
      if (revision !== scriptRevision(task)) throw new Error('script_review_required')
      const grant = await buildGrant(options, api.safeStorage, path.dirname(directory))
      const previous = await read(id)
      if (previous.pending) throw new Error('resolve_pending_delivery_first')
      const sameSource = previous.reviewedSource === task.script
      const next = {
        ...(sameSource ? previous : {}),
        grant,
        revision,
        reviewedSource: task.script,
        nextCheckAt: null,
        failures: 0,
        message: '已授权，等待检查'
      }
      await current(id, revision)
      await save(id, next)
      due.delete(id)
      return localView(next, revision)
    })
  }
  async function changeState(id, revision, action, eventId) {
    return exclusively(id, async () => {
      const task = await current(id, revision)
      const record = await read(id)
      if (record.pending && record.pending.id !== eventId) throw new Error('pending_event_mismatch')
      if (action === 'revoke') {
        delete record.grant
      } else if (action === 'reset' && !record.pending && !task.enabled) {
        delete record.state
        delete record.lastTriggerAt
        delete record.lastCheckAt
        record.failures = 0
      } else if (record.pending && action === 'ack') {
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
  async function initialize(id, revision) {
    return exclusively(id, async (signal) => {
      const task = await current(id, revision)
      if (task.enabled) throw new Error('disable_before_initialization')
      const record = await read(id)
      if (!record.grant || record.pending || !revision || record.revision !== revision)
        throw new Error('script_review_required')
      const result = await evaluate(
        id,
        task,
        { grant: record.grant },
        signal,
        false,
        undefined,
        true
      )
      await current(id, revision)
      signal.throwIfAborted()
      await save(id, {
        ...record,
        state: result.nextState ?? {},
        lastCheckAt: now(),
        failures: 0,
        nextCheckAt: nextScriptCheck(scriptSettings(task), now()),
        message: '已初始化，未唤醒 AI',
        logs: result.logs
      })
      due.delete(id)
      return { initialized: true }
    })
  }
  async function evaluate(id, task, record, signal, testMode, mock, initializing = false) {
    const settings = validateScriptTask(task)
    const time = now()
    const input = {
      task: { id, name: task.name },
      now: time,
      state: record.state ?? {},
      firstRun: !Object.hasOwn(record, 'state'),
      lastCheckAt: record.lastCheckAt ?? null,
      lastTriggerAt: record.lastTriggerAt ?? null,
      testMode
    }
    const output = await executeScript({
      settings,
      createWorker,
      input,
      signal,
      api,
      grant: record.grant,
      mock
    })
    const prompt =
      output.trigger && !initializing
        ? renderScriptPrompt(task.description, output.data, input.task, time)
        : ''
    return { ...output, prompt, durationMs: now() - time }
  }
  async function test(id, task, { state, mock } = {}) {
    if (testing >= 2 || closed) throw new Error('script_test_busy')
    if (state !== undefined && (!state || Array.isArray(state) || typeof state !== 'object'))
      throw new Error('test_state_requires_object')
    if (JSON.stringify({ mock, state }).length > 131072) throw new Error('script_fixture_too_large')
    testing++
    try {
      const input = state === undefined ? {} : { state }
      return await evaluate(id, task, input, new AbortController().signal, true, mock)
    } finally {
      testing--
    }
  }
  async function run(id, revision, force = false) {
    return exclusively(id, async (signal) => {
      runningChecks.add(id)
      const task = await current(id, revision, true)
      const record = await read(id)
      if (!record.grant || record.revision !== revision || record.pending) {
        due.set(id, Infinity)
        throw new Error(
          record.pending ? 'resolve_pending_delivery_first' : 'script_review_required'
        )
      }
      const settings = validateScriptTask(task)
      const at = now()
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
        await current(id, revision, true)
        signal.throwIfAborted()
      }
      let dispatched = false
      try {
        const output = await evaluate(id, task, record, signal, false)
        await ensureLive()
        const state = output.nextState ?? record.state ?? {}
        const next = {
          ...record,
          lastCheckAt: at,
          logs: output.logs,
          message: output.message || (output.trigger ? '已触发' : '无更新'),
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
          const result = await deliver(id, { revision, eventId, prompt: output.prompt })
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
          message: String(error.message || 'script_failed').slice(0, 300)
        })
        due.set(id, nextCheckAt)
        throw error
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
  return { tick, stop, test, status, summary, approve, changeState, initialize, run }
}
