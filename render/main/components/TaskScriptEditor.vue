<script setup>
import { computed, onBeforeUnmount, onActivated, onDeactivated, onMounted, ref, watch } from 'vue'
import {
  ArrowDown,
  ArrowRight,
  QuestionFilled,
  Tickets,
  WarningFilled,
  Check
} from '@element-plus/icons-vue'
import { useI18n } from 'vue-i18n'
import { scriptDefaults } from '../../../shared/scriptTrigger.js'
import TaskScriptGuide from './TaskScriptGuide.vue'

const props = defineProps({
  task: { type: Object, required: true },
  taskId: { type: String, required: true },
  save: { type: Function, required: true }
})
const { t } = useI18n()
const draft = ref({})
const status = ref(null)
const error = ref('')
const busy = ref(false)
const saving = ref(false)
const guideVisible = ref(false)
const saved = ref(false)
const expanded = ref(false)
const cron = ref(false)
const lastCron = ref('*/5 * * * *')
const cronOptions = [
  { value: '*/5 * * * *', label: 'scriptEveryFive' },
  { value: '0 9 * * 1-5', label: 'scriptWeekdays' },
  { value: '0 9,18 * * *', label: 'scriptTwice' }
]
const editableKeys = ['script', 'scriptCron', 'scriptIntervalSeconds', 'scriptCooldownSeconds']
const savedFields = computed(() =>
  Object.fromEntries(editableKeys.map((key) => [key, props.task[key] ?? scriptDefaults[key]]))
)
const draftBase = ref({})
const dirtyKeys = computed(() =>
  editableKeys.filter((key) => draft.value[key] !== draftBase.value[key])
)
const dirty = computed(() => dirtyKeys.value.length > 0)
const conflict = computed(() =>
  dirtyKeys.value.some(
    (key) =>
      savedFields.value[key] !== draftBase.value[key] && savedFields.value[key] !== draft.value[key]
  )
)
const format = (value) => (value ? new Date(value).toLocaleString() : '—')
const resultLabel = computed(() => {
  const item = status.value
  if (item?.pending) return t('tasks.scriptUnknown')
  if (item?.failures) return t('tasks.scriptFailed')
  if (!item?.lastCheckAt) return t('tasks.scriptNoRun')
  return t(
    item.lastCheckAt === item.lastTriggerAt ? 'tasks.scriptTriggered' : 'tasks.scriptNoTrigger'
  )
})
let disposed = false
let request = 0
let saveFeedbackTimer
let savingPromise
let refreshTimer
function startRefresh() {
  if (refreshTimer) return
  refreshTimer = setInterval(() => {
    if (!document.hidden && !busy.value) void refresh()
  }, 5000)
  void refresh()
}
onMounted(startRefresh)
onActivated(startRefresh)
onDeactivated(() => {
  guideVisible.value = false
  clearInterval(refreshTimer)
  refreshTimer = null
})
onBeforeUnmount(() => {
  disposed = true
  clearInterval(refreshTimer)
  clearTimeout(saveFeedbackTimer)
})

async function refresh() {
  const token = ++request
  try {
    const result = await window.api.scriptTask('status', props.taskId)
    if (!disposed && token === request) status.value = result
  } catch (e) {
    if (!disposed && token === request) showFailure(e)
  }
}

function syncFields(overwrite = false) {
  // Merge changes from MCP without discarding typing or writing stale hidden settings.
  for (const key of editableKeys) {
    const stored = savedFields.value[key]
    if (!overwrite && draft.value[key] !== draftBase.value[key] && draft.value[key] !== stored)
      continue
    draftBase.value[key] = stored
    draft.value[key] = stored
  }
  cron.value = !!draft.value.scriptCron
  if (cron.value) lastCron.value = draft.value.scriptCron
}
function reloadDraft() {
  syncFields(true)
  error.value = ''
}
watch(savedFields, () => syncFields(), { immediate: true })
watch(() => props.task.enabled, refresh)
function changePeriod(useCron) {
  if (!useCron && draft.value.scriptCron.trim()) lastCron.value = draft.value.scriptCron
  draft.value.scriptCron = useCron ? lastCron.value : ''
}
function showFailure(reason) {
  const message = reason?.message || String(reason)
  if (message === t('tasks.scriptReload')) return
  error.value = message
  expanded.value = true
}

