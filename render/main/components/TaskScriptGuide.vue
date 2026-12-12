<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { Check, CopyDocument } from '@element-plus/icons-vue'
import { useI18n } from 'vue-i18n'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import guide from '../../../docs/script-trigger.md?raw'

const visible = defineModel({ type: Boolean, required: true })
const { t } = useI18n()
const feedback = ref(null)
let timer

// Keep code as plain text so copying a sample never includes HTML or button labels.
const blocks = computed(() => {
  const tokens = marked.lexer(guide)
  return tokens
    .filter((token) => token.type !== 'space' && token.depth !== 1)
    .map((token) => {
      if (token.type === 'code') return { code: token.text, language: token.lang }
      return { html: DOMPurify.sanitize(marked.parser([token])) }
    })
})

async function copy(text, id) {
  try {
    const result = await window.api.copyText(text)
    feedback.value = { id, ok: result?.ok !== false && result?.success !== false }
  } catch {
    feedback.value = { id, ok: false }
  }
  clearTimeout(timer)
  timer = setTimeout(() => {
    feedback.value = null
  }, 1600)
}
function copyLabel(id) {
  if (feedback.value?.id !== id)
    return t(id === 'all' ? 'tasks.scriptCopyGuide' : 'tasks.scriptCopySample')
  return t(feedback.value.ok ? 'tasks.scriptCopied' : 'tasks.scriptCopyFailed')
}
onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="t('tasks.scriptGuide')"
    width="min(760px, calc(100vw - 32px))"
    align-center
    append-to-body
    destroy-on-close
    @closed="feedback = null"
  >
    <template #header="{ titleId, titleClass }">
      <div class="guide-header">
        <span :id="titleId" :class="titleClass">{{ t('tasks.scriptGuide') }}</span>
        <el-button
          size="small"
          :icon="feedback?.id === 'all' && feedback.ok ? Check : CopyDocument"
          @click="copy(guide, 'all')"
          >{{ copyLabel('all') }}</el-button
        >
      </div>
    </template>
    <article class="script-guide" tabindex="0" :aria-label="t('tasks.scriptGuide')">
      <template v-for="(block, index) in blocks" :key="index">
        <div v-if="block.code !== undefined" class="sample">
          <div class="sample-header">
            <span>{{ block.language === 'js' ? 'JavaScript' : block.language }}</span>
            <el-button
              size="small"
              link
              :icon="feedback?.id === index && feedback.ok ? Check : CopyDocument"
              @click="copy(block.code, index)"
              >{{ copyLabel(index) }}</el-button
            >
          </div>
          <pre><code>{{ block.code }}</code></pre>
        </div>
        <!-- Only bundled, sanitized Markdown is rendered here. -->
        <!-- eslint-disable-next-line vue/no-v-html -->
        <div v-else class="prose" v-html="block.html" />
      </template>
    </article>
  </el-dialog>
</template>

<style scoped>
.guide-header,
.sample-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.guide-header {
  padding-right: 30px;
}
.script-guide {
  max-height: min(70vh, calc(100vh - 150px));
  overflow: auto;
  overscroll-behavior: contain;
  padding: 4px 14px 14px;
  color: var(--text-primary);
  font-size: 14px;
  line-height: 1.8;
  overflow-wrap: anywhere;
  user-select: text;
}
.prose :deep(h2) {
  margin: 22px 0 8px;
  font-size: 16px;
  font-weight: 600;
}
.prose:first-child :deep(h2) {
  margin-top: 12px;
}
.prose :deep(p),
.prose :deep(ul) {
  margin: 8px 0;
}
.prose :deep(ul) {
  padding-left: 20px;
}
.prose :deep(li + li) {
  margin-top: 6px;
}
.prose :deep(code),
.sample {
  background: var(--el-fill-color-light);
  border-radius: 5px;
}
.prose :deep(code) {
  padding: 2px 4px;
}
.script-guide :deep(code) {
  font:
    13px/1.65 Consolas,
    monospace;
}
.sample {
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-md, 8px);
  margin: 12px 0;
}
.sample-header {
  padding: 7px 12px;
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-primary);
  font-size: 13px;
}
.sample pre {
  margin: 0;
  padding: 12px;
  white-space: pre-wrap;
}
</style>
