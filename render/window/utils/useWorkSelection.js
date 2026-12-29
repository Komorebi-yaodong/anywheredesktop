import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'

export function useWorkSelection(rows, expanded, selectSingle) {
  const range = shallowRef(null)
  const menu = shallowRef(null)
  const components = new Map()
  let drag = null
  let suppressClick = false

  function bindStep(message, component) {
    if (component) components.set(message, component)
    else components.delete(message)
  }

  function stopDrag() {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', finish)
    window.removeEventListener('pointercancel', clear)
    window.removeEventListener('scroll', scroll, true)
    if (drag) drag.root.classList.remove('work-dragging')
    drag = null
  }

  function clear() {
    stopDrag()
    range.value = null
    menu.value = null
  }

  function cancel() {
    clear()
    selectSingle(null)
  }

  const selected = computed(() => {
    const current = range.value
    if (!current) return []
    const row = rows.value.find(item => item.id === current.id)
    if (!row?.items || expanded.value.has(row.id) === current.folded) return []
    const items = row.items.slice(current.start, current.end + 1)
    if (current.folded && items.length !== row.items.length) return []
    return items.length === current.items.length && items.every((item, i) =>
      item.message === current.items[i].message && item.mode === current.items[i].mode) ? items : []
  })
  watch(selected, items => {
    if (range.value && !items.length) cancel()
  })

  function showMenu(event, folded = false) {
    menu.value = {
      folded,
      left: `clamp(6px, ${event.clientX + 8}px, 100vw - ${folded ? 156 : 188}px)`,
      top: `clamp(6px, ${event.clientY + 8}px, 100vh - ${folded ? 92 : 50}px)`
    }
  }

  function setRange(row, start, end, folded = false) {
    const items = row.items.slice(start, end + 1)
    range.value = { id: row.id, start, end, items, folded }
    const single = !folded && start === end ? items[0] : null
    selectSingle(single?.message.id ?? null, single?.mode)
    menu.value = null
  }

  function context(row, event) {
    if (expanded.value.has(row.id)) return
    event.preventDefault()
    event.stopPropagation()
    setRange(row, 0, row.items.length - 1, true)
    showMenu(event, true)
  }

  function click(row, index, event) {
    const current = range.value
    if (event?.type === 'contextmenu' || current?.id !== row.id || current.folded ||
        index < current.start - 1 || index > current.end + 1) {
      setRange(row, index, index)
      return
    }
    let { start, end } = current
    if (index < start) start = index
    else if (index > end) end = index
    else if (start === end) return cancel()
    else if (index === start) start++
    else if (index === end) end--
    else return cancel() // Removing a middle item would leave a gap.
    setRange(row, start, end)
    if (start !== end) showMenu(event)
  }

  function begin(row, event) {
    suppressClick = false
    if (event.button !== 0 || event.pointerType === 'touch' || event.altKey ||
        event.target.closest('a, input, textarea, video, audio, img, [contenteditable], .message-side-actions, button:not(.step-toggle):not(.compaction-inline-badge)')) return
    const root = event.currentTarget
    const nodes = [...root.querySelectorAll(':scope > .chat-message')]
    const anchor = nodes.indexOf(event.target.closest('.chat-message'))
    if (anchor < 0 || nodes.length !== row.items.length) return
    stopDrag()
    drag = { root, row, nodes, anchor, last: anchor, y: event.clientY, active: false, pointer: event.pointerId }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', clear)
    window.addEventListener('scroll', scroll, true)
  }

  function update() {
    if (!drag.root.isConnected) return clear()
    const { nodes, y, anchor, row } = drag
    let index = nodes.findIndex(node => node.getBoundingClientRect().bottom > y)
    if (index < 0) index = nodes.length - 1
    if (index === drag.last) return
    drag.last = index
    if (!drag.active) {
      drag.active = true
      drag.root.classList.add('work-dragging')
      window.getSelection()?.removeAllRanges()
    }
    setRange(row, Math.min(anchor, index), Math.max(anchor, index))
  }
  function move(event) {
    if (event.pointerId !== drag.pointer) return
    drag.y = event.clientY
    update()
  }
  function scroll(event) {
    if (event.target === drag.root.closest('.chat-main')) update()
  }
  function finish(event) {
    if (event.pointerId !== drag.pointer) return
    move(event)
    if (drag?.active) {
      suppressClick = true
      if (selected.value.length > 1) showMenu(event)
    }
    stopDrag()
  }
  function blockDragClick(event) {
    if (!suppressClick || !event.detail) return
    suppressClick = false
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  function outside(event) {
    suppressClick = false
    if (event.target.closest('.work-selection-menu')) return
    if (event.target.closest('.work-steps .chat-message')) return
    if (range.value || drag) cancel()
  }
  function escape(event) {
    if (event.key === 'Escape' && (range.value || drag)) cancel()
  }
  window.addEventListener('pointerdown', outside, true)
  window.addEventListener('click', blockDragClick, true)
  window.addEventListener('keydown', escape)
  window.addEventListener('blur', clear)
  onBeforeUnmount(() => {
    stopDrag()
    window.removeEventListener('pointerdown', outside, true)
    window.removeEventListener('click', blockDragClick, true)
    window.removeEventListener('keydown', escape)
    window.removeEventListener('blur', clear)
  })
  return { range, menu, selected, components, bindStep, click, begin, context, cancel, clear }
}
