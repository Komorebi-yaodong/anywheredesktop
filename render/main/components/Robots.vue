<script setup>
import { ref, computed } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus, ArrowRight, Refresh, Delete, Service } from '@element-plus/icons-vue'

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
    ...bot
  }
  advanced.value = false
  page.value = 'edit'
}
function back() {
  page.value = form.value.id || page.value === 'choose' ? 'list' : 'choose'
  form.value = {}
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
    await ElMessageBox.confirm(
      `移除「${bot.name}」和两个心跳任务？会话和消息记录将保留。`,
      '移除机器人',
      { confirmButtonText: '移除', cancelButtonText: '取消', type: 'warning' }
    )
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
    :title="title"
    width="min(500px, 92vw)"
    top="9vh"
    :close-on-click-modal="false"
    :show-close="!busy"
    :close-on-press-escape="!busy"
    destroy-on-close
    @closed="form = {}"
  >
    <section class="robots" v-loading="busy">
      <template v-if="page === 'list'">
        <div v-if="!data.bots.length" class="empty">暂无机器人</div>
        <div class="row" v-for="bot in data.bots" :key="bot.id">
          <el-avatar :src="bot.avatar" shape="square" :size="36">QQ</el-avatar>
          <button class="identity" @click="edit(bot)">
            <strong>{{ bot.name }}</strong
            ><small
              >QQ · {{ bot.status }} ·
              {{ chatTitles.get(bot.conversationId) || '会话不可用' }}</small
            >
          </button>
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
          <el-button text @click="edit(bot)">编辑</el-button>
          <el-button text :icon="Delete" aria-label="移除机器人" @click="remove(bot)" />
        </div>
      </template>
      <button v-else-if="page === 'choose'" class="row choice" @click="edit()">
        <el-icon :size="22"><Service /></el-icon>QQ 机器人<el-icon class="right"
          ><ArrowRight
        /></el-icon>
      </button>
      <el-form v-else label-position="top" @submit.prevent="save">
        <el-form-item label="名称"
          ><el-input v-model.trim="form.name" maxlength="60" placeholder="留空同步 QQ 名称"
        /></el-form-item>
        <el-form-item label="App ID"
          ><el-input v-model.trim="form.appId" inputmode="numeric" maxlength="32"
        /></el-form-item>
        <el-form-item label="App Secret"
          ><el-input
            v-model="form.secret"
            type="password"
            autocomplete="new-password"
            show-password
            :placeholder="form.id ? '留空保持不变' : ''"
        /></el-form-item>
        <el-form-item label="绑定会话">
          <el-select v-model="form.conversationId" filterable :empty-values="[null, undefined]">
            <el-option label="创建新会话" value="" />
            <el-option
              v-for="chat in data.chats"
              :key="chat.conversationId"
              :label="chat.title"
              :value="chat.conversationId"
              ><span>{{ chat.title }}</span
              ><small class="right">{{ chat.conversationId.slice(0, 8) }}</small></el-option
            >
          </el-select>
        </el-form-item>
        <el-form-item v-if="!form.conversationId" label="Agent">
          <el-select v-model="form.agent" filterable :empty-values="[null, undefined]"
            ><el-option label="默认 Agent" value="" /><el-option
              v-for="agent in data.agents"
              :key="agent"
              :label="agent"
              :value="agent"
          /></el-select>
        </el-form-item>
        <button
          type="button"
          class="advanced"
          :aria-expanded="advanced"
          @click="advanced = !advanced"
        >
          <el-icon :class="{ expanded: advanced }"><ArrowRight /></el-icon>高级设置
        </button>
        <div v-if="advanced" class="schedule">
          <div class="line">
            {{ form.beatName || '机器人心跳' }}<el-switch v-model="form.enabled" size="small" />
          </div>
          <label class="line"
            >间隔（分钟）<el-input-number v-model="form.minutes" :min="1" :max="1440" size="small"
          /></label>
          <el-input
            v-model="form.prompt"
            type="textarea"
            :rows="2"
            placeholder="默认检查未读与待办"
          />
          <div class="line second">
            {{ form.qqName || 'QQ 心跳' }}<el-switch v-model="form.qqEnabled" size="small" />
          </div>
          <div v-if="form.cron" class="line">Cron {{ form.cron }}</div>
          <label v-else class="line"
            >检查间隔（秒）<el-input-number
              v-model="form.seconds"
              :min="5"
              :max="86400"
              size="small"
          /></label>
          <label class="line"
            >触发后暂停（秒）<el-input-number
              v-model="form.cooldown"
              :min="0"
              :max="86400"
              size="small"
          /></label>
          <el-input
            v-model="form.qqPrompt"
            type="textarea"
            :rows="2"
            placeholder="默认处理 QQ 未读消息"
          />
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
        >添加</el-button
      >
      <el-button v-else :disabled="busy" @click="back">返回</el-button>
      <el-button
        v-if="page === 'edit'"
        type="primary"
        :loading="busy"
        :disabled="!form.appId || (!form.id && !form.secret)"
        @click="save"
        >{{ form.id ? '保存' : '创建' }}</el-button
      >
    </template>
  </el-dialog>
</template>

<style scoped>
.robots {
  max-height: 62vh;
  overflow: auto;
  padding: 4px 6px;
  color: var(--el-text-color-primary);
}
button:not(.el-button) {
  border: 0;
  background: none;
  cursor: pointer;
  color: inherit;
  text-align: left;
}
.empty {
  text-align: center;
  padding: 42px 0;
  color: var(--el-text-color-secondary);
}
.row,
.line,
.advanced {
  display: flex;
  align-items: center;
  gap: 8px;
}
.row {
  padding: 14px 0;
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
small {
  color: var(--el-text-color-secondary);
  margin-top: 5px;
}
.choice {
  font-size: 15px;
  gap: 12px;
}
.right {
  margin-left: auto;
  float: right;
}
button.choice:hover,
.identity:hover strong {
  color: var(--el-color-primary);
}
.robots :deep(.el-form-item) {
  margin-bottom: 14px;
}
.robots :deep(.el-form-item__label) {
  margin-bottom: 4px;
}
button.advanced {
  padding: 6px 0;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
.expanded {
  transform: rotate(90deg);
}
.schedule {
  font-size: 13px;
  padding: 6px 0;
}
.line {
  justify-content: space-between;
  margin: 9px 0;
  overflow-wrap: anywhere;
}
.second {
  margin-top: 20px;
}
</style>
