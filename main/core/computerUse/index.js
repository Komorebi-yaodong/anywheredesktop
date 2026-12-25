import os from 'node:os'
import { ComputerUseAgent } from './client.js'
import {
  BATCHABLE_TOOLS,
  MAX_BATCH_STEPS,
  MAX_SCROLL_NOTCHES,
  MAX_WAIT_SECONDS,
  buildActionForTool,
  buildWaitRequest,
  formatAgentError,
  formatImageResult,
  formatObserveResult,
  formatRunResult,
  observeMetadata,
  sleepAction
} from './protocol.js'
import { getPlatformCapabilities, resolveAgentBinary } from './platform.js'
import { BUILTIN_LOGOS } from '../builtinLogos.js'

export const COMPUTER_USE_SERVER_ID = 'builtin_computer_use'

export function getComputerUseServer() {
  return {
    id: COMPUTER_USE_SERVER_ID,
    name: 'Computer Use',
    description:
      '原生桌面控制：截图观察、鼠标点击/移动/拖拽/滚动、键盘输入、应用启动与 macOS 辅助功能控件操作。默认启用，可在 MCP 设置中关闭。',
    type: 'builtin',
    isActive: true,
    isPersistent: false,
    tags: ['computer', 'desktop', 'screen', 'mouse', 'keyboard', 'automation'],
    logoUrl: BUILTIN_LOGOS.builtin_computer_use
  }
}

const objectSchema = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {})
})

const numberProperty = (description) => ({ type: 'number', description })
const integerProperty = (description) => ({ type: 'integer', description })
const stringProperty = (description) => ({ type: 'string', description })

