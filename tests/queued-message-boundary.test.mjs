import assert from 'node:assert/strict'
import test from 'node:test'
import {readFile} from 'node:fs/promises'
import vm from 'node:vm'
import {ref} from 'vue'

const source = (await readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')).replace(/\r\n/g, '\n')
const between = (start, end) => {
  const offset = source.indexOf(start)
  const limit = source.indexOf(end, offset + start.length)
  assert.ok(offset >= 0 && limit > offset, start)
  return source.slice(offset, limit)
}

test('submitting during work queues a follow-up without cancelling the active request', () => {
  const submit = between('const handleSubmit = () => {', 'const handleCancel = () => {')
  assert.doesNotMatch(submit, /cancelAskAI|canInterruptAssistantTurn/)
  const events = []
  const pending = ref([])
  const prompt = ref('follow-up')
  const files = ref([])
  const context = vm.createContext({
    pendingDraftAttachments: ref(0), ensureLocalConversationWriteAccess: () => true,
    compacting: ref(false), loading: ref(true), isPreparingSend: ref(false),
    enqueueInputToBuffer: () => { pending.value.push({text: prompt.value}); prompt.value = ''; return true },
    showDismissibleMessage: {info: text => events.push(text)}, askAI: () => events.push('ask')
  })
  vm.runInContext(submit + '\nhandleSubmit()', context)
  assert.deepEqual(pending.value, [{text: 'follow-up'}])
  assert.equal(events.some(text => text.includes('本轮结束后发送')), true)
  assert.equal(events.includes('ask'), false)
})

test('interjected empty cancellation does not append a blank assistant history row', () => {
  const code = between('const normalizeAssistantMessageContent =', 'const ensureAssistantTerminalBubble =') +
    between('const finalizeCancelledAssistantTurn =', '// view_image results become')
  const history = ref([])
  const ui = ref([{id: 1, storageId: 'assistant-1', role: 'assistant', content: [], reasoning_content: '', tool_calls: []}])
  const context = vm.createContext({
    chat_show: ui, fullHistory: history, activeAssistantTurnMeta: null,
    ensureAssistantTerminalBubble: () => 0, findAssistantTurnBubbleIndex: () => 0,
    appendFullHistory: (...messages) => history.value.push(...messages),
    buildMissingToolAbortMessages: () => [], createConversationStorageId: () => 'generated',
    ASSISTANT_CANCELLED_NOTICE_MARKDOWN: '\n\n> cancelled'
  })
  const finalize = vm.runInContext(code + '\nfinalizeCancelledAssistantTurn', context)
  finalize({assistantMessageId: 1, interjected: true, cancellationRecorded: false})
  assert.deepEqual(history.value, [])
  assert.deepEqual(ui.value, [])
  ui.value = [{id: 2, storageId: 'assistant-2', role: 'assistant', content: [{type: 'text', text: 'partial'}], reasoning_content: '', tool_calls: []}]
  finalize({assistantMessageId: 2, interjected: true, cancellationRecorded: false})
  assert.equal(history.value.length, 1)
  assert.equal(history.value[0].content[0].text, 'partial')
})

test('local and cloud save dialogs no longer show a .json suffix', () => {
  const cloud = between('const saveSessionToCloud = async () => {', 'const saveSessionAsMarkdown = async () => {')
  const local = between('const saveSessionAsJson = async () => {', 'const saveSessionAsImage = async () => {')
  for (const dialog of [cloud, local]) {
    assert.doesNotMatch(dialog, /input-suffix-display' \}, '\.json'/)
    assert.match(dialog, /placeholder: '会话名称'/)
  }
  assert.match(local, /text: '请输入会话名称。'/)
})
