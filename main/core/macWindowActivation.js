// Electron's macOS `activate` is an app reopen, not a window selection. It
// carries no target window and hasVisibleWindows also counts minimized windows.
// Let a concurrent native window restore or explicit menu selection win.
export function createMacWindowActivation({
  showMainWindow,
  isQuitting,
  schedule = setTimeout,
  cancel = clearTimeout,
  now = Date.now,
  settleMs = 300
}) {
  let pending = null
  let selectedUntil = 0
  let menuSelectedAt = -Infinity

  function cancelPending() {
    if (pending === null) return false
    cancel(pending)
    pending = null
    return true
  }

  function preferConversation() {
    // Consume a reopen in flight; otherwise cover the reverse event order.
    selectedUntil = cancelPending() ? 0 : now() + settleMs
  }

  return {
    onReopen() {
      if (isQuitting()) return
      if (now() < selectedUntil) {
        selectedUntil = 0
        return
      }
      if (pending !== null) return
      pending = schedule(() => {
        pending = null
        if (!isQuitting()) showMainWindow()
      }, settleMs)
    },
    onConversationSelected() {
      menuSelectedAt = now()
      preferConversation()
    },
    onConversationRestored() {
      // Restoring a minimized conversation via the app menu can emit both signals.
      if (now() - menuSelectedAt >= settleMs) preferConversation()
    },
    onSettingsSelected() {
      cancelPending()
      selectedUntil = 0
      menuSelectedAt = -Infinity
      if (!isQuitting()) showMainWindow()
    }
  }
}
