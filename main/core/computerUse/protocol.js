export class ComputerUseError extends Error {
  constructor(message, code = 'computer_use_error') {
    super(message)
    this.name = 'ComputerUseError'
    this.code = code
  }
}

export const MAX_SCROLL_NOTCHES = 50
export const MAX_WAIT_SECONDS = 60
export const MAX_BATCH_STEPS = 12

export const BATCHABLE_TOOLS = new Set([
  'computer_click',
  'computer_move',
  'computer_drag',
  'computer_scroll',
  'computer_type',
  'computer_key',
  'computer_wait',
  'computer_open_app'
])

function ensureArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new ComputerUseError('工具参数必须是对象。', 'invalid_arguments')
  }
  return args
}

function numberValue(value, name, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new ComputerUseError(`缺少参数 ${name}。`, 'missing_argument')
    return undefined
  }
  const number = Number(value)
  if (!Number.isFinite(number))
    throw new ComputerUseError(`${name} 必须是有限数字。`, 'invalid_argument')
  return number
}

function integerValue(
  value,
  name,
  { required = false, min = -Infinity, max = Infinity, fallback } = {}
) {
  const number = numberValue(value, name, { required })
  if (number === undefined) return fallback
  const integer = Math.round(number)
  if (integer < min || integer > max) {
    throw new ComputerUseError(`${name} 必须在 ${min} 到 ${max} 之间。`, 'invalid_argument')
  }
  return integer
}

function stringValue(value, name, { required = false, fallback = '' } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new ComputerUseError(`缺少参数 ${name}。`, 'missing_argument')
    return fallback
  }
  if (typeof value !== 'string')
    throw new ComputerUseError(`${name} 必须是字符串。`, 'invalid_argument')
  const text = value.trim()
  if (required && !text) throw new ComputerUseError(`缺少参数 ${name}。`, 'missing_argument')
  return text
}

function normalizeHold(value) {
  if (Array.isArray(value))
    return value
      .map((item) => String(item).trim())
      .filter(Boolean)
      .join('+')
  if (typeof value === 'string') return value.trim()
  return ''
}

function requirePoint(args, prefix = '') {
  const xKey = prefix ? `${prefix}x` : 'x'
  const yKey = prefix ? `${prefix}y` : 'y'
  const x = numberValue(args[xKey], xKey, { required: true })
  const y = numberValue(args[yKey], yKey, { required: true })
  return { x, y }
}

function pointArgs(point) {
  return { x: point.x, y: point.y }
}

function normalizeButton(value) {
  const button = stringValue(value, 'button', { fallback: 'left' }).toLowerCase() || 'left'
  if (!['left', 'right', 'middle'].includes(button)) {
    throw new ComputerUseError('button 只能是 left、right 或 middle。', 'invalid_argument')
  }
  return button
}

function normalizePointList(points) {
  if (!Array.isArray(points) || points.length < 2) {
    throw new ComputerUseError('points 至少需要两个坐标点。', 'invalid_argument')
  }
  return points.map((point, index) => {
    if (!point || typeof point !== 'object' || Array.isArray(point)) {
      throw new ComputerUseError(`points[${index}] 必须是 {x, y} 对象。`, 'invalid_argument')
    }
    return {
      x: numberValue(point.x, `points[${index}].x`, { required: true }),
      y: numberValue(point.y, `points[${index}].y`, { required: true })
    }
  })
}

function flattenAction(action) {
  if (action.kind === 'seq') {
    return action.args?.steps || []
  }
  return [action]
}

function buildClick(args) {
  const x = numberValue(args.x, 'x')
  const y = numberValue(args.y, 'y')
  if ((x === undefined) !== (y === undefined)) {
    throw new ComputerUseError('x 和 y 必须同时提供。', 'invalid_argument')
  }
  const name = stringValue(args.name, 'name')
  if (x === undefined && !name) {
    throw new ComputerUseError('点击需要 x/y 坐标，或者提供控件名称 name。', 'missing_argument')
  }
  const actionArgs = {}
  if (x !== undefined) {
    actionArgs.x = x
    actionArgs.y = y
  }
  actionArgs.button = normalizeButton(args.button)
  actionArgs.count = integerValue(args.count, 'count', { min: 1, max: 3, fallback: 1 })
  const hold = normalizeHold(args.hold)
  if (hold) actionArgs.hold = hold
  if (name) actionArgs.name = name
  return { kind: 'click', args: actionArgs }
}

