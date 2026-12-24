import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import * as store from '../main/core/conversationStore.js'

test('pruning retains ten restores and a sealed summary, with safe manual cleanup', async () => {
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'compact-retention-'))
  try {
    const image = n => `data:image/png;base64,${Buffer.alloc(5000, n).toString('base64')}`
    const fullHistory = [{role:'system', content:'rules'}]
    const compactArchives = []
    for (let n = 1; n <= 12; n++) {
      fullHistory.push({role:'user', content:`turn ${n}`, image:image(n)})
      fullHistory.push({role:'compaction', snapshotId:`s${n}`, content:`summary ${n}`, summary:`summary ${n}`})
      compactArchives.push({id:`s${n}`})
    }
    fullHistory.push({role:'user', content:'latest'})
    const sessionData = {fullHistory, chat_show:fullHistory.map((message,id) => ({...message,id})), compactArchives, draft:{nested:[image(1)]}}
    for (const manual of [false,true]) {
      const {descriptor, databasePath} = await store.createConversation({dirPath, title:'fixture', sessionData})
      const input = {dirPath, conversationId:descriptor.conversationId, expectedRevision:descriptor.revision, snapshotId:'s12', manual}
      await assert.rejects(store.pruneConversationCompaction({...input,expectedRevision:99}), /已更新/)
      const result = await store.pruneConversationCompaction(input)
      assert.equal(result.retainedIds.length, manual ? 0 : 10)
      const opened = await store.openConversation({dirPath,reference:input.conversationId,activeOnly:false,pageSize:0})
      for (const list of [opened.sessionData.fullHistory, opened.sessionData.chat_show]) {
        assert.equal(list[0].role,'system')
        assert.equal(list[1].snapshotId,manual ? 's12' : 's2')
        assert.equal(list[1].historyPruned,true)
        assert.equal(list.at(-1).content,'latest')
      }
      assert.equal(opened.sessionData.draft.nested[0],image(1))
      const db = new DatabaseSync(databasePath,{readOnly:true})
      try {
        assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get().n,manual ? 1 : 11)
        assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok')
      } finally { db.close() }
      for (const snapshotId of result.retainedIds) await store.restoreConversationCompaction({...input,snapshotId})
      await assert.rejects(store.restoreConversationCompaction(input),/无法还原/)
    }
  } finally { await fs.rm(dirPath,{recursive:true,force:true}) }
})
