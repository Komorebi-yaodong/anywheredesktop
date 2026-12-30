import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import vm from 'node:vm'
import { computed, effectScope, nextTick, ref, watch } from 'vue'
import { pinyin } from 'pinyin-pro'

// Execute the real setup logic with synthetic data, without mounting Electron or reading user config.
const source = await fs.readFile(new URL('../render/quick/App.vue', import.meta.url), 'utf8')
const setup = source.match(/<script setup>([\s\S]*?)<\/script>/)?.[1]
assert.ok(setup, 'quick window setup must exist')
const scope = effectScope()
const context = vm.createContext({
  computed, nextTick, ref, watch, pinyin,
  onMounted() {},
  onBeforeUnmount() {},
  ElMessage: {},
  window: {},
  console
})
const state = scope.run(() => vm.runInContext(
  `${setup.replace(/^import .+$/gm, '')}\n;` +
  `({ currentConfig, queryText, selectedPromptKey, shouldShowSelection, candidateSections,
      selectedPrompt, attachment, quickMode, handleKeydown, refreshQuickConversations, openPrompt, agentResults, conversationResults, gridWrapRef })`,
  context
))
const opened = []
context.recordOpened = (prompt) => opened.push(prompt?.key ?? null)
vm.runInContext('openPrompt = recordOpened', context)

function keydown(key, isComposing = false) {
  state.handleKeydown({ key, isComposing, preventDefault() {} })
}

function assertFirstSelected() {
  const firstKey = state.candidateSections.value[0]?.key || ''
  assert.equal(state.selectedPromptKey.value, firstKey)
  assert.equal(state.selectedPrompt.value?.key || '', firstKey)
  assert.equal(state.shouldShowSelection.value, Boolean(firstKey))
}

