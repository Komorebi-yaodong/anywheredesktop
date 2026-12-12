import assert from 'node:assert/strict'
import { Worker } from 'node:worker_threads'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createScriptTasks } from '../main/core/scriptTasks.js'
import { createRemoteManagementService } from '../main/core/remote/management.js'
const DEVICE = 'device-management-fixture-0001'
let config = {
  providers: {},
  prompts: {},
  mcpServers: {
    local: {
      name: 'Local',
      transport: 'stdio',
      command: 'PRIVATE_COMMAND',
      env: { TOKEN: 'PRIVATE_TOKEN' }
    }
  },
  tasks: {},
  desktop: { profile: { nickname: 'Test' } },
  skillPath: 'fixture-root'
}
const skillMap = new Map()
const dependencies = {
  getConfig: async () => ({ config: structuredClone(config) }),
  updateConfig: async ({ config: next }) => {
    config = structuredClone(next)
    return { success: true }
  },
  readProjects: async () => ({ projects: [], conversations: {'conversation-task-fixture': {conversationId: 'conversation-task-fixture', title: 'Task target', dbFile: 'PRIVATE_DATABASE'}} }),
  skills: {
    list: async () => [...skillMap].map(([id, s]) => ({ id, ...s })),
    get: async (_root, id) => skillMap.get(id) || null,
    save: async (_root, id, v) => skillMap.set(id, v),
    remove: async (_root, id) => skillMap.delete(id)
  },
  getTaskDevice: () => ({ machineCode: 'PRIVATE_MACHINE', deviceName: 'fixture' }),
  setTaskEnabled: (task, enabled, device) => {
    task.enabled = enabled
    task.appliedDevices = enabled ? [device] : []
  }
}
const service = createRemoteManagementService(dependencies)
let sequence = 0
const mutate = (params) =>
  service.mutate({ deviceId: DEVICE, requestId: `request-management-${++sequence}`, params })
