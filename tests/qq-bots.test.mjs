import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createBots, updatePair } from '../main/core/bots/service.js'
import { Messages } from '../main/core/bots/messages.js'
import { botServer, prefix, invokeQQ } from '../main/core/bots/tools.js'
import { serializeIpcPayload } from '../main/dataConverter.js'
import { DEFAULT_BOT_BEAT_PROMPT, DEFAULT_QQ_HEARTBEAT_PROMPT } from '../shared/qqBotDefaults.js'
import {
  createConversation,
  conversationExists,
  listLocalConversations
} from '../main/core/conversationStore.js'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
class Client {
  static instances = []
  constructor(appId, secret, onMessage) {
    Object.assign(this, {
      appId,
      secret,
      onMessage,
      status: '在线',
      profile: { username: '机器人', avatar: 'http://q.qlogo.cn/a' }
    })
    Client.instances.push(this)
  }
  async connect() {
    this.closed = false
    return this.profile
  }
  request(route) {
    if (route === '/users/@me') return this.profile
    if (route.startsWith('/v2/groups/')) return { group_name: '老大和小的们' }
    return { id: 'sent-1' }
  }
  close() {
    this.closed = true
    this.status = '已暂停'
  }
  receive(row) {
    this.onMessage(row)
  }
}
const incoming = (id, chat = 'u1') => ({
  id,
  scene: 'c2c',
  chat_id: chat,
  time: 1,
  direction: 'in',
  text: 'hello',
  from: { id: chat }
})

test('robot heartbeats share unique names, retain edits and detach removal', () => {
  const tasks = {}
  const bot = { id: 'a'.repeat(32), name: '大肥鱼', appId: '10001', conversationId: 'chat-a' }
  updatePair(tasks, bot, {})
  assert.equal(tasks['task_bot_' + bot.id].name, '大肥鱼-机器人心跳')
  assert.equal(tasks['task_bot_' + bot.id].intervalMinutes, 30)
  assert.equal(tasks['task_bot_' + bot.id].enabled, true)
  assert.equal(tasks['task_qq_' + bot.id].name, '大肥鱼-QQ心跳')
  assert.equal(tasks['task_qq_' + bot.id].scriptIntervalSeconds, 10)
  assert.equal(tasks['task_qq_' + bot.id].scriptCooldownSeconds, 150)
  const pair = Object.keys(tasks)
  updatePair(tasks, { ...bot, name: '新名字' }, {})
  assert.equal(tasks['task_bot_' + bot.id].name, '新名字-机器人心跳')
  assert.equal(tasks['task_qq_' + bot.id].name, '新名字-QQ心跳')
  const other = { id: 'b'.repeat(32), name: '大肥鱼', appId: '10002', conversationId: 'chat-b' }
  updatePair(tasks, other, { minutes: 45, seconds: 12, cooldown: 200, qqEnabled: false })
  assert.equal(tasks['task_bot_' + other.id].name, '大肥鱼-机器人心跳')
  assert.equal(tasks['task_qq_' + other.id].name, '大肥鱼-QQ心跳')
  assert.equal(tasks['task_bot_' + other.id].intervalMinutes, 45)
  assert.equal(tasks['task_qq_' + other.id].scriptIntervalSeconds, 12)
  assert.equal(tasks['task_qq_' + other.id].scriptCooldownSeconds, 200)
  assert.equal(tasks['task_qq_' + other.id].enabled, false)
  assert.deepEqual(
    Object.keys(tasks),
    pair.concat(Object.keys(tasks).filter((key) => !pair.includes(key)))
  )
})

test('serialized QQ tool schemas keep every property object without circular markers', async () => {
  const bot = { id: '2c520d36164045669652e13ff4347094', name: '测试', appId: '12345', avatar: '' }
  const serialized = await serializeIpcPayload(botServer(bot).tools)
  assert.equal(JSON.stringify(serialized).includes('[Circular]'), false)
  const tool = serialized.find((item) => item.function.name.endsWith('_get_session_messages'))
  assert.equal(tool.function.parameters.properties.scene.type, 'string')
  assert.equal(tool.function.parameters.properties.unread.type, 'boolean')
  assert.deepEqual(tool.function.parameters.required, ['scene', 'chat_id'])
  assert.match(tool.function.description, /读取指定会话收到的消息/)
})

