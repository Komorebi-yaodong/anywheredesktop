import { computed, onBeforeUnmount, onDeactivated, shallowRef, watch } from 'vue'

// One slot per dialog operation. Retire the token synchronously so that a late
// response, progress event or finally from a prior attempt cannot touch a retry.
export function useSettingsRequest(visible) {
  const active = shallowRef(null)
  const busy = computed(() => active.value !== null)

  function cancel() {
    const current = active.value
    if (!current) return
    active.value = null
    current.unsubscribe?.()
    window.api.abortSignal(current.token)
  }

  watch(visible, open => { if (!open) cancel() }, { flush: 'sync' })
  onDeactivated(() => { visible.value = false })
  onBeforeUnmount(cancel)

  async function run(request, success, failure, onProgress) {
    cancel()
    const current = { token: crypto.randomUUID() }
    active.value = current
    const isCurrent = () => active.value === current
    try {
      if (onProgress) {
        current.unsubscribe = window.api.onWindowCallback(event => {
          if (isCurrent() && event.token === current.token) onProgress(event.payload)
        })
      }
      const result = await request(current.token, isCurrent)
      if (!isCurrent() || result?.cancelled) return
      if (!result || result.ok === false || result.success === false) failure(result?.error)
      else success(result)
    } catch (error) {
      if (isCurrent()) failure(error)
    } finally {
      if (isCurrent()) {
        active.value = null
        current.unsubscribe?.()
      }
    }
  }
  return { busy, run, cancel }
}

export function requestErrorText(t, code, fallback) {
  const labels = {
    TIMEOUT: 'timeout', NETWORK: 'network', INVALID_URL: 'invalidUrl',
    COMMAND_NOT_FOUND: 'commandNotFound', AUTH_REQUIRED: 'authRequired', INVALID_MODELS: 'invalidModels'
  }
  if (Object.hasOwn(labels, code)) return t(`request.${labels[code]}`)
  if (/^[45]\d{2}$/.test(code)) return t('request.httpError', { status: code })
  return fallback
}