const BASE_TOOLS = [
  {
    name: 'computer_status',
    description:
      '检查 Computer Use 后端状态、当前平台、权限和可用能力。首次调用会启动本机 Computer Use 原生 Agent。',
    inputSchema: objectSchema({})
  },
  {
    name: 'computer_observe',
    description: '获取当前桌面截图，并返回屏幕尺寸、缩放、焦点窗口、前台应用和窗口列表。',
    inputSchema: objectSchema({
      format: { type: 'string', enum: ['jpeg', 'png'], description: '截图格式，默认 jpeg。' },
      width: integerProperty('可选：截图最大宽度（像素），0 表示原始宽度。'),
      elements: {
        type: 'boolean',
        description: '可选：macOS 上同时返回当前窗口的辅助功能控件列表。'
      }
    })
  },
  {
    name: 'computer_zoom',
    description:
      '放大最新桌面截图的指定区域，用于观察小字号、密集控件或细节。该操作不改变真实桌面。',
    inputSchema: objectSchema(
      {
        x0: numberProperty('区域左上角 x 坐标。'),
        y0: numberProperty('区域左上角 y 坐标。'),
        x1: numberProperty('区域右下角 x 坐标。'),
        y1: numberProperty('区域右下角 y 坐标。')
      },
      ['x0', 'y0', 'x1', 'y1']
    )
  },
  {
    name: 'computer_click',
    description:
      '在桌面坐标点击鼠标。可指定按钮、次数和修饰键；也可提供控件名称 name，让后端尝试用系统辅助功能校正坐标。',
    inputSchema: objectSchema({
      x: numberProperty('点击位置 x；与 y 同时提供。'),
      y: numberProperty('点击位置 y；与 x 同时提供。'),
      name: stringProperty('可选：目标控件名称，例如“保存”。'),
      button: {
        type: 'string',
        enum: ['left', 'right', 'middle'],
        description: '鼠标按钮，默认 left。'
      },
      count: { type: 'integer', minimum: 1, maximum: 3, description: '点击次数，1-3，默认 1。' },
      hold: stringProperty('可选：点击时按住的修饰键，例如 ctrl+shift。')
    })
  },
  {
    name: 'computer_move',
    description: '移动鼠标到指定桌面坐标。',
    inputSchema: objectSchema(
      {
        x: numberProperty('目标 x 坐标。'),
        y: numberProperty('目标 y 坐标。')
      },
      ['x', 'y']
    )
  },
  {
    name: 'computer_drag',
    description:
      '按住鼠标左键从起点拖拽到终点。可以使用 x1/y1/x2/y2（自动生成中间轨迹点），或提供 points 多点轨迹。',
    inputSchema: objectSchema({
      x1: numberProperty('起点 x。'),
      y1: numberProperty('起点 y。'),
      x2: numberProperty('终点 x。'),
      y2: numberProperty('终点 y。'),
      points: {
        type: 'array',
        description: '可选：多点轨迹，至少两个 {x, y} 点。',
        items: objectSchema(
          {
            x: numberProperty('x 坐标。'),
            y: numberProperty('y 坐标。')
          },
          ['x', 'y']
        )
      }
    })
  },
  {
    name: 'computer_scroll',
    description: '在指定位置或当前鼠标位置滚动鼠标滚轮。支持垂直和水平方向，单次最多 50 格。',
    inputSchema: objectSchema({
      x: numberProperty('可选：滚动位置 x；与 y 同时提供。'),
      y: numberProperty('可选：滚动位置 y；与 x 同时提供。'),
      direction: {
        type: 'string',
        enum: ['up', 'down', 'left', 'right'],
        description: '滚动方向，默认 down。'
      },
      amount: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_SCROLL_NOTCHES,
        description: '滚动格数，默认 3。'
      },
      hold: stringProperty('可选：滚动时按住的修饰键，例如 ctrl。')
    })
  },
  {
    name: 'computer_type',
    description:
      '向当前焦点输入文本，支持中文和 Unicode。可指定 window 限制只在目标窗口位于前台时输入。',
    inputSchema: objectSchema(
      {
        text: stringProperty('要输入的文本。'),
        window: stringProperty('可选：仅当该窗口位于前台时才输入。')
      },
      ['text']
    )
  },
  {
    name: 'computer_key',
    description: '按下键盘按键或快捷键，例如 enter、ctrl+s、cmd+shift+k。',
    inputSchema: objectSchema(
      {
        keys: stringProperty('按键或组合键，例如 ctrl+s。'),
        window: stringProperty('可选：仅当该窗口位于前台时才按键。')
      },
      ['keys']
    )
  },
  {
    name: 'computer_wait',
    description: `等待指定秒数，或等待屏幕发生变化。最长 ${MAX_WAIT_SECONDS} 秒；默认返回等待后的截图。`,
    inputSchema: objectSchema({
      seconds: { type: 'number', minimum: 0, maximum: MAX_WAIT_SECONDS, description: '等待秒数。' },
      watch: {
        type: 'number',
        exclusiveMinimum: 0,
        maximum: MAX_WAIT_SECONDS,
        description: '可选：等待屏幕变化的最长秒数。'
      },
      look: { type: 'boolean', description: '等待后是否返回截图，默认 true。' }
    })
  },
  {
    name: 'computer_open_app',
    description: '打开应用，或把已经打开的应用带到前台。',
    inputSchema: objectSchema(
      {
        name: stringProperty('应用名称，例如 notepad 或 计算器。')
      },
      ['name']
    )
  },
  {
    name: 'computer_open_with',
    description: '用指定应用打开文件。',
    inputSchema: objectSchema(
      {
        file: stringProperty('要打开的文件路径。'),
        app: stringProperty('用于打开文件的应用名称。')
      },
      ['file', 'app']
    )
  },
  {
    name: 'computer_batch',
    description: `按顺序执行多个基础桌面动作。最多 ${MAX_BATCH_STEPS} 个基础动作，不能包含嵌套 batch、元素操作或 open_with；相邻的 type/key 步骤会自动插入短暂等待。`,
    inputSchema: objectSchema(
      {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BATCH_STEPS,
          description: '按顺序执行的步骤。',
          items: objectSchema(
            {
              tool: {
                type: 'string',
                enum: [...BATCHABLE_TOOLS],
                description: '要执行的 Computer Use 工具名。'
              },
              args: { type: 'object', description: '该工具的参数。' }
            },
            ['tool']
          )
        }
      },
      ['steps']
    )
  }
]

