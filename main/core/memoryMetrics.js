// Opt-in, local diagnostics only. No titles, URLs, task names or conversation identifiers.
export function reportMemory(app, windows, lookupWindow) {
  const byPid = new Map()
  for (const win of windows) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    const contents = win.webContents
    const ref = lookupWindow(contents.id)
    const role = ['main', 'quick', 'screenshot', 'fast'].includes(ref)
      ? ref
      : ref
        ? 'conversation'
        : 'other'
    const pid = contents.getOSProcessId()
    if (!byPid.has(pid)) byPid.set(pid, [])
    byPid.get(pid).push({ role, visible: win.isVisible(), windowId: win.id })
  }
  const processes = app.getAppMetrics().map(({ pid, type, memory }) => ({
    pid,
    type,
    windows: byPid.get(pid) || [],
    workingSetKiB: memory.workingSetSize,
    privateKiB: memory.privateBytes
  }))
  const { heapUsed, external, arrayBuffers } = process.memoryUsage()
  console.info(
    '[memory]',
    JSON.stringify({ processes, mainBytes: { heapUsed, external, arrayBuffers } })
  )
}
