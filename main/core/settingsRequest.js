// A settings request owns its transport. The race also releases the caller during
// SDK retry delays or a pending transport start that doesn't observe abort yet.
export async function runWithSignal(signal, work) {
  signal.throwIfAborted()
  let onAbort
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([work(), cancelled])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

// Do not send SDK stacks, headers, server HTML or OAuth callback data to the UI.
export function settingsRequestError(error) {
  const message = String(error?.message || '').slice(0, 512)
  const status = Number(error?.status || error?.statusCode || error?.code || 0)
  if (error?.name === 'TimeoutError' || /timeout|timed out/i.test(message)) return { code: 'TIMEOUT' }
  if (error?.needsReauth || error?.name === 'UnauthorizedError') return { code: 'AUTH_REQUIRED' }
  if (Number.isInteger(status) && status >= 400 && status <= 599) return { code: String(status), status }
  if (error?.code === 'ENOENT') return { code: 'COMMAND_NOT_FOUND' }
  if (error?.code === 'ERR_INVALID_URL') return { code: 'INVALID_URL' }
  if (error?.code === 'INVALID_MODELS') return { code: 'INVALID_MODELS' }
  if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|net::ERR_|connection error/i.test(message)) {
    return { code: 'NETWORK' }
  }
  return { code: 'REQUEST_ERROR' }
}
