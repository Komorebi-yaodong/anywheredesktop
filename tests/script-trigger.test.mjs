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
  maskScriptSource,
  restoreScriptSource,
  scriptResources,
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
  scriptFields,
  taskInstructionDescription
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
    assert.equal(options.redirect, 'follow')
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
const run = (script, timeout = 10) =>
  executeScript({
    createWorker,
    settings: { ...task, script, scriptTimeoutSeconds: timeout },
    input: { firstRun: true, state: {} },
    api,
    grant: scriptResources(directory, 'example', script, {}),
    signal: new AbortController().signal
  })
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
  const example = await run(exampleScript)
  const rendered = renderScriptPrompt(exampleInstruction, example.data, task, time)
  assert.equal(exampleInstruction, '{{script.text}}')
  assert.equal(rendered, 'Hello, Anywhere!')
  assert.equal(
    renderScriptPrompt('请用一句话回应：{{script.text}}', example.data, task, time),
    '请用一句话回应：Hello, Anywhere!'
  )
  const messageOnly = await run(
    `async function main(){return {trigger:true, data:{message:'Hello\\n{{unchanged}}'},message:'local only'}}`
  )
  assert.equal(
    renderScriptPrompt('{{script.message}}', messageOnly.data, task, time),
    'Hello\n{{unchanged}}'
  )
  assert.equal(messageOnly.message, 'local only')
  assert.equal(deliveries.length, 0)
  await assert.rejects(run('async function main(){return {trigger:1}}'), /trigger_boolean/)
  await assert.rejects(run('async function main(){while(true){}}', 1), /timeout|interrupt/)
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
  assert.equal(deliveries.at(-1).prompt, '5')
  time += 30001
  outcome = { success: false, reason: 'task_receipt_timeout' }
  await assert.rejects(service.run('example', rev), /needs_review/)
  const reopened = createScriptTasks(options)
  assert.ok((await reopened.status('example')).pending)
  const unresolved = await reopened.runLog('example')
  assert.equal(unresolved.selected.message, 'task_receipt_timeout')
  assert.equal(unresolved.selected.details.stage, 'delivery')
  assert.equal(unresolved.checks.length, 4)
  await assert.rejects(reopened.run('example', rev), /resolve_pending/)
  assert.equal(deliveries.length, 3, 'no replay after lost receipt')
  await reopened.changeState('example', rev, 'ack', deliveries.at(-1).eventId)
  assert.deepEqual((await reopened.status('example')).state, { n: 3 })
  task.description = 'changed'
  assert.deepEqual((await reopened.status('example')).state, { n: 3 })
  await assert.rejects(reopened.run('example', rev), /changed_or_disabled/)
  const history = (await reopened.status('example')).checks
  reopened.stop()
  assert.deepEqual(
    history.map((item) => item.outcome),
    ['triggered', 'triggered', 'failed', 'unchanged']
  )
  assert.equal(history[2].message, 'task_queue_save_failed')
  // A cooldown is based on the accepted delivery, not on each manual check.
  const coolTask = {
    ...scriptDefaults,
    name: 'cool',
    triggerType: 'script',
    enabled: true,
    description: exampleInstruction,
    scriptIntervalSeconds: 5,
    scriptCooldownSeconds: 300
  }
  let checks = 0
  const coolOptions = {
    ...options,
    getTask: async () => coolTask,
    createWorker: () => {
      checks++
      return createWorker()
    },
    deliver: async () => ({ success: true })
  }
  const first = createScriptTasks(coolOptions)
  const triggerTime = time
  await first.run('cool', scriptRevision(coolTask))
  first.stop()
  const cold = createScriptTasks(coolOptions)
  const pollCool = (manual = false) => cold.run('cool', scriptRevision(coolTask), manual)
  time += 30000
  await pollCool()
  assert.equal(checks, 1)
  assert.equal((await cold.status('cool')).nextCheckAt, triggerTime + 300000)
  await pollCool(true)
  assert.equal(checks, 2)
  const coolView = await cold.status('cool')
  assert.equal(coolView.checks[0].manual, true)
  assert.equal(coolView.checks[0].outcome, 'unchanged')
  assert.equal(coolView.cooldownUntil, triggerTime + 300000)
  assert.equal(coolView.nextCheckAt, triggerTime + 300000)
  await cold.clearChecks('cool')
  assert.deepEqual((await cold.status('cool')).checks, [])
  time = triggerTime + 299999
  await pollCool()
  assert.equal(checks, 2)
  time++
  await pollCool()
  assert.equal(checks, 3)
  assert.equal((await cold.status('cool')).checks[0].outcome, 'unchanged')
  cold.stop()
  const cronTask = { ...coolTask, scriptCron: '*/5 * * * *', scriptCooldownSeconds: 360 }
  const cronService = createScriptTasks({ ...coolOptions, getTask: async () => cronTask })
  time = +new Date(2026, 0, 12, 9, 0, 0)
  await cronService.run('cron', scriptRevision(cronTask))
  assert.equal((await cronService.status('cron')).nextCheckAt, +new Date(2026, 0, 12, 9, 10))
  time += 300000
  await cronService.run('cron', scriptRevision(cronTask))
  assert.equal((await cronService.status('cron')).checks.length, 1)
  cronService.stop()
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
  await tick()
  assert.equal(delivered[0].payload, rendered)
  assert.equal(delivered[0].taskConfig.script, undefined)
  time += 31000
  await tick()
  assert.equal(delivered.length, 1, 'default template runs only once')
  scheduled.promptKey = ''
  scheduled.conversationId = 'fixture-chat'
  scheduled.script = exampleScript.replace('ctx.firstRun', 'true')
  await tick()
  assert.equal(delivered.length, 2, 'editing an enabled task applies its next schedule')
  assert.equal(delivered[1].conversationId, 'fixture-chat')
  assert.equal(delivered[1].payload, rendered)
  assert.ok(delivered[1].taskConfig.scriptEventId)
  assert.equal(delivered[1].taskConfig.script, undefined)
  scheduled.enabled = false
  await tick()
  assert.equal(delivered.length, 2, 'disabled timer stays idle')
  scheduled.appliedDevices = []
  await scheduler.run('scheduled', scriptRevision(scheduled), true)
  assert.equal(delivered.length, 3, 'manual runs also work with automatic checks off')
  assert.equal(scheduled.enabled, false)
  await assert.rejects(scheduler.run('scheduled', scriptRevision(scheduled)), /disabled/)
  scheduler.stop()
  const grant = scriptResources(directory, 'fs', exampleScript, {})
  const root = grant.folder
  const real = (script) =>
    executeScript({
      createWorker,
      settings: { ...scriptDefaults, script },
      input: { firstRun: true },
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
  const http = await real(
    'async function main(ctx){const r=await ctx.http.get("http://example.invalid");return {trigger:false,data:r.data}}'
  )
  assert.equal(http.data.number, 5)
  const relative = await real(
    `async function main(ctx){return {trigger:false,data:await ctx.fs.readJSON('generated.json')}}`
  )
  assert.equal(relative.data.a, 3)
  // Exercise the complete HTTP bridge, not an injected script result. Never use an external endpoint.
  const poll = {
    ...task,
    description: 'Updates: {{script.changed}}',
    script: `async function main(ctx) {
    let response
    try {
      response = await ctx.http.post('https://fixture.invalid/mcp', {jsonrpc:'2.0',method:'tools/call'}, {headers:{'content-type':'application/json', Authorization:'Bearer fixture-only','X-App-Version':'2.1','X-Client-Nonce':'fixture','X-Api-Key':'synthetic' }})
    } catch (e) {return {trigger:false,message:'request failed: '+e.message}}
    if (!response.ok || !response.data.result?.content) return {trigger:false,message:'no content'}
    const items=JSON.parse(response.data.result.content[0].text).items
    const seq={...ctx.state.seq}
    const changed=items.filter(item=>seq[item.id]===undefined || item.last_seq > seq[item.id])
    for (const item of changed) seq[item.id]=item.last_seq
    return {trigger:changed.length>0,data:{changed},nextState:{seq},message:changed.length?'updated':'unchanged'}
  }`
  }
  let seq = 1093,
    errorCode = 0
  const sent = []
  const poller = createScriptTasks({
    ...options,
    getTask: async () => poll,
    api: {
      fetch: async (url, init) => {
        assert.equal(url, 'https://fixture.invalid/mcp')
        assert.equal(init.headers.get('authorization'), 'Bearer fixture-only')
        assert.equal(init.method, 'POST')
        assert.equal(JSON.parse(init.body).method, 'tools/call')
        assert.equal(init.headers.get('x-client-nonce'), 'fixture')
        assert.equal(init.headers.get('x-app-version'), '2.1')
        assert.equal(init.headers.get('x-api-key'), 'synthetic')
        assert.equal(init.redirect, 'follow')
        assert.equal(init.credentials, 'omit')
        if (errorCode === 1) throw new Error('network_offline')
        if (errorCode === 401) return new Response('{}', { status: 401 })
        const content = [
          { type: 'text', text: JSON.stringify({ items: [{ id: 'a', last_seq: seq }] }) }
        ]
        return new Response(JSON.stringify({ jsonrpc: '2.0', result: { content, isError: false } }))
      }
    },
    deliver: async (_id, event) => {
      sent.push(event.prompt)
      return { success: true }
    }
  })
  const check = () => poller.run('poll', scriptRevision(poll), true)
  await check()
  assert.equal((await check()).message, 'unchanged')
  seq++
  errorCode = 1
  await assert.rejects(check(), /request failed: network_offline/)
  errorCode = 401
  await assert.rejects(check(), /HTTP 401/)
  assert.deepEqual((await poller.status('poll')).state, { seq: { a: 1093 } })
  assert.equal((await poller.summary('poll')).failures, 2)
  errorCode = 0
  await check()
  await check()
  assert.equal(sent.length, 2)
  assert.match(sent[1], /1094/)
  assert.equal((await poller.summary('poll')).failures, 0)
  const recovered = await poller.status('poll')
  assert.equal(recovered.message, 'unchanged')
  assert.equal(recovered.lastError, 'HTTP 401', 'a good poll must not erase the latest failure')
  assert.equal(recovered.lastErrorAt, time)
  const restarted = createScriptTasks({ ...options, getTask: async () => poll })
  assert.equal((await restarted.status('poll')).lastError, 'HTTP 401')
  restarted.stop()
  poller.stop()

  const diagnosticsTask = {
    ...task,
    description: '{{script.message}}',
    script: `async function main(ctx) {
      ctx.log('checking')
      await Promise.all([
        ctx.http.get('https://fixture.invalid/page?lang=en',{query:{page:3}}),
        ctx.http.post('https://fixture.invalid/rpc', JSON.stringify({method:'tools/call', params:{name:'list_items',arguments:{q:'private-input'}}}),{headers:{Authorization:'Bearer fixture-secret'}})
      ])
      await ctx.fs.exists('status.txt')
      ctx.log('finished')
      return {trigger:true, message:'received', data:{text:'sample'}, nextState:{n:42}}
    }`
  }
  const diagOptions = {
    ...options,
    getTask: async () => diagnosticsTask,
    api: {
      fetch: async (url) => {
        if (url.includes('/page')) await new Promise((resolve) => setTimeout(resolve, 15))
        if (url.includes('/slow')) return new Promise(() => {})
        if (url.includes('/rpc-error'))
          return Response.json({ jsonrpc: '2.0', error: { code: -32602, message: 'Invalid name' } })
        return Response.json({ text: 'private-response' })
      }
    }
  }
  const inspector = createScriptTasks(diagOptions)
  const inspect = () => inspector.run('diagnostics', scriptRevision(diagnosticsTask), true)
  await assert.rejects(inspect(), /missing_template_variable: script.message/)
  const firstLog = await inspector.runLog('diagnostics')
  const info = firstLog.selected.details
  assert.equal(info.stage, 'prompt')
  assert.deepEqual(
    info.requests.map((r) => r.method),
    ['GET', 'POST', 'fs.exists']
  )
  assert.equal(info.requests[0].address, 'https://fixture.invalid/page?lang=en&page=3')
  assert.equal(info.requests[0].status, 200)
  assert.equal(info.requests[1].tool, 'list_items')
  assert.ok(info.requests.every((r) => r.time > 0 && r.durationMs >= 0))
  assert.deepEqual(info.output, { trigger: true, message: 'received', fields: ['text'] })
  assert.deepEqual(info.logs, ['checking', 'finished'])
  assert.doesNotMatch(JSON.stringify(firstLog), /fixture-secret|private-input|private-response/)
  assert.equal((await inspector.status('diagnostics')).checks[0].details, undefined)
  diagnosticsTask.script = `async function main(ctx) {
    ctx.log('before failure')
    await ctx.http.post('https://fixture.invalid/rpc-error',{method:'tools/call', params:{name:'sample'}})
    return {trigger:false}
  }`
  await assert.rejects(inspect(), /JSON-RPC/)
  const rpcLog = (await inspector.runLog('diagnostics')).selected.details
  assert.equal(rpcLog.requests[0].status, 200)
  assert.equal(rpcLog.requests[0].tool, 'sample')
  assert.match(rpcLog.requests[0].error, /Invalid name/)
  assert.equal(rpcLog.stage, 'request')
  diagnosticsTask.scriptTimeoutSeconds = 1
  diagnosticsTask.script = `async function main(ctx) {ctx.log('waiting'); await ctx.http.get('https://fixture.invalid/slow')}`
  await assert.rejects(inspect(), /timeout/)
  const timeoutLog = (await inspector.runLog('diagnostics')).selected.details
  assert.equal(timeoutLog.requests[0].error, 'script_timeout')
  assert.deepEqual(timeoutLog.logs, ['waiting'])
  diagnosticsTask.script = `async function main(ctx) {ctx.log('started');throw new Error('unexpected value')}`
  await assert.rejects(inspect(), /unexpected value/)
  const failedLog = (await inspector.runLog('diagnostics')).selected
  assert.deepEqual(failedLog.details.logs, ['started'])
  inspector.stop()
  const restored = createScriptTasks(diagOptions)
  diagnosticsTask.script = `async function main(){return {trigger:false, message:'no changes'}}`
  await restored.run('diagnostics', scriptRevision(diagnosticsTask), true)
  const historical = await restored.runLog('diagnostics', firstLog.selected.id)
  assert.equal(historical.checks.length, 5)
  assert.equal(historical.lastErrorId, failedLog.id)
  assert.equal(historical.selected.details.stage, 'prompt')
  await restored.clearChecks('diagnostics')
  const cleared = await restored.runLog('diagnostics')
  assert.equal(cleared.selected, null)
  assert.equal(cleared.lastError, '')
  assert.equal(cleared.checks.length, 0)
  restored.stop()

  // Real builtin schemas and handlers with in-memory data and no application or network session.
  const source = await fs.readFile(new URL('../main/core/mcp_builtin.js', import.meta.url), 'utf8')
  const schema = source.slice(
    source.indexOf('"builtin_tasks": ['),
    source.indexOf('"builtin_time": [')
  )
  const definitions = vm.runInNewContext(`({${schema}})`, {
    scriptFields,
    taskInstructionDescription
  }).builtin_tasks
  for (const name of ['create_task', 'edit_task']) {
    const props = definitions.find((tool) => tool.name === name).inputSchema.properties
    assert.ok(props.schedule_type.enum.includes('script'))
    assert.ok(props.script && props.script_cron)
    assert.ok(props.instruction.description.includes('{{script.text}}'))
    assert.ok(props.instruction.description.includes('{{script.message}}'))
    assert.doesNotMatch(props.instruction.description, /highly detailed/i)
    assert.equal(props.model_route, undefined)
  }
  const scriptGuide = await fs.readFile(
    new URL('../docs/script-trigger.md', import.meta.url),
    'utf8'
  )
  assert.ok(definitions.some((tool) => tool.name === 'get_task_script_guide'))
  for (const name of ['create_task', 'edit_task']) {
    assert.match(
      definitions.find((tool) => tool.name === name).description,
      /get_task_script_guide/
    )
  }
  const config = { tasks: {}, prompts: {}, mcpServers: {} }
  const handlers = source.slice(
    source.indexOf('    list_tasks: async'),
    source.indexOf('    // Time Handler')
  )
  const tools = vm.runInNewContext(`({${handlers}})`, {
    scriptGuide,
    applyMcpTaskSchedule,
    getDailyTimes,
    getMonthlySchedules,
    validateScriptTask,
    maskScriptSource,
    restoreScriptSource,
    scriptTasks: () => ({ summary: async () => ({ failures: 0 }) }),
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
    script_cooldown_seconds: 300,
    enabled: true
  }
  assert.equal(await tools.get_task_script_guide({}), scriptGuide)
  assert.match(await tools.create_task(params), /Enabled/)
  const id = Object.keys(config.tasks)[0]
  const target = { task_name_or_id: id }
  assert.equal(config.tasks[id].enabled, true)
  assert.match(await tools.control_task({ ...target, enable: false }), /DISABLED/)
  assert.match(await tools.control_task({ ...target, enable: true }), /ENABLED/)
  assert.match(
    await tools.edit_task({
      ...target,
      script: exampleScript.replace('Anywhere', 'Edited'),
      script_cron: '0 9 * * 1-5'
    }),
    /updated/
  )
  assert.match(await tools.list_tasks(target), /Edited/)
  assert.equal(config.tasks[id].description, '{{script.text}}')
  await tools.edit_task({ ...target, instruction: '{{script.message}}' })
  assert.equal(config.tasks[id].description, '{{script.message}}')
  assert.equal(config.tasks[id].scriptCron, '0 9 * * 1-5')
  assert.equal(config.tasks[id].enabled, true)
  assert.equal(
    definitions.some((tool) => tool.name === 'test_task_script'),
    false
  )
  assert.match(await tools.edit_task({ ...target, script: poll.script }), /updated/)
  assert.doesNotMatch(await tools.list_tasks(target), /fixture-only/)
  assert.equal(restoreScriptSource(maskScriptSource(poll.script), poll.script), poll.script)
  assert.match(await tools.edit_task({ ...target, script_interval_seconds: 5 }), /updated/)
  assert.equal(config.tasks[id].scriptCron, '')
  assert.equal(config.tasks[id].scriptCooldownSeconds, 300)
  await tools.edit_task({ ...target, script_cooldown_seconds: 0 })
  assert.equal(config.tasks[id].scriptCooldownSeconds, 0)
  assert.equal(config.tasks[id].description, '{{script.message}}')
  console.log(
    'PASS script triggers: HTTPS POST, bearer, JSON-RPC, failure recovery, manual and scheduled delivery, state, file scopes, cron, MCP CRUD'
  )
} finally {
  service.stop()
  await fs.rm(temp, { recursive: true, force: true })
}
