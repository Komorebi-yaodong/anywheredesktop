import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import {
  buildConversationLayout,
  preserveConversationAnchor,
  windowedConversationRows
} from './conversationViewport.js'

export function useConversationViewport({
  entries,
  scrollport,
  visible,
  sticky,
  startPinned,
  pinned
}) {
  const heights = new Map()
  const elements = new Map()
  const ids = new WeakMap()
  const metrics = shallowRef({ top: 0, height: 600 })
  const measuredVersion = ref(0)
  const layout = computed(() => {
    measuredVersion.value
    return buildConversationLayout(entries.value, heights)
  })
  const rows = computed(() => {
    const current = layout.value
    const height = metrics.value.height
    return windowedConversationRows(
      current,
      startPinned?.value
        ? 0
        : sticky.value
          ? Math.max(0, current.total - height)
          : metrics.value.top,
      height,
      pinned.value
    )
  })
  let observer
  let measurementFrame = null
  const pending = new Map()

  function readScrollport(element = scrollport()) {
    if (!element) return
    const top = element.scrollTop
    const height = element.clientHeight
    if (top !== metrics.value.top || (height && height !== metrics.value.height)) {
      metrics.value = { top, height: height || metrics.value.height }
    }
  }

  function observe(element) {
    if (!element || typeof ResizeObserver === 'undefined') return
    observer ??= new ResizeObserver((records) => {
      const port = scrollport()
      for (const record of records) {
        if (record.target === port) readScrollport(port)
        else {
          const id = ids.get(record.target)
          if (elements.get(id) === record.target) pending.set(id, record.target)
        }
      }
      if (!pending.size || measurementFrame !== null) return
      measurementFrame = requestAnimationFrame(() => {
        measurementFrame = null
        let changed = false
        for (const [id, target] of pending) {
          if (elements.get(id) !== target) continue
          const height = Math.ceil(target.getBoundingClientRect().height)
          if (height > 0 && heights.get(id) !== height) {
            heights.set(id, height)
            changed = true
          }
        }
        pending.clear()
        if (changed) measuredVersion.value++
      })
    })
    observer.observe(element)
  }

  function setRow(id, element) {
    const previous = elements.get(id)
    if (previous === element) return
    if (previous) observer?.unobserve(previous)
    elements.delete(id)
    if (element) {
      elements.set(id, element)
      ids.set(element, id)
      observe(element)
    }
  }

  watch(
    scrollport,
    (element, previous) => {
      if (previous) observer?.unobserve(previous)
      if (element) {
        observe(element)
        readScrollport(element)
      }
    },
    { flush: 'post' }
  )

  // Drop heights only for replaced/removed rows. Page prepends retain identities.
  watch(
    entries,
    (current, previous) => {
      const byId = new Map(current.map(({ message }) => [message.id, message]))
      for (const { message } of previous)
        if (byId.get(message.id) !== message) heights.delete(message.id)
      measuredVersion.value++
    },
    { flush: 'pre' }
  )

  let layoutChange = 0
  watch(
    layout,
    async (current, previous) => {
      const element = scrollport()
      if (!element || !visible.value) return
      const change = ++layoutChange
      const oldTop = element.scrollTop
      const target = sticky.value ? null : preserveConversationAnchor(previous, current, oldTop)
      await nextTick()
      if (change !== layoutChange || element !== scrollport() || !visible.value) return
      if (startPinned?.value) element.scrollTop = 0
      else if (sticky.value) element.scrollTop = element.scrollHeight
      else if (target !== null) {
        const clampedPreviousTop = Math.min(
          oldTop,
          Math.max(0, element.scrollHeight - element.clientHeight)
        )
        if (Math.abs(element.scrollTop - clampedPreviousTop) <= 2) element.scrollTop = target
      }
      readScrollport(element)
    },
    { flush: 'pre' }
  )

  function reveal(id) {
    const row = layout.value.positions.get(id)
    const element = scrollport()
    if (!element || !row) return false
    element.scrollTop = row.top
    readScrollport(element)
    return true
  }

  onBeforeUnmount(() => {
    observer?.disconnect()
    if (measurementFrame !== null) cancelAnimationFrame(measurementFrame)
    pending.clear()
    elements.clear()
  })
  return { layout, rows, setRow, readScrollport, reveal }
}
