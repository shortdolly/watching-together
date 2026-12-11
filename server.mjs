import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import { WebSocket, WebSocketServer } from 'ws'
import { CatalogError, catalogProviders, createCatalog } from './catalog.mjs'

const queryCatalog = createCatalog()

const demoEpisodes = [
  { title: 'Sintel 预告片', format: 'mp4', url: 'https://media.w3.org/2010/05/sintel/trailer.mp4' },
  { title: 'Big Buck Bunny', format: 'hls', url: 'https://test-streams.mux.dev/x36xhzz/url_6/193039199_mp4_h264_aac_hq_7.m3u8' },
]
const chatLimit = 100
const dataDir = resolve(process.env.DATA_DIR || 'data')
mkdirSync(dataDir, { recursive: true })
const db = new DatabaseSync(resolve(dataDir, 'rooms.sqlite'))
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL,
    invite_hash TEXT, invite_until INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS members (
    token_hash TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id),
    name TEXT NOT NULL, owner INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS member_credentials (
    token_hash TEXT PRIMARY KEY, member_hash TEXT NOT NULL REFERENCES members(token_hash)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS member_recovery (
    member_hash TEXT PRIMARY KEY REFERENCES members(token_hash), code_hash TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS chat (
    id INTEGER PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id),
    name TEXT NOT NULL, text TEXT NOT NULL, time INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS chat_room ON chat(room_id, id);
  CREATE TABLE IF NOT EXISTS room_series (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id), detail TEXT NOT NULL
  ) STRICT;
`)

const getRoom = db.prepare('SELECT * FROM rooms WHERE id = ?')
const addRoom = db.prepare('INSERT INTO rooms (id, title, state) VALUES (?, ?, ?)')
const getMember = db.prepare('SELECT * FROM members WHERE token_hash = ? AND room_id = ?')
const getSavedRoom = db.prepare(`
  SELECT rooms.id AS roomId, rooms.title, members.owner
  FROM members JOIN rooms ON rooms.id = members.room_id
  WHERE members.token_hash = ? AND members.room_id = ?
`)
const addMember = db.prepare('INSERT INTO members VALUES (?, ?, ?, ?)')
const getCredential = db.prepare('SELECT member_hash FROM member_credentials WHERE token_hash = ?')
const addCredential = db.prepare('INSERT INTO member_credentials VALUES (?, ?)')
const getRecovery = db.prepare('SELECT 1 FROM member_recovery WHERE member_hash = ?')
const setRecovery = db.prepare(`
  INSERT INTO member_recovery VALUES (?, ?)
  ON CONFLICT(member_hash) DO UPDATE SET code_hash = excluded.code_hash
`)
const clearRecovery = db.prepare('DELETE FROM member_recovery WHERE member_hash = ?')
const findRecoveryMember = db.prepare(`
  SELECT members.*
  FROM member_recovery
  JOIN members ON members.token_hash = member_recovery.member_hash
  JOIN rooms ON rooms.id = members.room_id
  WHERE member_recovery.code_hash = ? AND rooms.title = ?
`)
const setState = db.prepare('UPDATE rooms SET state = ? WHERE id = ?')
const getSeries = db.prepare('SELECT detail FROM room_series WHERE room_id = ?')
const saveSeries = db.prepare('INSERT OR REPLACE INTO room_series VALUES (?, ?)')
const clearSeries = db.prepare('DELETE FROM room_series WHERE room_id = ?')
function roomSeries(roomId) {
  const row = getSeries.get(roomId)
  return row ? JSON.parse(row.detail) : null
}
const setInvite = db.prepare('UPDATE rooms SET invite_hash = ?, invite_until = ? WHERE id = ?')
if (!db.prepare('PRAGMA table_info(chat)').all().some(({ name }) => name === 'kind')) {
  db.exec("ALTER TABLE chat ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat'")
}
const getChat = db.prepare('SELECT id, name, text, time, kind FROM chat WHERE room_id = ? ORDER BY id DESC LIMIT ?')
const addChat = db.prepare('INSERT INTO chat (room_id, name, text, time, kind) VALUES (?, ?, ?, ?, ?)')
const pruneChat = db.prepare(`
  DELETE FROM chat WHERE room_id = ? AND id <= (
    SELECT id FROM chat WHERE room_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
  )
`)
const files = new Map(Object.entries({
  '/': ['text/html; charset=utf-8', './public/index.html'],
  '/styles.css': ['text/css; charset=utf-8', './public/styles.css'],
  '/app.js': ['text/javascript; charset=utf-8', './public/app.js'],
  '/catalog.js': ['text/javascript; charset=utf-8', './public/catalog.js'],
  '/player.js': ['text/javascript; charset=utf-8', './public/player.js'],
  '/hls.js': ['text/javascript; charset=utf-8', './node_modules/hls.js/dist/hls.light.min.js'],
}).map(([url, [type, path]]) => {
  const body = readFileSync(new URL(path, import.meta.url))
  return [url, { type, body, compressed: gzipSync(body) }]
}))

const roomPath = /^\/room\/[\w-]{16}$/
const hash = (value) => createHash('sha256').update(value).digest('hex')
const token = (bytes = 32) => randomBytes(bytes).toString('base64url')
const validToken = (value) => typeof value === 'string' && /^[\w-]{43}$/.test(value)
const validRoomId = (value) => typeof value === 'string' && /^[\w-]{16}$/.test(value)
function memberHash(credential) {
  const credentialHash = hash(credential)
  return getCredential.get(credentialHash)?.member_hash ?? credentialHash
}
function acceptsGzip(header = '') {
  return header.split(',').some((entry) => {
    const [name, quality = 'q=1'] = entry.trim().toLowerCase().split(/\s*;\s*/)
    return name === 'gzip' && Number(quality.replace(/^q\s*=\s*/, '')) > 0
  })
}
const now = () => Math.round(performance.timeOrigin + performance.now())
const currentPosition = (state, time) =>
  state.position + (state.playing ? Math.max(0, time - state.at) / 1000 : 0)

const server = createServer((request, response) => {
  const path = request.url.split('?')[0]
  const asset = path === '/healthz'
    ? { type: 'text/plain; charset=utf-8', body: 'ok\n' }
    : files.get(roomPath.test(path) ? '/' : path)
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Cache-Control', 'no-cache')
  response.setHeader('Content-Security-Policy', [
    "default-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
    "script-src 'self'", "style-src 'self'", "media-src https: blob:", "img-src 'self' https: data:",
    "connect-src 'self' https: ws: wss:", "worker-src 'self' blob:",
    "frame-src 'none'",
  ].join('; '))
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end()
  } else if (asset) {
    const useGzip = asset.compressed && acceptsGzip(request.headers['accept-encoding'])
    const body = useGzip ? asset.compressed : asset.body
    if (asset.compressed) response.setHeader('Vary', 'Accept-Encoding')
    if (useGzip) response.setHeader('Content-Encoding', 'gzip')
    response.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': Buffer.byteLength(body) })
      .end(request.method === 'HEAD' ? undefined : body)
  } else {
    response.writeHead(404).end('Not found')
  }
})

const sockets = new WebSocketServer({ noServer: true, maxPayload: 12 * 1024 })
const peers = new Map()
const seekWaits = new Map()
const seekWaitOfferMs = 5000
const seekStartLeadMs = 350
const progressStatuses = new Set(['loading', 'blocked', 'playing', 'paused', 'buffering', 'seeking', 'ended', 'error'])

server.on('upgrade', (request, socket, head) => {
  let origin
  try {
    origin = new URL(request.headers.origin)
  } catch {
    socket.destroy()
    return
  }
  if (request.url !== '/ws' || !['https:', 'http:'].includes(origin.protocol) ||
      origin.host !== request.headers.host) {
    socket.destroy()
    return
  }
  sockets.handleUpgrade(request, socket, head, (client) => sockets.emit('connection', client))
})

function send(client, message) {
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message))
}

function broadcast(roomId, message) {
  for (const client of peers.get(roomId) || []) send(client, message)
}

function presence(roomId) {
  const roomPeers = peers.get(roomId)
  const members = new Map()
  for (const peer of roomPeers) {
    const { progressId: id, progress, member: { name } } = peer
    const previous = members.get(id)
    if (!previous || (progress?.at ?? 0) > (previous.progress?.at ?? 0)) {
      members.set(id, { id, name, progress })
    }
  }
  const roster = [...members.values()]
  for (const peer of roomPeers) {
    send(peer, { type: 'presence', count: roster.length, members: roster, self: peer.progressId })
  }
}

function reportProgress(client, message) {
  const { epoch, position, duration, status, sampledAt } = message
  if (epoch !== client.progressEpoch || !progressStatuses.has(status) || !Number.isFinite(sampledAt) || sampledAt <= 0 ||
      !(position === null && duration === null || Number.isFinite(position) &&
        Number.isFinite(duration) && duration > 0 && position >= 0 && position <= duration)) return
  const receivedAt = now()
  if (client.progress?.status === status && receivedAt - client.progressReceivedAt < 100) return
  const at = Math.min(receivedAt, sampledAt)
  const progress = { type: 'progress:sample', id: client.progressId, epoch, position, duration, status, at }
  client.progress = progress
  client.progressReceivedAt = receivedAt
  for (const peer of peers.get(client.member.room_id)) {
    if (peer.progressId !== client.progressId) send(peer, progress)
  }
}

function snapshot(client) {
  const room = getRoom.get(client.member.room_id)
  send(client, { type: 'state', state: withSeekWait(room.id, JSON.parse(room.state)), serverTime: now() })
}

function withSeekWait(roomId, state) {
  const wait = seekWaits.get(roomId)
  return wait ? { ...state, seekWait: { offerAt: wait.offerAt } } : state
}

function seekParticipants(roomId, time) {
  const viewers = new Map()
  for (const peer of peers.get(roomId)) {
    const id = peer.member.token_hash
    if (peer.readyState !== WebSocket.OPEN || !peer.seekSync || time - peer.progressReceivedAt > 4000 ||
        !['playing', 'paused', 'seeking', 'buffering'].includes(peer.progress?.status)) continue
    if (!viewers.has(id) || viewers.get(id).progressReceivedAt < peer.progressReceivedAt) viewers.set(id, peer)
  }
  return viewers
}

function resumeSeek(roomId) {
  const wait = seekWaits.get(roomId)
  const state = JSON.parse(getRoom.get(roomId).state)
  if (!wait || state.revision !== wait.revision) return
  const time = now()
  const next = { ...state, playing: true, at: time + seekStartLeadMs, revision: state.revision + 1 }
  setState.run(JSON.stringify(next), roomId)
  seekWaits.delete(roomId)
  broadcast(roomId, { type: 'state', state: next, serverTime: time })
}

function handleSeekWait(client, message) {
  const { room_id: roomId, token_hash: id } = client.member
  const wait = seekWaits.get(roomId)
  if (!wait || message.epoch !== wait.epoch || message.seekRevision !== wait.revision) return
  if (message.type === 'seek:continue') {
    if (now() >= wait.offerAt) resumeSeek(roomId)
  } else if (wait.pending.get(id) === client) {
    wait.pending.delete(id)
    if (!wait.pending.size) resumeSeek(roomId)
  }
}

function admit(client, room, member, action, credential) {
  const state = JSON.parse(room.state)
  // Upgrade an older room on first entry. Direct MP4 URLs keep their timeline.
  if (state.episode.format === 'bilibili') {
    state.episode = demoEpisodes[0]
    state.epoch += 1
    state.revision += 1
    state.position = 0
    state.at = now()
    state.playing = false
    setState.run(JSON.stringify(state), room.id)
  } else if (Object.hasOwn(state.episode, 'bilibili')) {
    delete state.episode.bilibili
    setState.run(JSON.stringify(state), room.id)
  }
  client.member = member
  client.progressId = hash(`progress:${member.token_hash}`).slice(0, 24)
  client.progressEpoch = state.epoch
  if (!peers.has(room.id)) peers.set(room.id, new Set())
  peers.get(room.id).add(client)
  send(client, {
    type: 'joined', roomId: room.id, title: room.title, name: member.name, owner: Boolean(member.owner),
    credential, inviteUntil: member.owner ? room.invite_until : null,
    recoveryActive: Boolean(getRecovery.get(member.token_hash)),
    demoEpisodes, catalogProviders, chat: getChat.all(room.id, chatLimit).reverse(),
    state: withSeekWait(room.id, state), series: roomSeries(room.id), serverTime: now(),
  })
  presence(room.id)
  console.log(JSON.stringify({ event: `room.${action}`, roomId: room.id }))
}

class InputError extends Error {}

function requiredText(value, length, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > length) {
    throw new InputError(`请输入${label}（最多 ${length} 字）`)
  }
  return value.trim()
}

function episode(input) {
  if (!input || !['mp4', 'hls'].includes(input.format)) throw new InputError('请选择片源格式')
  const title = requiredText(input.title, 80, '剧集名称')
  return { title, url: mediaUrl(input.url), format: input.format }
}

function mediaUrl(value) {
  let url
  try {
    if (typeof value !== 'string' || value.length > 4096) throw new Error()
    url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error()
  } catch {
    throw new InputError('请输入有效的 HTTPS 视频地址')
  }
  return url.href
}

function authenticate(client, message) {
  if (message.type === 'room:list') {
    if (!Array.isArray(message.memberships) || message.memberships.length > 100) {
      throw new InputError('无法读取房间列表')
    }
    const rooms = []
    for (const entry of message.memberships) {
      if (!validRoomId(entry?.roomId) || !validToken(entry?.credential)) continue
      const saved = getSavedRoom.get(memberHash(entry.credential), entry.roomId)
      if (saved) rooms.push(saved)
    }
    send(client, { type: 'room:list', rooms })
    return
  }
  if (message.type === 'room:recover') {
    const title = requiredText(message.title, 50, '房间名称')
    const member = validToken(message.code) && findRecoveryMember.get(hash(message.code), title)
    if (!member) throw new InputError('房间名称或恢复码不匹配，或恢复码已撤销')
    const credential = token()
    addCredential.run(hash(credential), member.token_hash)
    admit(client, getRoom.get(member.room_id), member, 'recover', credential)
    return
  }
  if (message.type === 'create') {
    const title = requiredText(message.title, 50, '房间名称')
    const name = requiredText(message.name, 24, '昵称')
    const id = token(12)
    const credential = token()
    const state = {
      epoch: 1, revision: 1, position: 0, at: now(), playing: false,
      episode: message.episode ? episode(message.episode) : demoEpisodes[0],
    }
    db.exec('BEGIN')
    try {
      addRoom.run(id, title, JSON.stringify(state))
      addMember.run(hash(credential), id, name, 1)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    admit(client, getRoom.get(id), getMember.get(hash(credential), id), 'create', credential)
    return
  }
  if (!['resume', 'join'].includes(message.type)) throw new InputError('请先加入房间')
  const room = validRoomId(message.roomId) ? getRoom.get(message.roomId) : undefined
  if (message.type === 'resume') {
    const member = room && validToken(message.credential) && getMember.get(memberHash(message.credential), room.id)
    if (!member) throw new InputError('请用有效的邀请链接加入房间')
    admit(client, room, member, 'resume')
    return
  }
  if (!room || (room.invite_until !== 0 && !(room.invite_until > Date.now())) ||
      !validToken(message.invite) || room.invite_hash !== hash(message.invite)) {
    throw new InputError('邀请无效、已过期或已撤销，请向房主索取新链接')
  }
  const name = requiredText(message.name, 24, '昵称')
  const credential = token()
  addMember.run(hash(credential), room.id, name, 0)
  admit(client, room, getMember.get(hash(credential), room.id), 'join', credential)
}

function changePlayback(client, room, message, series = null) {
  const state = JSON.parse(room.state)
  if (message.epoch !== state.epoch) {
    snapshot(client)
    return
  }
  const time = now()
  const activeSeekWait = seekWaits.get(room.id)
  const position = currentPosition(state, time)
  const next = { ...state, position, at: time, revision: state.revision + 1, finished: message.type === 'ended' }
  let nextSeekWait
  switch (message.type) {
    case 'play':
    case 'pause':
      next.playing = message.type === 'play'
      if (activeSeekWait ? next.playing : state.playing === next.playing) return
      break
    case 'seek':
      if (!Number.isFinite(message.position) || message.position < 0 || message.position > 86400) {
        throw new InputError('进度无效')
      }
      next.seekRevision = next.revision
      next.position = message.position
      if (state.playing || activeSeekWait) {
        const pending = seekParticipants(room.id, time)
        if (pending.size > 1) {
          next.playing = false
          nextSeekWait = { epoch: next.epoch, revision: next.seekRevision, offerAt: time + seekWaitOfferMs, pending }
        } else if (activeSeekWait) {
          next.playing = true
          next.at += seekStartLeadMs
        }
      }
      break
    case 'episode': {
      if (series) {
        const { index } = message.catalog
        const part = series.episodes[index]
        if (!Number.isSafeInteger(index) || !part) throw new InputError('未找到所选剧集')
        const title = series.episodes.length === 1 ? series.title : `${series.title} · ${part.title}`
        next.episode = { title, url: part.url, format: 'hls', catalog: { id: series.id, provider: series.provider, index } }
      } else {
        next.episode = episode(message.episode)
      }
      next.epoch += 1
      next.position = 0
      next.playing = message.autoplay === true
      break
    }
    case 'ended':
      if (!state.playing || !Number.isFinite(message.duration) || message.duration <= 0 ||
          position < message.duration - 0.85) return
      next.position = message.duration
      next.playing = false
      break
  }
  if (message.type === 'episode') {
    db.exec('BEGIN')
    try {
      if (series) saveSeries.run(room.id, JSON.stringify(series))
      else clearSeries.run(room.id)
      setState.run(JSON.stringify(next), room.id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    for (const peer of peers.get(room.id)) {
      peer.progressEpoch = next.epoch
      peer.progress = undefined
    }
    seekWaits.delete(room.id)
    broadcast(room.id, { type: 'state', state: next, series, serverTime: time })
  } else {
    setState.run(JSON.stringify(next), room.id)
    if (nextSeekWait) seekWaits.set(room.id, nextSeekWait)
    else seekWaits.delete(room.id)
    broadcast(room.id, { type: 'state', state: withSeekWait(room.id, next), serverTime: time })
  }
}

async function handle(client, message) {
  if (!message || typeof message.type !== 'string') throw new InputError('消息格式无效')
  if (!client.member) return authenticate(client, message)
  const { room_id: roomId, name, owner } = client.member
  switch (message.type) {
    case 'progress:report':
      reportProgress(client, message)
      break
    case 'catalog:query': {
      const result = await queryCatalog(message)
      if (message.action === 'detail') client.catalogDetail = { ...result, provider: message.provider }
      send(client, { type: 'catalog:result', requestId: message.requestId, result })
      break
    }
    case 'sync':
      client.seekSync = message.seekSync === true
      send(client, { type: 'clock', echo: message.echo, serverTime: now() })
      snapshot(client)
      break
    case 'seek:ready':
    case 'seek:continue':
      handleSeekWait(client, message)
      break
    case 'recovery:generate':
    case 'recovery:revoke': {
      const member = client.member.token_hash
      const code = message.type === 'recovery:generate' ? token() : undefined
      if (code) setRecovery.run(member, hash(code))
      else clearRecovery.run(member)
      for (const peer of peers.get(roomId)) {
        if (peer.member.token_hash === member) {
          send(peer, { type: 'recovery:code', active: Boolean(code), code: peer === client ? code : undefined })
        }
      }
      break
    }
    case 'invite':
    case 'revoke': {
      if (!owner) throw new InputError('只有房主可以管理邀请')
      const invite = message.type === 'invite' ? token() : undefined
      const minutes = message.minutes
      if (invite && ![0, 15, 60, 1440].includes(minutes)) throw new InputError('请选择邀请有效期')
      // Zero is a permanent invite. Null still means there is no invite.
      const until = invite ? (minutes === 0 ? 0 : Date.now() + minutes * 60_000) : null
      setInvite.run(invite ? hash(invite) : null, until, roomId)
      for (const peer of peers.get(roomId)) {
        if (peer.member.owner) send(peer, { type: 'invite', invite: peer === client ? invite : undefined, until })
      }
      break
    }
    case 'chat':
    case 'danmaku': {
      const isChat = message.type === 'chat'
      const value = requiredText(message.text, isChat ? 400 : 100, isChat ? '消息' : '弹幕')
      if (!isChat && message.epoch !== JSON.parse(getRoom.get(roomId).state).epoch) {
        snapshot(client)
        return
      }
      const time = Date.now()
      const id = Number(addChat.run(roomId, name, value, time, message.type).lastInsertRowid)
      pruneChat.run(roomId, roomId, chatLimit)
      broadcast(roomId, { type: message.type, kind: message.type, id, epoch: message.epoch, name, text: value, time })
      break
    }
    case 'episode': {
      let series = null
      const ref = message.catalog
      if (ref) {
        if (!catalogProviders.some((provider) => provider.id === ref.provider) || !Number.isSafeInteger(ref.id)) {
          throw new InputError('未识别影片')
        }
        const matches = (detail) => detail?.id === ref.id && detail.provider === ref.provider
        series = client.catalogDetail
        if (!matches(series)) series = roomSeries(roomId)
        if (!matches(series)) series = { ...await queryCatalog({ ...ref, action: 'detail' }), provider: ref.provider }
      }
      changePlayback(client, getRoom.get(roomId), message, series)
      break
    }
    case 'play':
    case 'pause':
    case 'seek':
    case 'ended':
      changePlayback(client, getRoom.get(roomId), message)
      break
    default:
      throw new InputError('未知操作')
  }
}

sockets.on('connection', (client) => {
  client.alive = true
  client.on('pong', () => { client.alive = true })
  client.on('error', () => client.terminate())
  client.on('close', (code) => {
    if (!client.member) return
    const roomId = client.member.room_id
    const roomPeers = peers.get(roomId)
    roomPeers.delete(client)
    if (!roomPeers.size) {
      peers.delete(roomId)
      seekWaits.delete(roomId)
    } else {
      const pending = seekWaits.get(roomId)?.pending
      const id = client.member.token_hash
      if (pending?.get(id) === client) {
        pending.delete(id)
        if (!pending.size) resumeSeek(roomId)
      }
      presence(roomId)
    }
    console.log(JSON.stringify({ event: 'room.disconnect', roomId, code }))
  })
  client.on('message', async (raw, binary) => {
    let message
    try {
      if (binary) throw new InputError('消息格式无效')
      try { message = JSON.parse(raw.toString()) } catch { throw new InputError('消息格式无效') }
      await handle(client, message)
    } catch (error) {
      const expected = error instanceof InputError || error instanceof CatalogError
      if (!expected) console.error(error)
      send(client, {
        type: 'error', action: message?.type, requestId: message?.requestId,
        message: expected ? error.message : '服务器暂时无法处理此操作',
      })
    }
  })
})

const heartbeat = setInterval(() => {
  for (const client of sockets.clients) {
    if (!client.alive) client.terminate()
    else {
      client.alive = false
      client.ping()
    }
  }
}, 15_000).unref()

const port = Number(process.env.PORT || 8787)
const host = process.env.HOST || '127.0.0.1'
server.listen(port, host, () => console.log(`Watching 2gether · http://${host}:${server.address().port}`))
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    clearInterval(heartbeat)
    for (const client of sockets.clients) client.terminate()
    sockets.close()
    server.close(() => db.close())
  })
}