// Save and Run Now share one ordered write. The editable buffer remains independent of task updates.
async function flush() {
  while (savingPromise) await savingPromise
  if (!dirty.value) return
  if (conflict.value || disposed) throw new Error(t('tasks.scriptReload'))
  const patch = Object.fromEntries(dirtyKeys.value.map((key) => [key, draft.value[key]]))
  const base = { ...draftBase.value }
  saving.value = true
  savingPromise = props.save(props.taskId, patch, base)
  try {
    await savingPromise
    if (disposed) return
    Object.assign(draftBase.value, patch)
    syncFields()
    error.value = ''
    void refresh()
  } finally {
    savingPromise = null
    saving.value = false
  }
}
async function saveScript() {
  try {
    await flush()
    if (disposed) return
    saved.value = true
    clearTimeout(saveFeedbackTimer)
    saveFeedbackTimer = setTimeout(() => {
      saved.value = false
    }, 1300)
  } catch (e) {
    showFailure(e)
  }
}
async function settleDelivery(actionName) {
  const { revision, pending } = status.value
  busy.value = true
  try {
    await window.api.scriptTask(actionName, props.taskId, { revision, eventId: pending })
    await refresh()
  } catch (e) {
    showFailure(e)
  } finally {
    busy.value = false
  }
}
function toggleLog() {
  expanded.value = !expanded.value
  if (expanded.value) void refresh()
}
function beginCheck() {
  error.value = ''
  expanded.value = true
}

defineExpose({ refresh, flush, beginCheck, showFailure, status })
</script>

<template>
  <section class="script-editor">
    <div class="schedule-settings">
      <div class="period">
        <strong>{{ t('tasks.scriptPeriod') }}</strong>
        <el-radio-group v-model="cron" size="small" @change="changePeriod">
          <el-radio-button :value="false">{{ t('tasks.scriptSeconds') }}</el-radio-button>
          <el-radio-button :value="true">Cron</el-radio-button>
        </el-radio-group>
        <el-input
          v-if="cron"
          v-model="draft.scriptCron"
          aria-label="Cron"
          class="cron"
          placeholder="*/5 * * * *"
        >
          <template #suffix>
            <el-dropdown trigger="click" @command="(value) => (draft.scriptCron = value)">
              <el-button text size="small" :aria-label="t('tasks.scriptCronExamples')"
                ><el-icon><ArrowDown /></el-icon
              ></el-button>
              <template #dropdown
                ><el-dropdown-menu>
                  <el-dropdown-item
                    v-for="item in cronOptions"
                    :key="item.value"
                    :command="item.value"
                    ><code>{{ item.value }}</code
                    >&nbsp; {{ t('tasks.' + item.label) }}</el-dropdown-item
                  >
                </el-dropdown-menu></template
              >
            </el-dropdown>
          </template>
        </el-input>
        <div v-else class="seconds">
          <el-input-number
            v-model="draft.scriptIntervalSeconds"
            controls-position="right"
            :aria-label="t('tasks.scriptPeriodSeconds')"
            :min="5"
            :max="86400"
            :precision="0"
          />
          <span>{{ t('tasks.scriptUnit') }}</span>
        </div>
      </div>
      <div class="period">
        <strong>{{ t('tasks.scriptCooldown') }}</strong>
        <div class="seconds">
          <el-input-number
            v-model="draft.scriptCooldownSeconds"
            controls-position="right"
            :aria-label="t('tasks.scriptCooldown')"
            :min="0"
            :max="86400"
            :precision="0"
            :value-on-clear="0"
          />
          <span>{{ t('tasks.scriptUnit') }}</span>
        </div>
      </div>
    </div>
    <div class="code-box">
      <div class="row code-header">
        <strong>JavaScript</strong>
        <el-button
          link
          :icon="QuestionFilled"
          :aria-label="t('tasks.scriptGuide')"
          aria-haspopup="dialog"
          @click="guideVisible = true"
        />
      </div>
      <el-input
        v-model="draft.script"
        class="source"
        type="textarea"
        :rows="8"
        :maxlength="32768"
        spellcheck="false"
        aria-label="JavaScript"
        @keydown.ctrl.s.prevent="saveScript"
        @keydown.meta.s.prevent="saveScript"
      />
    </div>
    <div v-if="conflict" class="row error">
      {{ t('tasks.scriptReload') }}
      <el-button link @click="reloadDraft">{{ t('tasks.scriptLoadSaved') }}</el-button>
    </div>
    <div class="row actions">
      <button
        type="button"
        class="row result-toggle"
        :class="{ error: error || status?.failures || status?.pending }"
        :aria-expanded="expanded"
        @click="toggleLog"
      >
        <el-icon
          ><WarningFilled v-if="error || status?.failures || status?.pending" /><Tickets v-else
        /></el-icon>
        {{ t('tasks.scriptStatus') }}
        <el-icon><ArrowDown v-if="expanded" /><ArrowRight v-else /></el-icon>
      </button>
      <el-button
        type="primary"
        size="small"
        :loading="saving"
        :icon="saved && !dirty ? Check : undefined"
        @click="saveScript"
        >{{ t(saved && !dirty ? 'tasks.scriptSaved' : 'tasks.scriptSave') }}</el-button
      >
    </div>
    <div v-if="expanded" class="run-log" aria-live="polite">
      <p v-if="error && error !== status?.message && error !== status?.lastError" class="error">
        {{ error }}
      </p>
      <template v-if="status">
        <div class="row" :class="{ error: status.failures }">
          <strong>{{ resultLabel }}</strong>
          <time v-if="status.lastCheckAt">{{ format(status.lastCheckAt) }}</time>
        </div>
        <p v-if="status.message && status.message !== status.lastError">{{ status.message }}</p>
        <div v-if="status.cooldownUntil && task.enabled" class="row">
          <strong>{{ t('tasks.scriptCooldownUntil') }}</strong>
          <time>{{ format(status.cooldownUntil) }}</time>
        </div>
        <div v-if="status.lastError" class="last-error">
          <div class="row">
            <strong>{{ t('tasks.scriptLastError') }}</strong
            ><time>{{ format(status.lastErrorAt) }}</time>
          </div>
          <pre>{{ status.lastError }}</pre>
        </div>
        <pre v-if="status.logs?.length">{{ status.logs.join('\n') }}</pre>
        <div v-if="status.pending && !status.running" class="row">
          <el-button size="small" :disabled="busy" @click="settleDelivery('ack')">{{
            t('tasks.scriptAck')
          }}</el-button>
          <el-button size="small" :disabled="busy" @click="settleDelivery('discard')">{{
            t('tasks.scriptDiscard')
          }}</el-button>
        </div>
      </template>
    </div>
    <TaskScriptGuide v-model="guideVisible" />
  </section>