function buildMove(args) {
  return { kind: 'move', args: pointArgs(requirePoint(args)) }
}

function interpolatePoints(start, end, count = 7) {
  const points = []
  for (let index = 0; index < count; index++) {
    const t = count === 1 ? 1 : index / (count - 1)
    points.push({
      x: start.x + (end.x - start.x) * t,
      y: start.y + (end.y - start.y) * t
    })
  }
  return points
}

function buildDragPath(points) {
  const steps = [
    { kind: 'move', args: pointArgs(points[0]) },
    { kind: 'mouse_down', args: pointArgs(points[0]) },
    { kind: 'wait', args: { seconds: 0.05 } },
    ...points.slice(1).map((point) => ({ kind: 'move', args: pointArgs(point) })),
    { kind: 'mouse_up', args: pointArgs(points[points.length - 1]) }
  ]
  return { kind: 'seq', args: { steps } }
}

function buildDrag(args) {
  if (args.points !== undefined) {
    return buildDragPath(normalizePointList(args.points))
  }
  const x1 = numberValue(args.x1, 'x1', { required: true })
  const y1 = numberValue(args.y1, 'y1', { required: true })
  const x2 = numberValue(args.x2, 'x2', { required: true })
  const y2 = numberValue(args.y2, 'y2', { required: true })
  // 单段 drag 在部分应用中不会形成选区；始终生成带中间点的真实轨迹。
  return buildDragPath(interpolatePoints({ x: x1, y: y1 }, { x: x2, y: y2 }, 7))
}

function buildScroll(args) {
  const direction = stringValue(args.direction, 'direction', { fallback: 'down' }).toLowerCase()
  if (!['up', 'down', 'left', 'right'].includes(direction)) {
    throw new ComputerUseError('direction 只能是 up、down、left 或 right。', 'invalid_argument')
  }
  const amount = integerValue(args.amount, 'amount', {
    min: 1,
    max: MAX_SCROLL_NOTCHES,
    fallback: 3
  })
  const axis = direction === 'left' || direction === 'right' ? 'h' : 'v'
  const signedAmount = direction === 'up' || direction === 'right' ? amount : -amount
  const actionArgs = { amount: signedAmount, axis }
  const x = numberValue(args.x, 'x')
  const y = numberValue(args.y, 'y')
  if ((x === undefined) !== (y === undefined)) {
    throw new ComputerUseError('x 和 y 必须同时提供。', 'invalid_argument')
  }
  if (x !== undefined) {
    actionArgs.x = x
    actionArgs.y = y
  }
  const hold = normalizeHold(args.hold)
  if (hold) actionArgs.hold = hold
  return { kind: 'scroll', args: actionArgs }
}

function buildType(args) {
  const text = stringValue(args.text, 'text', { required: true })
  const window = stringValue(args.window, 'window')
  const action = { kind: 'type', args: { text } }
  if (window) action.window = window
  return action
}

function buildKey(args) {
  const rawKeys = args.keys
  let combo = ''
  if (Array.isArray(rawKeys)) {
    combo = rawKeys
      .map((item) => String(item).trim())
      .filter(Boolean)
      .join('+')
  } else if (typeof rawKeys === 'string') {
    combo = rawKeys.trim()
  }
  if (!combo) throw new ComputerUseError('缺少参数 keys。', 'missing_argument')
  const window = stringValue(args.window, 'window')
  const action = { kind: 'keys', args: { combo } }
  if (window) action.window = window
  return action
}

