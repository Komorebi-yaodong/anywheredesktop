<script setup>
import { ref, computed } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus, ArrowRight, Refresh, Delete, Edit, ChatDotRound } from '@element-plus/icons-vue'
import QqIcon from './QqIcon.vue'
import RobotMark from './RobotMark.vue'
import {
  QQ_BOT_DASHBOARD_URL,
  QQ_BOT_INIT_PROMPT,
  DEFAULT_BOT_BEAT_PROMPT,
  DEFAULT_QQ_HEARTBEAT_PROMPT
} from '../../../shared/qqBotDefaults.js'

const visible = ref(false)
const page = ref('list')
const busy = ref(false)
const data = ref({ bots: [], agents: [], chats: [] })
const form = ref({})
const advanced = ref(false)
const chatTitles = computed(
  () => new Map(data.value.chats.map((chat) => [chat.conversationId, chat.title]))
)
const title = computed(
  () =>
    ({
      list: '机器人',
      choose: '添加机器人',
      edit: form.value.id ? '编辑 QQ 机器人' : '添加 QQ 机器人'
    })[page.value]
)
function emptyForm() {
  return {
    name: '',
    appId: '',
    secret: '',
    conversationId: '',
    agent: '',
    minutes: 30,
    seconds: 10,
    cooldown: 150,
    enabled: true,
    qqEnabled: true,
    prompt: DEFAULT_BOT_BEAT_PROMPT,
    qqPrompt: DEFAULT_QQ_HEARTBEAT_PROMPT
  }
}
async function run(work) {
  if (busy.value) return
  busy.value = true
  try {
    await work()
  } catch (error) {
    ElMessage.error(error.message || '操作失败')
  } finally {
    busy.value = false
  }
}
async function reload() {
  data.value = await window.api.robots('options')
  page.value = 'list'
  form.value = {}
}
function open() {
  visible.value = true
  page.value = 'list'
  run(reload)
}
function edit(bot = {}) {
  form.value = {
    ...emptyForm(),
    ...bot,
    prompt: bot.prompt || DEFAULT_BOT_BEAT_PROMPT,
    qqPrompt: bot.qqPrompt || DEFAULT_QQ_HEARTBEAT_PROMPT
  }
  advanced.value = false
  page.value = 'edit'
}
function back() {
  page.value = form.value.id || page.value === 'choose' ? 'list' : 'choose'
  form.value = {}
}
function openDashboard() {
  window.api.shellOpenExternal(QQ_BOT_DASHBOARD_URL).catch(() => {})
}
async function initializeBot(bot) {
  try {
    await window.api.copyText(QQ_BOT_INIT_PROMPT)
    const { config } = await window.api.getConfig()
    const dirPath = config?.webdav?.localChatPath
    if (!dirPath) throw new Error('未设置本地会话目录')
    const opened = await window.api.openConversation({
      dirPath,
      reference: bot.conversationId,
      activeOnly: true
    })
    if (!opened?.sessionData || !opened?.descriptor) throw new Error('打开绑定会话失败')
    await window.api.openWindow('window', {
      code: opened.sessionData?.CODE || 'AI',
      type: 'conversation',
      conversation: { descriptor: opened.descriptor, sessionData: opened.sessionData },
      conversationTitle: opened.descriptor.title
    })
    visible.value = false
    ElMessage.success('初始化提示词已复制，请在打开的会话中发送给机器人')
  } catch (error) {
    ElMessage.error(`初始化失败：${error.message || error}`)
  }
}
async function change(action, input) {
  await window.api.robots(action, input)
  form.value.secret = ''
  const { config } = await window.api.getConfig()
  window.dispatchEvent(new CustomEvent('local-config-updated', { detail: { tasks: config.tasks } }))
  await reload()
}
function save() {
  const input = { ...form.value }
  const original = data.value.bots.find((item) => item.id === input.id)
  if (original) {
    for (const key of [
      'minutes',
      'seconds',
      'cooldown',
      'enabled',
      'qqEnabled',
      'prompt',
      'qqPrompt'
    ]) {
      if (original[key] === input[key]) delete input[key]
    }
  }
  run(() => change('save', input))
}
async function remove(bot) {
  try {
    await ElMessageBox.confirm(`移除「${bot.name}」和两个心跳任务？会话将保留。`, '移除机器人', {
      confirmButtonText: '移除',
      cancelButtonText: '取消',
      type: 'warning'
    })
  } catch {
    return
  }
  run(() => change('remove', { id: bot.id }))
}
defineExpose({ open })
</script>

