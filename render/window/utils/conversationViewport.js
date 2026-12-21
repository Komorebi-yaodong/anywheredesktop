const OVERSCAN_PX = 650
const MAX_OVERSCAN_ROWS = 10

function estimatedHeight(message) {
  return message?.role === 'user' ? 130 : message?.role === 'compaction' ? 145 : 220
}

/** Only geometry and existing message references; no additional transcript copy. */
export function buildConversationLayout(entries, measured = new Map()) {
  let total = 0
  const positions = new Map()
  const rows = []
  for (const entry of entries) {
    const { message, index, viewportId, kind } = entry
    if (message?.role === 'system') continue
    const id = viewportId ?? message.id
    const height = measured.get(id) ?? (kind === 'work' && !entry.reply ? 96 : estimatedHeight(message))
    const row = { ...entry, id, index, message, top: total, height, position: rows.length }
    positions.set(id, row)
    if (kind === 'work' && entry.reply) positions.set(entry.reply.message.id, row)
    rows.push(row)
    total += height
  }
  return { rows, positions, total }
}

export function rowAt(layout, offset) {
  let start = 0
  let end = layout.rows.length
  while (start < end) {
    const mid = (start + end) >>> 1
    const row = layout.rows[mid]
    if (row.top + row.height <= offset) start = mid + 1
    else end = mid
  }
  return layout.rows[Math.min(start, layout.rows.length - 1)]
}

export function windowedConversationRows(layout, scrollTop, viewportHeight, pinned = []) {
  if (!layout.rows.length) return []
  const top = Math.max(0, scrollTop)
  const bottom = top + Math.max(1, viewportHeight)
  const first = rowAt(layout, top).position
  const last = rowAt(layout, bottom).position
  const start = Math.max(first - MAX_OVERSCAN_ROWS, rowAt(layout, top - OVERSCAN_PX).position)
  const end = Math.min(last + MAX_OVERSCAN_ROWS, rowAt(layout, bottom + OVERSCAN_PX).position)
  const byId = new Map(layout.rows.slice(start, end + 1).map((row) => [row.id, row]))
  for (const id of pinned) {
    const row = layout.positions.get(id)
    if (row) byId.set(row.id, row)
  }
  return [...byId.values()].sort((a, b) => a.position - b.position)
}

/** Preserve the visible row and its intra-row offset across measurements/prepends. */
export function preserveConversationAnchor(previous, next, scrollTop) {
  const anchor = rowAt(previous, scrollTop)
  const destination = anchor && next.positions.get(anchor.id)
  if (!destination || destination.message !== anchor.message) return scrollTop
  return Math.max(
    0,
    destination.top + Math.min(scrollTop - anchor.top, Math.max(0, destination.height - 1))
  )
}

export function hasInteractiveToolDetails(tool) {
  return tool?.approvalStatus === 'waiting' || tool?.approvalStatus === 'executing'
}

export function showConversationToolDetails(tool, openIds, autoApprove) {
  return openIds.has(tool.id) || (!autoApprove && hasInteractiveToolDetails(tool))
}
