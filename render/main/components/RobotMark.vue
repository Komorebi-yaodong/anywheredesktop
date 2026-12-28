<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

const props = defineProps({ size: { type: [Number, String], default: 22 } })
const dimension = computed(() => (typeof props.size === 'number' ? `${props.size}px` : props.size))
const offset = ref({ x: 0, y: 0 })
const eyesStyle = computed(() => ({
  transform: `translate(${offset.value.x}px, ${offset.value.y}px)`
}))
let timer

const directions = [
  { x: -1.8, y: 0 },
  { x: 1.8, y: 0 },
  { x: 0, y: -1.4 },
  { x: 0, y: 1.4 }
]

function shuffled(list) {
  const next = [...list]
  for (let i = next.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[next[i], next[j]] = [next[j], next[i]]
  }
  return next
}

function wait(ms, work) {
  timer = window.setTimeout(work, ms)
}

function startLook() {
  const order = shuffled(directions)
  let index = 0
  const step = () => {
    if (index < order.length) {
      offset.value = order[index++]
      wait(1250, step)
      return
    }
    offset.value = { x: 0, y: 0 }
    wait(5000, startLook)
  }
  wait(1250, step)
}

onMounted(() => {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
  wait(5000, startLook)
})

onBeforeUnmount(() => {
  window.clearTimeout(timer)
})
</script>

<template>
  <svg
    class="robot-mark"
    :width="dimension"
    :height="dimension"
    viewBox="0 0 24 24"
    aria-hidden="true"
  >
    <circle class="mark-bg" cx="12" cy="12" r="12" />
    <g class="robot-eyes" :style="eyesStyle">
      <rect class="robot-eye" x="7.5" y="8.5" width="3" height="7" rx="1.5" />
      <rect class="robot-eye" x="13.5" y="8.5" width="3" height="7" rx="1.5" />
    </g>
  </svg>
</template>

<style scoped>
.robot-mark {
  display: block;
  flex: none;
  overflow: hidden;
  border-radius: 50%;
}
.mark-bg {
  fill: #000;
}
.robot-eyes {
  transform-box: fill-box;
  transform-origin: center;
  transition: transform 0.45s ease-in-out;
}
.robot-eye {
  fill: #fff;
}
:global(html.dark .robot-mark .mark-bg) {
  fill: #fff;
}
:global(html.dark .robot-mark .robot-eye) {
  fill: #000;
}
@media (prefers-reduced-motion: reduce) {
  .robot-eyes {
    transition: none;
  }
}
</style>
