import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { buildRuntimeInstructions as rules, withRuntimeInstructions as project } from '../shared/prompts/runtime.js'
import { DEFAULT_COMPACT_PROMPT, DEFAULT_SUMMARY_PREFIX, buildNamingInstructions, buildScheduledMessage, WORKER_ROLE, WORKER_LIMIT } from '../shared/prompts/tasks.js'
import { upgradeFactoryCompactPrompts } from '../main/core/compact.js'
import { normalizeToolCallHistory } from '../main/core/message_normalize.js'

const fixed = { now: new Date('2026-01-01T15:30:00Z'), timezone: 'Asia/Tokyo', platform: 'Windows' }
const history = Object.freeze([Object.freeze({ role: 'system', content: '我的规则\n## Tool Use Rules' }), Object.freeze({ role: 'user', content: '整理笔记' })])
const read = f => readFile(new URL(f, import.meta.url), 'utf8')
function section(src, start, end) {
  const a = src.indexOf(start), b = src.indexOf(end, a + start.length)
  assert.ok(a >= 0 && b > a, start)
  return src.slice(a, b)
}

test('ordinary chat is unchanged; request projections preserve even a user heading that matches old defaults', () => {
  assert.equal(rules(fixed), '')
  assert.equal(project(history, ''), history)
  const r = rules({ ...fixed, count: 1 })
  assert.equal(r, rules({ ...fixed, now: new Date('2026-01-02T16:45:00Z'), timezone: 'UTC', count: 1 }))
  assert.doesNotMatch(r, /Local time|current time|\d{2}:\d{2}/)
  const next = project(history, r)
  assert.equal(history[0].content, '我的规则\n## Tool Use Rules')
  assert.equal(next[0].content, history[0].content + '\n\n' + r)
  assert.deepEqual(project(history, r), next)
  assert.deepEqual(project(history.slice(1), r).map(m => m.role), ['system','user'])
})
test('auto, manual and worker describe different real approval paths', () => {
  const r = mode => rules({ ...fixed, count: 1, approval: mode })
  assert.match(r('auto'), /automatically approved for this turn/)
  assert.match(r('auto'), /no app-wide authorized working directory/i)
  assert.match(r('manual'), /Manual tool approval/)
  assert.doesNotMatch(r('manual'), /automatically approved/)
  assert.match(r('worker'), /cannot ask the user interactively/)
  assert.doesNotMatch(r('worker'), /automatically approved/)
})
test('memory/delegation modules exist only when their explicit capabilities do', () => {
  assert.doesNotMatch(rules({ ...fixed, count: 1 }), /## (Memory|Delegation)/)
  assert.match(rules({ ...fixed, count: 2, builtins: ['builtin_memory'] }), /## Memory/)
  assert.match(rules({ ...fixed, count: 2, builtins: ['sub_agent'] }), /## Delegation/)
  assert.equal(rules({ ...fixed, count: 0, builtins: ['sub_agent'] }), '')
})
test('one generated projection goes through actual provider role converters', async () => {
  const src = await read('../main/core/chat.js'), ant = await read('../main/core/anthropic.js')
  const helperSrc = section(src, 'function shouldIncludeAssistantReasoningContent', 'export async function createChatCompletion')
  const { cc, res } = vm.runInNewContext(helperSrc + '\n;({cc:normalizeMessagesForChatCompletions, res:convertMessagesToResponsesInput})', { normalizeToolCallHistory })
  const toAnthropic = vm.runInNewContext(section(ant, 'function buildAnthropicImageBlock', 'function convertToolsToAnthropic') + '\n;convertMessagesToAnthropic')
  const messages = project(history, rules({ ...fixed, count: 1 }))
  assert.equal(cc(messages)[0].role, 'system')
  const items = res(messages); assert.equal(items[0].role, 'developer')
  assert.equal(items[0].content[0].text, messages[0].content)
  const claude = toAnthropic(messages); assert.equal(claude.system, messages[0].content)
  assert.equal(claude.messages[0].role, 'user')
})
test('naming payload minimizes model input, without copying agent system text', async () => {
  const src = await read('../render/window/App.vue')
  const parts = section(src, 'const takeLastTextChars =', 'const buildAutoNamingUserContent =')
  const block = section(src, 'const buildAutoNamingUserContent =', '\n};') + '\n};'
  const build = vm.runInNewContext(parts + '\n' + block + '\n;buildAutoNamingUserContent', {AUTO_NAMING_MAX_TEXT_CHARS: 1000, AUTO_NAMING_MAX_IMAGES: 1})
  const img = {type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}
  assert.equal(build({content:'hello'}), 'hello')
  const mixed = build({content:[{type:'text',text:'notes'}, {type:'file',file:{filename:'C:\\demo\\report.txt'}}, img]})
  assert.match(mixed, /report\.txt/); assert.doesNotMatch(mixed, /C:|base64|系统提示/)
  assert.equal(build({content:[img,img]}).length, 1)
  assert.match(buildNamingInstructions('zh-CN',16), /16 tokens/)
})
test('visible skill names, schema and integer worker budget stay in agreement', async () => {
  const src = await read('../main/core/skill.js')
  const generate = vm.runInNewContext(section(src, 'export function generateSkillToolDefinition', 'export async function resolveSkillInvocation').replace('export function','function') + '\n;generateSkillToolDefinition')
  const skill = {name:'demo',description:'Summarize notes.'}
  assert.equal(generate([{...skill,disabled:true}],''), null)
  const f = generate([skill,{...skill,name:'hidden',disabled:true}],'/examples').function
  assert.deepEqual([...f.parameters.properties.skill.enum], ['demo'])
  assert.doesNotMatch(f.description, /hidden/)
  assert.equal(f.parameters.properties.custom_steps.type, 'integer')
  assert.equal(f.parameters.properties.custom_steps.maximum, 100)
  assert.ok(f.parameters.properties.planning_level.enum.includes('custom'))
})
test('checkpoint is history; exact-custom config is preserved; scheduling retains literal input', () => {
  assert.match(DEFAULT_COMPACT_PROMPT, /uncertain side effects/)
  assert.match(DEFAULT_SUMMARY_PREFIX, /not a new user request/)
  const custom = {compactPrompt:'我自定义的指令',summaryPrefix:'摘要:',keepRecentRounds:1}
  assert.deepEqual(upgradeFactoryCompactPrompts(custom), custom)
  const legacyPrefix = 'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:'
  assert.equal(upgradeFactoryCompactPrompts({summaryPrefix:legacyPrefix}).summaryPrefix, DEFAULT_SUMMARY_PREFIX)
  assert.equal(upgradeFactoryCompactPrompts({summaryPrefix:'X'+legacyPrefix.slice(1)}).summaryPrefix,'X'+legacyPrefix.slice(1))
  assert.match(buildScheduledMessage('保留 $& {{x}}','2026-01-01'), /保留 \$& \{\{x\}\}/)
  assert.match(WORKER_ROLE,/explicitly granted tools/); assert.match(WORKER_LIMIT,/Do not call tools/)
})
