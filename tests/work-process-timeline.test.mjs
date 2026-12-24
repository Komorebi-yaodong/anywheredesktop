import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTurnRows, projectWorkProcess, workProcessHeading } from '../render/window/utils/workProcess.mjs'
import { buildConversationLayout } from '../render/window/utils/conversationViewport.js'

function view(messages, active) {
  return projectWorkProcess(messages.map((message, index) => ({ message: Object.freeze(message), index })), active)
}
const user = (id, extra = {}) => ({ id, role: 'user', content: 'hello', ...extra })
const ai = (id, extra = {}) => ({ id, role: 'assistant', content: 'body', ...extra })
const tool = (id, extra = {}) => ai(id, { tool_calls: [{ id: 't1', name: 'inspect', approvalStatus: 'finished' }], ...extra })

test('tool calls, synthetic user media, and compaction keep order, exact IDs, roles and source indices', () => {
  const input = [user(1), tool(2), user(3, { origin: 'view_image' }), user(4, { origin: 'view_pdf' }), { id: 5, role: 'compaction' }, ai(6)]
  const result = view(input)
  assert.deepEqual(result.rows.map(row => row.kind), ['message', 'work', 'message'])
  assert.deepEqual(result.rows[1].items.map(row => row.index), [1, 2, 3, 4])
  assert.ok(result.rows[1].items.every(row => row.message === input[row.index]))
  assert.deepEqual([...result.parents], [[2, 'work:2'], [3, 'work:2'], [4, 'work:2'], [5, 'work:2']])
  const layout = buildConversationLayout(result.rows)
  assert.equal(layout.positions.get('work:2').index, 1)
  assert.equal(layout.positions.get(6).index, 5)
})

test('an interrupted draft has no final and an ordinary uploaded file still starts a new round', () => {
  const result = view([user(1), ai(2, { status: 'cancelled' }), user(3, { content: [{ type: 'input_file' }] }), tool(4), ai(5, { answerStage: 'final' })])
  assert.deepEqual(result.rows.map(row => [row.kind, row.message.id]), [
    ['message', 1], ['work', 2], ['message', 3], ['work', 4], ['message', 5],
  ])
})

test('reasoning references the same source but does not capture navigation away from the final body', () => {
  const final = ai(3, { answerStage: 'final', reasoning_content: 'provider summary', startTime: 6000, responseStartedAt: 12500, endTime: 18000 })
  const result = view([user(1), tool(2, { startTime: 5000 }), final])
  assert.equal(result.rows[1].items[1].message, final)
  assert.equal(result.rows[1].items[1].mode, 'reasoning')
  assert.equal(result.rows[2].hideReasoning, true)
  assert.equal(result.parents.has(3), false)
  assert.deepEqual(workProcessHeading(result.rows[1], null, 99), { text: '工作了', active: false, elapsed: '7 秒' })
})

test('the active stream title reflects thinking, text, approval and tool phases without inventing historic timings', () => {
  const heading = (message, active = true) => workProcessHeading(view([message], active ? message.id : null).rows[0], active ? message.id : null, 5100)
  assert.deepEqual(heading(ai(1, { status: 'thinking', content: '', startTime: 1000 })), { text: '正在思考', active: true, elapsed: '4 秒' })
  assert.equal(view([ai(1)], 1).rows[0].kind, 'message')
  assert.equal(heading(ai(1, { streamToolName: 'inspect' })).text, '调用 inspect')
  assert.equal(heading(tool(1, { tool_calls: [{ approvalStatus: 'choosing' }] })).text, '等待你的选择')
  assert.equal(heading(tool(1, { startTime: 1000 }), false).elapsed, '')
})

test('terminal assistant errors stay in the visible body instead of the collapsed work process', () => {
  const failure = ai(2, { status: 'error', answerStage: 'process', content: '发生错误: HTTP 429 Too Many Requests' })
  const standalone = view([user(1), failure])
  assert.deepEqual(standalone.rows.map(row => [row.kind, row.message.id]), [['message', 1], ['message', 2]])
  assert.equal(standalone.rows[1].message, failure)

  const afterTool = view([user(1), tool(2), failure])
  assert.deepEqual(afterTool.rows.map(row => row.kind), ['message', 'work', 'message'])
  const turns = buildTurnRows(afterTool.rows)
  assert.equal(turns[1].reply.message, failure)
  assert.equal(turns[1].items[0].message, afterTool.rows[1].items[0].message)
})

test('elapsed work does not guess start when the first historical entry lacks a clock', () => {
  const noStart = view([tool(1), tool(2, { startTime: 2000, endTime: 5000 })]).rows[0]
  assert.equal(workProcessHeading(noStart, null, 9999).elapsed, '')
  const mediaTail = view([tool(1, { startTime: 2000, endTime: 5000 }), user(2, { origin: 'view_image' }), user(3)]).rows[0]
  assert.equal(workProcessHeading(mediaTail, null, 9999).elapsed, '3 秒')
})

test('interjected cancellation keeps elapsed work and latest context usage without a cancel notice', () => {
  const interrupted = ai(2, {status: 'cancelled', interjected: true, startTime: 1000, endTime: 4000, tokenUsage: {prompt_tokens: 153000, completion_tokens: 44}})
  const result = view([user(1), interrupted])
  assert.equal(workProcessHeading(result.rows[1], null, 9999).text, '工作了')
  assert.equal(workProcessHeading(result.rows[1], null, 9999).elapsed, '3 秒')
  assert.equal(buildTurnRows(result.rows)[1].tokenUsage.prompt_tokens, 153000)
})

test('unified worked duration includes hours and interrupted legacy timestamp clocks', () => {
  const timed = ai(1, {status: 'cancelled', interjected: true, timestamp: '2026-12-10 01:14:00', completedTimestamp: '2026-12-10 01:31:10'})
  const result = view([user(0), timed])
  assert.deepEqual(workProcessHeading(result.rows[1], null, 0), { text: '工作了', active: false, elapsed: '17 分 10 秒' })
  const long = view([tool(1, {startTime: 1000, endTime: 3723000})]).rows[0]
  assert.equal(workProcessHeading(long, null, 0).elapsed, '1 小时 2 分 2 秒')
})

test('active content stays in the body until a tool call moves it into work', () => {
  const content = ai(1, { answerStage: 'process', content: 'draft answer' })
  assert.equal(view([content], 1).rows[0].kind, 'message')
  assert.equal(view([{ ...content, streamHasToolCall: true }], 1).rows[0].kind, 'work')
  assert.equal(view([{ ...content, streamToolName: 'inspect' }], 1).rows[0].kind, 'work')
  assert.equal(view([{ ...content, tool_calls: [{ id: 't1', name: 'inspect' }] }], 1).rows[0].kind, 'work')
})