function buildWait(args) {
  const seconds = numberValue(args.seconds, 'seconds', { required: true })
  if (seconds < 0 || seconds > MAX_WAIT_SECONDS) {
    throw new ComputerUseError(`seconds 必须在 0 到 ${MAX_WAIT_SECONDS} 之间。`, 'invalid_argument')
  }
  return { kind: 'wait', args: { seconds } }
}

function buildOpenApp(args) {
  const app = stringValue(args.name ?? args.app, 'name', { required: true })
  return { kind: 'activate_app', args: { app } }
}

function buildOpenWith(args) {
  const file = stringValue(args.file ?? args.target, 'file', { required: true })
  const app = stringValue(args.app, 'app', { required: true })
  return { kind: 'open_with', target: file, args: { app } }
}

function buildElementAction(toolName, args) {
  const target = stringValue(args.target, 'target', { required: true })
  if (toolName === 'computer_set_value') {
    const value = stringValue(args.value, 'value', { required: true })
    return { kind: 'set_value', target, args: { value } }
  }
  if (toolName === 'computer_press') return { kind: 'press', target, args: {} }
  if (toolName === 'computer_select') return { kind: 'select', target, args: {} }
  throw new ComputerUseError(`未知元素工具：${toolName}`, 'unknown_tool')
}

export function buildActionForTool(toolName, rawArgs = {}) {
  const args = ensureArgs(rawArgs)
  switch (toolName) {
    case 'computer_click':
      return buildClick(args)
    case 'computer_move':
      return buildMove(args)
    case 'computer_drag':
      return buildDrag(args)
    case 'computer_scroll':
      return buildScroll(args)
    case 'computer_type':
      return buildType(args)
    case 'computer_key':
      return buildKey(args)
    case 'computer_wait':
      return buildWait(args)
    case 'computer_open_app':
      return buildOpenApp(args)
    case 'computer_open_with':
      return buildOpenWith(args)
    case 'computer_press':
    case 'computer_select':
    case 'computer_set_value':
      return buildElementAction(toolName, args)
    case 'computer_batch':
      return buildBatch(args)
    default:
      throw new ComputerUseError(`工具 ${toolName} 不能转换为桌面动作。`, 'unknown_tool')
  }
}

function buildBatch(args) {
  const steps = args.steps
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new ComputerUseError('steps 必须是非空数组。', 'invalid_argument')
  }
  if (steps.length > MAX_BATCH_STEPS) {
    throw new ComputerUseError(
      `computer_batch 最多包含 ${MAX_BATCH_STEPS} 个基础动作。`,
      'invalid_argument'
    )
  }
  const actions = []
  let lastInput = false
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      throw new ComputerUseError(`steps[${index}] 必须是对象。`, 'invalid_argument')
    }
    const tool = stringValue(step.tool ?? step.name, `steps[${index}].tool`, { required: true })
    if (!BATCHABLE_TOOLS.has(tool)) {
      throw new ComputerUseError(`computer_batch 不支持工具 ${tool}。`, 'invalid_argument')
    }
    const action = buildActionForTool(tool, step.args || {})
    for (const part of flattenAction(action)) {
      if (
        part.kind === 'seq' ||
        ['press', 'select', 'set_value', 'open_with'].includes(part.kind)
      ) {
        throw new ComputerUseError(`computer_batch 不能包含动作 ${part.kind}。`, 'invalid_argument')
      }
      const isInput = part.kind === 'type' || part.kind === 'keys'
      if (isInput && lastInput) {
        actions.push({ kind: 'wait', args: { seconds: 0.4 } })
      }
      actions.push(part)
      lastInput = isInput
    }
  }
  if (actions.length === 1) return actions[0]
  return { kind: 'seq', args: { steps: actions } }
}

export function buildWaitRequest(rawArgs = {}) {
  const args = ensureArgs(rawArgs)
  if (args.watch !== undefined && args.watch !== null) {
    const watch = numberValue(args.watch, 'watch', { required: true })
    if (watch <= 0 || watch > MAX_WAIT_SECONDS) {
      throw new ComputerUseError(
        `watch 必须大于 0 且不超过 ${MAX_WAIT_SECONDS} 秒。`,
        'invalid_argument'
      )
    }
    return { mode: 'watch', seconds: watch }
  }
  const seconds = numberValue(args.seconds, 'seconds', { fallback: 1 })
  if (seconds < 0 || seconds > MAX_WAIT_SECONDS) {
    throw new ComputerUseError(`seconds 必须在 0 到 ${MAX_WAIT_SECONDS} 之间。`, 'invalid_argument')
  }
  return { mode: 'sleep', seconds }
}

