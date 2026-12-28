import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

export class Messages {
  constructor(filename, limit = 1000) {
    this.db = new DatabaseSync(filename)
    this.limit = limit
    this.db.exec(`CREATE TABLE IF NOT EXISTS messages(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, scene TEXT, chat TEXT, mid TEXT, stamp INTEGER,
      direction TEXT, pending INTEGER, body TEXT, UNIQUE(scene,chat,mid));
      CREATE INDEX IF NOT EXISTS chat_time ON messages(scene,chat,stamp DESC,seq DESC);
      CREATE TABLE IF NOT EXISTS receipts(num INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE, state TEXT, mid TEXT);
      CREATE TABLE IF NOT EXISTS bot_state(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS group_info(chat TEXT PRIMARY KEY, name TEXT NOT NULL, updated_at TEXT NOT NULL);
      UPDATE receipts SET state='unknown' WHERE state='sending';`)
  }

  close() {
    this.db.close()
  }

  prune(scene, chat) {
    this.db
      .prepare(
        `DELETE FROM messages WHERE seq IN (SELECT seq FROM messages WHERE scene=? AND chat=?
      ORDER BY stamp DESC,seq DESC LIMIT -1 OFFSET ?)`
      )
      .run(scene, chat, this.limit)
  }

  append(row, historical = false) {
    if (
      !['group', 'c2c'].includes(row.scene) ||
      !['in', 'out'].includes(row.direction) ||
      !Number.isSafeInteger(row.time) ||
      typeof row.chat_id !== 'string' ||
      !/^[\w-]+$/.test(row.chat_id) ||
      typeof row.id !== 'string' ||
      !row.id ||
      typeof row.text !== 'string'
    )
      throw new Error('消息格式无效')
    const { scene, chat_id, id, time, direction, text, from, attachments, reference } = row
    const body = JSON.stringify({
      scene,
      chat_id,
      id,
      time,
      direction,
      text,
      from,
      attachments,
      reference
    })
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO messages(scene,chat,mid,stamp,direction,pending,body)
      VALUES(?,?,?,?,?,?,?)`
      )
      .run(scene, chat_id, id, time, direction, Number(!historical && direction === 'in'), body)
    if (result.changes && !historical) this.prune(scene, chat_id)
    return Number(result.changes)
  }

  pending() {
    return this.db
      .prepare('SELECT max(seq) AS seq,count(*) AS count FROM messages WHERE pending=1')
      .get()
  }

  hasGroupInfo(chat) {
    return Boolean(this.db.prepare('SELECT 1 FROM group_info WHERE chat=?').get(chat))
  }

  getGroupName(chat) {
    return this.db.prepare('SELECT name FROM group_info WHERE chat=?').get(chat)?.name || ''
  }

  setGroupName(chat, name) {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO group_info(chat,name,updated_at) VALUES(?,?,?)
        ON CONFLICT(chat) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at`
      )
      .run(chat, String(name || '').trim(), now)
  }

  getGroups() {
    return Object.fromEntries(
      this.db
        .prepare("SELECT chat,name FROM group_info WHERE name != ''")
        .all()
        .map((row) => [row.chat, row.name])
    )
  }

  getState(key = 'heartbeat') {
    const row = this.db.prepare('SELECT value FROM bot_state WHERE key=?').get(key)
    if (!row) return { seq: {}, updated_at: null }
    try {
      const value = JSON.parse(row.value)
      return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : { seq: {}, updated_at: null }
    } catch {
      return { seq: {}, updated_at: null }
    }
  }

  setState(value, key = 'heartbeat') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('状态格式无效')
    if (
      value.seq !== undefined &&
      (!value.seq || typeof value.seq !== 'object' || Array.isArray(value.seq))
    )
      throw new Error('状态 seq 格式无效')
    const now = new Date().toISOString()
    const next = { ...value, updated_at: now }
    this.db
      .prepare(
        `INSERT INTO bot_state(key,value,updated_at) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
      )
      .run(key, JSON.stringify(next), now)
    return next
  }

  list({ scene = '', chat_id = '', after = 0, limit = 30, unread = false } = {}, inbound = false) {
    const rows = this.db
      .prepare(
        `SELECT seq,body,pending FROM messages WHERE seq>? AND (?='' OR scene=?)
      AND (?='' OR chat=?) AND (?=0 OR direction='in') AND (?=0 OR pending=1)
      ORDER BY seq ${after || unread ? 'ASC' : 'DESC'} LIMIT ?`
      )
      .all(
        after,
        scene,
        scene,
        chat_id,
        chat_id,
        Number(inbound),
        Number(unread),
        Math.min(100, Math.max(1, Number(limit) || 30))
      )
    if (!after && !unread) rows.reverse()
    return rows.map((row) => ({ ...JSON.parse(row.body), seq: row.seq, unread: !!row.pending }))
  }

  sessions() {
    const rows = this.db
      .prepare(
        `SELECT scene,chat AS id,max(seq) AS last_seq,sum(pending) AS unread,max(stamp) AS updated
      FROM messages GROUP BY scene,chat ORDER BY updated DESC`
      )
      .all()
    const latest = this.db.prepare(
      "SELECT body FROM messages WHERE scene=? AND chat=? AND direction='in' ORDER BY seq DESC LIMIT 1"
    )
    return rows.map((row) => {
      let name = row.id
      let group_name = ''
      if (row.scene === 'group') {
        group_name = this.getGroupName(row.id)
        if (group_name) name = group_name
      } else {
        try {
          const body = latest.get(row.scene, row.id)?.body
          if (body) name = JSON.parse(body).from?.name || row.id
        } catch {
          /* keep id when cached message is malformed */
        }
      }
      return { ...row, name, ...(row.scene === 'group' ? { group_name } : {}) }
    })
  }

  trim() {
    for (const session of this.sessions()) this.prune(session.scene, session.id)
  }

  async sync(dav, config, appId, upload) {
    if (!/^\d{1,32}$/.test(appId)) throw new Error('无效 App ID')
    if (!config?.url || !config.data_path) throw new Error('请先配置 WebDAV')
    const remotePath = `${config.data_path.replace(/\/+$/, '')}/bots/qq/${appId}`
    const options = {
      webdavConfig: config,
      remotePath,
      filename: 'messages.json',
      useChatMetadata: false
    }
    const digest = (text) => createHash('sha256').update(text).digest('hex')
    if (upload) {
      const messages = this.db
        .prepare('SELECT body FROM messages ORDER BY seq')
        .all()
        .map((row) => JSON.parse(row.body))
      const payload = JSON.stringify({
        appId,
        messages,
        state: this.getState(),
        groups: this.getGroups()
      })
      const content = JSON.stringify({ payload, sha256: digest(payload) })
      const saved = await dav.writeBackup({ ...options, content, verifyRemote: true })
      if (!saved?.verification?.ok) throw new Error('消息备份校验失败')
      return messages.length
    }
    const result = await dav.readBackup(options)
    if (!result.ok) throw new Error('没有找到消息备份')
    const { payload, sha256 } = JSON.parse(result.content)
    if (digest(payload) !== sha256) throw new Error('备份校验失败')
    const snapshot = JSON.parse(payload)
    if (snapshot.appId !== appId || !Array.isArray(snapshot.messages))
      throw new Error('机器人不匹配')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      let added = 0
      for (const row of snapshot.messages) added += this.append(row, true)
      this.trim()
      if (snapshot.state && typeof snapshot.state === 'object') {
        const current = this.getState()
        this.setState({
          ...snapshot.state,
          seq: { ...(snapshot.state.seq || {}), ...(current.seq || {}) }
        })
      }
      if (snapshot.groups && typeof snapshot.groups === 'object') {
        for (const [chat, name] of Object.entries(snapshot.groups)) {
          if (typeof name === 'string' && name.trim() && !this.getGroupName(chat))
            this.setGroupName(chat, name)
        }
      }
      this.db.exec('COMMIT')
      return added
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
