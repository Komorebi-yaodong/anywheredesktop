import { runWithSignal } from './settingsRequest.js'

// Limit simultaneous handshakes across windows, not the number of live clients.
const waiting = []
let running = 0
function drain() {
  while (running < 4 && waiting.length) {
    const start = waiting.shift()
    start()
  }
}

function schedule(signal, work) {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      const index = waiting.indexOf(start)
      if (index !== -1) waiting.splice(index, 1)
      reject(signal.reason)
    }
    const start = () => {
      signal.removeEventListener('abort', cancel)
      running++
      work().then(resolve, reject).finally(() => {
        running--
        drain()
      })
    }
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    waiting.push(start)
    drain()
  })
}

export function createMcpSlot({ key, open, persist, failed }) {
  const owner = new AbortController()
  let connection
  let pending
  let timer
  let failures = 0
  let retryAt = 0
  let checkedAt = 0
  let ttl
  let revision = 0
  let needsRestart = false

  function arm() {
    clearTimeout(timer)
    if (owner.signal.aborted || pending) return
    const due = retryAt || checkedAt + ttl
    timer = setTimeout(() => refresh().catch(() => {}), Math.max(0, due - Date.now()))
    timer.unref()
  }

  function refresh(cancelSignal) {
    if (pending) return pending
    clearTimeout(timer)
    const signal = cancelSignal ? AbortSignal.any([owner.signal, cancelSignal]) : owner.signal
    pending = schedule(signal, async () => {
      const timeout = AbortSignal.timeout(15_000)
      const attempt = AbortSignal.any([signal, timeout])
      const previousCheck = revision
      try {
        if (connection && (!connection.connected || needsRestart)) {
          await connection.close()
          connection = null
        }
        needsRestart = false
        if (connection) {
          const tools = await connection.discover(attempt)
          attempt.throwIfAborted()
          connection.tools = tools
        } else {
          const opened = await open(attempt)
          if (attempt.aborted) {
            await opened.close()
            attempt.throwIfAborted()
          }
          connection = opened
        }
        const tools = connection.tools
        if (!slot.persistent) {
          const temporary = connection
          connection = null
          await temporary.close()
        }
        signal.throwIfAborted()
        failures = retryAt = 0
        checkedAt = Date.now()
        try {
          const result = await persist(tools, previousCheck, signal)
          if (result?.success === false) retryAt = Date.now() + 60_000
          else revision = checkedAt = result?.checkedAt || checkedAt
        } catch {
          retryAt = Date.now() + 60_000
        }
        if (slot.onRefresh) slot.onRefresh(key, tools)
        return tools
      } catch (error) {
        if (!signal.aborted) {
          retryAt = Date.now() + Math.min(300_000, 15_000 * 2 ** failures++)
          if (connection && (timeout.aborted || !connection.connected)) needsRestart = true
        }
        throw error
      }
    }).finally(() => {
      pending = null
      if (!signal.aborted && ttl) arm()
    })
    return pending
  }

  const slot = {
    key,
    onRefresh: null,
    configure(config, timestamp) {
      const minutes = Math.max(1, Math.min(10080, Number(config.cacheMinutes) || 1440))
      ttl = minutes * 60_000
      slot.persistent = Boolean(config.isPersistent)
      revision = timestamp || 0
      checkedAt = timestamp > 0 && timestamp <= Date.now() ? timestamp : 0
    },
    start() {
      if (slot.persistent && !connection && !pending && !retryAt) {
        refresh().catch(error => {
          if (!owner.signal.aborted) failed(error)
        })
      } else arm()
    },
    refresh,
    get ready() { return Boolean(connection?.connected) },
    async invoke(name, args, signal, timeout, stillEnabled) {
      const request = signal ? AbortSignal.any([signal, owner.signal]) : owner.signal
      request.throwIfAborted()
      if (!connection?.connected || needsRestart) {
        if (Date.now() < retryAt) throw new Error('MCP 暂时不可用，请稍后重试')
        await runWithSignal(request, () => refresh())
      }
      request.throwIfAborted()
      const tool = connection?.tools.find(item => item.name === name)
      if (!tool || !stillEnabled()) throw new Error('MCP 工具已变更，请刷新后重试')
      try {
        return await tool.call(args, { signal: request, timeout })
      } finally {
        if (!connection?.connected && !owner.signal.aborted) {
          needsRestart = true
          retryAt = Date.now() + 15_000
          arm()
        }
      }
    },
    async close() {
      clearTimeout(timer)
      owner.abort()
      await connection?.close()
    }
  }
  return slot
}
