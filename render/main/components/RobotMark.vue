<script setup>
import { computed } from 'vue'
const props = defineProps({ size: { type: [Number, String], default: 22 } })
const dimension = computed(() => (typeof props.size === 'number' ? `${props.size}px` : props.size))
</script>

<template>
  <span class="robot-mark" :style="{ width: dimension, height: dimension }" aria-hidden="true">
    <span class="robot-eyes">
      <i class="robot-eye" />
      <i class="robot-eye" />
    </span>
  </span>
</template>

<style scoped>
.robot-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  overflow: hidden;
  border-radius: 50%;
  background: #000;
}
.robot-eyes {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 18%;
  width: 100%;
  height: 100%;
  animation: robot-look 10s ease-in-out infinite;
}
.robot-eye {
  display: block;
  width: 14%;
  height: 30%;
  border-radius: 999px;
  background: #fff;
}
:global(html.dark .robot-mark) {
  background: #fff;
}
:global(html.dark .robot-eye) {
  background: #000;
}
@keyframes robot-look {
  0%,
  12%,
  100% {
    transform: translate(0, 0);
  }
  16%,
  26% {
    transform: translate(-15%, 0);
  }
  30%,
  36% {
    transform: translate(0, 0);
  }
  40%,
  50% {
    transform: translate(15%, 0);
  }
  54%,
  58% {
    transform: translate(0, 0);
  }
  62%,
  70% {
    transform: translate(0, -13%);
  }
  74%,
  78% {
    transform: translate(0, 0);
  }
  82%,
  90% {
    transform: translate(0, 13%);
  }
  94%,
  100% {
    transform: translate(0, 0);
  }
}
@media (prefers-reduced-motion: reduce) {
  .robot-eyes {
    animation: none;
  }
}
</style>
