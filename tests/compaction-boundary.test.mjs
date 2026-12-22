import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtemp, rm, readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import vm from 'node:vm'
import * as store from '../main/core/conversationStore.js'
import {resolveSafeConversationMutationTarget} from '../render/window/utils/conversationMessageTarget.js'

const row = (role, id, content = id) => ({role, content, storageId: id, uiStorageId: 'ui-' + id})
const marker = {...row('compaction', 'checkpoint'), snapshotId: 'cut', summary: 'summary'}
const covered = [row('user', 'old', 'same'), row('assistant', 'work'),
  {...row('user', 'image'), origin: 'view_image'}, row('user', 'old2'), row('assistant', 'answer')]
const tail = [row('user', 'retained', 'same'), row('assistant', 'last')]
const ids = rows => rows.map(item => item.uiStorageId)

test('renderer anchors to the retained user, not the Nth UI user', async () => {
  const source = await readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')
  const code = source.slice(source.indexOf('const findAiWindowStartIndex ='), source.indexOf('const applyCascadeCompactStep ='))
  const full = [...covered, ...tail]
  const ui = [row('user', 'extra'), ...full]
  const split = vm.runInNewContext(code + '\nsplitAiWindowPrefixAndTail', {
    fullHistory: {value: full}, getOutermostCompactionIndexIn: () => -1,
    isUserAuthoredMessage: m => m.role === 'user' && !m.origin,
    resolveLiveConversationMutationTarget: i => resolveSafeConversationMutationTarget(full, ui, i)
  })
  assert.equal(ui[split(ui, covered.length).insertIndex].storageId, 'retained')
  ui.push({...tail[0]})
  assert.throws(() => split(ui, covered.length), /唯一定位/)
})

for (const direction of ['early', 'late']) {
  test(`legacy ${direction} checkpoint: read, page, save and restore without losing rows`, async () => {
    const dirPath = await mkdtemp(join(tmpdir(), 'anywhere-cut-'))
    try {
      const fullHistory = [...covered, marker, ...tail]
      const chat_show = [...covered, ...tail]
      chat_show.splice(direction === 'early' ? 0 : chat_show.length, 0, marker)
      const {descriptor} = await store.createConversation({dirPath, title: 'fixture', sessionData: {fullHistory, chat_show}})
      const options = {dirPath, conversationId: descriptor.conversationId, reference: descriptor.conversationId}
      const path = join(dirPath, descriptor.dbFile)
      const original = await readFile(path)
      const all = await store.openConversation({...options, activeOnly: false, pageSize: 0})
      assert.deepEqual(ids(all.sessionData.chat_show), ids(fullHistory))
      const active = await store.openConversation(options)
      assert.deepEqual(ids(active.sessionData.chat_show), ids([marker, ...tail]))
      const remote = []
      let beforeUiOrder = null
      do {
        const page = await store.loadRemoteConversationPage({...options, pageSize: 1, beforeUiOrder})
        remote.unshift(...page.messages.map(item => item.uiMessageId))
        beforeUiOrder = page.page.nextBeforeUiOrder
        assert.ok(remote.length <= 3)
      } while (beforeUiOrder)
      assert.deepEqual(remote, ids([marker, ...tail]))
      assert.deepEqual(await readFile(path), original)
      await store.saveConversationSnapshot({...options, sessionData: active.sessionData})
      const saved = await store.openConversation({...options, activeOnly: false, pageSize: 0})
      assert.deepEqual(ids(saved.sessionData.chat_show), ids(fullHistory))
      assert.deepEqual(saved.sessionData.fullHistory, all.sessionData.fullHistory)
      const restored = await store.restoreConversationCompaction({...options, snapshotId: 'cut', pageSize: 0})
      assert.deepEqual(ids(restored.sessionData.chat_show), ids([...covered, ...tail]))
    } finally { await rm(dirPath, {recursive: true, force: true}) }
  })
}
