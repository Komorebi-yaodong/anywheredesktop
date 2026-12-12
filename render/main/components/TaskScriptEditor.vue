<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useI18n } from 'vue-i18n'
import {
  scriptDefaults,
  scriptReviewContents,
  scriptSettings
} from '../../../shared/scriptTrigger.js'
import guide from '../../../docs/script-trigger.md?raw'

const props = defineProps({
  task: { type: Object, required: true },
  taskId: { type: String, required: true },
  save: { type: Function, required: true }
})
const { t } = useI18n()
const draft = ref({})
const status = ref(null)
const fixture = ref('')
const mockState = ref('')
const preview = ref(null)
const error = ref('')
const busy = ref(false)
const guideVisible = ref(false)
const reviewVisible = ref(false)
const options = ref({})
const originLines = ref('')
const cron = ref(false)
const persisted = computed(() => scriptReviewContents(props.task))
const isCurrent = computed(() => status.value?.review === persisted.value)
const savedFields = computed(() => ({
  ...Object.fromEntries(
    Object.keys(scriptDefaults).map((key) => [key, props.task[key] ?? scriptDefaults[key]])
  ),
  intervalTimeRanges: props.task.intervalTimeRanges ?? []
}))
const storedDraft = computed(() => JSON.stringify(savedFields.value))
const draftBase = ref('')
const dirty = computed(() => JSON.stringify(draft.value) !== draftBase.value)
const conflict = computed(() => storedDraft.value !== draftBase.value)
const format = (value) => (value ? new Date(value).toLocaleString() : '—')
const pretty = (value) => JSON.stringify(value, null, 2)
const parse = (text) => (text.trim() ? JSON.parse(text) : undefined)
const origins = computed(() =>
  originLines.value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
)
let disposed = false
let request = 0
onBeforeUnmount(() => {
  disposed = true
})

async function refresh() {
  const token = ++request
  try {
    const result = await window.api.scriptTask('status', props.taskId)
    if (!disposed && token === request) status.value = result
  } catch (e) {
    if (token === request) error.value = e.message
  }
}

function reloadDraft() {
  draftBase.value = storedDraft.value
  draft.value = JSON.parse(draftBase.value)
  cron.value = !!draft.value.scriptCron
}
watch(
  storedDraft,
  (value) => {
    if (!draftBase.value || !dirty.value || JSON.stringify(draft.value) === value) reloadDraft()
  },
  { immediate: true }
)
watch(
  persisted,
  () => {
    reviewVisible.value = false
    preview.value = null
    error.value = ''
    void refresh()
  },
  { immediate: true }
)
watch(
  [draft, fixture, mockState],
  () => {
    preview.value = null
  },
  { deep: true }
)

function settings() {
  if (cron.value && !draft.value.scriptCron.trim()) throw new Error(t('tasks.scriptCronRequired'))
  return scriptSettings(draft.value)
}

async function action(fn) {
  if (busy.value) return
  error.value = ''
  busy.value = true
  try {
    await fn()
  } catch (e) {
    if (e !== 'cancel' && e !== 'close') error.value = e.message || String(e)
  } finally {
    busy.value = false
  }
}

function test() {
  return action(async () => {
    preview.value = null
    const before = JSON.stringify([
      draft.value,
      props.task.description,
      fixture.value,
      mockState.value
    ])
    const result = await window.api.scriptTask('test', props.taskId, {
      draft: { ...settings(), description: props.task.description },
      mock: parse(fixture.value),
      state: parse(mockState.value)
    })
    if (
      !disposed &&
      before ===
        JSON.stringify([draft.value, props.task.description, fixture.value, mockState.value])
    )
      preview.value = result
  })
}

function saveDraft() {
  return action(async () => {
    const patch = settings()
    await window.api.scriptTask('validate', props.taskId, { draft: patch })
    if (disposed) return
    if (conflict.value) throw new Error(t('tasks.scriptReload'))
    await props.save(props.taskId, patch, draftBase.value)
    if (!disposed) reloadDraft()
    await refresh()
    ElMessage.success(t('tasks.scriptSaved'))
  })
}