try {
  state.currentConfig.value = {
    prompts: {
      Alpha: { type: 'general' },
      Beta: { type: 'general' },
      Gamma: { type: 'general' },
      Disabled: { type: 'general', enable: false }
    }
  }
  await nextTick()
  assertFirstSelected()
  assert.equal(state.selectedPromptKey.value, 'Alpha')

  // A name match must not reserve an extra row for unrelated Agents.
  state.queryText.value = 'Beta'
  assertFirstSelected() // Even immediate Enter must dispatch the new first item.
  await nextTick()
  assert.equal(state.agentResults.value.length, 1)
  assert.equal(state.candidateSections.value[0].key, 'Beta')
  assertFirstSelected()
  keydown('Enter')
  assert.equal(opened.at(-1), 'Beta')

  // Navigation must not invalidate the list or reset the user's manual selection.
  state.queryText.value = 'a'
  const rankedList = state.candidateSections.value
  keydown('ArrowRight')
  const manualKey = state.selectedPromptKey.value
  assert.notEqual(manualKey, rankedList[0].key)
  assert.equal(state.candidateSections.value, rankedList)
  await nextTick()
  assert.equal(state.selectedPromptKey.value, manualKey)
  keydown('Enter')
  assert.equal(opened.at(-1), manualKey)
  keydown('Enter', true)
  assert.equal(opened.length, 2, 'IME confirmation must not dispatch a prompt')

  state.queryText.value = 'Gamma'
  await nextTick()
  assert.equal(state.selectedPromptKey.value, 'Gamma')
  assertFirstSelected()
  state.queryText.value = ''
  await nextTick()
  assert.equal(state.selectedPromptKey.value, 'Alpha')
  assertFirstSelected()

  // Window initialization can explicitly select a prompt after applying its input payload.
  state.queryText.value = 'Beta'
  state.selectedPromptKey.value = 'Gamma'
  await nextTick()
  assert.equal(state.selectedPromptKey.value, 'Gamma', 'explicit init selection must not be overwritten later')
  state.queryText.value = 'Gamma'
  assertFirstSelected()

  // Attachment filtering can produce no candidates; stale selection must be cleared.
  state.attachment.value = { type: 'multiline-text', rawText: 'synthetic\nattachment' }
  state.queryText.value = 'no-matching-assistant'
  await nextTick()
  assert.equal(state.candidateSections.value.length, 0)
  assertFirstSelected()
  state.queryText.value = 'Beta'
  await nextTick()
  assert.equal(state.selectedPromptKey.value, 'Beta')
  assertFirstSelected()

  // Local titles and Agents use the same match quality before recency or usage.
  const chats = [
    { conversationId: 'old', title: 'Beta research', lastMessageAt: '2026-01-01' },
    { conversationId: 'recent', agentCode: 'Beta', title: 'Beta research', lastMessageAt: '2026-02-01' },
    { conversationId: 'substring', title: 'Notes Beta', lastMessageAt: '2026-04-01' },
    { conversationId: 'chinese', title: '智能助手', lastMessageAt: '2026-05-01' },
    ...Array.from({ length: 18 }, (_, i) => ({ conversationId: `extra-${i}`, title: `More ${i}`, lastMessageAt: '2026-06-01' }))
  ]
  const calls = []
  context.window.api = {
    listQuickConversations: async () => chats,
    openQuickConversation: async (...args) => calls.push(args),
    closeWindow: async name => calls.push(name)
  }
  await state.refreshQuickConversations()
  assert.equal(state.candidateSections.value.some(item => item.conversationId), false)
  state.attachment.value = { type: 'none' }
  state.queryText.value = ''
  assert.equal(state.conversationResults.value.length, 8)
  assert.equal(state.selectedPrompt.value.key, 'Alpha')
  assert.ok(state.agentResults.value.every(item => !item.conversationId))
  assert.ok(state.conversationResults.value.every(item => item.conversationId))
  state.gridWrapRef.value = { querySelector: selector => selector === '.active' ? null : selector, querySelectorAll: () => [] }
  context.window.getComputedStyle = grid => ({ gridTemplateColumns: grid === '.agent-grid' ? '112px 112px 112px 112px' : '232px 232px' })
  keydown('ArrowDown')
  assert.equal(state.selectedPrompt.value.key, state.conversationResults.value[0].key)
  keydown('ArrowDown')
  assert.equal(state.selectedPrompt.value.key, state.conversationResults.value[2].key)
  keydown('ArrowUp')
  keydown('ArrowUp')
  assert.equal(state.selectedPrompt.value.key, 'Alpha')
  keydown('ArrowLeft')
  assert.equal(state.selectedPrompt.value.key, state.conversationResults.value.at(-1).key)
  keydown('ArrowRight')
  assert.equal(state.selectedPrompt.value.key, 'Alpha')
  state.currentConfig.value.prompts.Beta.icon = 'fixture.png'
  state.queryText.value = 'bEtA'
  assert.equal(state.agentResults.value.length, 1)
  assert.equal(state.conversationResults.value.length, 3)
  assert.equal(state.conversationResults.value[0].agentName, 'Beta')
  assert.equal(state.conversationResults.value[0].iconUrl, 'fixture.png')
  assert.equal(state.conversationResults.value[1].agentName, '默认智能体')
  assert.equal(state.conversationResults.value[1].iconUrl, '')
  assert.deepEqual(Array.from(state.candidateSections.value.slice(0, 4), item => item.conversationId || item.key),
    ['Beta', 'recent', 'old', 'substring'])
  state.queryText.value = 'beta research'
  assert.equal(state.selectedPrompt.value.conversationId, 'recent')
  keydown('ArrowRight')
  assert.equal(state.selectedPrompt.value.conversationId, 'old')
  await state.openPrompt(state.selectedPrompt.value)
  assert.deepEqual(calls, [['old'], 'quick'], 'Search terms must never be sent as messages')
  state.queryText.value = 'znzs'
  assert.equal(state.selectedPrompt.value.conversationId, 'chinese')
  assert.equal(state.agentResults.value.length, 0)
  state.queryText.value = 'unmatched'
  assert.equal(state.candidateSections.value.some(item => item.conversationId), false)
  assert.ok(state.agentResults.value.length > 0, 'Free-text dispatch still needs eligible Agents')
  state.queryText.value = 'a'
  const refreshing = state.refreshQuickConversations()
  keydown('ArrowRight')
  const chosen = state.selectedPromptKey.value
  await refreshing
  assert.equal(state.selectedPromptKey.value, chosen, 'Late local results must not steal manual selection')
  state.queryText.value = 'beta research'
  assert.equal(state.selectedPrompt.value.conversationId, 'recent')

  // Append-only routing must not acquire a helper selection as the list changes.
  state.quickMode.value = 'append-only'
  state.selectedPromptKey.value = ''
  state.shouldShowSelection.value = false
  state.queryText.value = 'Gamma'
  await nextTick()
  assert.equal(state.selectedPromptKey.value, '')
  assert.equal(state.shouldShowSelection.value, false)

  console.log('Quick selection regression passed: reorder, Enter, navigation, clear, empty list, IME, append-only')
} finally {
  scope.stop()
}
