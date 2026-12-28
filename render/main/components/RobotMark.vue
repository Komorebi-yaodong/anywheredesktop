<script setup>
import { computed } from 'vue'
const props = defineProps({ size: { type: [Number, String], default: 22 } })
const dimension = computed(() => (typeof props.size === 'number' ? `${props.size}px` : props.size))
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
    <g class="robot-eyes">
      <rect class="robot-eye" x="7.7" y="8.5" width="2.8" height="7" rx="1.4" />
      <rect class="robot-eye" x="13.5" y="8.5" width="2.8" height="7" rx="1.4" />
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
  animation: robot-look 24s ease-in-out infinite;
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
@keyframes robot-look {
  0%,
  78%,
  100% {
    transform: translate(0, 0);
  }
  82% {
    transform: translate(-1.8px, 0);
  }
  86% {
    transform: translate(0, 0);
  }
  89% {
    transform: translate(1.8px, 0);
  }
  93% {
    transform: translate(0, 0);
  }
  95.5% {
    transform: translate(0, -1.4px);
  }
  97% {
    transform: translate(0, 0);
  }
  98.5% {
    transform: translate(0, 1.4px);
  }
}
@media (prefers-reduced-motion: reduce) {
  .robot-eyes {
    animation: none;
  }
}
</style>
