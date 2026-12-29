<script setup>
import { ArrowRight, Download, EditPen, Picture } from '@element-plus/icons-vue'

const props = defineProps({ options: { type: Array, required: true } })
const emit = defineEmits(['choose'])
const icons = { local: Download, image: Picture, rename: EditPen }
</script>

<template>
  <div class="save-options-list">
    <template v-for="option in props.options" :key="option.id">
      <div v-if="option.id === 'markdown'" class="export-label">导出为</div>
      <div v-if="option.id === 'rename'" class="save-divider"></div>
      <button type="button" class="save-option-item" :class="[option.group, option.id]"
        :disabled="option.disabled" @click="emit('choose', option)">
        <svg v-if="option.id === 'cloud'" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M7 19h11a4.5 4.5 0 0 0 1-8.9A7.1 7.1 0 0 0 5.4 9 5.1 5.1 0 0 0 7 19Z" />
        </svg>
        <svg v-else-if="option.id === 'markdown'" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3 17V7l4 6 4-6v10m6-10v10m-3-3 3 3 3-3" />
        </svg>
        <svg v-else-if="option.id === 'html'" viewBox="0 0 24 24" aria-hidden="true">
          <path d="m6 8-5 4 5 4m12-8 5 4-5 4M14 6l-4 12" />
        </svg>
        <svg v-else-if="option.id === 'share'" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M10 5H4v15h15v-6M13 3h8v8M21 3 10 14" />
        </svg>
        <component v-else :is="icons[option.id]" aria-hidden="true" />
        {{ option.title }}
        <ArrowRight v-if="option.id === 'share'" class="arrow" aria-hidden="true" />
      </button>
    </template>
    <kbd title="保存与导出">Ctrl / ⌘ + S</kbd>
  </div>
</template>

<style scoped>
.save-options-list {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 12px;
  width: 100%;
  --accent: #18181b;
  --accent-hover: #303034;
  --on-accent: #fff;
  --tile: #fff;
  --line: rgb(0 0 0 / 9%);
}
html.dark .save-options-list {
  --tile: rgb(255 255 255 / 9%);
  --accent: #f4f4f5;
  --accent-hover: #e4e4e7;
  --on-accent: #18181b;
  --line: rgb(255 255 255 / 12%);
}
.save-option-item {
  grid-column: span 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 7px;
  height: 66px;
  min-width: 0;
  padding: 0;
  font: inherit;
  font-size: 14px;
  line-height: 18px;
  color: var(--el-text-color-primary);
  background: var(--tile);
  border: 0;
  border-radius: 14px;
  cursor: pointer;
  transition: background-color .15s ease;
}
.save-option-item svg {
  width: 16px;
  height: 16px;
  color: var(--accent);
  fill: currentColor;
}
.save-option-item svg[viewBox="0 0 24 24"] {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.save-option-item.save {
  grid-column: span 3;
  align-items: flex-start;
  height: 80px;
  gap: 11px;
  padding: 0 15px;
  font-size: 15px;
  font-weight: 600;
}
.save svg { width: 20px; height: 20px; }
.save-option-item.local:enabled { background: var(--accent); color: var(--on-accent); }
.local:enabled svg { color: var(--on-accent); }
.export-label, .save-divider, .share { grid-column: 1 / -1; }
.export-label {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 6px 0 -3px;
  font-size: 13px;
  line-height: 18px;
  color: var(--el-text-color-regular);
}
.export-label::after { content: ''; flex: 1; height: 1px; background: var(--line); }
.share, .rename { flex-direction: row; justify-content: flex-start; gap: 10px; }
.share { height: 45px; padding: 0 15px; }
.share .arrow { margin-left: auto; width: 13px; color: var(--el-text-color-secondary); }
.save-divider { margin: 6px 0 2px; height: 1px; background: var(--line); }
.rename {
  grid-column: span 4;
  height: 30px;
  font-size: 13px;
  background: transparent;
  color: var(--el-text-color-regular);
}
.rename svg { width: 13px; color: inherit; }
kbd {
  grid-column: span 2;
  place-self: center end;
  padding: 2px 6px;
  font: 11px/16px monospace;
  white-space: nowrap;
  color: var(--el-text-color-regular);
  border-radius: 5px;
  border: 1px solid var(--line);
  background: rgb(128 128 128 / 8%);
}
.save-option-item:disabled { opacity: .55; cursor: not-allowed; }
.save-option-item:enabled:hover { background: color-mix(in srgb, var(--accent) 12%, var(--tile)); }
.save-option-item.local:enabled:hover { background: var(--accent-hover); }
.save-option-item:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (max-width: 390px) {
  .save-options-list { gap: 8px; }
  .save-option-item { font-size: 12px; }
  .save-option-item.save { font-size: 14px; padding: 0 10px; }
}
</style>
