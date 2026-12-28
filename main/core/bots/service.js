import fs from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pinyin } from 'pinyin-pro'
import { writeDurableFile } from '../durableFiles.js'
import { setCurrentTaskDeviceEnabled } from '../task_devices.js'
import { scriptDefaults } from '../../../shared/scriptTrigger.js'
import { QQClient } from './qq.js'
import { Messages } from './messages.js'
import { botServer, prefix, invokeQQ } from './tools.js'
import {
  DEFAULT_BOT_BEAT_PROMPT,
  DEFAULT_QQ_HEARTBEAT_PROMPT
} from '../../../shared/qqBotDefaults.js'

const pollScript = `async function main(ctx) {
  const sessions = ctx.bot?.sessions || []
  const prev = ctx.state?.seq || {}
  const cur = {}
  const changed = []
  for (const item of sessions) {
    cur[item.id] = item.last_seq
    if (prev[item.id] === undefined || item.last_seq > prev[item.id]) changed.push(item)
  }
  const nextState = {seq: cur, at: new Date().toISOString()}
  if (!changed.length) return {trigger: false, nextState, message: '无新消息'}
  const parts = changed.map(item => {
    const shortId = String(item.id).slice(0, 4)
    if (item.scene === 'group') {
      return item.name && item.name !== item.id ? '群「' + item.name + '」[' + shortId + ']' : '群聊[' + shortId + ']'
    }
    return item.name && item.name !== item.id ? item.name + ' 私聊[' + shortId + ']' : '私聊[' + shortId + ']'
  })
  const summary = 'QQ 有新消息：' + parts.map((label, i) => label + ' seq 到 ' + changed[i].last_seq).join('；')
  return {trigger: true, data: {text: summary, changed, count: changed.length}, nextState, message: summary}
}`
const pollId = (id) => `task_qq_${id}`
const beatId = (id) => `task_bot_${id}`
const validId = (id) => /^[a-f0-9]{32}$/.test(id)
const validApp = (id) => /^\d{1,32}$/.test(id)
function bounded(value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`请输入 ${min} 到 ${max} 的整数`)
  return value
}
function resolvePrompt(text, input = {}) {
  return String(text || '')
    .replaceAll('{tz}', input.timezone || 'Asia/Shanghai')
    .replaceAll('{botName}', input.botName || '{botName}')
}
function legacyBeatPrompt(text) {
  return (
    text.startsWith('检查待处理的 QQ 消息和已有待办') ||
    text.startsWith('你是 {bot} 的值守助手') ||
    text.includes('{memory_dir}') ||
    text.includes('router_state.json') ||
    text.includes('\\bots\\')
  )
}
function shortToolPrefix(name) {
  const segments = String(name || '').match(/[A-Za-z0-9]+|[\u3400-\u9fff]+/g) || []
  let value = ''
  for (const segment of segments) {
    if (/^[A-Za-z0-9]+$/.test(segment)) value += segment.toLowerCase()
    else value += pinyin(segment, { pattern: 'first', toneType: 'none', type: 'array' }).join('')
  }
  value = value.replace(/[^a-zA-Z0-9_]/g, '')
  if (!value) value = 'qq'
  if (!/^[a-zA-Z_]/.test(value)) value = 'bot' + value
  return value
}
function uniqueToolPrefix(name, others) {
  const base = shortToolPrefix(name)
  let candidate = base
  for (let i = 2; others.some((bot) => bot.toolPrefix === candidate); i++) candidate = `${base}${i}`
  return candidate
}
function profile(user) {
  const avatar = String(user?.avatar || '').replace(/^http:/i, 'https:')
  return {
    name: String(user?.username || '')
      .trim()
      .slice(0, 60),
    avatar: /^https:\/\//i.test(avatar) ? avatar : ''
  }
}
function botsOf(tasks) {
  const bots = new Map()
  for (const [key, task] of Object.entries(tasks || {})) {
    const bot = task?.qqBot
    if (
      bot &&
      validId(bot.id) &&
      validApp(bot.appId) &&
      [beatId(bot.id), pollId(bot.id)].includes(key)
    )
      bots.set(bot.id, bot)
  }
  return [...bots.values()]
}
function unique(base, taken) {
  let name = base
  for (let i = 2; taken(name); i++) name = `${base}${i}`
  return name
}
export function updatePair(tasks, bot, input) {
  const beat = beatId(bot.id),
    poll = pollId(bot.id)
  const names = new Set(
    Object.entries(tasks)
      .filter(([key]) => key !== beat && key !== poll)
      .map(([, task]) => task.name)
  )
  const stem = unique(
    bot.name,
    (name) => names.has(`${name}-机器人心跳`) || names.has(`${name}-QQ心跳`)
  )
  for (const key of [beat, poll]) {
    const qq = key === poll
    const old = tasks[key]
    const suffix = qq ? '-QQ心跳' : '-机器人心跳'
    const task = old || {
      triggerType: qq ? 'script' : 'interval',
      intervalStartTime: '00:00',
      intervalMinutes: 30,
      intervalTimeRanges: [],
      ...(qq
        ? {
            ...scriptDefaults,
            script: pollScript,
            scriptIntervalSeconds: 10,
            scriptCooldownSeconds: 150
          }
        : {}),
      extraMcp: [...(input.extraMcp || [])],
      extraSkills: [],
      autoClose: false,
      autoSave: true,
      autoSaveProjectId: '',
      showWindow: false,
      history: [],
      lastRunTime: qq ? 0 : Date.now()
    }
    const generated = stem + suffix
    const previousSuffix = qq ? '-QQ心跳' : '-机器人心跳'
    if (!old || !task.name || task.name === `${old.qqBot?.name || ''}${previousSuffix}`)
      task.name = generated
    task.generatedBotName = generated
    task.qqBot = bot
    task.conversationId = bot.conversationId
    task.promptKey = ''
    if ((!Array.isArray(task.extraMcp) || task.extraMcp.length === 0) && input.extraMcp?.length)
      task.extraMcp = [...input.extraMcp]
    const prompt = (qq ? input.qqPrompt : input.prompt)?.trim()
    const defaultPrompt = qq ? DEFAULT_QQ_HEARTBEAT_PROMPT : DEFAULT_BOT_BEAT_PROMPT
    const legacyPrompt = qq
      ? 'QQ 有 {{script.count}} 条待处理消息。'
      : '检查待处理的 QQ 消息和已有待办，无事不打扰。'
    if (prompt) task.description = resolvePrompt(prompt, input)
    else if (
      !old ||
      !task.description ||
      task.description.startsWith(legacyPrompt) ||
      (!qq && legacyBeatPrompt(task.description))
    )
      task.description = resolvePrompt(defaultPrompt, input)
    if (qq) {
      task.scriptIntervalSeconds = bounded(
        input.seconds ?? task.scriptIntervalSeconds ?? 10,
        5,
        86400
      )
      task.scriptCooldownSeconds = bounded(
        input.cooldown ?? task.scriptCooldownSeconds ?? 150,
        0,
        86400
      )
    } else task.intervalMinutes = bounded(input.minutes ?? task.intervalMinutes ?? 30, 1, 1440)
    const enabled = qq ? input.qqEnabled : input.enabled
    if (!old || typeof enabled === 'boolean') setCurrentTaskDeviceEnabled(task, enabled ?? true)
    tasks[key] = task
  }
}

