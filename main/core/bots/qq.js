import { WebSocket } from 'ws'

const api = 'https://api.sgroup.qq.com'
const events = new Set(['C2C_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'])

export function parseQQEvent(type, data) {
  if (!events.has(type) || !data?.id || data.author?.bot) return null
  const group = type !== 'C2C_MESSAGE_CREATE'
  const author = data.author || {}
  const user = author.member_openid || author.user_openid || author.id
  const chat = group ? data.group_openid || data.group_id : user
  if (!user || !chat) return null
  return {
    id: String(data.id),
    scene: group ? 'group' : 'c2c',
    chat_id: String(chat),
    time: Date.parse(data.timestamp) || Date.now(),
    direction: 'in',
    text: String(data.content || ''),
    from: {
      id: String(user),
      name: author.username || data.member?.nick || '',
      avatar: author.avatar || '',
      role: data.member?.roles
    },
    attachments: (data.attachments || []).map(({ url, filename, content_type, asr_text }) => ({
      url,
      filename,
      content_type,
      asr_text
    })),
    reference: data.message_reference?.message_id
  }
}

export class QQClient {
  constructor(appId, secret, onMessage, fetcher = fetch, Socket = WebSocket) {
    Object.assign(this, {
      appId,
      secret,
      onMessage,
      fetcher,
      Socket,
      status: '未连接',
      failures: 0
    })
  }

  async json(url, init) {
    const response = await this.fetcher(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    })
    if (!response.ok) throw new Error(`QQ HTTP ${response.status}`)
    const body = await response.json()
    if (body.code) throw new Error(`QQ API ${Number(body.code)}`)
    return body
  }

  async authorize() {
    if (this.closed) throw new Error('机器人已断开')
    if (this.token && Date.now() < this.expires) return this.token
    if (!this.refresh) {
      this.refresh = this.json('https://bots.qq.com/app/getAppAccessToken', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: this.appId, clientSecret: this.secret })
      })
        .then((data) => {
          if (!data.access_token) throw new Error('QQ 凭据无效')
          this.expires = Date.now() + Math.max(1, Number(data.expires_in || 7200) - 90) * 1000
          this.token = `QQBot ${data.access_token}`
          return this.token
        })
        .finally(() => {
          this.refresh = null
        })
    }
    return this.refresh
  }

  async request(route, body) {
    const token = await this.authorize()
    if (this.closed) throw new Error('机器人已断开')
    return this.json(api + route, {
      headers: {
        Authorization: token,
        'X-Union-Appid': this.appId,
        'Content-Type': 'application/json'
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {})
    })
  }

  async connect() {
    this.status = '连接中'
    const { url } = await this.request('/gateway')
    const gateway = new URL(url)
    if (
      gateway.protocol !== 'wss:' ||
      !/\.(qq|sgroup)\.com$/i.test(gateway.hostname) ||
      this.closed
    )
      throw new Error('QQ 网关不可用')
    const socket = (this.socket = new this.Socket(url, { maxPayload: 4 * 1024 * 1024 }))
    return new Promise((resolve, reject) => {
      let heartbeat,
        seq = null,
        waiting = false
      const timeout = setTimeout(() => socket.terminate(), 20000)
      socket.on('error', () => socket.terminate())
      socket.on('close', () => {
        clearInterval(heartbeat)
        clearTimeout(timeout)
        reject(new Error('QQ 连接失败，请检查凭据与 WebSocket 设置'))
        if (!this.closed && this.profile) this.retry()
      })
      socket.on('message', (raw) => {
        if (this.closed || socket !== this.socket) return
        try {
          const { op, d, s, t } = JSON.parse(raw.toString())
          if (s != null) seq = s
          if (op === 10) {
            socket.send(
              JSON.stringify({
                op: 2,
                d: { token: this.token, intents: 1 << 25, shard: [0, 1], properties: {} }
              })
            )
            clearInterval(heartbeat)
            heartbeat = setInterval(
              () => {
                if (waiting || socket.readyState !== 1) return socket.terminate()
                waiting = true
                socket.send(JSON.stringify({ op: 1, d: seq }))
              },
              Math.max(1000, Number(d.heartbeat_interval) || 30000)
            )
          } else if (op === 11) waiting = false
          else if (op === 7 || op === 9) {
            this.token = null
            socket.terminate()
          } else if (op === 0 && t === 'READY') {
            clearTimeout(timeout)
            this.status = '在线'
            this.failures = 0
            this.profile = d.user || {}
            resolve(this.profile)
          } else if (op === 0) {
            const message = parseQQEvent(t, d)
            if (message) this.onMessage(message)
          }
        } catch {
          this.status = '消息处理异常'
        }
      })
    })
  }

  retry() {
    if (this.closed || this.timer) return
    this.status = '重连中'
    this.timer = setTimeout(
      () => {
        this.timer = null
        this.connect().catch(() => this.retry())
      },
      Math.min(60000, 2000 * 2 ** this.failures++)
    )
  }

  close() {
    this.closed = true
    clearTimeout(this.timer)
    this.socket?.terminate()
    this.token = null
    this.secret = null
    this.status = '已暂停'
  }
}
