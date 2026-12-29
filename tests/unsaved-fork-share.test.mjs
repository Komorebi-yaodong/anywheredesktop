import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {reactive} from 'vue'
import {buildUnsavedForkSessionData} from '../render/window/utils/unsavedFork.js'
import * as store from '../main/core/conversationStore.js'

const message = (role, id, extra = {}) => ({role, storageId: id, content: id, ...extra})
const source = {
  CODE: 'AI',
  sessionMetadata: {title: '源会话'},
  fullHistory: [
    {role: 'system', content: 'rules'},
    message('user', 'u1'),
    message('assistant', 'a1', {tool_calls: [{id: 'call-1', function: {name: 'inspect'}}]}),
    message('tool', 't1', {tool_call_id: 'call-1'}),
    message('user', 'u2'),
    message('assistant', 'a2')
  ],
  chat_show: [message('user', 'u1'), message('assistant', 'a1'), message('user', 'u2'), message('assistant', 'a2')],
  compactArchives: [{id: 'keep'}, {id: 'drop'}],
  promptDraft: 'draft',
  pendingAppendBuffer: [{kind: 'input', text: 'queued'}]
}

test('unsaved fork copies current history and stays temporary', () => {
  const targetIndex = 1
  const {sessionData, title} = buildUnsavedForkSessionData({
    source, history: source.fullHistory, chatShow: source.chat_show,
    targetIndex, target: source.chat_show[targetIndex], title: 'fork-源会话',
    ownerId: 'owner-fork', timestamp: '2026-01-01T00:00:00.000Z'
  })
  assert.equal(title, 'fork-源会话')
  assert.equal(sessionData.temporaryConversation, true)
  assert.equal(sessionData.conversationStorage, null)
  assert.deepEqual(sessionData.fullHistory.map(item => item.storageId), [undefined, 'u1', 'a1', 't1'])
  assert.deepEqual(sessionData.chat_show.map(item => item.storageId), ['u1', 'a1'])
  assert.deepEqual(sessionData.pendingAppendBuffer, [])
  assert.equal(sessionData.promptDraft, '')
  assert.equal(sessionData.sessionMetadata.title, 'fork-源会话')
  assert.equal(sessionData.conversationOwnerId, 'owner-fork')
  assert.deepEqual(sessionData.compactArchives, [])
  const later = buildUnsavedForkSessionData({
    source, history: source.fullHistory, chatShow: source.chat_show,
    targetIndex: 2, target: source.chat_show[2], title: 'fork-源会话'
  })
  assert.deepEqual(later.sessionData.chat_show.map(item => item.storageId), ['u1', 'a1', 'u2'])
  assert.deepEqual(later.sessionData.fullHistory.map(item => item.storageId), [undefined, 'u1', 'a1', 't1', 'u2'])
})

test('share exports unsaved and saved conversations as readable SQLite files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-share-export-'))
  try {
    const unsavedTarget = path.join(root, 'unsaved.db')
    await store.exportConversationDatabase({sessionData: {...source, temporaryConversation: true}, targetPath: unsavedTarget})
    const unsavedDb = new DatabaseSync(unsavedTarget, {readOnly: true})
    try {
      assert.ok(unsavedDb.prepare('PRAGMA quick_check').get().quick_check === 'ok')
      assert.equal(unsavedDb.prepare('SELECT COUNT(*) AS count FROM messages').get().count, source.fullHistory.length)
    } finally { unsavedDb.close() }
    const created = await store.createConversation({dirPath: root, title: '已保存', sessionData: source})
    const savedTarget = path.join(root, 'saved.db')
    await store.exportConversationDatabase({dirPath: root, conversationId: created.descriptor.conversationId, targetPath: savedTarget})
    assert.ok((await fs.stat(savedTarget)).size > 0)
    const savedDb = new DatabaseSync(savedTarget, {readOnly: true})
    try { assert.equal(savedDb.prepare('SELECT COUNT(*) AS count FROM messages').get().count, source.fullHistory.length) }
    finally { savedDb.close() }
  } finally { await fs.rm(root, {recursive: true, force: true}) }
})

test('save menu keeps only action titles and exposes share', async () => {
  const app = await fs.readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')
  const start = app.indexOf('const saveOptions = [')
  const end = app.indexOf('const messageVNode', start)
  const menu = app.slice(start, end)
  assert.match(menu, /title: '分享会话'/)
  assert.doesNotMatch(menu, /description:/)
  assert.match(app, /const shareSession = async \(\) =>/)
  assert.match(app, /storageMode: 'temporary'/)
  assert.match(app, /if \(!remoteCommand && !storage\?\.conversationId\)/)
})

test('unsaved fork produces plain structured-clone-safe IPC data from reactive state', () => {
  const live = reactive({
    source: {CODE: 'AI', sessionMetadata: {title: '源会话'}, fullHistory: source.fullHistory, chat_show: source.chat_show},
    history: source.fullHistory, chatShow: source.chat_show
  })
  const {sessionData} = buildUnsavedForkSessionData({
    source: live.source, history: live.history, chatShow: live.chatShow,
    targetIndex: 2, target: live.chatShow[2], title: 'fork-源会话', ownerId: 'owner'
  })
  assert.doesNotThrow(() => structuredClone(sessionData))
  assert.doesNotThrow(() => structuredClone({sessionData, title: 'fork-源会话', storageMode: 'temporary', unsaved: true}))
})

test('save dialog groups destinations, centered exports and full-width sharing', async () => {
  const app = await fs.readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')
  const panel = await fs.readFile(new URL('../render/window/components/SaveOptions.vue', import.meta.url), 'utf8')
  assert.match(panel, /\.save-option-item \{[^}]*grid-column: span 2[^}]*justify-content: center/s)
  assert.match(panel, /\.save-option-item\.save \{[^}]*grid-column: span 3/s)
  assert.match(panel, /\.share \{ grid-column: 1 \/ -1/)
  assert.match(app, /\.save-options-dialog \.el-message-box__message \{[^}]*flex:\s*1 1 auto[^}]*width:\s*100%[^}]*\}/s)
  assert.match(panel, /\.save-options-list \{[^}]*width:\s*100%[^}]*\}/s)
})
