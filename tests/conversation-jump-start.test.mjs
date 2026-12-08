import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = (
  await readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')
).replaceAll('\r\n', '\n')
const slice = (start, end) => {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from)
  assert.ok(from >= 0 && to > from, start)
  return source.slice(from, to)
}
const ref = (value) => ({ value })
const page = (first, hasMore) => ({
  messages: [{ role: 'user', storageId: `canonical-${first}`, storageOrdinal: first }],
  uiMessages: [{ role: 'user', id: first, uiStorageId: `ui-${first}` }],
  loadedFromUiOrder: first,
  loadedFromOrdinal: first,
  hasMore
})
function fixture(read, { compacted = false, hideCompactedMessages = true } = {}) {
  const calls = [],
    warnings = [],
    visited = []
  const initial = page(40, true)
  if (compacted) initial.uiMessages[0].role = 'compaction'
  const port = {
    scrollTop: 5000,
    scrollHeight: 6000,
    clientHeight: 800,
    scrollTo({ top }) {
      this.scrollTop = top
    }
  }
  const chat = ref([{ role: 'system', id: 0 }, ...initial.uiMessages])
  const startPinned = ref(false)
  const context = vm.createContext({
    navigationScrollRequestId: 0,
    lastKnownChatScrollTop: 0,
    lastUserScrollIntentAt: 0,
    chatContainerRef: ref({ $el: port }),
    jumpingToConversationStart: startPinned,
    chat_show: chat,
    fullHistory: ref(initial.messages),
    conversationUiHidden: ref(false),
    isClosingWindow: ref(false),
    compactConfig: ref({ hideCompactedMessages }),
    currentConversationStorage: ref({
      conversationId: 'fixture-chat',
      dirPath: 'fixture-only',
      isPaged: true,
      hasMore: true,
      loadedFromUiOrder: 40,
      loadedFromOrdinal: 40,
      pageSize: 20
    }),
    chatViewport: {
      readScrollport() {
        visited.push(port.scrollTop)
      },
      layout: {
        get value() {
          const all = chat.value
            .map((message, index) => ({ message, index }))
            .filter(({ message }) => message.role !== 'system')
          const checkpoint = hideCompactedMessages
            ? all.findLastIndex(({ message }) => message.role === 'compaction')
            : -1
          return { rows: all.slice(Math.max(0, checkpoint)) }
        }
      }
    },
    window: {
      api: {
        loadConversationPage(input) {
          calls.push(input.beforeUiOrder)
          return read(input)
        }
      }
    },
    nextTick: async () => {},
    clearStickyScrollFrames() {},
    isForcingScroll: ref(false),
    isSticky: ref(true),
    isAtBottom: ref(true),
    focusedMessageIndex: ref(null),
    showScrollToBottomButton: ref(false),
    showDismissibleMessage: { warning: (text) => warnings.push(text) },
    console: { warn() {} }
  })
  vm.runInContext(
    [
      slice('const visibleHistoryStartsAtCompaction =', '// 强制滚动（点击按钮时）'),
      slice('const markUserScrollIntent =', '// 滚动监听：仅负责更新'),
      'Object.assign(globalThis, {scrollToTop, markUserScrollIntent, loadOlderConversationPage});'
    ].join('\n'),
    context
  )
  return { context, calls, warnings, visited, port }
}
const all = fixture(async ({ beforeUiOrder }) =>
  beforeUiOrder === 40 ? page(20, true) : page(1, false)
)
await all.context.scrollToTop()
assert.deepEqual(all.calls, [40, 20])
assert.deepEqual(
  Array.from(all.context.chat_show.value, (row) => row.id),
  [0, 1, 20, 40]
)
assert.equal(all.context.focusedMessageIndex.value, 1)
assert.equal(all.port.scrollTop, 0)
assert.equal(all.context.jumpingToConversationStart.value, false)
assert.ok(all.visited.every((top) => top === 0))

const hidden = fixture(
  async () => {
    throw Error('must not load hidden pages')
  },
  { compacted: true }
)
await hidden.context.scrollToTop()
assert.equal(hidden.calls.length, 0)
assert.equal(hidden.port.scrollTop, 0)
const shown = fixture(async () => page(1, false), { compacted: true, hideCompactedMessages: false })
await shown.context.scrollToTop()
assert.deepEqual(shown.calls, [40])

const stalled = fixture(async () => page(40, true))
await stalled.context.scrollToTop()
assert.deepEqual(stalled.calls, [40])
assert.equal(stalled.context.currentConversationStorage.value.hasMore, false)
const failed = fixture(async () => {
  throw Error('fixture failure')
})
await failed.context.scrollToTop()
assert.equal(failed.warnings.length, 1)
assert.equal(failed.context.jumpingToConversationStart.value, false)
assert.equal(
  failed.context.currentConversationStorage.value.hasMore,
  true,
  'a failed read must allow retry'
)

for (const replaceConversation of [false, true]) {
  let finish
  const delay = new Promise((resolve) => {
    finish = resolve
  })
  const f = fixture(() => delay)
  const sharedPage = f.context.loadOlderConversationPage()
  const jump = f.context.scrollToTop()
  await Promise.resolve()
  assert.deepEqual(f.calls, [40], 'button and scroll reuse the same in-flight page')
  if (replaceConversation) {
    f.context.currentConversationStorage.value = {
      conversationId: 'another-fixture-chat',
      dirPath: 'fixture-only'
    }
    f.context.chat_show.value = [{ role: 'user', id: 500 }]
  } else f.context.markUserScrollIntent()
  f.port.scrollTop = 125
  finish(page(20, true))
  await Promise.all([sharedPage, jump])
  assert.equal(f.calls.length, 1, 'interrupted jump cannot request the next page')
  assert.equal(f.port.scrollTop, 125, 'late reply cannot retake scroll ownership')
  assert.equal(f.context.jumpingToConversationStart.value, false)
  if (replaceConversation)
    assert.deepEqual(
      Array.from(f.context.chat_show.value, (row) => row.id),
      [500]
    )
}
console.log(
  'PASS jump to history start: multiple pages, compaction, shared reads, user cancellation, stale session, cursor stall, and retry'
)
