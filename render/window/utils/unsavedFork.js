// Build an in-memory fork for a conversation that has no SQLite storage yet.
// It mirrors conversationStore.forkConversation's visible slice without writing a DB.
export function buildUnsavedForkSessionData({
  source = {}, history = [], chatShow = [], targetIndex = -1, target = null,
  title = '', ownerId = '', timestamp = new Date().toISOString(), clone = value => JSON.parse(JSON.stringify(value ?? null))
} = {}) {
  const ui = Array.isArray(chatShow) ? chatShow : [];
  const full = Array.isArray(history) ? history : [];
  const targetMessage = target || ui[targetIndex];
  if (!targetMessage || !['user', 'assistant'].includes(targetMessage.role) || !targetMessage.storageId) {
    throw new Error('conversation_fork_message_not_found');
  }
  const historyIndex = full.findIndex(message => message?.storageId === targetMessage.storageId);
  if (historyIndex < 0) throw new Error('conversation_fork_message_not_found');
  let end = historyIndex + 1;
  const callIds = new Set((full[historyIndex].tool_calls || []).map(call => call?.id).filter(Boolean));
  while (end < full.length && full[end]?.role === 'tool' && callIds.has(full[end]?.tool_call_id)) end += 1;
  const safeSource = clone(source);
  const fullHistory = clone(full.slice(0, end));
  const forkChatShow = clone(ui.slice(0, targetIndex + 1));
  const nextTitle = String(title || '临时会话').trim() || '临时会话';
  const compactArchives = (safeSource.compactArchives || []).filter(item => fullHistory.some(message => message?.role === 'compaction' && message.snapshotId === item?.id));
  return {
    title: nextTitle,
    sessionData: {
      ...safeSource,
      CODE: source.CODE || 'AI',
      fullHistory,
      chat_show: forkChatShow,
      history: [],
      conversationStorage: null,
      temporaryConversation: true,
      basic_msg: { code: source.CODE || 'AI', type: 'conversation', payload: '' },
      sessionMetadata: { ...(source.sessionMetadata || {}), title: nextTitle, createdAt: timestamp, updatedAt: timestamp },
      promptDraft: '',
      draftFileList: [],
      pendingAppendBuffer: [],
      pendingRemoteConfigPatch: null,
      taskList: [],
      subAgentTasks: [],
      subAgentDetails: {},
      compactArchives,
      conversationOwnerId: ownerId || source.conversationOwnerId || ''
    }
  };
}