function openReview() {
  const permissions = status.value.permissions
  originLines.value = permissions.origins.join('\n')
  options.value = {
    read: [...permissions.read],
    write: [...permissions.write],
    credentialOrigin: permissions.credentialOrigin,
    token: ''
  }
  reviewVisible.value = true
}

async function addFolder(mode) {
  const folder = await window.api.selectDirectory()
  if (folder && !options.value[mode].includes(folder)) options.value[mode].push(folder)
}

function confirmReview() {
  return action(async () => {
    if (!isCurrent.value || dirty.value || !reviewVisible.value)
      throw new Error(t('tasks.scriptReload'))
    await window.api.scriptTask('approve', props.taskId, {
      revision: status.value.revision,
      options: { ...options.value, origins: origins.value }
    })
    reviewVisible.value = false
    await refresh()
    ElMessage.success(t('tasks.scriptGranted'))
  })
}

function change(actionName) {
  return action(async () => {
    const { revision, pending } = status.value
    await ElMessageBox.confirm(t(`tasks.scriptConfirm_${actionName}`), t('tasks.triggerScript'), {
      type: 'warning'
    })
    if (disposed) return
    await window.api.scriptTask(actionName, props.taskId, { revision, eventId: pending })
    await refresh()
  })
}

defineExpose({ refresh, dirty })
</script>

