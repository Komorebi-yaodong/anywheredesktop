export const exampleScript = `async function main(ctx) {
  return {
    trigger: ctx.firstRun,
    data: { text: 'Hello, Anywhere!' }
  }
}`
export const exampleInstruction = '{{script.text}}'
export const scriptDefaults = {
  script: exampleScript,
  scriptIntervalSeconds: 30,
  scriptCron: '',
  scriptTimeoutSeconds: 10,
  scriptCooldownSeconds: 0
}

// Bind in-flight checks to a stable configuration, excluding mutable run receipts.
export function scriptConfigSnapshot(task) {
  return JSON.stringify([
    task.triggerType,
    task.name,
    task.script,
    task.scriptCron,
    task.scriptIntervalSeconds,
    task.scriptTimeoutSeconds,
    task.scriptCooldownSeconds,
    task.intervalTimeRanges,
    task.description,
    task.promptKey,
    task.conversationId,
    task.extraMcp,
    task.extraSkills,
    task.modelRoute,
    task.showWindow,
    task.autoSave,
    task.autoClose,
    task.autoSaveProjectId
  ])
}

export const taskInstructionDescription =
  'Prompt sent to the target. For script tasks, if the script supplies the full message, use only the matching variable: {{script.text}} for data.text, {{script.message}} for data.message, or {{script}} for the entire data object. Top-level message is a local log only. Do not append instructions, tool calls, routing rules or conversation context unless requested. For other tasks, state the goal concisely.'

export const scriptFields = {
  script: {
    type: 'string',
    description:
      'Full JavaScript source: async function main(ctx) { return {trigger:true, data:{text:"Hello"}} }. Only trigger:true wakes AI. Pass data fields with matching placeholders. Optional nextState becomes ctx.state; top-level message is log-only. Use await ctx.http.get(url), ctx.http.post(url, body, {headers}) or ctx.http.request({url, method, headers, body}) for HTTP(S) or ctx.fs.readText(relativePath) in the task folder. For Streamable HTTP MCP POST include Accept: application/json, text/event-stream. Throw on failure. Never embed credentials.'
  },
  script_interval_seconds: {
    type: 'integer',
    minimum: 5,
    maximum: 86400,
    description:
      'Fixed check interval (default 30 seconds). Replaces script_cron. Do not combine with script_cron or time_param.'
  },
  script_cron: {
    type: 'string',
    description:
      'Five-field local cron, e.g. */5 * * * * (every 5 minutes) or 0 9 * * 1-5. Replaces fixed interval.'
  },
  script_timeout_seconds: {
    type: 'integer',
    minimum: 1,
    maximum: 60,
    description: 'Timeout per check, default 10 seconds.'
  },
  script_cooldown_seconds: {
    type: 'integer',
    minimum: 0,
    maximum: 86400,
    description:
      'Pause automatic checks after successful delivery (seconds, default 0). Manual runs still work.'
  }
}

function boundedInteger(value, min, max, key) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`invalid_${key}`)
  return value
}

export function scriptSettings(task) {
  const settings = { ...scriptDefaults, ...task }
  if (typeof task.script !== 'string' || !task.script.trim() || task.script.length > 32768) {
    throw new Error('script_required_max_32768_chars')
  }
  if (typeof settings.scriptCron !== 'string') throw new Error('invalid_script_cron')
  const cron = settings.scriptCron.trim()
  if (
    cron &&
    (cron.length > 100 || cron.split(/\s+/).length !== 5 || !/^[\d\s*,/-]+$/.test(cron))
  ) {
    throw new Error('invalid_script_cron_use_five_numeric_fields')
  }
  const ranges = task.intervalTimeRanges ?? []
  if (
    !Array.isArray(ranges) ||
    ranges.length > 32 ||
    ranges.some(
      (range) =>
        !Array.isArray(range) ||
        range.length !== 2 ||
        range.some((time) => typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) ||
        range[0] > range[1]
    )
  )
    throw new Error('invalid_script_time_range')
  return {
    script: task.script,
    scriptCron: cron,
    scriptIntervalSeconds: boundedInteger(
      settings.scriptIntervalSeconds,
      5,
      86400,
      'script_interval_seconds'
    ),
    scriptTimeoutSeconds: boundedInteger(
      settings.scriptTimeoutSeconds,
      1,
      60,
      'script_timeout_seconds'
    ),
    scriptCooldownSeconds: boundedInteger(
      settings.scriptCooldownSeconds,
      0,
      86400,
      'script_cooldown_seconds'
    ),
    intervalTimeRanges: ranges
  }
}

export function scriptSchedulePatch(current, input) {
  if (
    [
      'time_param',
      'weekly_days',
      'daily_times',
      'monthly_days',
      'monthly_schedules',
      'single_date',
      'interval_start_time'
    ].some((key) => input[key] !== undefined)
  ) {
    throw new Error('script_requires_script_interval_or_cron_not_calendar_fields')
  }
  if (input.script_cron !== undefined && input.script_interval_seconds !== undefined)
    throw new Error('choose_script_cron_or_interval')
  if (current.triggerType !== 'script' && input.script === undefined)
    throw new Error('script_source_required')
  const next = { ...scriptDefaults, ...current, triggerType: 'script' }
  if (input.script !== undefined) next.script = input.script
  if (input.script_interval_seconds !== undefined) {
    next.scriptIntervalSeconds = input.script_interval_seconds
    next.scriptCron = ''
  }
  if (input.script_cron !== undefined) {
    if (typeof input.script_cron !== 'string' || !input.script_cron.trim())
      throw new Error('invalid_script_cron')
    next.scriptCron = input.script_cron
  }
  if (input.script_timeout_seconds !== undefined)
    next.scriptTimeoutSeconds = input.script_timeout_seconds
  if (input.script_cooldown_seconds !== undefined)
    next.scriptCooldownSeconds = input.script_cooldown_seconds
  if (input.interval_time_ranges !== undefined) {
    if (!Array.isArray(input.interval_time_ranges)) throw new Error('invalid_script_time_range')
    next.intervalTimeRanges = input.interval_time_ranges.map((range) =>
      typeof range === 'string' ? range.split('-') : null
    )
  }
  return { triggerType: 'script', ...scriptSettings(next) }
}

// Never evaluate template text, access a prototype, or expand tokens from a replacement twice.
export function renderScriptPrompt(template, data, task, now) {
  if (typeof template !== 'string' || !template.trim() || template.length > 65536)
    throw new Error('script_prompt_required_or_too_long')
  const values = {
    script: data,
    task: { id: task.id, name: task.name },
    time: { now: new Date(now).toISOString() }
  }
  let length = 0
  const result = template.replace(/\{\{([^{}]*)\}\}/g, (_, expression) => {
    const token = expression.trim()
    if (!/^(?:script(?:\.[A-Za-z_$][\w$]*|\[\d+\])*|task\.(?:id|name)|time\.now)$/.test(token))
      throw new Error(`invalid_template_variable: ${token.slice(0, 80)}`)
    let value = values
    for (const key of token.replace(/\[(\d+)\]/g, '.$1').split('.')) {
      if (
        ['prototype', '__proto__', 'constructor'].includes(key) ||
        !value ||
        typeof value !== 'object' ||
        !Object.hasOwn(value, key)
      ) {
        throw new Error(`missing_template_variable: ${token.slice(0, 80)}`)
      }
      value = value[key]
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    length += text.length
    if (length > 65536) throw new Error('script_prompt_too_long')
    return text
  })
  if (!result.trim() || result.length > 65536) throw new Error('script_prompt_empty_or_too_long')
  return result
}