const MAC_TOOLS = [
  {
    name: 'computer_elements',
    description:
      'macOS：读取当前焦点窗口的辅助功能控件列表，包括 ref、role、label、value、actions、selected 和 frame。',
    inputSchema: objectSchema({})
  },
  {
    name: 'computer_press',
    description: 'macOS：通过辅助功能直接触发带 ref 的控件，不需要鼠标坐标。',
    inputSchema: objectSchema(
      {
        target: stringProperty('控件引用，例如 e12。')
      },
      ['target']
    )
  },
  {
    name: 'computer_select',
    description: 'macOS：通过辅助功能选中带 ref 的控件。',
    inputSchema: objectSchema(
      {
        target: stringProperty('控件引用，例如 e12。')
      },
      ['target']
    )
  },
  {
    name: 'computer_set_value',
    description: 'macOS：通过辅助功能直接设置带 ref 的控件值。',
    inputSchema: objectSchema(
      {
        target: stringProperty('控件引用，例如 e12。'),
        value: stringProperty('要设置的值。')
      },
      ['target', 'value']
    )
  }
]

export function getComputerUseTools(platform = process.platform) {
  const capabilities = getPlatformCapabilities(platform)
  const tools = BASE_TOOLS.filter(
    (tool) => tool.name !== 'computer_open_with' || capabilities.openWith
  )
  if (capabilities.elementActions) tools.push(...MAC_TOOLS)
  return JSON.parse(JSON.stringify(tools))
}

let agent = null

function createAgent() {
  const isPackaged =
    process.defaultApp === false ||
    (process.defaultApp === undefined && Boolean(process.resourcesPath))
  return new ComputerUseAgent({
    platform: process.platform,
    arch: process.arch,
    resourcesPath: process.resourcesPath,
    cwd: process.cwd(),
    env: process.env,
    isPackaged,
    tokenDir: process.env.ANYWHERE_COMPUTER_USE_TOKEN_DIR || os.tmpdir(),
    logger: (message) => console.log(message)
  })
}

function getAgent() {
  if (!agent) agent = createAgent()
  return agent
}

export function shutdownComputerUse() {
  if (!agent) return
  agent.stop()
  agent = null
}

function ensureArgObject(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {}
  return args
}

function getObserveOptions(args = {}) {
  const width = Number(args.width)
  return {
    format: args.format === 'png' ? 'png' : 'jpeg',
    width: Number.isFinite(width) && width > 0 ? Math.min(4096, Math.round(width)) : 0,
    elements: Boolean(args.elements)
  }
}

async function zoomScreenshot(agentInstance, args, signal) {
  const x0 = Number(args.x0)
  const y0 = Number(args.y0)
  const x1 = Number(args.x1)
  const y1 = Number(args.y1)
  if (![x0, y0, x1, y1].every(Number.isFinite)) {
    throw new Error('computer_zoom 需要 x0、y0、x1、y1 四个数字。')
  }
  const observation = await agentInstance.observe({ format: 'png', width: 0, signal })
  if (!observation?.image) throw new Error('无法获取用于放大的截图。')
  let nativeImage
  try {
    const electron = await import('electron')
    nativeImage = electron.nativeImage || electron.default?.nativeImage
  } catch {
    throw new Error('当前环境不支持截图裁剪。')
  }
  if (!nativeImage?.createFromBuffer) throw new Error('当前环境不支持截图裁剪。')
  const image = nativeImage.createFromBuffer(Buffer.from(observation.image, 'base64'))
  const size = image.getSize()
  const left = Math.max(0, Math.min(size.width - 1, Math.floor(Math.min(x0, x1))))
  const top = Math.max(0, Math.min(size.height - 1, Math.floor(Math.min(y0, y1))))
  const right = Math.max(left + 1, Math.min(size.width, Math.ceil(Math.max(x0, x1))))
  const bottom = Math.max(top + 1, Math.min(size.height, Math.ceil(Math.max(y0, y1))))
  const cropWidth = Math.max(1, right - left)
  const cropHeight = Math.max(1, bottom - top)
  let cropped = image.crop({ x: left, y: top, width: cropWidth, height: cropHeight })
  const scale = Math.max(1, Math.min(2, Math.floor(1600 / Math.max(cropWidth, cropHeight)) || 1))
  if (scale > 1) {
    cropped = cropped.resize({
      width: cropWidth * scale,
      height: cropHeight * scale,
      quality: 'best'
    })
  }
  const png = cropped.toPNG()
  return formatImageResult(
    png.toString('base64'),
    'png',
    `Zoomed desktop region\n${JSON.stringify(
      {
        source: { x: left, y: top, width: cropWidth, height: cropHeight },
        scale,
        image: { width: cropWidth * scale, height: cropHeight * scale }
      },
      null,
      2
    )}`,
    {
      detail: 'high',
      width: cropWidth * scale,
      height: cropHeight * scale
    }
  )
}

