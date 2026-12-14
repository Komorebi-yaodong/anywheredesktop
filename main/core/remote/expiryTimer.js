// Reclaim payloads even if the last client never reads again. One unref'ed
// timer per nonempty store; a read can extend the TTL without resetting it.
export function createExpiryTimer(entries, remove, now = Date.now) {
  let timer
  function stop() {
    clearTimeout(timer)
    timer = undefined
  }
  function prune() {
    const time = now()
    let next = Infinity
    for (const [key, entry] of entries) {
      if (entry.expires <= time) remove(key)
      else next = Math.min(next, entry.expires)
    }
    if (entries.size === 0) stop()
    else if (!timer) {
      timer = setTimeout(() => {
        timer = undefined
        prune()
      }, next - time)
      timer.unref?.()
    }
  }
  return { prune, stop }
}