<template>
  <section class="script-editor">
    <div class="toolbar">
      <strong>{{ t('tasks.scriptPeriod') }}</strong>
      <el-radio-group
        v-model="cron"
        size="small"
        @change="(useCron) => (draft.scriptCron = useCron ? '*/5 * * * *' : '')"
      >
        <el-radio-button :value="false">{{ t('tasks.scriptSeconds') }}</el-radio-button>
        <el-radio-button :value="true">Cron</el-radio-button>
      </el-radio-group>
      <el-button link type="primary" @click="guideVisible = true">{{
        t('tasks.scriptGuide')
      }}</el-button>
    </div>
    <div class="timing">
      <label v-if="cron"
        >Cron · {{ t('tasks.scriptLocal') }}
        <el-input v-model="draft.scriptCron" aria-label="Cron" placeholder="*/5 * * * *" />
      </label>
      <label v-else
        >{{ t('tasks.scriptPeriodSeconds') }}
        <el-input-number
          v-model="draft.scriptIntervalSeconds"
          controls-position="right"
          :min="5"
          :max="86400"
          :precision="0"
        />
      </label>
      <label
        >{{ t('tasks.scriptTimeout') }}
        <el-input-number
          v-model="draft.scriptTimeoutSeconds"
          controls-position="right"
          :min="1"
          :max="60"
          :precision="0"
        />
      </label>
      <label
        >{{ t('tasks.scriptCooldown') }}
        <el-input-number
          v-model="draft.scriptCooldownSeconds"
          controls-position="right"
          :min="0"
          :max="86400"
          :precision="0"
        />
      </label>
    </div>
    <p class="hint">{{ cron ? t('tasks.scriptCronHelp') : t('tasks.scriptPeriodHelp') }}</p>
    <details>
      <summary>
        {{ t('tasks.intervalTimeRangesLabel') }} ·
        {{ draft.intervalTimeRanges.length || t('tasks.scriptAllDay') }}
      </summary>
      <div v-for="(range, index) in draft.intervalTimeRanges" :key="index" class="toolbar">
        <el-time-picker
          v-model="draft.intervalTimeRanges[index]"
          is-range
          format="HH:mm"
          value-format="HH:mm"
          :clearable="false"
        />
        <el-button link type="danger" @click="draft.intervalTimeRanges.splice(index, 1)">{{
          t('tasks.scriptRemove')
        }}</el-button>
      </div>
      <el-button size="small" @click="draft.intervalTimeRanges.push(['09:00', '18:00'])"
        >+ {{ t('tasks.addTimeRange') }}</el-button
      >
    </details>
    <div class="toolbar"><strong>JavaScript</strong><small>async function main(ctx)</small></div>
    <el-input
      v-model="draft.script"
      class="source"
      type="textarea"
      :rows="9"
      :maxlength="32768"
      spellcheck="false"
      aria-label="JavaScript"
    />
    <p class="hint">
      {{ t('tasks.scriptOutputHelp') }} <code v-pre>{{ script.text }}</code>
    </p>
    <details>
      <summary>{{ t('tasks.scriptMock') }}</summary>
      <label
        >HTTP · response.data
        <el-input v-model="fixture" type="textarea" :rows="2" placeholder='{"value":42}'
      /></label>
      <label
        >ctx.state
        <el-input v-model="mockState" type="textarea" :rows="2" placeholder='{"count":1}'
      /></label>
    </details>
    <div class="toolbar">
      <el-button :loading="busy" @click="test">{{ t('tasks.scriptTest') }}</el-button>
      <el-button type="primary" :disabled="busy || !dirty || conflict" @click="saveDraft">{{
        t('tasks.scriptSave')
      }}</el-button>
      <el-button
        :disabled="busy || dirty || conflict || !isCurrent || !!status?.pending"
        @click="openReview"
        >{{ t('tasks.scriptReview') }}</el-button
      >
    </div>
    <p v-if="dirty" class="hint">{{ t('tasks.scriptDraft') }}</p>
    <div v-if="conflict" class="error">
      {{ t('tasks.scriptReload') }}
      <el-button link @click="reloadDraft">{{ t('tasks.scriptLoadSaved') }}</el-button>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div v-if="preview" class="preview">
      <strong>{{ t('tasks.scriptPreview') }}</strong>
      <pre>{{ preview.trigger ? preview.prompt : t('tasks.scriptNoTrigger') }}</pre>
      <details>
        <summary>{{ t('tasks.scriptResult') }} · {{ preview.durationMs }} ms</summary>
        <pre>{{ pretty(preview) }}</pre>
      </details>
    </div>
    <div v-if="status" class="status">
      <div class="toolbar">
        <el-tag :type="isCurrent && status.approved ? 'success' : 'warning'">{{
          t(isCurrent && status.approved ? 'tasks.scriptApproved' : 'tasks.scriptPending')
        }}</el-tag>
        <span>{{ t('tasks.scriptLastCheck') }} {{ format(status.lastCheckAt) }}</span>
        <el-button link type="primary" @click="refresh">{{ t('tasks.scriptRefresh') }}</el-button>
      </div>
      <p v-if="status.message">{{ status.message }}</p>
      <div v-if="status.pending" class="error">
        {{ t('tasks.scriptUnknown') }} <code>{{ status.pending }}</code>
        <div class="toolbar">
          <el-button :disabled="busy" @click="change('ack')">{{ t('tasks.scriptAck') }}</el-button>
          <el-button :disabled="busy" @click="change('discard')">{{
            t('tasks.scriptDiscard')
          }}</el-button>
        </div>
      </div>
      <details>
        <summary>{{ t('tasks.scriptStatus') }}</summary>
        <p>
          {{ t('tasks.scriptLastTrigger') }} {{ format(status.lastTriggerAt) }} ·
          {{ t('tasks.scriptNext') }} {{ format(status.nextCheckAt) }}
        </p>
        <pre>{{
          pretty({ state: status.state, logs: status.logs, failures: status.failures })
        }}</pre>
        <div class="toolbar">
          <el-button
            :disabled="
              busy || dirty || !isCurrent || !status.approved || !!status.pending || task.enabled
            "
            @click="change('initialize')"
            >{{ t('tasks.scriptInitialize') }}</el-button
          >
          <el-button
            :disabled="busy || !!status.pending || task.enabled"
            @click="change('reset')"
            >{{ t('tasks.scriptReset') }}</el-button
          >
          <el-button
            type="danger"
            plain
            :disabled="busy || !status.approved"
            @click="change('revoke')"
            >{{ t('tasks.scriptRevoke') }}</el-button
          >
        </div>
      </details>
    </div>
    <el-dialog
      v-model="guideVisible"
      :title="t('tasks.scriptGuide')"
      width="min(780px, 92vw)"
      append-to-body
    >
      <pre class="guide">{{ guide }}</pre>
    </el-dialog>
    <el-dialog
      v-model="reviewVisible"
      :title="t('tasks.scriptReview')"
      append-to-body
      width="min(720px, 94vw)"
      @closed="options.token = ''"
    >
      <div class="script-editor review">
        <p>{{ t('tasks.scriptReviewHelp') }}</p>
        <strong>{{ task.name }} · {{ task.conversationId || task.promptKey }}</strong>
        <details v-if="status?.reviewedSource && status.reviewedSource !== task.script" open>
          <summary>{{ t('tasks.scriptPrevious') }}</summary>
          <pre>{{ status.reviewedSource }}</pre>
        </details>
        <strong>{{ t('tasks.scriptCurrent') }}</strong>
        <pre>{{ task.script }}</pre>
        <strong>Prompt</strong>
        <pre>{{ task.description }}</pre>
        <label
          >{{ t('tasks.scriptOrigins')
          }}<el-input
            v-model="originLines"
            type="textarea"
            :rows="2"
            placeholder="https://example.org"
        /></label>
        <div v-for="mode in ['read', 'write']" :key="mode" class="toolbar">
          <el-button plain @click="addFolder(mode)">{{
            t(mode === 'read' ? 'tasks.scriptRead' : 'tasks.scriptWrite')
          }}</el-button>
          <el-tag
            v-for="(dir, i) in options[mode]"
            :key="dir"
            closable
            @close="options[mode].splice(i, 1)"
            >{{ dir }}</el-tag
          >
        </div>
        <label
          >{{ t('tasks.scriptCredential') }}
          <el-select
            v-model="options.credentialOrigin"
            clearable
            :placeholder="t('tasks.scriptCredentialOrigin')"
          >
            <el-option v-for="origin in origins" :key="origin" :value="origin" :label="origin" />
          </el-select>
          <el-input
            v-model="options.token"
            type="password"
            autocomplete="new-password"
            :placeholder="t('tasks.scriptTokenHint')"
          />
        </label>
        <p v-if="error" class="error">{{ error }}</p>
      </div>
      <template #footer>
        <el-button @click="reviewVisible = false">{{ t('common.cancel') }}</el-button>
        <el-button
          type="primary"
          :loading="busy"
          :disabled="dirty || !isCurrent"
          @click="confirmReview"
          >{{ t('tasks.scriptApprove') }}</el-button
        >
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.script-editor {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  width: 100%;
  font-size: 13px;
  color: var(--text-primary);
}
.toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
}
.toolbar .el-button {
  margin: 0;
}
.timing {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
  gap: 12px;
}
label {
  display: grid;
  gap: 6px;
  color: var(--text-secondary);
}
.timing .el-input-number {
  width: 100%;
}
.source :deep(textarea),
code,
pre {
  font:
    13px/1.6 Consolas,
    monospace;
}
.source :deep(textarea) {
  padding: 12px;
  tab-size: 2;
}
.hint,
small,
.status {
  color: var(--text-secondary);
  line-height: 1.6;
}
.error {
  color: var(--el-color-danger);
  overflow-wrap: anywhere;
}
summary {
  cursor: pointer;
  color: var(--el-color-primary);
}
details[open] > summary {
  margin-bottom: 10px;
}
details > label + label {
  margin-top: 8px;
}
p {
  margin: 0;
}
pre {
  padding: 12px;
  margin: 0;
  max-height: 220px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--bg-primary);
  border-radius: var(--radius-md);
}
.guide,
.review {
  max-height: 62vh;
  overflow: auto;
}
.guide {
  line-height: 1.8;
}
.status {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  border-top: 1px solid var(--border-primary);
  padding-top: 12px;
  overflow-wrap: anywhere;
}
</style>
