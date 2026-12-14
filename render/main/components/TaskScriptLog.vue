<script setup>
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, CopyDocument } from '@element-plus/icons-vue'

const visible = defineModel({ type: Boolean, required: true })
const props = defineProps({
  taskId: { type: String, required: true },
  taskName: { type: String, required: true },
  checkId: { type: String, default: '' },
  status: { type: Object, default: null },
  error: { type: String, default: '' },
  busy: Boolean
})
const emit = defineEmits(['settle'])
const { t, locale } = useI18n()
const log = ref(null)
const loading = ref(false)
const loadError = ref('')
const feedback = ref('')
const selectedId = ref('')
const run = computed(() => log.value?.selected)
const details = computed(() => run.value?.details)
const isLatest = computed(() => !selectedId.value || selectedId.value === log.value?.checks[0]?.id)
const errorTarget = computed(() =>
  log.value?.checks.some((check) => check.id === log.value.lastErrorId)
)
const outcomes = {
  failed: 'scriptFailed',
  unchanged: 'scriptNoTrigger',
  triggered: 'scriptTriggered',
  pending: 'scriptUnknown',
  discarded: 'scriptDiscarded'
}
const stages = {
  schedule: 'scriptLogSchedule',
  script: 'scriptLogScript',
  request: 'scriptLogRequest',
  prompt: 'scriptLogPrompt',
  delivery: 'scriptLogDelivery'
}
const stage = computed(() => stages[details.value?.stage])
const clock = computed(
  () =>
    new Intl.DateTimeFormat(locale.value === 'en' ? 'en-GB' : 'zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      fractionalSecondDigits: 3
    })
)
const dateTime = (time) =>
  new Date(time).toLocaleString(locale.value === 'en' ? 'en-GB' : 'zh-CN', { hour12: false })
const source = (item) =>
  item.manual == null ? '' : t(item.manual ? 'tasks.scriptManual' : 'tasks.scriptAuto')
const outcome = (item) => t('tasks.' + outcomes[item.outcome])
const requestStatus = (item) =>
  item.status
    ? [item.status, item.statusText].filter(Boolean).join(' ')
    : t(item.error ? 'tasks.scriptFailed' : 'tasks.statusSuccess')
const diagnosis = computed(() => {
  if (!run.value || !['failed', 'pending'].includes(run.value.outcome)) return ''
  const reason = run.value.message
  if (reason === 'script_timeout') return t('tasks.scriptLogTimeOut')
  if (reason === 'script_cancelled') return t('tasks.scriptLogCancelled')
  const missing = reason?.match(/^missing_template_variable: (script\..+)$/)
  return missing ? t('tasks.scriptMissingField', { variable: '{{' + missing[1] + '}}' }) : ''
})
const output = computed(() => {
  if (!run.value) return ''
  const lines = [...(details.value?.logs ?? run.value.logs ?? [])]
  const result = details.value?.output
  if (result) {
    lines.push('trigger: ' + result.trigger)
    if (result.message) lines.push('message: ' + result.message)
    if (result.fields.length)
      lines.push(
        t('tasks.scriptLogFields') + ': ' + result.fields.map((key) => 'data.' + key).join(', ')
      )
  } else if (run.value.message && !['failed', 'pending'].includes(run.value.outcome))
    lines.push(run.value.message)
  return lines.join('\n')
})

let generation = 0
let timer
async function load(checkId) {
  const token = ++generation
  selectedId.value = checkId
  loading.value = true
  loadError.value = ''
  try {
    const data = await window.api.scriptTask('runLog', props.taskId, { checkId })
    if (token !== generation) return
    log.value = data
    selectedId.value = data.selected?.id || ''
    feedback.value = ''
  } catch (err) {
    if (token === generation) loadError.value = err.message
  } finally {
    if (token === generation) loading.value = false
  }
}
watch(visible, (open) => {
  if (open) {
    log.value = null
    void load(props.checkId)
  } else generation++
})
// Follow the latest run, but never move someone away from the historical check they are reading.
watch(
  () => [props.status?.checks?.[0]?.id, props.status?.checks?.[0]?.outcome, props.status?.pending],
  (next, prev) => {
    if (visible.value && next.some((v, i) => v !== prev[i])) {
      const selection = log.value ? (isLatest.value ? '' : selectedId.value) : props.checkId
      void load(selection)
    }
  }
)
onBeforeUnmount(() => {
  generation++
  clearTimeout(timer)
})