test('QQ message tools return lean bridge-style projections', async () => {
  const store = new Messages(':memory:', 1000)
  const chat = '22DF7A56DAFC3A2751A8778DAB39CA54'
  store.append({
    id: 'ROBOT1.0_message_id',
    scene: 'group',
    chat_id: chat,
    time: 1798512898000,
    direction: 'in',
    text: '你老大呢',
    from: { id: '942C23FC5470680B9E70386AFEA84D1D', name: '蝉', avatar: 'https://example.invalid/avatar.png' },
    attachments: []
  })
  const client = { request: async () => ({}) }
  const page = await invokeQQ({ store, client }, 'get_session_messages', { scene: 'group', chat_id: chat })
  assert.deepEqual(page, {
    items: [{
      seq: 1,
      text: '你老大呢',
      from: { id: '942C23FC5470680B9E70386AFEA84D1D', name: '蝉' },
      at: 1798512898000
    }],
    next_cursor: 1,
    chat: { scene: 'group', id: chat }
  })
  assert.equal('avatar' in page.items[0].from, false)
  assert.equal('id' in page.items[0], false)
  assert.equal('attachments' in page.items[0], false)

  store.append({
    id: 'ROBOT1.0_outbound',
    scene: 'group',
    chat_id: chat,
    time: 1798512999000,
    direction: 'out',
    text: '在的',
    attachments: [{ content_type: 'image/png', filename: 'a.png', url: 'https://example.invalid/a.png' }]
  })
  const history = await invokeQQ({ store, client }, 'get_session_history', { scene: 'group', chat_id: chat })
  assert.deepEqual(history.items[1], {
    seq: 2,
    text: '在的',
    direction: 'out',
    at: 1798512999000,
    attachments: [{ kind: 'image', filename: 'a.png', url: 'https://example.invalid/a.png' }]
  })
  assert.equal('from' in history.items[1], false)

  const sessions = await invokeQQ({ store, client }, 'list_sessions', {})
  assert.deepEqual(sessions, {
    items: [{ scene: 'group', id: chat, last_seq: 2, unread: 1 }]
  })
})

test('robot store keeps 1000 per chat, merges WebDAV without new unread and validates identity', async () => {
  const store = new Messages(':memory:', 1000)
  for (let i = 1; i <= 1005; i++) store.append(incoming('a' + i, 'chat-a'))
  for (let i = 1; i <= 1003; i++) store.append(incoming('b' + i, 'chat-b'))
  assert.equal(store.list({ chat_id: 'chat-a', limit: 100 }).length, 100)
  assert.equal(store.list({ chat_id: 'chat-b', limit: 100 }).length, 100)
  assert.equal(store.sessions().length, 2)
  assert.equal(store.pending().count, 2000)
  let uploaded = ''
  const dav = {
    writeBackup: async ({ content }) => {
      uploaded = content
      return { verification: { ok: true } }
    },
    readBackup: async () => ({ ok: true, content: uploaded })
  }
  const config = { url: 'https://example.invalid', data_path: '/data' }
  const source = new Messages(':memory:', 1000)
  source.append(incoming('one'))
  assert.equal(await source.sync(dav, config, '123', true), 1)
  const target = new Messages(':memory:', 1000)
  assert.equal(await target.sync(dav, config, '123', false), 1)
  assert.equal(target.pending().count, 0)
  assert.equal(await target.sync(dav, config, '123', false), 0)
  await assert.rejects(() => target.sync(dav, config, '456', false), /不匹配/)
  const payload = JSON.parse(uploaded).payload
  await assert.rejects(
    () =>
      target.sync(
        {
          ...dav,
          readBackup: async () => ({
            ok: true,
            content: JSON.stringify({ payload, sha256: 'bad' })
          })
        },
        config,
        '123',
        false
      ),
    /校验失败/
  )
  store.close()
  source.close()
  target.close()
})