<template>
  <el-dialog
    v-model="visible"
    width="min(640px, 94vw)"
    top="8vh"
    class="robots-dialog"
    :close-on-click-modal="false"
    :show-close="!busy"
    :close-on-press-escape="!busy"
    destroy-on-close
    @closed="form = {}"
  >
    <template #header>
      <div class="dialog-heading">
        <component :is="page === 'edit' ? QqIcon : RobotMark" :size="page === 'edit' ? 28 : 22" />
        <span>{{ title }}</span>
      </div>
    </template>
    <section class="robots" v-loading="busy">
      <template v-if="page === 'list'">
        <div v-if="!data.bots.length" class="empty">
          <RobotMark :size="34" />
          <span>暂无机器人</span>
        </div>
        <div class="row" v-for="bot in data.bots" :key="bot.id">
          <el-avatar v-if="bot.avatar" :src="bot.avatar" shape="square" :size="40" />
          <QqIcon v-else :size="34" />
          <button class="identity" @click="edit(bot)">
            <strong>{{ bot.name }}</strong>
            <small>
              <i class="status-dot" :class="{ online: bot.status === '在线' }" />
              {{ bot.status }} · {{ chatTitles.get(bot.conversationId) || '会话不可用' }}
            </small>
          </button>
          <el-button
            text
            :icon="ChatDotRound"
            aria-label="初始化"
            title="初始化"
            @click="initializeBot(bot)"
          />
          <el-button
            text
            :icon="Refresh"
            aria-label="同步名称和头像"
            title="同步名称和头像"
            @click="
              run(() =>
                change('save', {
                  id: bot.id,
                  appId: bot.appId,
                  conversationId: bot.conversationId,
                  sync: true
                })
              )
            "
          />
          <el-button text :icon="Edit" aria-label="编辑" title="编辑" @click="edit(bot)" />
          <el-button text :icon="Delete" aria-label="移除机器人" @click="remove(bot)" />
        </div>
      </template>
      <button v-else-if="page === 'choose'" class="row choice" @click="edit()">
        <QqIcon :size="30" />
        <span>QQ 机器人</span>
        <el-icon class="right"><ArrowRight /></el-icon>
      </button>
      <el-form v-else label-position="top" class="bot-form" @submit.prevent="save">
        <div class="connect-hint">
          <QqIcon :size="20" />
          <span>
            在
            <button type="button" class="link" @click="openDashboard">QQ 开放平台</button>
            获取 App ID 和 App Secret
          </span>
        </div>
        <div class="form-grid">
          <el-form-item label="名称">
            <el-input v-model.trim="form.name" maxlength="60" placeholder="留空同步 QQ 名称" />
          </el-form-item>
          <el-form-item label="App ID">
            <el-input v-model.trim="form.appId" inputmode="numeric" maxlength="32" />
          </el-form-item>
          <el-form-item label="App Secret">
            <el-input
              v-model="form.secret"
              type="password"
              autocomplete="new-password"
              show-password
              :placeholder="form.id ? '留空保持不变' : ''"
            />
          </el-form-item>
          <el-form-item label="绑定会话">
            <el-select
              v-model="form.conversationId"
              filterable
              fit-input-width
              popper-class="robot-chat-select"
              :empty-values="[null, undefined]"
            >
              <el-option label="创建新会话" value="" />
              <el-option
                v-for="chat in data.chats"
                :key="chat.conversationId"
                :label="chat.title"
                :value="chat.conversationId"
              >
                <span class="chat-option">
                  <span class="chat-option-title">{{ chat.title }}</span>
                  <span class="chat-option-dot">·</span>
                  <small class="chat-option-id">{{ chat.conversationId.slice(0, 8) }}</small>
                </span>
              </el-option>
            </el-select>
          </el-form-item>
          <el-form-item v-if="!form.conversationId" label="Agent" class="span-2">
            <el-select v-model="form.agent" filterable :empty-values="[null, undefined]">
              <el-option label="默认 Agent" value="" />
              <el-option v-for="agent in data.agents" :key="agent" :label="agent" :value="agent" />
            </el-select>
          </el-form-item>
        </div>
        <button
          type="button"
          class="advanced"
          :aria-expanded="advanced"
          @click="advanced = !advanced"
        >
          <el-icon :class="{ expanded: advanced }"><ArrowRight /></el-icon>
          高级设置
        </button>
        <div v-if="advanced" class="advanced-panel">
          <div class="schedule-grid">
            <section class="schedule-col">
              <div class="schedule-head">
                <span>{{ form.beatName || '机器人心跳' }}</span>
                <el-switch v-model="form.enabled" size="small" />
              </div>
              <label class="field-row">
                <span>间隔</span>
                <el-input-number v-model="form.minutes" :min="1" :max="1440" size="small" />
                <span>分钟</span>
              </label>
              <el-input
                v-model="form.prompt"
                type="textarea"
                :rows="6"
                resize="none"
                placeholder="默认提示词"
              />
            </section>
            <section class="schedule-col">
              <div class="schedule-head">
                <span>{{ form.qqName || 'QQ 心跳' }}</span>
                <el-switch v-model="form.qqEnabled" size="small" />
              </div>
              <div v-if="form.cron" class="field-row">
                <span>Cron</span>
                <code>{{ form.cron }}</code>
              </div>
              <label v-else class="field-row">
                <span>检查间隔</span>
                <el-input-number v-model="form.seconds" :min="5" :max="86400" size="small" />
                <span>秒</span>
              </label>
              <label class="field-row">
                <span>触发后暂停</span>
                <el-input-number v-model="form.cooldown" :min="0" :max="86400" size="small" />
                <span>秒</span>
              </label>
              <el-input
                v-model="form.qqPrompt"
                type="textarea"
                :rows="6"
                resize="none"
                placeholder="默认提示词"
              />
            </section>
          </div>
        </div>
      </el-form>
    </section>
    <template #footer>
      <el-button
        v-if="page === 'list'"
        :icon="Plus"
        type="primary"
        :disabled="busy"
        @click="page = 'choose'"
      >
        添加
      </el-button>
      <el-button v-else :disabled="busy" @click="back">返回</el-button>
      <el-button
        v-if="page === 'edit'"
        type="primary"
        :loading="busy"
        :disabled="!form.appId || (!form.id && !form.secret)"
        @click="save"
      >
        {{ form.id ? '保存' : '创建' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.robots {
  max-height: 68vh;
  overflow: auto;
  padding: 2px 2px 4px;
  color: var(--el-text-color-primary);
}
button:not(.el-button) {
  border: 0;
  background: none;
  cursor: pointer;
  color: inherit;
  text-align: left;
}
.dialog-heading {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 16px;
  font-weight: 600;
}
.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 46px 0;
  color: var(--el-text-color-secondary);
}
.row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 2px;
  width: 100%;
}
.row + .row {
  border-top: 1px solid var(--el-border-color-lighter);
}
.row .el-button {
  margin: 0;
  padding: 6px;
}
.identity {
  flex: 1;
  min-width: 0;
}
.identity > * {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.identity small {
  color: var(--el-text-color-secondary);
  margin-top: 5px;
}
.status-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 4px;
  border-radius: 50%;
  background: var(--el-text-color-placeholder);
  vertical-align: 1px;
}
.status-dot.online {
  background: var(--el-color-success);
}
.choice {
  width: 100%;
  gap: 12px;
  font-size: 15px;
}
.right {
  margin-left: auto;
}
button.choice:hover,
.identity:hover strong {
  color: var(--el-color-primary);
}
.bot-form {
  padding-top: 2px;
}
.connect-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 14px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.link {
  padding: 0;
  color: var(--el-color-primary);
  font-size: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.form-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  column-gap: 16px;
}
.span-2 {
  grid-column: 1 / -1;
}
.robots :deep(.el-form-item) {
  margin-bottom: 14px;
}
.robots :deep(.el-form-item__label) {
  margin-bottom: 4px;
  line-height: 20px;
}
.robots :deep(.el-select),
.robots :deep(.el-input-number) {
  width: 100%;
}
button.advanced {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 0;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
.expanded {
  transform: rotate(90deg);
}
.advanced-panel {
  padding-top: 12px;
  border-top: 1px solid var(--el-border-color-lighter);
}
.schedule-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 18px;
}
.schedule-col {
  min-width: 0;
}
.schedule-head,
.field-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.schedule-head {
  justify-content: space-between;
  margin-bottom: 8px;
  font-size: 13px;
  font-weight: 600;
}
.field-row {
  justify-content: flex-start;
  margin: 8px 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.field-row .el-input-number {
  width: 86px;
  flex: 0 0 86px;
}
.field-row code {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-primary);
}
.schedule-col .el-textarea {
  margin-top: 8px;
}
.schedule-col :deep(.el-textarea__inner) {
  font-size: 12px;
  line-height: 1.5;
}
:global(.robot-chat-select .chat-option) {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  width: 100%;
}
:global(.robot-chat-select .chat-option-title) {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
:global(.robot-chat-select .chat-option-dot) {
  flex: none;
  color: var(--el-text-color-placeholder);
}
:global(.robot-chat-select .chat-option-id) {
  flex: none;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.2;
}
@media (max-width: 560px) {
  .form-grid,
  .schedule-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
