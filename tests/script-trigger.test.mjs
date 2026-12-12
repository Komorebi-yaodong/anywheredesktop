import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import vm from 'node:vm'
import { Worker } from 'node:worker_threads'
import { runTaskById } from '../main/core/task_runner.js'
import { getCurrentTaskDevice } from '../main/core/task_devices.js'
import { createScriptTasks } from '../main/core/scriptTasks.js'
import {
  buildGrant,
  executeScript,
  nextScriptCheck,
  scriptRevision,
  validateScriptTask
} from '../main/core/scriptTriggerRuntime.js'
import {
  exampleInstruction,
  exampleScript,
  renderScriptPrompt,
  scriptDefaults,
  scriptFields
} from '../shared/scriptTrigger.js'
import { applyMcpTaskSchedule, getDailyTimes, getMonthlySchedules } from '../shared/taskSchedule.js'

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-script-test-'))
const directory = path.join(temp, 'private', 'scripts')
const createWorker = () =>
  new Worker(new URL('../main/core/scriptTriggerWorker.js', import.meta.url))
const task = {
  name: 'Fixture',
  triggerType: 'script',
  description: exampleInstruction,
  ...scriptDefaults,
  enabled: true
}
const tasks = { example: task }
const deliveries = []
let time = +new Date(2026, 0, 12, 8, 59, 12)
let outcome = { success: true }
let requests = 0
const api = {
  fetch: async (_url, options) => {
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    requests++
    return new Response(JSON.stringify({ number: 5 }))
  }
}
const options = {
  directory,
  createWorker,
  api,
  now: () => time,
  getTask: async (id) => tasks[id],
  deliver: async (id, event) => {
    deliveries.push({ id, ...event })
    return outcome
  }
}
const service = createScriptTasks(options)
const run = (script) => service.test('example', { ...task, script })
try {
  const cron = validateScriptTask({ ...task, scriptCron: '*/5 * * * *' })
  assert.equal(nextScriptCheck(cron, time), +new Date(2026, 0, 12, 9, 0))
  assert.throws(() => validateScriptTask({ ...task, scriptCron: '*/5 * * * * *' }))
  assert.throws(() => validateScriptTask({ ...task, scriptCron: '71 * * * *' }))
  assert.throws(() =>
    applyMcpTaskSchedule(task, { script_interval_seconds: 15, script_cron: '* * * * *' })
  )
  assert.throws(() => applyMcpTaskSchedule(task, { schedule_type: 'daily', script: exampleScript }))
  assert.throws(() => renderScriptPrompt('{{script.__proto__}}', {}, task, time))
  assert.throws(() => renderScriptPrompt('{{script.missing}}', {}, task, time))
  assert.equal(
    renderScriptPrompt(
      '{{script.a[0].b}} {{script.empty}} {{script.flag}}',
      { a: [{ b: '{{script.flag}}' }], empty: 0, flag: false },
      task,
      time
    ),
    '{{script.flag}} 0 false'
  )
  const preview = await run(exampleScript)
  assert.equal(preview.prompt, '请用一句话回应：Hello, Anywhere!')
  assert.equal(deliveries.length, 0)
  await assert.rejects(service.run('example', scriptRevision(task)), /review_required/)
  await assert.rejects(run('async function main(){return {trigger:1}}'), /trigger_boolean/)
  await assert.rejects(
    run(
      'async function main(ctx){await ctx.fs.writeText("untouched", "data");return {trigger:false}}'
    ),
    /mock_only/
  )
  await assert.rejects(
    service.test('example', {
      ...task,
      scriptTimeoutSeconds: 1,
      script: 'async function main(){while(true){}}'
    }),
    /timeout|interrupt/
  )
  const isolated = await run(
    'async function main(){return {trigger:true,data:{text:[typeof process,typeof require,typeof fetch]}}}'
  )
  assert.deepEqual(isolated.data.text, ['undefined', 'undefined', 'undefined'])
  task.script = `async function main(ctx) {
    const response = await ctx.http.get('https://example.invalid/status')
    const n = (ctx.state.n || 0) + 1
    return {trigger: !ctx.firstRun, data:{text: response.data.number}, nextState:{n}}
  }`
  const rev = scriptRevision(task)
  const dry = await service.test('example', task, { state: { n: 2 }, mock: { number: 6 } })
  assert.equal(dry.prompt, '请用一句话回应：6')
  assert.equal(requests, 0)
  await service.approve('example', rev, { origins: ['https://example.invalid'] })
  await service.run('example', rev)
  assert.deepEqual((await service.status('example')).state, { n: 1 })
  assert.equal(deliveries.length, 0)
  await service.run('example', rev)
  assert.equal(requests, 1, 'no additional check before next interval')
  time += 30001
  outcome = { success: false, reason: 'task_queue_save_failed' }
  await assert.rejects(service.run('example', rev), /save_failed/)
  assert.deepEqual((await service.status('example')).state, { n: 1 })
  time += 30001
  outcome = { success: true }
  const flight = service.run('example', rev)
  await assert.rejects(service.run('example', rev), /script_busy/)
  await flight
  assert.deepEqual((await service.status('example')).state, { n: 2 })
  assert.equal(deliveries.at(-1).prompt, '请用一句话回应：5')
  time += 30001
  outcome = { success: false, reason: 'task_receipt_timeout' }
  await assert.rejects(service.run('example', rev), /needs_review/)
  const reopened = createScriptTasks(options)
  assert.ok((await reopened.status('example')).pending)
  await assert.rejects(reopened.run('example', rev), /resolve_pending/)
  assert.equal(deliveries.length, 3, 'no replay after lost receipt')
  await reopened.changeState('example', rev, 'ack', deliveries.at(-1).eventId)
  assert.deepEqual((await reopened.status('example')).state, { n: 3 })
  task.description = 'changed'
  assert.equal((await reopened.summary('example')).approved, false)
  await assert.rejects(reopened.run('example', scriptRevision(task)), /review_required/)
  reopened.stop()
  // Exercise the real scheduler tick and task runner with fake window and admission endpoints.
  const delivered = []
  const scheduled = {
    ...scriptDefaults,
    name: 'Hello',
    description: exampleInstruction,
    triggerType: 'script',
    promptKey: '__DEFAULT__',
    enabled: true,
    appliedDevices: [getCurrentTaskDevice()]
  }
  const getConfig = async () => ({
    config: { tasks: { scheduled }, webdav: { localChatPath: 'fixture' } }
  })
  const dispatch = (taskId, scriptEvent) =>
    runTaskById({
      taskId,
      dataApi: { getConfig },
      scriptEvent,
      openWindow: async (_type, input) => {
        delivered.push(input)
        return { ok: true }
      },
      runConversation: async (input) => {
        delivered.push(input)
        return { ok: true }
      }
    })
  const scheduler = createScriptTasks({
    ...options,
    getTask: async () => scheduled,
    deliver: dispatch
  })
  const tick = async () => {
    scheduler.tick({ scheduled })
    for (let i = 0; i < 250 && (await scheduler.status('scheduled')).running; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal((await scheduler.status('scheduled')).running, false)
  }
  assert.equal((await dispatch('scheduled')).success, false)
  await scheduler.approve('scheduled', scriptRevision(scheduled), {})
  await tick()
  assert.equal(delivered[0].payload, preview.prompt)
  assert.equal(delivered[0].taskConfig.script, undefined)
  time += 31000
  await tick()
  assert.equal(delivered.length, 1, 'default template runs only once')
  scheduled.promptKey = ''
  scheduled.conversationId = 'fixture-chat'
  scheduled.script = exampleScript.replace('ctx.firstRun', 'true')
  await tick()
  assert.equal(delivered.length, 1, 'unreviewed edits stay inert')
  await scheduler.approve('scheduled', scriptRevision(scheduled), {})
  await tick()
  assert.equal(delivered[1].conversationId, 'fixture-chat')
  assert.equal(delivered[1].payload, preview.prompt)
  assert.ok(delivered[1].taskConfig.scriptEventId)
  assert.equal(delivered[1].taskConfig.script, undefined)
  scheduled.enabled = false
  await scheduler.initialize('scheduled', scriptRevision(scheduled))
  assert.equal(delivered.length, 2)
  scheduler.stop()
  const root = await fs.mkdtemp(path.join(temp, 'authorized-'))
  const grant = await buildGrant({ read: [root], write: [root] }, null, path.join(temp, 'private'))
  const real = (script) =>
    executeScript({
      createWorker,
      settings: { ...scriptDefaults, script },
      input: { testMode: false },
      grant,
      api,
      signal: new AbortController().signal
    })
  const jsonFile = JSON.stringify(path.join(root, 'generated.json'))
  const fileResult = await real(
    `async function main(ctx){await ctx.fs.writeJSON(${jsonFile},{a:3});return {trigger:false, data:await ctx.fs.readJSON(${jsonFile})}}`
  )
  assert.deepEqual(fileResult.data, { a: 3 })
  await assert.rejects(
    real(
      `async function main(ctx){await ctx.fs.readText(${JSON.stringify(path.join(temp, 'outside.txt'))});return {trigger:false}}`
    ),
    /not_authorized/
  )
  await assert.rejects(
    real(
      'async function main(ctx){await ctx.http.get("https://not-authorized.invalid");return {trigger:false}}'
    ),
    /not_authorized/
  )

  // Real builtin schemas and handlers with in-memory data and no application or network session.
  const source = await fs.readFile(new URL('../main/core/mcp_builtin.js', import.meta.url), 'utf8')
  const schema = source.slice(
    source.indexOf('"builtin_tasks": ['),
    source.indexOf('"builtin_time": [')
  )
  const definitions = vm.runInNewContext(`({${schema}})`, { scriptFields }).builtin_tasks
  for (const name of ['create_task', 'edit_task']) {
    const props = definitions.find((tool) => tool.name === name).inputSchema.properties
    assert.ok(props.schedule_type.enum.includes('script'))
    assert.ok(props.script && props.script_cron)
    assert.equal(props.model_route, undefined)
  }
  const config = { tasks: {}, prompts: {}, mcpServers: {} }
  const handlers = source.slice(
    source.indexOf('    list_tasks: async'),
    source.indexOf('    // Time Handler')
  )
  const tools = vm.runInNewContext(`({${handlers}})`, {
    applyMcpTaskSchedule,
    getDailyTimes,
    getMonthlySchedules,
    validateScriptTask,
    scriptRevision,
    scriptTasks: () => ({ summary: async () => ({ approved: false }), test: service.test }),
    getConfig: async () => ({ config }),
    updateConfigWithoutFeatures: async () => {},
    acquireLock: async () => () => {},
    setCurrentTaskDeviceEnabled: (item, enabled) => {
      item.enabled = enabled
    }
  })
  const params = {
    name: 'Draft',
    instruction: exampleInstruction,
    schedule_type: 'script',
    script: exampleScript,
    script_interval_seconds: 20,
    enabled: true
  }
  assert.match(await tools.create_task(params), /Disabled/)
  const id = Object.keys(config.tasks)[0]
  const target = { task_name_or_id: id }
  assert.equal(config.tasks[id].enabled, false)
  assert.match(await tools.control_task({ ...target, enable: true }), /approval/)
  assert.match(
    await tools.edit_task({
      ...target,
      script: exampleScript.replace('Anywhere', 'Edited'),
      script_cron: '0 9 * * 1-5'
    }),
    /reviewed/
  )
  assert.match(await tools.list_tasks(target), /Edited/)
  assert.equal(config.tasks[id].scriptCron, '0 9 * * 1-5')
  assert.equal(
    JSON.parse(await tools.test_task_script(target)).prompt,
    '请用一句话回应：Hello, Edited!'
  )
  assert.match(await tools.edit_task({ ...target, script_interval_seconds: 5 }), /updated/)
  assert.equal(config.tasks[id].scriptCron, '')
  console.log(
    'PASS script checks: QuickJS, offline test, file scopes, cron, no replay, state, MCP create/edit/list/test and review'
  )
} finally {
  service.stop()
  await fs.rm(temp, { recursive: true, force: true })
}