async function copyRun() {
  const item = run.value
  if (!item) return
  const lines = [
    props.taskName,
    [dateTime(item.time), source(item), outcome(item)].filter(Boolean).join(' · ')
  ]
  if (details.value) lines.push(`${t('tasks.scriptLogDuration')}: ${details.value.durationMs} ms`)
  if (['failed', 'pending'].includes(item.outcome)) {
    if (stage.value) lines.push(t('tasks.' + stage.value))
    lines.push(item.message, diagnosis.value)
  }
  for (const request of details.value?.requests ?? []) {
    lines.push(
      [
        clock.value.format(request.time),
        request.method,
        request.address,
        request.tool,
        requestStatus(request),
        request.durationMs + ' ms',
        request.error
      ]
        .filter(Boolean)
        .join('  ')
    )
  }
  if (output.value) lines.push(t('tasks.scriptLogOutput'), output.value)
  try {
    const result = await window.api.copyText(lines.filter(Boolean).join('\n'))
    feedback.value =
      result?.ok === false || result?.success === false ? 'scriptCopyFailed' : 'scriptCopied'
  } catch {
    feedback.value = 'scriptCopyFailed'
  }
  clearTimeout(timer)
  timer = setTimeout(() => {
    feedback.value = ''
  }, 1500)
}
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="t('tasks.scriptStatus')"
    width="min(860px, calc(100vw - 32px))"
    align-center
    append-to-body
    destroy-on-close
    @closed="log = null"
  >
    <template #header="{ titleId, titleClass }">
      <div class="log-header">
        <span :id="titleId" :class="titleClass">{{ t('tasks.scriptStatus') }}</span>
        <span class="task-name">{{ taskName }}</span>
        <el-button
          size="small"
          :disabled="!run || loading"
          :icon="feedback === 'scriptCopied' ? Check : CopyDocument"
          @click="copyRun"
          >{{ t('tasks.' + (feedback || 'scriptCopyRun')) }}</el-button
        >
      </div>
    </template>
    <div class="log-view" :aria-busy="loading">
      <div v-if="loadError" class="failure">{{ loadError }}</div>
      <div
        v-if="isLatest && error && error !== log?.lastError && error !== run?.message"
        class="failure"
      >
        {{ error }}
      </div>
      <section v-if="(!run || isLatest) && status?.pending && !status.running" class="run-switch">
        <el-button size="small" :disabled="busy" @click="emit('settle', 'ack')">{{
          t('tasks.scriptAck')
        }}</el-button>
        <el-button size="small" :disabled="busy" @click="emit('settle', 'discard')">{{
          t('tasks.scriptDiscard')
        }}</el-button>
      </section>
      <div v-if="!run" class="empty">
        {{
          t(
            loading
              ? 'tasks.scriptLogLoading'
              : status?.running
                ? 'tasks.scriptLogRunning'
                : 'tasks.scriptNoRun'
          )
        }}
      </div>
      <template v-else>
        <div class="run-switch">
          <el-select
            :model-value="selectedId"
            :aria-label="t('tasks.scriptLogWhen')"
            class="run-picker"
            @change="load"
          >
            <el-option
              v-for="(item, i) in log.checks"
              :key="item.id"
              :value="item.id"
              :label="
                [
                  i === 0 ? t('tasks.scriptLogLatest') : '',
                  dateTime(item.time),
                  source(item),
                  outcome(item)
                ]
                  .filter(Boolean)
                  .join(' · ')
              "
            />
          </el-select>
          <span v-if="details">{{ t('tasks.scriptLogDuration') }} {{ details.durationMs }} ms</span>
          <span v-if="status?.running">{{ t('tasks.scriptLogRunning') }}</span>
        </div>
        <div :key="run.id" class="log-scroll" tabindex="0">
          <section v-if="['failed', 'pending'].includes(run.outcome)" class="failure">
            <strong
              >{{ t('tasks.scriptLogError')
              }}<template v-if="stage"> · {{ t('tasks.' + stage) }}</template></strong
            >
            <div v-if="diagnosis">{{ diagnosis }}</div>
            <code>{{ run.message }}</code>
          </section>
          <section v-if="details">
            <h3>
              {{ t('tasks.scriptRequests') }} <span>{{ details.requests.length }}</span>
            </h3>
            <ol v-if="details.requests.length" class="requests">
              <li
                v-for="(item, index) in details.requests"
                :key="index"
                :class="{ failed: item.error }"
              >
                <div class="request-line">
                  <time>{{ clock.format(item.time) }}</time>
                  <b>{{ item.method }}</b>
                  <code class="address">{{ item.address }}</code>
                  <span class="request-status">{{ requestStatus(item) }}</span>
                  <span>{{ item.durationMs }} ms</span>
                </div>
                <div v-if="item.tool" class="tool">
                  {{ t('tasks.scriptLogTool') }} · <code>{{ item.tool }}</code>
                </div>
                <div v-if="item.error && item.error !== 'HTTP ' + item.status" class="reason">
                  {{ item.error }}
                </div>
              </li>
            </ol>
            <div v-else>{{ t('tasks.scriptNoRequests') }}</div>
          </section>
          <div v-else>{{ t('tasks.scriptLegacyLog') }}</div>
          <section v-if="output || details">
            <h3>{{ t('tasks.scriptLogOutput') }}</h3>
            <pre>{{ output || t('tasks.scriptLogEmpty') }}</pre>
          </section>
          <div v-if="isLatest && status?.cooldownUntil && status.nextCheckAt">
            {{ t('tasks.scriptCooldownUntil') }} {{ dateTime(status.cooldownUntil) }}
          </div>
          <div
            v-if="
              isLatest &&
              log.lastError &&
              log.lastErrorId !== run.id &&
              log.lastError !== run.message
            "
            class="previous-error"
          >
            <span>{{ t('tasks.scriptLastError') }} · {{ dateTime(log.lastErrorAt) }}</span>
            <el-button v-if="errorTarget" link size="small" @click="load(log.lastErrorId)">{{
              t('tasks.scriptViewError')
            }}</el-button>
            <code>{{ log.lastError }}</code>
          </div>
        </div>
      </template>
    </div>
  </el-dialog>
