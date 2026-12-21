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
      let changed = false
      for (const { target } of records) {
        if (target === port) {
          readScrollport(port)
          continue
        }
        const id = ids.get(target)
        if (elements.get(id) !== target) continue
        const height = Math.ceil(target.getBoundingClientRect().height)
        if (height > 0 && heights.get(id) !== height) {
          heights.set(id, height)
          changed = true
        }
      }
      // Positions do not resize the measured rows. Publish one update per batch
      // without depending on a second animation frame in a throttled window.
      if (changed) measuredVersion.value++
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

  // A streamed update can replace the message object without changing its DOM box.
  // ResizeObserver will not fire for that replacement; keep the measured height
  // until the box actually resizes. Only rows removed from the list lose it.
  watch(
    entries,
    (current, previous) => {
      const currentIds = new Set(current.map(({ viewportId, message }) => viewportId ?? message.id))
      let removed = false
      for (const { viewportId, message } of previous) {
        const id = viewportId ?? message.id
        if (!currentIds.has(id) && heights.delete(id)) removed = true
      }
      if (removed) measuredVersion.value++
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
    elements.clear()
  })
  return { layout, rows, setRow, readScrollport, reveal }
}
