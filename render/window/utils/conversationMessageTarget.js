import { hasLocalAttachmentPathContext, matchesLocalAttachmentProjection, normalizeRenderableContent } from '../../../packages/conversation-core/messageLinkContent.js';

export function createRenderableMutationSignature(message = {}) {
  if (!message || !['user', 'assistant'].includes(message.role)) return '';
  return JSON.stringify({
    role: message.role,
    content: normalizeRenderableContent(message.content)
  });
}

function hasAssistantToolCalls(message = {}) {
  return (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0)
    || (Array.isArray(message?.toolCalls) && message.toolCalls.length > 0);
}

function hasMatchingToolCallIdentity(left = {}, right = {}) {
  if (!hasAssistantToolCalls(left) && !hasAssistantToolCalls(right)) return true;
  const leftIds = getVerifiedToolCallIds(left);
  const rightIds = getVerifiedToolCallIds(right);
  return Boolean(leftIds && rightIds && leftIds.length === rightIds.length
    && leftIds.every((id, index) => id === rightIds[index]));
}

function matchesMutationIdentity(ui, candidate, uiSignature = createRenderableMutationSignature(ui)) {
  if (!uiSignature || ui?.role !== candidate?.role || !hasMatchingToolCallIdentity(ui, candidate)) return false;
  return uiSignature === createRenderableMutationSignature(candidate)
    || (ui.role === 'user' && matchesLocalAttachmentProjection(ui.content, candidate.content));
}

function isSafeEmptyAssistantTerminal(message = {}) {
  const hasToolCalls = hasAssistantToolCalls(message);
  return message?.role === 'assistant'
    && normalizeRenderableContent(message?.content) === null
    && !hasToolCalls
    && !message?.tool_call_id
    && !message?.toolCallId
    && !message?.sourceToolCallId;
}

function getVerifiedToolCallIds(message = {}) {
  const toolCalls = Array.isArray(message?.tool_calls)
    ? message.tool_calls
    : (Array.isArray(message?.toolCalls) ? message.toolCalls : null);
  if (!toolCalls?.length) return null;
  const ids = toolCalls.map((call) => (typeof call?.id === 'string' ? call.id.trim() : ''));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) return null;
  return ids.sort();
}

function isVerifiedEmptyAssistantToolCallTurn(uiMessage = {}, candidate = {}) {
  if (uiMessage?.role !== 'assistant' || candidate?.role !== 'assistant') return false;
  if (normalizeRenderableContent(uiMessage?.content) !== null || normalizeRenderableContent(candidate?.content) !== null) return false;
  if (uiMessage?.tool_call_id || uiMessage?.toolCallId || uiMessage?.sourceToolCallId
    || candidate?.tool_call_id || candidate?.toolCallId || candidate?.sourceToolCallId) return false;
  const uiIds = getVerifiedToolCallIds(uiMessage);
  const candidateIds = getVerifiedToolCallIds(candidate);
  return Boolean(uiIds && candidateIds && uiIds.length === candidateIds.length
    && uiIds.every((id, index) => id === candidateIds[index]));
}

function isEmptyRenderableMutation(message = {}) {
  return ['user', 'assistant'].includes(message?.role)
    && normalizeRenderableContent(message?.content) === null;
}

function findCompactionIndex(fullHistory, uiMessage) {
  const snapshotId = typeof uiMessage?.snapshotId === 'string' && uiMessage.snapshotId
    ? uiMessage.snapshotId
    : (typeof uiMessage?.id === 'string' ? uiMessage.id : '');
  if (!snapshotId) return -1;
  return fullHistory.findIndex((message) => (
    message?.role === 'compaction'
    && (message?.snapshotId === snapshotId || message?.id === snapshotId)
  ));
}

function collectNeighborAnchors(chatShow = [], startIndex, step, limit = 3) {
  const anchors = [];
  for (let index = startIndex; index >= 0 && index < chatShow.length && anchors.length < limit; index += step) {
    const message = chatShow[index];
    const signature = createRenderableMutationSignature(message);
    if (signature) anchors.push({ message, signature });
  }
  return anchors;
}

function matchesNeighborAnchor(candidate, { message, signature }) {
  return createRenderableMutationSignature(candidate) === signature
    || (message?.role === 'user' && candidate?.role === 'user'
      && matchesLocalAttachmentProjection(message.content, candidate.content));
}

function matchesNeighborAnchors(fullHistory, candidateIndex, previousAnchors, nextAnchors) {
  let cursor = candidateIndex - 1;
  for (const anchor of previousAnchors) {
    while (cursor >= 0 && !matchesNeighborAnchor(fullHistory[cursor], anchor)) cursor -= 1;
    if (cursor < 0) return false;
    cursor -= 1;
  }

  cursor = candidateIndex + 1;
  for (const anchor of nextAnchors) {
    while (cursor < fullHistory.length && !matchesNeighborAnchor(fullHistory[cursor], anchor)) cursor += 1;
    if (cursor >= fullHistory.length) return false;
    cursor += 1;
  }
  return true;
}

