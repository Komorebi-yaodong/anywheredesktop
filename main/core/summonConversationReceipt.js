import { setTimeout as delay } from 'node:timers/promises'

const WAIT_MS = 2000
const recheckMs = 50
const summonCallers = new WeakMap()

function callerScope(context) {
  const { agentCallerWindowId, conversationOwnerId } = context || {}
  if (
    typeof agentCallerWindowId !== 'string' ||
    !agentCallerWindowId ||
    typeof conversationOwnerId !== 'string' ||
    !conversationOwnerId
  )
    return null
  return { agentCallerWindowId, conversationOwnerId }
}

export function rememberSummonCaller(win, context) {
  const scope = callerScope(context)
  if (win && scope) summonCallers.set(win, scope)
}

export function canReadSummonReceipt(win, context) {
  const owner = summonCallers.get(win)
  const caller = callerScope(context)
  return Boolean(
    owner &&
    caller &&
    owner.agentCallerWindowId === caller.agentCallerWindowId &&
    owner.conversationOwnerId === caller.conversationOwnerId
  )
}

export async function waitForSummonConversationId({
  readId,
  isAlive,
  signal,
  timeoutMs = WAIT_MS
}) {
  const deadline = performance.now() + timeoutMs
  while (true) {
    signal?.throwIfAborted()
    if (!isAlive()) return ''
    const id = readId()
    if (id) return id
    const remaining = deadline - performance.now()
    if (remaining <= 0) return ''
    await delay(Math.min(recheckMs, remaining), null, { signal })
  }
}