for (const section of ['assistants', 'providers', 'mcp', 'skills', 'tasks']) {
  const patch =
    section === 'skills'
      ? { name: 'Skill', content: 'Instructions', enabled: true }
      : section === 'tasks'
        ? {
            name: 'Task',
            triggerType: 'weekly',
            weeklyDays: [1, 3],
            weeklyTime: '09:00',
            enabled: true
          }
        : section === 'providers'
          ? {
              name: 'Provider',
              api_key: 'PRIVATE_KEY',
              headers: { Authorization: 'PRIVATE_HEADER' }
            }
          : { name: 'Entry' }
  await mutate({ section, id: 'fixture-id', operation: 'create', patch })
  const detail = await service.catalog({ params: { section, id: 'fixture-id' } })
  assert.ok(detail.revision)
  assert.equal(JSON.stringify(detail).includes('PRIVATE_'), false)
  await mutate({
    section,
    id: 'fixture-id',
    operation: 'patch',
    expectedRevision: detail.revision,
    patch: { name: 'Changed' }
  })
  await assert.rejects(
    mutate({ section, id: 'fixture-id', operation: 'delete', expectedRevision: detail.revision }),
    { code: 'remote_confirmation_required' }
  )
  const next = await service.catalog({ params: { section, id: 'fixture-id' } })
  await mutate({
    section,
    id: 'fixture-id',
    operation: 'delete',
    expectedRevision: next.revision,
    confirmed: true
  })
  await assert.rejects(service.catalog({ params: { section, id: 'fixture-id' } }), {
    code: 'remote_workspace_item_not_found'
  })
}
const local = await service.catalog({ params: { section: 'mcp', id: 'local' } })
assert.equal(local.localOnly, true)
assert.deepEqual(
  local.schema.map((f) => f.key),
  ['name', 'isActive']
)
await assert.rejects(
  mutate({
    section: 'mcp',
    id: 'local',
    operation: 'patch',
    expectedRevision: local.revision,
    patch: { url: 'https://example.test' }
  }),
  { code: 'remote_management_local_only' }
)
await assert.rejects(
  mutate({ section: 'skills', id: '../escape', operation: 'create', patch: { name: 'bad' } }),
  { code: 'remote_identifier_invalid' }
)
await assert.rejects(
  mutate({ section: 'tasks', id: 'bad-time', operation: 'create', patch: { weeklyTime: '99:99' } }),
  { code: 'remote_management_invalid' }
)
config.webdav = {localChatPath: 'PRIVATE_LOCAL_PATH'}
const taskCatalog = await service.catalog({params: {section: 'tasks'}})
assert.deepEqual(taskCatalog.options.conversation, [{value: 'conversation-task-fixture', label: 'Task target'}])
assert.equal(JSON.stringify(taskCatalog).includes('PRIVATE_'), false)
assert.equal(taskCatalog.schema.find(field => field.key === 'showWindow')?.type, 'boolean')
await mutate({section: 'tasks', id: 'target-task', operation: 'create', patch: {name: 'Target task', conversationId: 'conversation-task-fixture', promptKey: '', enabled: true}})
let targetDetail = await service.catalog({params: {section: 'tasks', id: 'target-task'}})
assert.equal(targetDetail.value.promptKey, '')
assert.equal(targetDetail.value.conversationId, 'conversation-task-fixture')
assert.equal(targetDetail.value.showWindow, true, 'legacy task opens normally')
await assert.rejects(mutate({section: 'tasks', id: 'target-task', operation: 'patch', expectedRevision: targetDetail.revision, patch: {showWindow: 'false'}}), {code: 'remote_management_invalid'})
await mutate({section: 'tasks', id: 'target-task', operation: 'patch', expectedRevision: targetDetail.revision, patch: {showWindow: false}})
targetDetail = await service.catalog({params: {section: 'tasks', id: 'target-task'}})
assert.equal(targetDetail.value.showWindow, false)
assert.equal(config.tasks['target-task'].showWindow, false)
await assert.rejects(mutate({section: 'tasks', id: 'target-task', operation: 'patch', expectedRevision: targetDetail.revision, patch: {conversationId: 'conversation-task-fixture', promptKey: '__DEFAULT__'}}), {code: 'remote_task_target_conflict'})
await mutate({section: 'tasks', id: 'target-task', operation: 'patch', expectedRevision: targetDetail.revision, patch: {promptKey: '__DEFAULT__'}})
targetDetail = await service.catalog({params: {section: 'tasks', id: 'target-task'}})
assert.equal(targetDetail.value.conversationId, '')
config.webdav.localChatPath = ''
await assert.rejects(mutate({section: 'tasks', id: 'target-task', operation: 'patch', expectedRevision: targetDetail.revision, patch: {conversationId: 'conversation-task-fixture'}}), {code: 'remote_task_local_storage_required'})
// The paired client gets the editor source and local diagnostic data only on demand.
assert.equal(taskCatalog.schema.some(field => field.key === 'script'), false)
const directory = await mkdtemp(join(tmpdir(), 'remote-script-'))
const sent = []
const runtime = createScriptTasks({
  directory,
  createWorker: () => new Worker(new URL('../main/core/scriptTriggerWorker.js', import.meta.url)),
  getTask: async id => config.tasks[id],
  api: { fetch: async url => {
    assert.equal(url, 'https://example.invalid/status')
    return Response.json({ count: 2 })
  } },
  deliver: async (id, event) => {sent.push({ id, ...event }); return {success: true}}
})
try {
  const remote = createRemoteManagementService({...dependencies, getScripts: () => runtime, scriptGuide: 'Fixture guide'})
  const target = {section: 'tasks', id: 'mobile-script'}
  const read = params => remote.catalog({params: {section: 'tasks', ...params}})
  const write = (params, requestId = `script-change-${++sequence}`) =>
    remote.mutate({deviceId: DEVICE, requestId, params: {...target, ...params}})
  const catalog = await read({})
  assert.ok(catalog.schema.find(field => field.key === 'triggerType').options.includes('script'))
  assert.equal((await read({view: 'scriptGuide'})).markdown, 'Fixture guide')
  const code = `async function main(ctx) {
    ctx.log('sample')
    const response = await ctx.http.get('https://example.invalid/status', { headers: { Authorization: 'Bearer fixture-only' } })
    return {trigger: ctx.firstRun, nextState: {cursor: 'private-cursor'}, data: {text: 'Count: '+response.data.count}}
  }`
  const created = await write({operation: 'create', patch: {triggerType: 'script', name: 'Mobile', enabled: false,
    script: code, scriptIntervalSeconds: 15, scriptCooldownSeconds: 180}})
  assert.equal(created.detail.value.description, '{{script.text}}')
  assert.equal(created.detail.value.scriptCooldownSeconds, 180)
  assert.equal(created.item.schedule, '脚本 · 每 15 秒')
  assert.equal(created.item.revision, created.detail.revision)
  const detail = await read(target)
  assert.doesNotMatch(JSON.stringify([created, detail, await read({})]), /fixture-only|example.invalid/)
  const source = await read({...target, view:'scriptSource', expectedRevision: detail.revision})
  assert.match(source.script, /__LOCAL_BEARER_0__/)
  assert.doesNotMatch(source.script, /fixture-only/)
  const changed = await write({operation: 'patch', expectedRevision: detail.revision,
    patch: {script: source.script + '\n// edited', scriptCron:'*/5 * * * *'}})
  assert.equal(config.tasks[target.id].script, code + '\n// edited')
  assert.equal(changed.item.schedule,'脚本 · */5 * * * *')
  await assert.rejects(write({operation:'runScript', expectedRevision:detail.revision}), {code:'remote_workspace_revision_conflict'})
  const manual = {operation:'runScript', expectedRevision:changed.detail.revision}
  const [first, repeated] = await Promise.all([write(manual,'request-check-1'),write(manual,'request-check-1')])
  assert.equal(first.triggered, true)
  assert.equal(first.checkId, repeated.checkId)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].prompt,'Count: 2')
  assert.equal(sent[0].manual,true)
  assert.equal(config.tasks[target.id].enabled,false)
  config.tasks[target.id].history.push({time:Date.now(), status:'success',file:'private-filename'})
  config.tasks[target.id].lastRunTime = Date.now()
  const second = await write(manual)
  assert.equal(second.triggered,false)
  const logs = await read({...target,view:'scriptLog',checkId:first.checkId})
  assert.equal(logs.selected.id, first.checkId)
  assert.equal(logs.checks.length,2)
  assert.equal(logs.aiHistory.length,1)
  assert.equal(logs.selected.details.requests[0].status,200)
  assert.doesNotMatch(JSON.stringify(logs),/fixture-only|private-cursor|private-filename/)
  await assert.rejects(read({...target,view:'scriptLog',checkId:'expired'}),{code:'remote_script_check_expired'})
  const fixed = await write({operation:'patch',expectedRevision:manual.expectedRevision,patch:{scriptIntervalSeconds:60,script:'async function main(){throw new Error("fixture_error")}'}})
  assert.equal(fixed.detail.value.scriptCron,'')
  const failure = await write({operation:'runScript', expectedRevision:fixed.detail.revision})
  assert.equal(failure.failed,true)
  assert.equal((await read({...target,view:'scriptLog',checkId:failure.checkId})).selected.message,'fixture_error')
  const before = config.tasks[target.id].lastRunTime
  const enabled = await write({operation:'patch', expectedRevision:fixed.detail.revision, patch:{enabled:true}})
  assert.equal(config.tasks[target.id].lastRunTime,before)
  assert.equal(enabled.item.enabled,true)

  // The first getConfig() normalizes autoSaveProjectId even for conversation targets.
  // Creating a paused task and immediately running it must use the same revision.
  config.webdav.localChatPath = 'PRIVATE_LOCAL_PATH'
  const conversation = await write({
    id: 'script-conversation', operation: 'create',
    patch: {
      triggerType: 'script', promptKey: '', conversationId: 'conversation-task-fixture',
      script: 'async function main(){return {trigger:true,data:{message:"fixture"}}}',
      description: '{{script.message}}', enabled: false
    }
  })
  const stored = config.tasks['script-conversation']
  stored.autoSaveProjectId ??= ''
  const checked = await write({
    id: 'script-conversation', operation: 'runScript', expectedRevision: conversation.item.revision
  })
  assert.equal(checked.triggered, true)
  assert.equal(sent.at(-1).prompt, 'fixture')
  assert.equal(stored.enabled, false)
} finally {
  runtime.stop()
  await rm(directory,{recursive:true,force:true})
}
console.log(JSON.stringify({ ok: true, suite: 'remote-management including script tasks' }))