function resolveUniqueAnchoredTarget(fullHistory, chatShow, showIndex, targetSignature, allowUnlinkedAttachmentProjection) {
  if (!targetSignature) return -1;
  const target = chatShow[showIndex];
  const previousAnchors = collectNeighborAnchors(chatShow, showIndex - 1, -1);
  const nextAnchors = collectNeighborAnchors(chatShow, showIndex + 1, 1);
  const candidates = [];
  let identityCount = 0;
  let includesLocalAttachmentPath = false;
  for (let index = 0; index < fullHistory.length; index += 1) {
    const candidate = fullHistory[index];
    if (!matchesMutationIdentity(target, candidate, targetSignature)) continue;
    identityCount += 1;
    includesLocalAttachmentPath ||= target.role === 'user' && hasLocalAttachmentPathContext(candidate.content);
    if (!matchesNeighborAnchors(fullHistory, index, previousAnchors, nextAnchors)) continue;
    candidates.push(index);
    if (candidates.length > 1) return -1;
  }
  if (candidates.length !== 1) return -1;
  const index = candidates[0];
  const candidate = fullHistory[index];
  // A legacy path projection can be indistinguishable from a different local
  // file with the same body. Do not let position or another UI claim choose it.
  if (includesLocalAttachmentPath && (!allowUnlinkedAttachmentProjection || identityCount !== 1 || !candidate.storageId
    || chatShow.some((row, i) => i !== showIndex && matchesMutationIdentity(row, candidate)))) return -1;
  return index;
}

export function resolveVerifiedStorageTarget(fullHistory = [], chatShow = [], showIndex = -1) {
  const uiMessage = Array.isArray(chatShow) ? chatShow[showIndex] : null;
  if (!Array.isArray(fullHistory) || !uiMessage || typeof uiMessage !== 'object') return -1;
  if (uiMessage.role === 'compaction') return findCompactionIndex(fullHistory, uiMessage);

  const storageId = typeof uiMessage.storageId === 'string' ? uiMessage.storageId.trim() : '';
  if (!storageId) return -1;
  const candidateIndex = fullHistory.findIndex((message) => message?.storageId === storageId);
  if (candidateIndex < 0 || fullHistory.findLastIndex(message => message?.storageId === storageId) !== candidateIndex) return -1;
  const candidate = fullHistory[candidateIndex];
  if (!matchesMutationIdentity(uiMessage, candidate)) return -1;
  if (hasLocalAttachmentPathContext(candidate.content)
    && chatShow.some((row, i) => i !== showIndex && row?.storageId === storageId)) return -1;
  // Content-free rows cannot be semantically anchored. Permit only a true assistant terminal,
  // or an exact stable-ID-verified assistant tool-call turn with identical call IDs. Tool-linked
  // rows and every incomplete/mismatched tool-call shape remain fail-closed.
  if (isEmptyRenderableMutation(uiMessage)
    && !((isSafeEmptyAssistantTerminal(uiMessage) && isSafeEmptyAssistantTerminal(candidate))
      || isVerifiedEmptyAssistantToolCallTurn(uiMessage, candidate))) return -1;

  return candidateIndex;
}

// Recovery is identity-only: no fuzzy text, no position, and no first-wins duplicate claims.
export function rebindUniqueConversationLinks(fullHistory = [], chatShow = [], { allowUnlinkedAttachmentProjection = true } = {}) {
  const claimed = new Set();
  const unresolved = [];
  const result = chatShow.slice();
  for (let index = 0; index < chatShow.length; index++) {
    const verified = resolveVerifiedStorageTarget(fullHistory, chatShow, index);
    if (verified >= 0 && !claimed.has(fullHistory[verified].storageId)) claimed.add(fullHistory[verified].storageId);
    else unresolved.push(index);
  }
  const proposals = unresolved.map(index => {
    const ui = chatShow[index];
    if (isEmptyRenderableMutation(ui) && !getVerifiedToolCallIds(ui)) return {index, target: null};
    const signature = createRenderableMutationSignature(ui);
    const matches = fullHistory.filter(candidate => candidate?.storageId && matchesMutationIdentity(ui, candidate, signature));
    if ((!allowUnlinkedAttachmentProjection || matches.length !== 1)
      && matches.some(candidate => hasLocalAttachmentPathContext(candidate.content))) return {index, target: null};
    const available = matches.filter(candidate => !claimed.has(candidate.storageId));
    return {index, target: available.length === 1 ? available[0] : null};
  });
  const demand = new Map();
  for (const {target} of proposals) if (target) demand.set(target.storageId, (demand.get(target.storageId) || 0) + 1);
  for (const {index, target} of proposals) {
    if (target && demand.get(target.storageId) === 1) result[index] = {...chatShow[index], storageId: target.storageId};
  }
  return result;
}


export function resolveSafeConversationMutationTarget(fullHistory = [], chatShow = [], showIndex = -1, { allowUnlinkedAttachmentProjection = true } = {}) {
  const uiMessage = Array.isArray(chatShow) ? chatShow[showIndex] : null;
  if (!uiMessage) return -1;

  const verifiedIndex = resolveVerifiedStorageTarget(fullHistory, chatShow, showIndex);
  if (verifiedIndex >= 0) return verifiedIndex;
  // Empty/error assistant bubbles have no semantic body to anchor safely. They are mutable only
  // when the stable storage link was verified above; never infer them from position or uniqueness.
  if (isEmptyRenderableMutation(uiMessage)) return -1;
  return resolveUniqueAnchoredTarget(fullHistory, chatShow, showIndex, createRenderableMutationSignature(uiMessage), allowUnlinkedAttachmentProjection);
}
