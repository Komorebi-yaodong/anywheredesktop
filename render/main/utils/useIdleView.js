import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue'

// KeepAlive deactivation and hiding the entire Electron window are independent.
// Retain the component (filters, drafts, selection); retire only rebuildable views.
export function useIdleView({ pause, resume, retire, restore } = {}) {
  const suspended = ref(false)
  let active = false
  let visible
  let timer

  function update() {
    const next = active && !document.hidden
    if (next === visible) return
    visible = next
    clearTimeout(timer)
    if (visible) {
      if (suspended.value) {
        suspended.value = false
        restore?.()
      }
      resume?.()
    } else {
      pause?.()
      if (retire) {
        timer = setTimeout(() => {
          if (!visible && retire() !== false) suspended.value = true
        }, 15000)
      }
    }
  }
  function activate() {
    active = true
    document.addEventListener('visibilitychange', update)
    update()
  }
  onMounted(activate)
  onActivated(activate)
  onDeactivated(() => {
    active = false
    document.removeEventListener('visibilitychange', update)
    update()
  })
  onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', update)
    clearTimeout(timer)
    if (visible) pause?.()
  })
  return suspended
}