</template>

<style scoped>
.log-header,
.run-switch,
.request-line,
.previous-error {
  display: flex;
  align-items: center;
  gap: 8px 12px;
  flex-wrap: wrap;
}
.log-header {
  padding-right: 32px;
}
.task-name {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-secondary);
}
.log-view {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-height: min(72vh, calc(100vh - 148px));
  padding: 14px 12px 6px;
  line-height: 1.55;
  color: var(--text-secondary);
  font-size: 13px;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.run-picker {
  width: min(100%, 365px);
}
.log-scroll {
  overflow: auto;
  overscroll-behavior: contain;
  user-select: text;
  padding-right: 4px;
}
.log-scroll > * + * {
  margin-top: 16px;
}
h3 {
  margin: 0 0 8px;
  font-size: 14px;
  color: var(--text-primary);
  font-weight: 600;
}
h3 span {
  color: var(--text-secondary);
  margin-left: 5px;
}
.requests,
pre,
.failure {
  padding: 0;
  margin: 0;
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-md, 8px);
  list-style: none;
}
.requests li,
pre,
.failure {
  padding: 10px 12px;
}
.requests li + li {
  border-top: 1px solid var(--border-primary);
}
.request-line b,
.address,
pre {
  color: var(--text-primary);
}
.request-line b,
code,
pre {
  font:
    13px/1.6 Consolas,
    monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.request-line b {
  font-weight: 600;
}
.address {
  flex: 1 1 225px;
  min-width: 0;
}
.request-status {
  color: var(--el-color-success);
  font-weight: 600;
}
.failed .request-status,
.reason,
.failure {
  color: var(--el-color-danger);
}
.tool,
.reason {
  margin-top: 4px;
}
pre {
  background: var(--el-fill-color-light);
}
.failure {
  background: color-mix(in srgb, var(--el-color-danger) 8%, transparent);
  border-color: color-mix(in srgb, var(--el-color-danger) 26%, transparent);
}
.failure strong {
  font-weight: 600;
  display: block;
  margin-bottom: 3px;
}
.previous-error {
  border-top: 1px solid var(--border-primary);
  padding-top: 12px;
}
.previous-error code {
  flex-basis: 100%;
}
.empty {
  text-align: center;
  padding: 40px 0;
}
</style>
