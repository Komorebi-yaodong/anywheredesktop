<script setup>
import { computed, ref } from 'vue';
import { ElDialog, ElIcon, ElImageViewer, ElTooltip } from 'element-plus';
import { Close, Document, VideoPlay } from '@element-plus/icons-vue';
import { filenameParts } from '../utils/userAttachments.js';

const props = defineProps({ files: { type: Array, required: true }, draft: Boolean });
const emit = defineEmits(['remove']);
const labels = computed(() => props.files.map(file => filenameParts(file.name)));
const audioPreview = ref(null);
const draftPreview = ref(null);

function scrollDraft(event) {
  const strip = event.currentTarget;
  if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
  const before = strip.scrollLeft;
  strip.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
  if (strip.scrollLeft !== before) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function preview(file, event) {
  if (file.audio) {
    event.stopPropagation();
    audioPreview.value = file;
  } else if (file.image && props.draft) {
    event.stopPropagation();
    draftPreview.value = file.image;
  }
  // Sent images bubble to the chat gallery, including copy and download actions.
}
</script>

<template>
  <div class="file-card-container" :class="{ 'is-draft': draft, 'custom-scrollbar': draft }" role="group" aria-label="附件" @wheel="scrollDraft">
    <div v-for="(file, index) in files" :key="`${index}:${file.name}`" class="custom-file-card">
      <el-tooltip :content="file.name" placement="top" :show-after="120" :hide-after="0" :enterable="false" teleported
        :popper-style="{maxWidth: 'min(460px, 85vw)', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap'}">
        <component :is="file.image || file.audio ? 'button' : 'div'" class="card-face" :aria-label="file.name"
          :type="file.image || file.audio ? 'button' : undefined" tabindex="0"
          :class="{ 'sent-image': file.image && !draft, 'audio-card': file.audio }" @click="preview(file, $event)">
          <span class="preview">
            <img v-if="file.image" class="attachment-preview" :src="file.image" :alt="file.name" />
            <el-icon v-else-if="file.audio" :size="30"><VideoPlay /></el-icon>
            <el-icon v-else :size="27"><Document /></el-icon>
          </span>
          <span class="file-name"><span>{{ labels[index].head }}</span><span>{{ labels[index].tail }}</span></span>
        </component>
      </el-tooltip>
      <button v-if="draft" class="remove-file" type="button" :aria-label="`移除 ${file.name}`" @click.stop="emit('remove', index)">
        <el-icon><Close /></el-icon>
      </button>
    </div>
  </div>
  <el-image-viewer v-if="draftPreview" :url-list="[draftPreview]" teleported hide-on-click-modal @close="draftPreview = null" />
  <el-dialog v-if="audioPreview" :model-value="true" append-to-body class="chat-glass" modal-class="chat-glass-overlay"
    width="min(400px, 92vw)" align-center :lock-scroll="false" @close="audioPreview = null">
    <template #header><bdi class="audio-title">{{ audioPreview.name }}</bdi></template>
    <audio controls autoplay :src="audioPreview.audio" :aria-label="audioPreview.name" @click.stop />
  </el-dialog>
</template>

<style scoped>
.file-card-container {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  min-width: 0;
  width: 100%;
}
.is-draft {
  width: 100%;
  flex-wrap: nowrap;
  justify-content: flex-start;
  margin-bottom: 8px;
  overflow-x: auto;
  overflow-y: hidden;
  padding-bottom: 4px;
  scrollbar-width: thin;
  scrollbar-color: var(--chat-scroll-thumb) transparent;
}
.is-draft .custom-file-card { flex: none; width: 88px; }
.custom-file-card {
  position: relative;
  width: min(100%, clamp(74px, 8vw, 96px));
  aspect-ratio: 1;
  min-width: 0;
}
.card-face {
  position: absolute;
  inset: 0;
  display: grid;
  grid-template-rows: minmax(0, 1fr) 17px;
  gap: 4px;
  width: 100%;
  height: 100%;
  box-sizing: border-box;
  padding: 5px;
  border: none;
  border-radius: 14px;
  background: color-mix(in srgb, var(--el-bg-color-overlay) 65%, transparent);
  backdrop-filter: blur(12px) saturate(125%);
  color: var(--chat-ink);
  font: inherit;
  transition: background-color .16s;
}
.card-face:is(:hover, :focus-visible) { background: color-mix(in srgb, var(--el-bg-color-overlay) 86%, transparent); }
.card-face:focus-visible { outline: 1px solid currentColor; outline-offset: -2px; }
button { cursor: pointer; }
.sent-image { cursor: zoom-in; }
.preview { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); place-items: center; min-width: 0; min-height: 0; overflow: hidden; border-radius: 10px; background: var(--chat-document-tint); }
.attachment-preview { width: 100%; height: 100%; min-height: 0; min-width: 0; object-fit: cover; }
.file-name { display: flex; justify-content: center; min-width: 0; padding: 0 2px; white-space: nowrap; font-size: 11px; line-height: 17px; }
.file-name span:first-child { overflow: hidden; text-overflow: ellipsis; }
.file-name span:last-child { flex: none; max-width: 65%; overflow: hidden; display: flex; justify-content: flex-end; }
.remove-file {
  position: absolute;
  top: 4px;
  right: 4px;
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: none;
  padding: 0;
  background: var(--el-bg-color-overlay);
  color: var(--chat-ink);
}
.remove-file:hover { color: var(--el-color-danger); }
.audio-title { overflow-wrap: anywhere; }
audio { display: block; width: 100%; }
html.dark audio { color-scheme: dark; }
</style>