test('robots are encrypted locally, bind tools by conversation and clean up without deleting chats', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-robots-'))
  const root = path.join(temp, 'chats')
  const botsDir = path.join(temp, 'data', 'bots')
  await fs.mkdir(root)
  let config = {
    webdav: { localChatPath: root, url: 'https://example.invalid', data_path: '/data' },
    defaultTaskModel: '0|test',
    providers: { 0: { model: ['test'] } },
    prompts: { __DEFAULT__: { prompt: 'test', model: '0|test', enable: true, showMode: 'window' } },
    tasks: {},
    mcpServers: {
      builtin_time: { type: 'builtin', isActive: true },
      builtin_filesystem: { type: 'builtin', isActive: true },
      builtin_memory: { type: 'builtin', isActive: true }
    }
  }
  const data = {
    async getConfig() {
      return { config: structuredClone(config) }
    },
    resolveDefaultAssistantModel: () => '0|test',
    async mutateBotTasks(change) {
      const tasks = structuredClone(config.tasks)
      change(tasks)
      config.tasks = tasks
    }
  }
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from('sealed:' + value),
    decryptString: (buffer) => buffer.toString().slice(7)
  }
  let cloud = ''
  const dav = {
    writeBackup: async ({ content }) => {
      cloud = content
      return { verification: { ok: true } }
    },
    readBackup: async () => ({ ok: true, content: cloud })
  }
  Client.instances = []
  const service = createBots({
    directory: botsDir,
    safeStorage,
    data,
    conversations: { conversationExists, listLocalConversations, createConversation },
    dav,
    Client
  })
  try {
    await service.manage('save', {
      appId: '10001',
      secret: 'secret-a',
      name: '大肥鱼',
      agent: '__DEFAULT__'
    })
    const first = (await service.manage('list'))[0]
    assert.equal(first.name, '大肥鱼')
    assert.equal(first.avatar, 'https://q.qlogo.cn/a')
    assert.equal(config.tasks['task_bot_' + first.id].name, '大肥鱼-机器人心跳')
    assert.equal(config.tasks['task_qq_' + first.id].name, '大肥鱼-QQ心跳')
    assert.match(config.tasks['task_qq_' + first.id].script, /QQ 有新消息：/)
    assert.match(config.tasks['task_qq_' + first.id].script, /ctx\.bot\?\.sessions/)
    const expectedBeat = DEFAULT_BOT_BEAT_PROMPT.replaceAll('{tz}', 'Asia/Shanghai').replaceAll(
      '{botName}',
      first.name
    )
    assert.equal(config.tasks['task_bot_' + first.id].description, expectedBeat)
    assert.equal(config.tasks['task_qq_' + first.id].description, DEFAULT_QQ_HEARTBEAT_PROMPT)
    assert.equal(expectedBeat.includes('router_state.json'), false)
    assert.equal(expectedBeat.includes('C:\\'), false)
    assert.match(expectedBeat, /get_memory_summary/)
    assert.match(expectedBeat, /qq_get_heartbeat_state/)
    assert.match(expectedBeat, /【发完消息后的三步确认】/)
    assert.ok(config.tasks['task_bot_' + first.id].extraMcp.includes('builtin_time'))
    assert.ok(config.tasks['task_bot_' + first.id].extraMcp.includes('builtin_filesystem'))
    assert.ok(config.tasks['task_bot_' + first.id].extraMcp.includes('builtin_memory'))
    assert.equal(first.toolPrefix, 'dfy')
    const created = config.tasks['task_bot_' + first.id].conversationId
    assert.ok(service.tools(created, root).every((tool) => tool.function.name.startsWith('dfy_')))
    assert.ok(await conversationExists({ dirPath: root, conversationId: created }))
    await assert.rejects(fs.stat(path.join(botsDir, first.id, 'router_state.json')), /ENOENT/)
    assert.equal(JSON.stringify(config).includes('secret-a'), false)
    assert.equal(
      (await fs.readFile(path.join(botsDir, 'credentials.json'), 'utf8')).includes('secret-a'),
      false
    )
    assert.ok(
      (await service.tools(created, root)).some((tool) =>
        tool.function.name.startsWith(prefix(first))
      )
    )
    assert.equal(service.tools('other', root).length, 0)
    assert.deepEqual(
      await service.invoke(created, root, prefix(first) + 'get_heartbeat_state', {}),
      { seq: {}, updated_at: null }
    )
    const savedState = await service.invoke(created, root, prefix(first) + 'set_heartbeat_state', {
      state: { seq: { u1: 1 }, extra: 'keep' }
    })
    assert.equal(savedState.extra, 'keep')
    assert.equal(savedState.seq.u1, 1)
    assert.ok(savedState.updated_at)
    assert.equal(
      (await service.invoke(created, root, prefix(first) + 'get_heartbeat_state', {})).seq.u1,
      1
    )
    assert.equal((await service.invoke(created, root, prefix(first) + 'status', {})).status, '在线')
    await assert.rejects(
      () => service.invoke('other', root, prefix(first) + 'status', {}),
      /未绑定/
    )
    const oldClient = Client.instances[0]
    oldClient.receive({ ...incoming('one'), from: { id: 'u1', name: 'Komorebi' } })
    assert.equal(
      service.pending('task_qq_' + first.id, config.tasks['task_qq_' + first.id]).count,
      1
    )
    assert.equal(
      service.pending('task_qq_' + first.id, config.tasks['task_qq_' + first.id]).sessions[0].name,
      'Komorebi'
    )
    oldClient.receive({
      ...incoming('group-1', '40DE930192FA4C41937A929150E56809'),
      scene: 'group'
    })
    await flush()
    const sessions = service.pending(
      'task_qq_' + first.id,
      config.tasks['task_qq_' + first.id]
    ).sessions
    const group = sessions.find((item) => item.scene === 'group')
    assert.equal(group.name, '老大和小的们')
    assert.equal(group.group_name, '老大和小的们')
    const poll = new Function(`${config.tasks['task_qq_' + first.id].script}; return main`)()
    const pollResult = await poll({
      bot: {
        sessions: [{ id: group.id, scene: 'group', name: group.name, last_seq: 2223 }]
      },
      state: { seq: { [group.id]: 1 } }
    })
    assert.equal(pollResult.data.text, 'QQ 有新消息：群「老大和小的们」[40DE] seq 到 2223')
    const privateResult = await poll({
      bot: {
        sessions: [{ id: 'ABCD1234', scene: 'c2c', name: 'Komorebi', last_seq: 2203 }]
      },
      state: { seq: { ABCD1234: 1 } }
    })
    assert.equal(privateResult.data.text, 'QQ 有新消息：Komorebi 私聊[ABCD] seq 到 2203')
    assert.equal(await service.manage('upload', { id: first.id }).then((result) => result.count), 2)
    assert.equal(
      service.pending('task_qq_' + first.id, config.tasks['task_qq_' + first.id]).count,
      2
    )

    Client.instances[0].profile = { username: '新头像', avatar: 'https://q.qlogo.cn/new' }
    await service.manage('save', {
      id: first.id,
      appId: '10001',
      conversationId: created,
      sync: true
    })
    assert.equal((await service.manage('list'))[0].name, '新头像')
    assert.equal((await service.manage('list'))[0].avatar, 'https://q.qlogo.cn/new')
    await service.manage('save', {
      id: first.id,
      appId: '10001',
      conversationId: created,
      minutes: 45,
      seconds: 12,
      cooldown: 180
    })
    assert.equal(config.tasks['task_bot_' + first.id].name, '新头像-机器人心跳')
    assert.equal(config.tasks['task_bot_' + first.id].intervalMinutes, 45)
    assert.equal(config.tasks['task_qq_' + first.id].scriptIntervalSeconds, 12)
    assert.equal(config.tasks['task_qq_' + first.id].scriptCooldownSeconds, 180)

    await service.manage('save', {
      appId: '10002',
      secret: 'secret-b',
      name: '新头像',
      conversationId: created
    })
    const two = await service.manage('list')
    assert.equal(two.length, 2)
    assert.equal(two.find((bot) => bot.appId === '10002').name, '新头像2')
    assert.equal(
      config.tasks['task_bot_' + two.find((bot) => bot.appId === '10002').id].name,
      '新头像2-机器人心跳'
    )
    assert.equal(service.tools(created, root).length, 30)
    assert.equal(service.tools('other', root).length, 0)

    const dbFile = path.join(botsDir, 'qq-10001.sqlite')
    assert.ok(await fs.stat(dbFile))
    await service.manage('remove', { id: first.id })
    await assert.rejects(fs.stat(dbFile), /ENOENT/)
    assert.equal(Object.hasOwn(config.tasks, 'task_bot_' + first.id), false)
    assert.equal(Object.hasOwn(config.tasks, 'task_qq_' + first.id), false)
    assert.ok(await conversationExists({ dirPath: root, conversationId: created }))
    assert.equal(service.tools(created, root).length, 15)
    assert.equal(
      (await fs.readFile(path.join(botsDir, 'credentials.json'), 'utf8')).includes(first.id),
      false
    )

    await assert.rejects(
      () =>
        service.manage('save', {
          id: first.id,
          appId: '10001',
          secret: 'new',
          conversationId: created,
          agent: '__DEFAULT__'
        }),
      /已变更/
    )
  } finally {
    service.stop()
    await fs.rm(temp, { recursive: true, force: true })
  }
})
