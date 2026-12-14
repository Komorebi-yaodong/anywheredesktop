import { isCalendarTaskDue } from '../../shared/taskSchedule.js'
import { runTaskById } from './task_runner.js'

import { reconcileTaskDeviceState, setCurrentTaskDeviceEnabled } from './task_devices.js'

const CHECK_INTERVAL_MS = 1000
const PROCESSED_SLOT_TTL_MS = 48 * 60 * 60 * 1000
let scheduler = null
let isChecking = false
const processedRunSlots = new Map()

function parseTimeToParts(value) {
  if (typeof value !== 'string') return null
  const match = value.match(/^(\d{1,2}):(\d{2})$/)
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null
  return { hours, minutes }
}

function formatHhMm(date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function formatYmd(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate()
  ).padStart(2, '0')}`
}

function isWithinIntervalRanges(task, nowDate) {
  if (!Array.isArray(task?.intervalTimeRanges) || task.intervalTimeRanges.length === 0) {
    return true
  }

  const nowHhMm = formatHhMm(nowDate)
  return task.intervalTimeRanges.some((range) => {
    if (Array.isArray(range) && range.length === 2) {
      return nowHhMm >= range[0] && nowHhMm <= range[1]
    }
    return false
  })
}

function buildRunSlotKey(taskId, task, nowDate) {
  return `${taskId}:${task.triggerType}:${formatYmd(nowDate)}:${formatHhMm(nowDate)}`
}

function isTimestampInCurrentSlot(timestamp, nowDate) {
  const numericTimestamp = Number(timestamp || 0)
  if (!Number.isFinite(numericTimestamp) || numericTimestamp <= 0) return false
  const date = new Date(numericTimestamp)
  return formatYmd(date) === formatYmd(nowDate) && formatHhMm(date) === formatHhMm(nowDate)
}

function pruneProcessedRunSlots(now = Date.now()) {
  for (const [slotKey, timestamp] of processedRunSlots.entries()) {
    if (now - timestamp > PROCESSED_SLOT_TTL_MS) {
      processedRunSlots.delete(slotKey)
    }
  }
}

function getDueRunSlotKey(taskId, task, now, nowDate) {
  if (!task || typeof task !== 'object' || !task.enabled) return null

  const currentH = nowDate.getHours()
  const currentM = nowDate.getMinutes()
  const slotKey = buildRunSlotKey(taskId, task, nowDate)

  if (processedRunSlots.has(slotKey) || task.lastRunSlotKey === slotKey) return null
  if (isTimestampInCurrentSlot(task.lastRunTime, nowDate)) return null

  if (task.triggerType === 'interval') {
    let shouldTrigger = false

    if (task.intervalStartTime) {
      const parsedStart = parseTimeToParts(task.intervalStartTime)
      if (!parsedStart) return null

      const currentTotalMins = currentH * 60 + currentM
      const startTotalMins = parsedStart.hours * 60 + parsedStart.minutes
      const intervalMins = Math.max(Number(task.intervalMinutes || 1), 1)

      if (currentTotalMins >= startTotalMins) {
        const diffMins = currentTotalMins - startTotalMins
        shouldTrigger = diffMins % intervalMins === 0
      }
    } else {
      const lastRun = Number(task.lastRunTime || 0)
      const intervalMs = Math.max(Number(task.intervalMinutes || 1), 1) * 60000
      shouldTrigger = now - lastRun >= intervalMs
    }

    return shouldTrigger && isWithinIntervalRanges(task, nowDate) ? slotKey : null
  }

  if (task.triggerType === 'daily') return isCalendarTaskDue(task, nowDate) ? slotKey : null

  if (task.triggerType === 'weekly' && task.weeklyTime && Array.isArray(task.weeklyDays)) {
    const parsed = parseTimeToParts(task.weeklyTime)
    const currentDay = nowDate.getDay()
    return parsed && task.weeklyDays.includes(currentDay) && currentH === parsed.hours && currentM === parsed.minutes
      ? slotKey
      : null
  }

  if (task.triggerType === 'monthly') return isCalendarTaskDue(task, nowDate) ? slotKey : null

  if (task.triggerType === 'single' && task.singleDate && task.singleTime) {
    const parsed = parseTimeToParts(task.singleTime)
    const currentYmd = formatYmd(nowDate)
    return parsed && currentYmd === task.singleDate && currentH === parsed.hours && currentM === parsed.minutes
      ? slotKey
      : null
  }

  return null
}

async function checkTasks({ dataApi, openWindow, scripts, state } = {}) {
  if (isChecking) return
  isChecking = true

  try {
    const tasks = state ? await state.snapshot() : (await dataApi.getConfig()).config?.tasks || {}
    if (state?.stopped || state?.invalidated) return
    const started = Date.now()
    const nextMinute = started - (started % 60000) + 60000
    let nextWake = scripts?.tick(tasks, state?.cacheable) ?? Infinity
    let needsUpdate = false
    const receiptUpdates = new Map()

    for (const taskId of Object.keys(tasks)) {
      if (state?.stopped || state?.invalidated) break
      const now = Date.now()
      const nowDate = new Date(now)
      const task = tasks[taskId]

      if (task?.triggerType === 'script') continue
      const deviceState = reconcileTaskDeviceState(task)
      if (!deviceState.enabled) continue
      needsUpdate = needsUpdate || deviceState.changed
      const slotKey = getDueRunSlotKey(taskId, task, now, nowDate)
      // Calendar slots and range boundaries change on the minute. An unanchored
      // interval may come due between two boundaries (e.g. 12:03:28).
      nextWake = Math.min(nextWake, nextMinute)
      if (!slotKey) {
        if (task.triggerType === 'interval' && !task.intervalStartTime) {
          const deadline = Number(task.lastRunTime || 0) + Math.max(Number(task.intervalMinutes || 1), 1) * 60000
          if (deadline > now) nextWake = Math.min(nextWake, deadline)
        }
        continue
      }

      try {
        const runResult = await runTaskById({ taskId, dataApi, openWindow })
        if (!runResult?.success) {
          // A delivered command with a lost receipt is unknown, never safe to replay.
          if (runResult?.reason === 'task_receipt_timeout') {
            task.lastRunTime = now
            task.lastRunSlotKey = slotKey
            processedRunSlots.set(slotKey, task.lastRunTime)
            if (task.triggerType === 'single') setCurrentTaskDeviceEnabled(task, false)
            receiptUpdates.set(taskId, {lastRunTime: task.lastRunTime, lastRunSlotKey: slotKey, single: task.triggerType === 'single', singleDate: task.singleDate, singleTime: task.singleTime})
            needsUpdate = true
          }
          if (runResult?.reason !== 'task_receipt_timeout') nextWake = Math.min(nextWake, now + 1000)
          console.warn(`[Task Scheduler] task ${taskId} due but window did not open:`, runResult)
          continue
        }

        const completedAt = Date.now()
        task.lastRunTime = now
        task.lastRunSlotKey = slotKey
        if (task.triggerType === 'single') {
          setCurrentTaskDeviceEnabled(task, false)
        }
        receiptUpdates.set(taskId, {lastRunTime: now, lastRunSlotKey: slotKey, single: task.triggerType === 'single', singleDate: task.singleDate, singleTime: task.singleTime})
        processedRunSlots.set(slotKey, completedAt)
        needsUpdate = true
      } catch (error) {
        nextWake = Math.min(nextWake, now + 1000)
        console.error(`[Task Scheduler] failed to run task ${taskId}:`, error)
      }
    }

    if (needsUpdate) {
      await dataApi.recordTaskSchedulerRuns([...receiptUpdates])
    }
    return nextWake
  } catch (error) {
    console.error('[Task Scheduler] check failed:', error)
  } finally {
    pruneProcessedRunSlots()
    isChecking = false
  }
}

export function startTaskScheduler({ dataApi, openWindow, scripts } = {}) {
  if (scheduler) {
    return {
      ok: true,
      started: false,
      reason: 'already_started'
    }
  }

  if (!dataApi || typeof dataApi.getConfig !== 'function') {
    return {
      ok: false,
      started: false,
      reason: 'data_api_missing'
    }
  }

  if (typeof dataApi.recordTaskSchedulerRuns !== 'function' || typeof openWindow !== 'function') {
    return {
      ok: false,
      started: false,
      reason: 'dependencies_missing'
    }
  }

  const cacheable = typeof dataApi.getSchedulerTasks === 'function' && typeof dataApi.onTasksChanged === 'function'
  const state = {
    cacheable,
    stopped: false,
    invalidated: true,
    tasks: null,
    async snapshot() {
      if (!cacheable) return (await dataApi.getConfig()).config?.tasks || {}
      if (!state.tasks) state.tasks = await dataApi.getSchedulerTasks()
      return state.tasks
    },
    wake() {
      if (state.stopped) return
      state.invalidated = true
      if (!state.busy) arm(0)
    }
  }
  scheduler = state
  function arm(delay) {
    clearTimeout(state.timer)
    state.timer = setTimeout(check, delay)
    state.timer.unref?.()
  }
  async function check() {
    if (state.stopped || state.busy) return
    state.busy = true
    if (state.invalidated) state.tasks = null
    state.invalidated = false
    const next = await checkTasks({ dataApi, openWindow, scripts, state })
    state.busy = false
    if (state.stopped) return
    if (state.invalidated) arm(0)
    else if (!cacheable || next === undefined) {
      state.tasks = null
      arm(CHECK_INTERVAL_MS)
    } else if (Number.isFinite(next)) arm(Math.max(0, Math.min(60000, next - Date.now())))
    // No runnable tasks: wait for a document write or system resume, without polling.
    else state.tasks = null
  }
  if (cacheable) state.unsubscribe = dataApi.onTasksChanged(state.wake)
  scripts?.setScheduleListener?.(state.wake)
  state.scripts = scripts
  void check()

  console.info('[Task Scheduler] started')
  return {
    ok: true,
    started: true
  }
}

export function wakeTaskScheduler() {
  scheduler?.wake()
}

export function stopTaskScheduler() {
  if (scheduler) {
    scheduler.stopped = true
    clearTimeout(scheduler.timer)
    scheduler.unsubscribe?.()
    scheduler.scripts?.setScheduleListener?.(null)
    scheduler = null
  }
  processedRunSlots.clear()
}

export const __taskSchedulerInternals = {
  getDueRunSlotKey,
  parseTimeToParts,
  formatYmd,
  formatHhMm
}
