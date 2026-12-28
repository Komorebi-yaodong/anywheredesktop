import { scriptRevision } from './scriptTriggerRuntime.js'
import { reconcileTaskDeviceState } from './task_devices.js'

export async function runTaskById({
  taskId = '',
  dataApi,
  openWindow,
  scriptEvent,
  runConversation = async (input) =>
    (await import('../windowManager.js')).runTaskInConversation(input)
} = {}) {
  const normalizedTaskId = typeof taskId === 'string' ? taskId.trim() : ''
  if (!normalizedTaskId) {
    return {
      success: false,
      reason: 'task_id_required'
    }
  }

  if (!dataApi || typeof dataApi.getConfig !== 'function') {
    return {
      success: false,
      reason: 'data_api_missing',
      taskId: normalizedTaskId
    }
  }

  if (typeof openWindow !== 'function') {
    return {
      success: false,
      reason: 'open_window_missing',
      taskId: normalizedTaskId
    }
  }

  const configResult = await dataApi.getConfig()
  const fullConfig =
    configResult?.config && typeof configResult.config === 'object' ? configResult.config : {}
  const tasks = fullConfig?.tasks && typeof fullConfig.tasks === 'object' ? fullConfig.tasks : {}
  let task = tasks[normalizedTaskId]

  if (!task || typeof task !== 'object') {
    return {
      success: false,
      reason: 'task_not_found',
      taskId: normalizedTaskId
    }
  }

  if (task.qqBot) {
    const bot = task.qqBot
    if (
      !bot.conversationId ||
      task.conversationId !== bot.conversationId ||
      task.promptKey ||
      ![`task_bot_${bot.id}`, `task_qq_${bot.id}`].includes(normalizedTaskId)
    ) {
      return { success: false, reason: 'bot_binding_mismatch', taskId: normalizedTaskId }
    }
  }
  const deviceState = reconcileTaskDeviceState(task)
  const manualScript = task.triggerType === 'script' && scriptEvent?.manual === true
  if (!deviceState.enabled && !manualScript) {
    return {
      success: false,
      reason: 'task_not_enabled_on_current_device',
      taskId: normalizedTaskId
    }
  }

  // No raw template or script code may be dispatched by a manual/ordinary run.
  if (task.triggerType === 'script' || scriptEvent) {
    if (
      !scriptEvent ||
      task.triggerType !== 'script' ||
      scriptRevision(task) !== scriptEvent.revision
    ) {
      return { success: false, reason: 'script_check_required' }
    }
    task = { ...task, description: scriptEvent.prompt, scriptEventId: scriptEvent.eventId }
    delete task.script
  } else if (task.script !== undefined) {
    task = { ...task }
    delete task.script
  }

  if (task.promptKey === '' && !task.conversationId)
    return { success: false, reason: 'task_conversation_required', taskId: normalizedTaskId }
  if (task.conversationId) {
    if (task.promptKey)
      return { success: false, reason: 'task_target_conflict', taskId: normalizedTaskId }
    if (task.qqBot) {
      const toolPrefix = task.qqBot.toolPrefix || `qq_${String(task.qqBot.id).replaceAll('-', '')}`
      const label = `QQ ${task.qqBot.name} (App ID ${task.qqBot.appId}, ${toolPrefix})`
      const description = String(task.description || '')
        .replaceAll('{bot}', () => label)
        .replaceAll('{botName}', () => task.qqBot.name)
        .replace(
          /\bqq_(status|get_capabilities|list_sessions|get_messages|get_session_messages|get_session_history|ack_message|get_heartbeat_state|set_heartbeat_state|get_profiles|get_profile|get_info|upload_media|send_message|get_send_result)\b/g,
          (_, name) => toolPrefix + '_' + name
        )
      task = { ...task, description }
    }
    const dirPath = fullConfig.webdav?.localChatPath
    if (!dirPath)
      return { success: false, reason: 'task_local_storage_required', taskId: normalizedTaskId }
    try {
      const result = await runConversation({
        dirPath,
        conversationId: task.conversationId,
        taskConfig: { ...task, id: normalizedTaskId },
        payload: task.description || ''
      })
      return {
        success: result?.ok === true,
        reason: result?.reason,
        taskId: normalizedTaskId,
        target: result?.id,
        result
      }
    } catch (error) {
      return {
        success: false,
        reason: error?.message || 'task_conversation_failed',
        taskId: normalizedTaskId
      }
    }
  }

  const promptKey =
    typeof task.promptKey === 'string' && task.promptKey ? task.promptKey : '__DEFAULT__'
  const modelRoute = ['superior', 'general', 'fast'].includes(task?.modelRoute)
    ? task.modelRoute
    : 'general'
  const tempPromptConfig =
    promptKey === '__DEFAULT__'
      ? {
          type: 'general',
          prompt: '',
          showMode: 'window',
          model:
            typeof dataApi.resolveDefaultAssistantModel === 'function'
              ? dataApi.resolveDefaultAssistantModel(fullConfig, modelRoute)
              : '',
          stream: true,
          isAlwaysOnTop: fullConfig.isAlwaysOnTop_global ?? true,
          autoCloseOnBlur: fullConfig.autoCloseOnBlur_global ?? true,
          window_width: 580,
          window_height: 740,
          icon: ''
        }
      : null

  const openPayload = {
    code: promptKey,
    type: 'task',
    desktopHidden: task.showWindow === false,
    displayName: task.name || normalizedTaskId,
    payload: typeof task.description === 'string' ? task.description : '',
    taskConfig: {
      id: normalizedTaskId,
      ...task
    },
    tempPromptConfig
  }

  const openResult = await openWindow('window', openPayload)

  return {
    success: Boolean(openResult?.ok),
    taskId: normalizedTaskId,
    target: openResult?.id || null,
    event: 'window:open',
    result: openResult
  }
}
