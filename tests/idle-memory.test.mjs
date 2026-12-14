import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { createRequire } from 'node:module'
import { setImmediate as flush } from 'node:timers/promises'
import { createScriptTasks } from '../main/core/scriptTasks.js'
import { scriptRevision } from '../main/core/scriptTriggerRuntime.js'
import { createExpiryTimer } from '../main/core/remote/expiryTimer.js'
import { estimateTextTokens } from '../main/core/compact.js'
import {
  startTaskScheduler,
  stopTaskScheduler,
  wakeTaskScheduler
} from '../main/core/task_scheduler.js'

const require = createRequire(import.meta.url)
assert.equal(require.cache[require.resolve('gpt-tokenizer')], undefined)
const sample = 'Hello，世界。'.repeat(100)
const estimate = estimateTextTokens(sample)
assert.equal(estimate, require('gpt-tokenizer').encode(sample).length)

const initial = new Date(2026, 4, 18, 9, 0, 12).getTime()
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: initial })
let reads = 0
let fullReads = 0
let changed
let tasks = {}
let next = Infinity
const checks = []
const options = {
  dataApi: {
    getConfig: async () => {
      fullReads++
      return { config: { tasks } }
    },
    getSchedulerTasks: async () => {
      reads++
      return structuredClone(tasks)
    },
    onTasksChanged(callback) {
      changed = callback
      return () => {
        changed = null
      }
    },
    recordTaskSchedulerRuns: async () => {}
  },
  scripts: {
    tick(snapshot) {
      checks.push(Object.keys(snapshot))
      return next
    }
  },
  openWindow() {
    throw Error('No real windows')
  }
}
async function advance(ms) {
  mock.timers.tick(ms)
  await flush()
}
try {
  assert.ok(startTaskScheduler(options).started)
  assert.equal(startTaskScheduler(options).started, false)
  await flush()
  for (let i = 0; i < 3600; i++) await advance(1000)
  assert.equal(reads, 1, 'no re-read during an idle hour')
  assert.equal(checks.length, 1)
  assert.equal(fullReads, 0)
  tasks = { sample: { triggerType: 'script', enabled: true } }
  next = Date.now() + 5000
  for (let i = 0; i < 100; i++) changed()
  await advance(1)
  assert.equal(reads, 2)
  assert.deepEqual(checks.at(-1), ['sample'])
  await advance(4998)
  assert.equal(checks.length, 2)
  next = Infinity
  await advance(1)
  assert.equal(checks.length, 3)
  assert.equal(reads, 2)
  tasks = {}
  wakeTaskScheduler()
  await advance(1)
  assert.deepEqual(checks.at(-1), [])
  stopTaskScheduler()
  assert.equal(changed, null)
  const count = checks.length
  await advance(60000)
  assert.equal(checks.length, count)

  // An obsolete snapshot must not cause work if a write completes during its read.
  let release
  const stale = new Promise((resolve) => {
    release = resolve
  })
  const api = { ...options.dataApi, getSchedulerTasks: () => stale }
  startTaskScheduler({ ...options, dataApi: api })
  changed()
  api.getSchedulerTasks = async () => ({})
  release({ obsolete: { triggerType: 'script', enabled: true } })
  await flush()
  await advance(1)
  assert.equal(checks.length, count + 1)
  assert.deepEqual(checks.at(-1), [])
  stopTaskScheduler()

  const script = {
    triggerType: 'script',
    script: 'async function main(){return {trigger:false}}',
    enabled: true
  }
  let readCount = 0
  const scripts = createScriptTasks({
    api: {},
    getTask: async () => {
      readCount++
      return null
    }
  })
  const projected = {
    sample: { triggerType: 'script', enabled: true, scheduleRevision: scriptRevision(script) }
  }
  assert.equal(scripts.tick(projected, true), Date.now() + 1000)
  await flush()
  assert.equal(readCount, 1)
  assert.equal(scripts.tick(projected, true), Date.now() + 30000)
  projected.sample.enabled = false
  assert.equal(scripts.tick(projected, true), Infinity)
  scripts.stop()

  const entries = new Map([['large', { expires: Date.now() + 100 }]])
  const expiry = createExpiryTimer(entries, (key) => entries.delete(key))
  expiry.prune()
  entries.get('large').expires += 20
  await advance(100)
  assert.equal(entries.size, 1, 'respect a refreshed deadline')
  await advance(20)
  assert.equal(entries.size, 0, 'release even without the next read')
  console.log(
    'PASS lazy tokenizer, idle hour, coalesced changes, precise wake, resume, stop and cache expiry'
  )
} finally {
  stopTaskScheduler()
  mock.timers.reset()
}