export function createBots({
  directory,
  safeStorage,
  data,
  conversations,
  dav,
  Client = QQClient
}) {
  const live = new Map()
  const pendingSaves = new Map()
  const vault = path.join(directory, 'credentials.json')
  let secrets = {},
    stopped = false,
    chain = Promise.resolve(),
    loadError = false
  const ready = fs
    .mkdir(directory, { recursive: true })
    .then(() => fs.readFile(vault, 'utf8'))
    .then((raw) => {
      secrets = JSON.parse(raw)
    })
    .catch((error) => {
      loadError = error.code !== 'ENOENT'
    })
  function serial(work) {
    const job = chain.then(async () => {
      await ready
      if (stopped || loadError) throw new Error('机器人凭据库不可用')
      return work()
    })
    chain = job.catch(() => {})
    return job
  }
  function encrypt(value) {
    if (
      !safeStorage.isEncryptionAvailable() ||
      safeStorage.getSelectedStorageBackend?.() === 'basic_text'
    )
      throw new Error('请先启用系统密钥库')
    return safeStorage.encryptString(JSON.stringify(value)).toString('base64')
  }
  function credentials(bot) {
    try {
      const entry = JSON.parse(safeStorage.decryptString(Buffer.from(secrets[bot.id], 'base64')))
      if (entry.appId === bot.appId && entry.conversationId === bot.conversationId) return entry
    } catch {
      /* Restored configurations need local authorization. */
    }
    return null
  }
  async function persist(next) {
    await writeDurableFile(vault, JSON.stringify(next), JSON.parse)
    secrets = next
  }
  function databaseFile(appId) {
    return path.join(directory, `qq-${appId}.sqlite`)
  }
  function closeEntryStore(entry) {
    if (entry.storeClosed) return
    entry.storeClosed = true
    entry.store.close()
    entry.onRetired?.()
  }
  function retire(entry) {
    entry.client.close()
    if (!entry.inflight) {
      closeEntryStore(entry)
      return Promise.resolve()
    }
    entry.retired = true
    return new Promise((resolve) => {
      entry.onRetired = resolve
    })
  }
  function openStore(appId) {
    try {
      mkdirSync(directory, { recursive: true })
      return new Messages(databaseFile(appId))
    } catch (error) {
      throw new Error('无法打开机器人消息数据库，请检查本地数据目录权限')
    }
  }
  function loadGroupName(entry, chatId) {
    if (
      !entry?.store ||
      !chatId ||
      entry.store.hasGroupInfo(chatId) ||
      entry.groupRequests.has(chatId)
    )
      return
    entry.groupRequests.add(chatId)
    Promise.resolve(entry.client.request(`/v2/groups/${encodeURIComponent(chatId)}/info`))
      .then((info) => {
        if (!entry.client.closed) entry.store.setGroupName(chatId, info?.group_name || '')
      })
      .catch(() => {
        if (!entry.client.closed) entry.store.setGroupName(chatId, '')
      })
      .finally(() => entry.groupRequests.delete(chatId))
  }
  function open(bot, secret) {
    const store = openStore(bot.appId)
    const entry = { bot, store, client: null, inflight: 0, groupRequests: new Set() }
    entry.client = new Client(bot.appId, secret, (row) => {
      if (entry.client.closed) return
      if (row.scene === 'group') loadGroupName(entry, row.chat_id)
      store.append(row)
    })
    return entry
  }
  function reconcile(config) {
    const bots = botsOf(config.tasks)
    for (const [id, entry] of live) {
      const bot = bots.find((item) => item.id === id)
      if (
        bot &&
        bot.appId === entry.bot.appId &&
        bot.conversationId === entry.bot.conversationId &&
        entry.root === config.webdav?.localChatPath
      )
        continue
      live.delete(id)
      retire(entry)
    }
    for (const bot of bots) {
      if (live.has(bot.id) || !config.webdav?.localChatPath) continue
      const grant = credentials(bot)
      if (!grant || grant.root !== config.webdav.localChatPath) continue
      const entry = open(bot, grant.secret)
      entry.root = grant.root
      live.set(bot.id, entry)
      for (const session of entry.store.sessions()) {
        if (session.scene === 'group') loadGroupName(entry, session.id)
      }
      entry.client.connect().catch(() => entry.client.retry())
    }
  }
  async function ensureBotTasks() {
    const config = (await data.getConfig()).config
    const bots = botsOf(config.tasks)
    const used = new Set()
    const prefixes = {}
    for (const bot of bots) {
      let prefix = bot.toolPrefix
      if (!prefix || used.has(prefix)) {
        const base = shortToolPrefix(bot.name)
        prefix = base
        for (let i = 2; used.has(prefix); i++) prefix = `${base}${i}`
      }
      used.add(prefix)
      prefixes[bot.id] = prefix
    }
    const builtinMcp = Object.entries(config.mcpServers || {})
      .filter(([, server]) => server?.type === 'builtin' && server.isActive !== false)
      .map(([serverId]) => serverId)
    const changes = {}
    for (const [key, task] of Object.entries(config.tasks || {})) {
      if (!task?.qqBot) continue
      const bot = task.qqBot
      const patch = {}
      const prefix = prefixes[bot.id]
      if (prefix && bot.toolPrefix !== prefix) patch.toolPrefix = prefix
      if ((!Array.isArray(task.extraMcp) || task.extraMcp.length === 0) && builtinMcp.length)
        patch.extraMcp = [...builtinMcp]
      if (key.startsWith('task_bot_') && legacyBeatPrompt(String(task.description || '')))
        patch.description = resolvePrompt(DEFAULT_BOT_BEAT_PROMPT, {
          botName: bot.name,
          timezone: 'Asia/Shanghai'
        })
      if (key.startsWith('task_qq_')) {
        if (
          !task.description ||
          String(task.description).startsWith('QQ 有 {{script.count}} 条待处理消息。')
        )
          patch.description = DEFAULT_QQ_HEARTBEAT_PROMPT
        if (
          typeof task.script === 'string' &&
          (task.script.includes('ctx.bot?.count') || task.script.includes("message: '待处理：'"))
        )
          patch.script = pollScript
      }
      if (Object.keys(patch).length) changes[key] = patch
    }
    if (!Object.keys(changes).length) return config
    await data.mutateBotTasks((tasks) => {
      for (const [key, patch] of Object.entries(changes)) {
        const task = tasks[key]
        if (!task?.qqBot) continue
        if (patch.toolPrefix) task.qqBot.toolPrefix = patch.toolPrefix
        if (patch.extraMcp) task.extraMcp = patch.extraMcp
        if (patch.description) task.description = patch.description
        if (patch.script) task.script = patch.script
      }
    })
    return (await data.getConfig()).config
  }
  function refresh() {
    return serial(async () => reconcile(await ensureBotTasks()))
  }
  function list(config) {
    return botsOf(config.tasks).map((bot) => {
      const beat = config.tasks[beatId(bot.id)],
        poll = config.tasks[pollId(bot.id)]
      const entry = live.get(bot.id)
      return {
        id: bot.id,
        appId: bot.appId,
        name: bot.name,
        avatar: bot.avatar,
        conversationId: bot.conversationId,
        toolPrefix: bot.toolPrefix,
        status: entry?.client.status || '请重新绑定凭据',
        minutes: beat?.intervalMinutes ?? 30,
        seconds: poll?.scriptIntervalSeconds ?? 10,
        cooldown: poll?.scriptCooldownSeconds ?? 150,
        enabled: beat?.enabled ?? true,
        qqEnabled: poll?.enabled ?? true,
        prompt:
          !beat?.description || legacyBeatPrompt(beat.description)
            ? resolvePrompt(DEFAULT_BOT_BEAT_PROMPT, { botName: bot.name })
            : beat.description,
        qqPrompt:
          !poll?.description || poll.description.startsWith('QQ 有 {{script.count}} 条待处理消息。')
            ? DEFAULT_QQ_HEARTBEAT_PROMPT
            : poll.description,
        beatName: beat?.name,
        qqName: poll?.name,
        cron: poll?.scriptCron || '',
        beatType: beat?.triggerType || 'interval'
      }
    })
  }
  async function save(config, input) {
    const editing = Boolean(input.id)
    const id = input.id || randomUUID().replaceAll('-', '')
    pendingSaves.set(id, (pendingSaves.get(id) || 0) + 1)
    try {
      return await saveNow(config, { ...input, id, editing })
    } finally {
      const count = pendingSaves.get(id) - 1
      if (count) pendingSaves.set(id, count)
      else pendingSaves.delete(id)
    }
  }
  async function saveNow(config, input) {
    const root = config.webdav?.localChatPath
    if (!root) throw new Error('请先设置本地会话目录')
    const id = input.id || randomUUID().replaceAll('-', '')
    const old = botsOf(config.tasks).find((item) => item.id === id)
    if (input.editing && !old) throw new Error('机器人已变更，请刷新')
    const appId = String(input.appId || '').trim()
    if (!validApp(appId)) throw new Error('App ID 应为数字')
    const others = botsOf(config.tasks).filter((item) => item.id !== id)
    if (others.some((item) => item.appId === appId)) throw new Error('App ID 已绑定')
    const secret = input.secret?.trim() || (old?.appId === appId && credentials(old)?.secret)
    if (!secret) throw new Error('请输入 App Secret')
    let conversationId = input.conversationId
    if (
      conversationId &&
      !(await conversations.conversationExists({ dirPath: root, conversationId }))
    )
      throw new Error('本地会话不存在')
    const code = input.agent || '__DEFAULT__'
    const agent = code === '__DEFAULT__' ? {} : config.prompts?.[code]
    if (!conversationId && !agent) throw new Error('Agent 已不存在')
    const previous = live.get(id)
    const oldStore = previous?.store
    const reconnect =
      !previous ||
      old?.appId !== appId ||
      input.secret?.trim() ||
      previous.root !== root ||
      old.conversationId !== conversationId
    let entry = previous
    let pending = []
    if (reconnect) {
      encrypt({ secret })
      const client = new Client(appId, secret, (row) => {
        if (client.closed) return
        if (pending) pending.push(row)
        else {
          entry.store.append(row)
          if (row.scene === 'group') loadGroupName(entry, row.chat_id)
        }
      })
      try {
        await client.connect()
      } catch {
        client.close()
        throw new Error('QQ 连接失败，请检查 App ID、Secret 和 WebSocket 设置')
      }
      entry = { client, root, inflight: 0, groupRequests: new Set() }
    }
    try {
      let user = entry.client.profile
      if (input.sync || !input.editing || !user?.username)
        user = await entry.client.request('/users/@me')
      const info = profile(user)
      const base =
        (input.sync ? info.name || old?.name : input.name?.trim() || old?.name) ||
        info.name ||
        `QQ ${appId}`
      const name = unique(base.slice(0, 60), (candidate) =>
        others.some((item) => item.name === candidate)
      )
      const toolPrefix =
        old?.name === name &&
        old?.toolPrefix &&
        !others.some((item) => item.toolPrefix === old.toolPrefix)
          ? old.toolPrefix
          : uniqueToolPrefix(name, others)
      const bot = {
        id,
        appId,
        name,
        avatar: info.avatar || (old?.appId === appId ? old.avatar : ''),
        conversationId,
        toolPrefix
      }
      const taskInput = {
        ...input,
        botName: bot.name,
        timezone: 'Asia/Shanghai',
        extraMcp: Object.entries(config.mcpServers || {})
          .filter(([, server]) => server?.type === 'builtin' && server.isActive !== false)
          .map(([serverId]) => serverId)
      }
      updatePair(structuredClone(config.tasks), bot, taskInput)
      if (!conversationId) {
        const model = agent.model || data.resolveDefaultAssistantModel(config)
        if (!model) throw new Error('请先配置模型')
        const system = agent.prompt ? [{ role: 'system', content: agent.prompt }] : []
        const created = await conversations.createConversation({
          dirPath: root,
          title: name,
          sessionData: {
            anywhere_history: true,
            CODE: code,
            model,
            basic_msg: { code, type: 'conversation', payload: '' },
            isInit: true,
            autoCloseOnBlur: false,
            currentPromptConfig: { ...agent, model },
            fullHistory: system,
            chat_show: system.map((row) => ({ ...row, id: 0 })),
            activeMcpServerIds: agent.defaultMcpServers || [],
            activeSkillIds: agent.defaultSkills || [],
            conversationOwnerId: randomUUID()
          }
        })
        bot.conversationId = conversationId = created.descriptor.conversationId
      }
      if (stopped) throw new Error('应用正在退出')
      if (reconnect) {
        entry.store = previous?.bot.appId === appId ? oldStore : openStore(appId)
        for (const row of pending) {
          entry.store.append(row)
          if (row.scene === 'group') loadGroupName(entry, row.chat_id)
        }
        pending = null
      }
      const before = secrets
      await persist({ ...secrets, [id]: encrypt({ appId, conversationId, root, secret }) })
      try {
        await data.mutateBotTasks((tasks) => updatePair(tasks, bot, taskInput))
      } catch (error) {
        await persist(before)
        throw error
      }
      if (reconnect && previous) {
        if (previous.store === entry.store) previous.client.close()
        else retire(previous)
      }
      entry.bot = bot
      if (stopped) retire(entry)
      else live.set(id, entry)
      const loaded = live.get(id)
      if (loaded && loaded !== entry) {
        live.delete(id)
        retire(entry)
      }
    } catch (error) {
      if (reconnect) {
        entry.client.close()
        if (entry.store && entry.store !== oldStore) entry.store.close()
      }
      throw error
    }
  }
  function manage(action, input = {}) {
    return serial(async () => {
      const config = await ensureBotTasks()
      if (action === 'list') return list(config)
      if (action === 'options') {
        const root = config.webdav?.localChatPath
        const rows = root
          ? await conversations.listLocalConversations(root, { readOnly: true })
          : []
        return {
          bots: list(config),
          agents: Object.keys(config.prompts || {}).filter(
            (key) => config.prompts[key].enable && config.prompts[key].showMode === 'window'
          ),
          chats: rows
            .filter((row) => row.conversationId)
            .map(({ conversationId, title }) => ({ conversationId, title }))
        }
      }
      if (action === 'save') await save(config, input)
      else if (action === 'remove' && botsOf(config.tasks).some((item) => item.id === input.id)) {
        const id = input.id
        const bot = botsOf(config.tasks).find((item) => item.id === id)
        await data.mutateBotTasks((tasks) => {
          delete tasks[beatId(id)]
          delete tasks[pollId(id)]
        })
        const entry = live.get(id)
        live.delete(id)
        if (entry) await retire(entry)
        const next = { ...secrets }
        delete next[id]
        await persist(next)
        const file = databaseFile(bot.appId)
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          try {
            await fs.rm(file + suffix, { force: true, maxRetries: 5, retryDelay: 80 })
          } catch (error) {
            if (error.code !== 'ENOENT')
              throw new Error('机器人已移除，但消息数据库删除失败，请稍后手动清理')
          }
        }
      } else if (['upload', 'download'].includes(action)) {
        const entry = live.get(input.id)
        if (!entry) throw new Error('请先绑定机器人')
        try {
          return {
            count: await entry.store.sync(dav, config.webdav, entry.bot.appId, action === 'upload')
          }
        } catch (error) {
          throw new Error(error?.message || '同步失败，请检查 WebDAV 设置和消息备份')
        }
      } else throw new Error('机器人操作无效')
      return { ok: true }
    })
  }
  function bound(conversationId, root) {
    return [...live.values()].filter(
      (entry) =>
        conversationId && entry.bot.conversationId === conversationId && entry.root === root
    )
  }
  return {
    manage,
    refresh,
    isBotTool(name) {
      return [...live.values()].some((entry) => name.startsWith(prefix(entry.bot)))
    },
    tools(conversationId, root) {
      return bound(conversationId, root).flatMap((entry) => botServer(entry.bot).tools)
    },
    async invoke(conversationId, root, name, args = {}) {
      const entry = bound(conversationId, root).find((item) => name.startsWith(prefix(item.bot)))
      if (!entry) throw new Error('机器人未绑定当前会话')
      entry.inflight++
      try {
        return await invokeQQ(entry, name.slice(prefix(entry.bot).length), args)
      } finally {
        if (!--entry.inflight && entry.retired) closeEntryStore(entry)
      }
    },
    pending(key, task) {
      const entry = live.get(task.qqBot?.id)
      if (
        entry &&
        key === pollId(entry.bot.id) &&
        task.conversationId === entry.bot.conversationId &&
        task.qqBot.appId === entry.bot.appId
      )
        return { ...entry.store.pending(), sessions: entry.store.sessions() }
    },
    stop() {
      stopped = true
      for (const entry of live.values()) retire(entry)
      live.clear()
    }
  }
}
