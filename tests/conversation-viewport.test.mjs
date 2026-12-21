import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  buildConversationLayout,
  preserveConversationAnchor,
  rowAt,
  showConversationToolDetails,
  windowedConversationRows
} from '../render/window/utils/conversationViewport.js'

const entries = Array.from({ length: 10000 }, (_, index) => ({
  index,
  message: { id: `row-${index}`, role: index % 2 ? 'assistant' : 'user' }
}))
const layout = buildConversationLayout(entries)
assert.equal(layout.rows.length, 10000)
let peak = 0
for (let top = 0; top < layout.total; top += 17013) {
  const visible = windowedConversationRows(layout, top, 900, ['row-0', 'row-9999'])
  peak = Math.max(peak, visible.length)
  assert.ok(visible.some((row) => row === rowAt(layout, top)))
  assert.ok(visible.some((row) => row.id === 'row-0'))
  assert.ok(visible.some((row) => row.id === 'row-9999'))
  for (const row of visible) assert.equal(row.message, entries[row.index].message)
}
assert.ok(peak < 25, `Unexpected number of mounted rows: ${peak}`)
const position = layout.positions.get('row-5000').top + 11
const earlier = Array.from({ length: 200 }, (_, index) => ({
  index,
  message: { id: `old-${index}`, role: 'assistant' }
}))
const loaded = buildConversationLayout(
  [...earlier, ...entries],
  new Map([
    ['row-1', 600],
    ['row-4999', 66]
  ])
)
const anchored = preserveConversationAnchor(layout, loaded, position)
assert.equal(anchored, loaded.positions.get('row-5000').top + 11)
assert.equal(rowAt(loaded, anchored).id, 'row-5000')
assert.equal(
  preserveConversationAnchor(layout, buildConversationLayout(entries.slice(5001)), position),
  position
)
assert.equal(
  buildConversationLayout([{ index: 0, message: { id: 'sys', role: 'system' } }]).total,
  0
)
const done = { id: 'tool-fixture', approvalStatus: 'finished' }
assert.equal(showConversationToolDetails(done, new Set(), false), false)
assert.equal(showConversationToolDetails(done, new Set([done.id]), true), true)
assert.equal(
  showConversationToolDetails({ ...done, approvalStatus: 'waiting' }, new Set(), false),
  true
)
const app = await readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')
const message = await readFile(
  new URL('../render/window/components/ChatMessage.vue', import.meta.url),
  'utf8'
)
assert.match(app, /v-for="row in viewportRows" :key="row\.id" :ref="el => chatViewport\.setRow\(row\.id, el\)"/)
assert.match(app, /await scrollToMessageByIndex\(index\)/)
assert.match(app, /render\(null, source\)/)
assert.match(message, /v-if="isToolDetailsOpen\(toolCall\)" class="tool-call-details"/)
assert.match(app, /v-if="pendingChoice && hiddenChoiceId !== pendingChoice.id"\s+class="work-choice-dialog"/)
assert.match(app, /handleChoiceSubmit\(pendingChoice.id, payload\)/)
assert.doesNotMatch(message, /<ChoiceCard\s/)
console.log(
  `PASS 10,000 rows, at most ${peak} mounted with two pins; pagination anchor and tool detail guards`
)
