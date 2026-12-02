// Keep this local to the inspected WebContents, separate from global shortcuts.
export function installDevToolsShortcut(webContents, platform = process.platform) {
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.code !== 'KeyI' || input.isComposing) return
    const controlShift = input.control && input.shift && !input.alt && !input.meta
    const macCommandOption =
      platform === 'darwin' && input.meta && input.alt && !input.control && !input.shift
    if (!controlShift && !macCommandOption) return

    // Prevent Electron's menu and the renderer from handling the same key chord.
    event.preventDefault()
    if (input.isAutoRepeat || webContents.isDestroyed()) return
    if (webContents.isDevToolsOpened()) webContents.closeDevTools()
    else webContents.openDevTools({ mode: 'undocked' })
  })
}