export function sleepAction(seconds) {
  return {
    kind: 'seq',
    args: {
      steps: [{ kind: 'wait', args: { seconds } }]
    }
  }
}

export function buildRunBody(action, { settle = true, look = true } = {}) {
  return { action, settle, look }
}

export function formatImageResult(
  base64,
  format = 'jpeg',
  displayText = '',
  { detail = 'high', width, height } = {}
) {
  if (typeof base64 !== 'string' || !base64) {
    throw new ComputerUseError('Agent 返回了空截图。', 'invalid_response')
  }
  const normalizedFormat = String(format || 'jpeg').toLowerCase() === 'png' ? 'png' : 'jpeg'
  const mimeType = normalizedFormat === 'png' ? 'image/png' : 'image/jpeg'
  const bytes = Buffer.from(base64, 'base64')
  return {
    __anywhereToolResult: 'image',
    image: {
      encodedBytes: base64,
      mimeType,
      detail
    },
    display: {
      text: displayText,
      format: normalizedFormat,
      width,
      height,
      bytes: bytes.length
    }
  }
}

function summarizeWindows(windows) {
  if (!Array.isArray(windows)) return []
  return windows.slice(0, 20).map((item) => {
    if (!item || typeof item !== 'object') return item
    return {
      id: item.id,
      title: item.title,
      app: item.app,
      x: item.x,
      y: item.y,
      w: item.w,
      h: item.h
    }
  })
}

export function observeMetadata(obs) {
  if (!obs || typeof obs !== 'object') return {}
  return {
    screen: obs.screen,
    scale: obs.scale,
    focused: obs.focused,
    frontmost: obs.frontmost,
    windows: summarizeWindows(obs.windows),
    windowCount: Array.isArray(obs.windows) ? obs.windows.length : 0,
    clock: obs.clock,
    tz: obs.tz,
    ms: obs.ms
  }
}

export function formatObserveResult(obs, { includeImage = true } = {}) {
  if (!obs || typeof obs !== 'object')
    throw new ComputerUseError('Agent 返回了无效的观察结果。', 'invalid_response')
  const metadata = observeMetadata(obs)
  if (!includeImage) {
    return JSON.stringify({ ...metadata, elements: obs.elements || [] }, null, 2)
  }
  const format = obs.format || 'jpeg'
  const text = `Desktop screenshot\n${JSON.stringify(metadata, null, 2)}`
  return formatImageResult(obs.image, format, text, {
    detail: 'high',
    width: Array.isArray(obs.screen) ? obs.screen[0] : undefined,
    height: Array.isArray(obs.screen) ? obs.screen[1] : undefined
  })
}

export function formatRunResult(result) {
  if (!result || typeof result !== 'object')
    throw new ComputerUseError('Agent 返回了无效的执行结果。', 'invalid_response')
  const { look, ...rest } = result
  if (look && typeof look === 'object' && look.image) {
    const metadata = {
      action: rest,
      ...observeMetadata(look)
    }
    const format = look.format || 'jpeg'
    const text = `Desktop action result\n${JSON.stringify(metadata, null, 2)}`
    return formatImageResult(look.image, format, text, {
      detail: 'high',
      width: Array.isArray(look.screen) ? look.screen[0] : undefined,
      height: Array.isArray(look.screen) ? look.screen[1] : undefined
    })
  }
  return JSON.stringify(rest, null, 2)
}

export function formatAgentError(error) {
  if (!error) return 'Computer Use 执行失败。'
  if (error.name === 'AbortError') return '操作已取消。'
  const code = error.code ? ` [${error.code}]` : ''
  return `${error.message || String(error)}${code}`
}