</template>

<style scoped>
.script-editor,
.run-log {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 12px;
  width: 100%;
  font-size: 13px;
  color: var(--text-secondary);
}
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}
.row .el-button {
  margin: 0;
}
.script-editor {
  container-type: inline-size;
}
.schedule-settings {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 20px;
}
.period,
.seconds {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.period strong,
.period .el-radio-group {
  flex: none;
}
.period .el-input-number {
  width: 110px;
  min-width: 86px;
}
.cron {
  min-width: 0;
  max-width: 220px;
  flex: 1;
}
@container (max-width: 590px) {
  .schedule-settings {
    grid-template-columns: minmax(0, 1fr) minmax(126px, 32%);
    align-items: stretch;
    gap: 12px;
  }
  .period {
    flex-wrap: wrap;
  }
  .period strong {
    flex-basis: 100%;
  }
  .period .el-input-number {
    width: 94px;
  }
  .cron {
    flex-basis: 130px;
  }
}
@container (max-width: 410px) {
  .period {
    flex-direction: column;
    align-items: flex-start;
    flex-wrap: nowrap;
  }
  .period strong,
  .cron {
    flex: none;
  }
  .period .seconds {
    margin-top: auto;
  }
}
.cron :deep(input),
code,
pre,
.source :deep(textarea) {
  font:
    13px/1.65 Consolas,
    monospace;
}
.actions {
  justify-content: space-between;
}
.run-log {
  padding: 12px;
  box-sizing: border-box;
  border-radius: var(--radius-md, 8px);
  background: var(--el-fill-color-light);
  overflow-wrap: anywhere;
}
.run-log time {
  font-size: 12px;
  color: var(--text-secondary);
}
.run-log p {
  margin: 0;
  white-space: pre-wrap;
}
.run-log pre {
  margin: 0;
  padding: 0;
  background: transparent;
}
.last-error {
  display: grid;
  gap: 6px;
  color: var(--el-color-danger);
}
.code-box {
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-md, 8px);
  overflow: hidden;
  background: var(--bg-primary);
}
.code-box:focus-within {
  border-color: var(--text-accent);
}
.code-header {
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-primary);
  background: var(--el-fill-color-lighter);
}
.code-header strong {
  color: var(--text-primary);
  font-weight: 600;
}
.source :deep(textarea),
.source :deep(textarea:focus) {
  padding: 12px;
  tab-size: 2;
  box-shadow: none;
  color: var(--text-primary);
  background: transparent;
  border: 0;
}
.error {
  color: var(--el-color-danger);
  overflow-wrap: anywhere;
  margin: 0;
}
.result-toggle {
  cursor: pointer;
  border: 0;
  padding: 4px 0;
  background: none;
  color: inherit;
  font: inherit;
  gap: 6px;
}
.result-toggle.error {
  color: var(--el-color-danger);
}
.result-toggle:hover {
  color: var(--el-color-primary);
}
pre {
  padding: 12px;
  max-height: 260px;
  overflow: auto;
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--el-fill-color-light);
  border-radius: 8px;
}
</style>
