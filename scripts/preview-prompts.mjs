// Offline sample: no Electron, provider, database, filesystem scan or tool execution.
import { buildRuntimeInstructions } from '../shared/prompts/runtime.js'
import { DEFAULT_COMPACT_PROMPT, DEFAULT_SUMMARY_PREFIX, buildNamingInstructions, buildScheduledMessage, WORKER_ROLE, WORKER_LIMIT } from '../shared/prompts/tasks.js'

const example = { now: new Date('2026-01-01T15:30:00Z'), timezone: 'Asia/Tokyo', platform: 'Windows' }
const preview = [
  ['普通对话，无工具', buildRuntimeInstructions({ ...example, count: 0 }) || '（不附加运行时提示词）'],
  ['默认自动批准，有工具', buildRuntimeInstructions({ ...example, count: 1 })],
  ['手动审批，已启用内置记忆和子代理', buildRuntimeInstructions({ ...example, approval: 'manual', count: 2, builtins: ['builtin_memory', 'sub_agent'] })],
  ['后台子代理，有一项非记忆工具', [WORKER_ROLE, buildRuntimeInstructions({ ...example, approval: 'worker', count: 1 })].join('\n\n')],
  ['后台子代理，步数耗尽', WORKER_LIMIT],
  ['默认压缩指令', DEFAULT_COMPACT_PROMPT],
  ['摘要恢复前缀', DEFAULT_SUMMARY_PREFIX],
  ['自动命名系统提示', buildNamingInstructions('zh-CN', 16)],
  ['定时请求示例', buildScheduledMessage('整理今日会议纪要', '2026-01-02 00:30:00')]
]
console.log('# 运行时提示词预览\n\n下方为真实构造器在固定 Windows / 东京时间样例下的输出，不是一次真实对话。\n')
for (const [title, body] of preview) console.log('## ' + title + '\n\n\x60\x60\x60text\n' + body + '\n\x60\x60\x60\n')
