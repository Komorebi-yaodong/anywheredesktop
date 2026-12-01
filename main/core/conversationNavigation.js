// Renderer-side link activation uses a named IPC. Never treat an unhandled
// navigation, popup, or redirect as either a page load or a system-open request.
export function guardConversationNavigation(webContents) {
  const denyNavigation = (event) => event.preventDefault()
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  webContents.on('will-navigate', denyNavigation)
  webContents.on('will-redirect', denyNavigation)
}