async function waitWithObservation(agentInstance, args, signal) {
  const request = buildWaitRequest(args)
  const shouldLook = args.look !== false
  if (request.mode === 'watch') {
    const result = await agentInstance.waitForChange(request.seconds, { signal })
    if (!shouldLook) return JSON.stringify(result, null, 2)
    const observation = await agentInstance.observe({ format: 'jpeg', signal })
    const formatted = formatObserveResult(observation)
    if (formatted?.__anywhereToolResult === 'image') {
      formatted.display.text = `Desktop wait result\n${JSON.stringify({ wait: result, ...observeMetadata(observation) }, null, 2)}`
    }
    return formatted
  }
  const result = await agentInstance.runAction(sleepAction(request.seconds), {
    settle: true,
    look: shouldLook,
    signal
  })
  if (!shouldLook) return JSON.stringify(result, null, 2)
  return formatRunResult(result)
}

export async function invokeComputerUseTool(toolName, rawArgs = {}, signal = null) {
  const args = ensureArgObject(rawArgs)
  const agentInstance = getAgent()
  try {
    if (toolName === 'computer_status') {
      let health = null
      let error = ''
      try {
        health = await agentInstance.ensureStarted()
      } catch (startError) {
        error = formatAgentError(startError)
      }
      const status = await agentInstance.status()
      return JSON.stringify(
        {
          ...status,
          health,
          ...(error ? { error } : {}),
          tools: getComputerUseTools(process.platform).map((tool) => tool.name)
        },
        null,
        2
      )
    }

    if (toolName === 'computer_observe') {
      const observation = await agentInstance.observe({
        ...getObserveOptions(args),
        signal
      })
      return formatObserveResult(observation)
    }

    if (toolName === 'computer_zoom') {
      return await zoomScreenshot(agentInstance, args, signal)
    }

    if (toolName === 'computer_elements') {
      const observation = await agentInstance.observe({
        format: 'jpeg',
        width: 0,
        elements: true,
        signal
      })
      return formatObserveResult(observation, { includeImage: false })
    }

    if (toolName === 'computer_wait') {
      return await waitWithObservation(agentInstance, args, signal)
    }

    const capabilities = getPlatformCapabilities(process.platform)
    if (toolName === 'computer_open_with' && !capabilities.openWith) {
      return 'Error: 当前 Linux 后端不支持 open_with，请先打开应用再使用快捷键或界面操作。'
    }
    if (
      ['computer_press', 'computer_select', 'computer_set_value'].includes(toolName) &&
      !capabilities.elementActions
    ) {
      return 'Error: 当前平台不支持通过元素引用直接操作控件；请使用坐标点击。'
    }

    const action = buildActionForTool(toolName, args)
    const result = await agentInstance.runAction(action, {
      settle: true,
      look: true,
      signal
    })
    return formatRunResult(result)
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) {
      const abort = new Error('操作已取消。')
      abort.name = 'AbortError'
      throw abort
    }
    return `Error: ${formatAgentError(error)}`
  }
}

export function getComputerUseBinaryStatus(options = {}) {
  return resolveAgentBinary(options)
}

export { ComputerUseAgent }
