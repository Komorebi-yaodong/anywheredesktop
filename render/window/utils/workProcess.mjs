// A view over the existing transcript, never an input to the model or to persistence.
export function isToolAttachment(message) {
  return message?.role === 'user' && ['view_image', 'view_pdf'].includes(message.origin)
}

function numericTime(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim().replace(' ', 'T'))
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

function hasText(message) {
  const content = message?.content
  return typeof content === 'string' ? !!content.trim() : Array.isArray(content) && content.some(part =>
    part?.type !== 'text' || !!part?.text?.trim())
}

export function projectWorkProcess(entries, activeId) {
  const rows = []
  const parents = new Map()
  let group = null
  function add(entry, mode = 'process') {
    if (!group) {
      group = { ...entry, viewportId: 'work:' + entry.message.id, kind: 'work', items: [] }
      rows.push(group)
    }
    if (group.items.length === 0) group.startedAt = numericTime(entry.message.startTime ?? entry.message.timestamp)
    group.items.push({ ...entry, mode })
    const endedAt = numericTime(entry.message.endTime ?? entry.message.completedTimestamp)
    if (endedAt !== null) group.endedAt = Math.max(group.endedAt ?? 0, endedAt)
    if (mode !== 'reasoning') parents.set(entry.message.id, group.viewportId)
  }
  for (const entry of entries) {
    const { message } = entry
    if (!message || message.role === 'system') continue
    if (isToolAttachment(message) || ['compaction', 'tool'].includes(message.role)) {
      add(entry)
      continue
    }
    if (message.role === 'assistant') {
      const hasTools = Boolean(message.tool_calls?.length || message.streamToolName || message.streamHasToolCall)
      const activeStreamingBody = message.id === activeId && hasText(message) && !hasTools &&
        !['cancelled', 'error', 'preparing', 'requesting', 'compacting', 'retrying'].includes(message.status)
      // Request failures are terminal assistant bodies, not a reason to hide the
      // error text inside the collapsed work process. Tool-call rows still belong
      // to work so their arguments/results keep their lifecycle and placement.
      const errorBody = message.status === 'error' && hasText(message) && !hasTools
      const final = !hasTools && hasText(message) && (message.answerStage === 'final' || activeStreamingBody || errorBody ||
        (!message.answerStage && message.id !== activeId &&
        !['cancelled', 'error', 'thinking', 'preparing', 'requesting', 'waiting-output', 'compacting', 'retrying'].includes(message.status)))
      if (!final) {
        add(entry)
        continue
      }
      const hasReasoning = typeof message.reasoning_content === 'string' && !!message.reasoning_content.trim()
      if (hasReasoning) add(entry, 'reasoning')
      if (group) group.finalStart = hasReasoning
        ? numericTime(message.responseStartedAt) ?? numericTime(message.endTime) ?? numericTime(message.completedTimestamp)
        : numericTime(message.startTime ?? message.timestamp)
      group = null
      rows.push({ ...entry, kind: 'message', hideReasoning: hasReasoning })
      continue
    }
    group = null
    rows.push({ ...entry, kind: 'message' })
  }
  return { rows, parents }
}

// Join adjacent presentation rows only. The final keeps its own source and
// remains visible and navigable while the preceding activity is folded.
export function buildTurnRows(rows) {
  const turns = []
  for (const row of rows) {
    const previous = turns.at(-1)
    if (previous?.kind === 'work' && !previous.reply && row.kind === 'message' && row.message.role === 'assistant') {
      previous.reply = row
      previous.tokenUsage = row.message?.tokenUsage || previous.tokenUsage
    } else if (row.kind === 'work') {
      const identity = row.items.find(item => item.message.role === 'assistant')?.message || row.message
      const tokenUsage = [...row.items].reverse().find(item => item.message?.tokenUsage)?.message.tokenUsage
      turns.push({ ...row, identity, tokenUsage })
    } else {
      turns.push({ ...row, reply: row, tokenUsage: row.message?.tokenUsage })
    }
  }
  return turns
}

export function workProcessHeading(row, activeId, now) {
  const last = row.items.at(-1)?.message
  const active = activeId != null && last?.id === activeId && last.answerStage !== 'final'
  const status = last?.status
  const tools = last?.tool_calls || []
  const tool = [...tools].reverse().find(({ approvalStatus }) =>
    ['choosing', 'waiting', 'approved', 'executing'].includes(approvalStatus)) || tools.at(-1)
  let text = '工作过程'
  if (active) {
    if (tool?.approvalStatus === 'choosing') text = '等待你的选择'
    else if (tool?.approvalStatus === 'waiting') text = '等待批准 ' + tool.name
    else if (tool?.name || last?.streamToolName) text = '调用 ' + (tool?.name || last.streamToolName)
    else if (status === 'thinking' || (!hasText(last) && last.reasoning_content)) text = '正在思考'
    else if (hasText(last)) text = typeof last.content === 'string' ? last.content :
      last.content.filter(part => part?.type === 'text').map(part => part.text).join(' ') || '正在回复'
    else if (status === 'compacting') text = '正在压缩上下文'
    else text = '正在处理'
  } else if (status === 'error') text = '执行出错'
  else if (status === 'cancelled' && !last?.interjected) text = '已中断'
  else if (row.items.length === 1 && last?.role === 'compaction') text = '上下文压缩'
  const start = row.startedAt ?? null
  const end = active ? now : row.finalStart ?? row.endedAt ?? null
  const seconds = start !== null && end !== null && end >= start ? Math.floor((end - start) / 1000) : null
  const elapsed = seconds === null ? '' : seconds >= 3600
    ? Math.floor(seconds / 3600) + ' 小时 ' + Math.floor(seconds % 3600 / 60) + ' 分 ' + seconds % 60 + ' 秒'
    : seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒' : seconds + ' 秒'
  if (!active && elapsed && !(row.items.length === 1 && last?.role === 'compaction')) text = '工作了'
  return { text: text.slice(0, 320).replace(/\s+/g, ' ').trim(), active, elapsed }
}
