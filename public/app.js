import { createPlayer, formatTime } from './player.js'
import { createSourceBrowser } from './catalog.js'

const byId = (id) => document.getElementById(id)
const lobby = byId('lobby')
const room = byId('room')
const entry = byId('entry')
const restoreForm = byId('restore-form')
const connection = byId('connection')
const share = byId('share')
const recovery = byId('recovery')
const messages = byId('messages')
const chatForm = byId('chat-form')
const episodeForm = byId('episode-form')
const myRoomsStatus = byId('my-rooms-status')
const myRoomsList = byId('my-rooms-list')
const progressDrawer = byId('progress-drawer')
const progressList = byId('member-progress')
const progressRow = byId('member-progress-row')
const progressRows = new Map()
const progressLabels = {
  loading: '载入中', blocked: '等待点击播放', playing: '播放中', paused: '已暂停',
  buffering: '缓冲中', seeking: '正在跳转', ended: '播放结束', error: '播放失败',
  stale: '进度未更新', waiting: '等待上报',
}
const clock = () => performance.timeOrigin + performance.now()
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' })
const path = location.pathname.match(/^\/room\/([\w-]{16})$/)
const memberKeyPrefix = 'watch:member:'
const roomListBatchSize = 100
let roomId = path?.[1]
let invite = new URLSearchParams(location.hash.slice(1)).get('invite')
let credential = roomId && localStorage.getItem(memberKeyPrefix + roomId)
let socket
let retry
let attempts = 0
let pendingEntry = ''
let joined = false
let entered = false
let state
let series
let demoEpisodes = []
let providers = []
let inviteUntil
let inviteLink = ''
let recoveryActive = false
let clockOffset = 0
let clockSamples = []
let syncTimeout
let savedRooms = []
let pendingRoomLists = 0
let roomMembers = new Map()
let selfId
let progressSupported = false

function write(message) {
  if (socket?.readyState !== WebSocket.OPEN) return false
  socket.send(JSON.stringify(message))
  return true
}

const player = createPlayer((message) => joined && write(message), () => clock() + clockOffset, (sample) => {
  const sampledAt = Math.round(clock() + clockOffset)
  renderProgress(sample)
  return joined && progressSupported && write({ type: 'progress:report', ...sample, sampledAt })
})
const catalog = createSourceBrowser(
  (message) => joined && write(message),
  playCatalogEpisode,
  () => state?.episode.catalog,
)

function showError(target, value) {
  const element = byId(target)
  element.textContent = value
  element.hidden = !value
}

function progressGap(position, localPosition) {
  const difference = position - localPosition
  if (Math.abs(difference) < 1) return '相差不到 1 秒'
  return `${difference > 0 ? '领先' : '落后'}约 ${Math.round(Math.abs(difference))} 秒`
}

function renderProgress(local = player.getProgress()) {
  if (!progressDrawer.open || progressDrawer.hidden) return
  for (const { id, name, progress } of roomMembers.values()) {
    const isSelf = id === selfId
    const sample = isSelf ? local : progress?.epoch === state?.epoch ? progress : null
    const age = !isSelf && sample ? Math.max(0, clock() + clockOffset - sample.at) : 0
    const stale = !isSelf && (age > 4000 || !joined)
    const status = stale ? 'stale' : sample?.status || 'waiting'
    const hasPosition = Number.isFinite(sample?.position)
    let row = progressRows.get(id)
    if (!row) {
      row = progressRow.content.firstElementChild.cloneNode(true)
      row.dataset.self = String(isSelf)
      row.querySelector('strong').textContent = isSelf ? `${name}（你）` : name
      progressRows.set(id, row)
      if (isSelf) progressList.prepend(row)
      else progressList.append(row)
    }
    row.dataset.status = status
    row.querySelector('.progress-viewer span').textContent = progressLabels[status]
    row.querySelector('.progress-time').textContent = hasPosition ? formatTime(sample.position) : '—'
    const gap = row.querySelector('.progress-gap')
    if (stale && sample) gap.textContent = age < 60000 ? `${Math.floor(age / 1000)} 秒前更新` : `${Math.floor(age / 60000)} 分钟前更新`
    else if (!isSelf && hasPosition && Number.isFinite(local?.position)) gap.textContent = progressGap(sample.position, local.position)
    else gap.textContent = ''
    const bar = row.querySelector('progress')
    bar.hidden = !hasPosition
    if (hasPosition) {
      bar.max = sample.duration
      bar.value = sample.position
    }
  }
}

progressDrawer.addEventListener('toggle', () => renderProgress())

function renderConnection(status) {
  connection.hidden = !roomId && !entered && status === '已连接'
  connection.dataset.online = String(status === '已连接')
  connection.lastElementChild.textContent = status
  const entryDisabled = socket?.readyState !== WebSocket.OPEN || Boolean(pendingEntry) || entered
  byId('enter').disabled = entryDisabled || (roomId && !invite)
  byId('restore-submit').disabled = entryDisabled
  if (!joined) {
    progressSupported = false
    renderProgress()
  }
  player.setConnected(joined)
  catalog.setConnected(joined)
  document.querySelectorAll('button[data-online]').forEach((element) => { element.disabled = !joined })
  renderSeriesControls()
}

function showLobby() {
  lobby.hidden = false
  room.hidden = true
  byId('my-rooms').hidden = Boolean(roomId)
  if (!roomId) return
  const description = byId('lobby-description')
  description.textContent = invite ? '输入昵称加入这场放映。' : '请向房主索取邀请链接。'
  description.hidden = false
  byId('entry-title').textContent = '加入房间'
  byId('room-title-field').hidden = true
  entry.elements.title.required = false
  entry.elements.name.disabled = !invite
  byId('enter').textContent = '加入房间'
}

function renderSavedRooms() {
  savedRooms.sort((a, b) => b.owner - a.owner || a.title.localeCompare(b.title, 'zh-CN'))
  myRoomsList.replaceChildren(...savedRooms.map(({ roomId, title, owner }) => {
    const row = document.createElement('li')
    const link = document.createElement('a')
    const name = document.createElement('strong')
    const role = document.createElement('span')
    const enter = document.createElement('span')
    row.className = 'saved-room'
    link.href = `/room/${roomId}`
    name.textContent = title
    role.className = 'saved-room-role'
    role.textContent = owner ? '我创建的' : '受邀加入'
    enter.className = 'saved-room-enter'
    enter.textContent = '进入'
    enter.setAttribute('aria-hidden', 'true')
    link.append(name, role, enter)
    row.append(link)
    return row
  }))
  myRoomsStatus.hidden = Boolean(savedRooms.length)
  myRoomsStatus.textContent = '在此浏览器创建或加入的房间会显示在这里。'
}

function loadSavedRooms() {
  const memberships = Object.keys(localStorage).flatMap((key) => {
    if (!/^watch:member:[\w-]{16}$/.test(key)) return []
    const credential = localStorage.getItem(key)
    return /^[\w-]{43}$/.test(credential) ? [{ roomId: key.slice(memberKeyPrefix.length), credential }] : []
  })
  savedRooms = []
  pendingRoomLists = Math.ceil(memberships.length / roomListBatchSize)
  if (!pendingRoomLists) return renderSavedRooms()
  myRoomsStatus.textContent = '正在查找房间…'
  myRoomsStatus.hidden = false
  for (let start = 0; start < memberships.length; start += roomListBatchSize) {
    write({ type: 'room:list', memberships: memberships.slice(start, start + roomListBatchSize) })
  }
}

function sync() {
  if (!joined || !write({ type: 'sync', echo: clock(), seekSync: true })) return
  syncTimeout ??= setTimeout(() => {
    const stale = socket
    socket = undefined
    joined = false
    clockSamples = []
    syncTimeout = undefined
    stale?.close()
    connect()
  }, 6000)
}

function reconnectSoon() {
  clearTimeout(retry)
  retry = setTimeout(connect, Math.min(8000, 350 * 2 ** attempts++))
}

function connect() {
  clearTimeout(retry)
  if (socket && socket.readyState < WebSocket.CLOSING) return
  const url = new URL('/ws', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const active = new WebSocket(url)
  socket = active
  const timeout = setTimeout(() => active.close(), 10_000)
  renderConnection(entered ? '正在重连' : '正在连接')
  active.addEventListener('open', () => {
    clearTimeout(timeout)
    attempts = 0
    if (credential) {
      pendingEntry = 'resume'
      write({ type: 'resume', roomId, credential })
    } else {
      showLobby()
      if (!roomId) loadSavedRooms()
    }
    renderConnection(pendingEntry ? '正在同步' : '已连接')
  })
  active.addEventListener('message', (event) => {
    if (socket === active) receive(JSON.parse(event.data))
  })
  active.addEventListener('close', () => {
    clearTimeout(timeout)
    if (socket !== active) return
    clearTimeout(syncTimeout)
    syncTimeout = undefined
    if (pendingRoomLists) myRoomsStatus.textContent = '连接中断，正在重新连接…'
    pendingRoomLists = 0
    if (pendingEntry && pendingEntry !== 'resume' && !entered) {
      showLobby()
      showError(pendingEntry === 'room:recover' ? 'restore-error' : 'entry-error', '连接中断，请在恢复后重试')
    }
    pendingEntry = ''
    joined = false
    clockSamples = []
    renderConnection('正在重连')
    reconnectSoon()
  })
}

function applyState(next, serverTime, options = {}, nextSeries) {
  if (state && next.revision < state.revision) return
  if (!clockSamples.length) clockOffset = serverTime - clock()
  const episodeChanged = state?.epoch !== next.epoch
  state = next
  if (nextSeries !== undefined) {
    series = nextSeries
    byId('room-episode').replaceChildren(...(series?.episodes || []).map(({ title }, index) => new Option(title, index)))
    if (series?.poster) byId('video').poster = series.poster
    else byId('video').removeAttribute('poster')
  }
  player.setState(next, options)
  if (episodeChanged) renderProgress()
  if (!episodeChanged && nextSeries === undefined) return
  renderSeriesControls()
  byId('episode-title').textContent = next.episode.title
  byId('episode-format').textContent = next.episode.format.toUpperCase()
  demoEpisodes.forEach((episode, index) => {
    byId('demo-episodes').children[index].setAttribute('aria-pressed', String(episode.url === next.episode.url))
  })
}

function receive(message) {
  switch (message.type) {
    case 'room:list':
      if (!pendingRoomLists) break
      savedRooms.push(...message.rooms)
      pendingRoomLists -= 1
      if (!pendingRoomLists) renderSavedRooms()
      break
    case 'joined': {
      const freshGuest = ['join', 'room:recover'].includes(pendingEntry)
      const reconnect = entered
      pendingEntry = ''
      entered = joined = true
      roomId = message.roomId
      if (message.credential) {
        credential = message.credential
        localStorage.setItem(memberKeyPrefix + roomId, credential)
      }
      invite = null
      history.replaceState(null, '', `/room/${roomId}`)
      lobby.hidden = true
      room.hidden = false
      restoreForm.reset()
      byId('room-title').textContent = message.title
      byId('recovery-room-title').textContent = message.title
      document.title = `${message.title} · Watching 2gether`
      byId('identity').textContent = message.owner ? `${message.name} · 房主` : message.name
      byId('share-button').hidden = !message.owner
      inviteUntil = message.inviteUntil
      renderInvite()
      recoveryActive = message.recoveryActive
      renderRecovery()
      showError('room-error', '')
      messages.replaceChildren()
      message.chat.forEach(addChat)
      byId('chat-empty').hidden = Boolean(message.chat.length)
      demoEpisodes = message.demoEpisodes
      providers = message.catalogProviders
      catalog.setProviders(providers)
      renderDemos()
      renderConnection('已连接')
      applyState(message.state, message.serverTime, { join: freshGuest, reconnect }, message.series)
      sync()
      break
    }
    case 'clock': {
      clearTimeout(syncTimeout)
      syncTimeout = undefined
      const rtt = clock() - message.echo
      if (!(rtt >= 0 && rtt < 10000)) break
      clockSamples.push({ rtt, offset: message.serverTime - message.echo - rtt / 2 })
      if (clockSamples.length > 8) clockSamples.shift()
      clockOffset = clockSamples.reduce((best, sample) => sample.rtt <= best.rtt ? sample : best).offset
      break
    }
    case 'state':
      applyState(message.state, message.serverTime, {}, message.series)
      break
    case 'presence':
      byId('member-count').textContent = message.count
      roomMembers = new Map(message.members?.map((member) => [member.id, member]))
      for (const [id, row] of progressRows) {
        if (!roomMembers.has(id)) {
          row.remove()
          progressRows.delete(id)
        }
      }
      selfId = message.self
      progressDrawer.hidden = !message.members
      if (!progressSupported && message.members) {
        progressSupported = true
        player.reportProgress()
      }
      renderProgress()
      break
    case 'progress:sample': {
      const member = roomMembers.get(message.id)
      if (member && message.epoch === state?.epoch &&
          (member.progress?.epoch !== message.epoch || member.progress.at <= message.at)) {
        member.progress = message
        renderProgress()
      }
      break
    }
    case 'chat':
      addChat(message)
      break
    case 'danmaku':
      addChat(message)
      player.addDanmaku(message)
      break
    case 'invite':
      inviteUntil = message.until
      inviteLink = message.invite ? `${location.origin}/room/${roomId}#invite=${message.invite}` : ''
      renderInvite()
      break
    case 'recovery:code':
      recoveryActive = message.active
      showError('recovery-error', '')
      renderRecovery(recovery.open ? message.code : undefined)
      break
    case 'catalog:result':
      catalog.receive(message)
      break
    case 'error':
      if (message.action === 'catalog:query') {
        catalog.receive(message)
      } else if (message.action === 'room:list') {
        pendingRoomLists = 0
        myRoomsStatus.textContent = '暂时无法读取房间列表，请刷新重试。'
        myRoomsStatus.hidden = false
      } else if (message.action === 'recovery:generate' || message.action === 'recovery:revoke') {
        showError('recovery-error', message.message)
      } else if (!joined) {
        if (message.action === 'resume') {
          localStorage.removeItem(memberKeyPrefix + roomId)
          credential = undefined
        }
        pendingEntry = ''
        showLobby()
        showError(message.action === 'room:recover' ? 'restore-error' : 'entry-error', message.message)
        renderConnection('已连接')
      } else {
        showError('room-error', message.message)
      }
      break
  }
}

function submitEntry(request, errorTarget) {
  if (pendingEntry || entered) return
  showError(errorTarget, '')
  if (write(request)) {
    pendingEntry = request.type
    renderConnection('正在同步')
  }
}

entry.addEventListener('submit', (event) => {
  event.preventDefault()
  const fields = new FormData(entry)
  const name = fields.get('name').trim()
  if (!name) return showError('entry-error', '请输入昵称')
  const request = roomId
    ? { type: 'join', roomId, name, invite }
    : { type: 'create', name, title: fields.get('title') }
  submitEntry(request, 'entry-error')
})

restoreForm.addEventListener('submit', (event) => {
  event.preventDefault()
  const fields = new FormData(restoreForm)
  submitEntry({ type: 'room:recover', title: fields.get('title'), code: fields.get('code').trim() }, 'restore-error')
})

function renderDemos() {
  byId('demo-episodes').replaceChildren(...demoEpisodes.map((episode) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.online = ''
    button.textContent = `${episode.title} · ${episode.format.toUpperCase()}`
    button.addEventListener('click', () => switchEpisode(episode))
    return button
  }))
}

function switchEpisode(episode, autoplay = false) {
  if (!joined || !state) return false
  showError('room-error', '')
  return write({ type: 'episode', episode, epoch: state.epoch, autoplay })
}

function playCatalogEpisode(catalog) {
  if (!joined || !state) return false
  showError('room-error', '')
  return write({ type: 'episode', catalog, epoch: state.epoch, autoplay: true })
}

function renderSeriesControls() {
  const ref = state?.episode.catalog
  const available = ref && series?.id === ref.id && series.provider === ref.provider &&
    series.episodes.length > 1 && providers.some(({ id }) => id === ref.provider)
  byId('series-controls').hidden = !available
  if (!available) return
  byId('room-episode').value = ref.index
  byId('room-episode').disabled = !joined
  byId('series-count').textContent = `选集 · 共 ${series.episodes.length} 集`
  byId('prev-episode').disabled = !joined || ref.index <= 0
  byId('next-episode').disabled = !joined || ref.index >= series.episodes.length - 1
}

byId('room-episode').onchange = (event) => {
  playCatalogEpisode({ ...state.episode.catalog, index: Number(event.target.value) })
  renderSeriesControls()
}
byId('prev-episode').onclick = () => playCatalogEpisode({ ...state.episode.catalog, index: state.episode.catalog.index - 1 })
byId('next-episode').onclick = () => playCatalogEpisode({ ...state.episode.catalog, index: state.episode.catalog.index + 1 })

episodeForm.addEventListener('submit', (event) => {
  event.preventDefault()
  switchEpisode(Object.fromEntries(new FormData(episodeForm)))
})

function addChat(message) {
  const follow = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 45
  const row = document.createElement('li')
  const meta = document.createElement('div')
  const name = document.createElement('b')
  const time = document.createElement('time')
  const body = document.createElement('p')
  meta.className = 'message-meta'
  name.textContent = message.name
  time.dateTime = new Date(message.time).toISOString()
  time.textContent = timeFormat.format(message.time)
  body.textContent = message.text
  meta.append(name, time)
  if (message.kind === 'danmaku') {
    const badge = document.createElement('span')
    badge.className = 'message-kind'
    badge.textContent = '弹幕'
    meta.insertBefore(badge, time)
  }
  row.append(meta, body)
  messages.append(row)
  if (messages.childElementCount > 100) messages.firstElementChild.remove()
  byId('chat-empty').hidden = true
  byId('chat-count').textContent = messages.childElementCount
  if (follow) messages.scrollTop = messages.scrollHeight
}
byId('chat-drawer').addEventListener('toggle', () => {
  if (byId('chat-drawer').open) messages.scrollTop = messages.scrollHeight
})

for (const [form, type] of [[chatForm, 'chat'], [byId('danmaku-form'), 'danmaku']]) {
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const field = form.elements.text
    const text = field.value.trim()
    if (!text || !joined) return
    showError('room-error', '')
    if (write({ type, text, epoch: state.epoch })) field.value = ''
  })
}

const inviteIsActive = () => inviteUntil === 0 || inviteUntil > Date.now()

function renderInvite() {
  const active = inviteIsActive()
  if (!active) inviteLink = ''
  const link = byId('invite-link')
  link.value = inviteLink
  byId('invite-link-field').hidden = !inviteLink
  byId('copy-invite').hidden = !inviteLink
  byId('copy-invite').textContent = '复制邀请链接'
  byId('revoke-invite').hidden = !active
  let status = '当前没有有效邀请。'
  if (active) {
    const duration = inviteUntil === 0 ? '邀请永久有效' : `邀请有效至 ${new Date(inviteUntil).toLocaleString('zh-CN')}`
    status = `${duration}。生成新链接会撤销上一条邀请。`
  }
  byId('invite-status').textContent = status
}

byId('share-button').addEventListener('click', () => {
  renderInvite()
  share.showModal()
})
byId('close-share').addEventListener('click', () => share.close())
byId('make-invite').addEventListener('click', () => write({ type: 'invite', minutes: Number(byId('invite-duration').value) }))
byId('revoke-invite').addEventListener('click', () => write({ type: 'revoke' }))
byId('invite-link').addEventListener('focus', (event) => event.target.select())
async function copyField(input, button) {
  try {
    if (!navigator.clipboard) {
      input.focus()
      input.select()
      if (!document.execCommand('copy')) throw new Error()
    } else {
      await navigator.clipboard.writeText(input.value)
    }
    button.textContent = '已复制'
  } catch {
    input.select()
    button.textContent = '请手动复制'
  }
}
byId('copy-invite').addEventListener('click', () => {
  if (!inviteLink || !inviteIsActive()) return renderInvite()
  return copyField(byId('invite-link'), byId('copy-invite'))
})

function renderRecovery(code = '') {
  byId('recovery-code').value = code
  byId('recovery-code-field').hidden = !code
  byId('copy-recovery').hidden = !code
  byId('copy-recovery').textContent = '复制恢复码'
  byId('revoke-recovery').hidden = !recoveryActive
  byId('make-recovery').textContent = recoveryActive ? '生成新恢复码' : '生成恢复码'
  byId('recovery-status').textContent = recoveryActive
    ? '恢复码可重复使用。生成新码或撤销后，旧码失效。'
    : '当前没有有效恢复码。'
}
byId('recovery-button').addEventListener('click', () => {
  showError('recovery-error', '')
  renderRecovery()
  recovery.showModal()
})
byId('close-recovery').addEventListener('click', () => recovery.close())
recovery.addEventListener('close', () => renderRecovery())
byId('make-recovery').addEventListener('click', () => write({ type: 'recovery:generate' }))
byId('revoke-recovery').addEventListener('click', () => write({ type: 'recovery:revoke' }))
byId('recovery-code').addEventListener('focus', (event) => event.target.select())
byId('copy-recovery').addEventListener('click', () => {
  const code = byId('recovery-code')
  if (code.value) return copyField(code, byId('copy-recovery'))
})

function resyncOnReturn() {
  if (document.hidden) return
  if (joined) {
    clockSamples = []
    sync()
    player.reportProgress()
  } else connect()
}

document.addEventListener('visibilitychange', resyncOnReturn)
window.addEventListener('online', resyncOnReturn)
window.addEventListener('pageshow', (event) => { if (event.persisted) resyncOnReturn() })
setInterval(() => { if (!document.hidden) sync() }, 4000)
setInterval(() => renderProgress(), 1000)
setInterval(() => { if (share.open && inviteUntil && inviteUntil <= Date.now()) renderInvite() }, 1000)
if (!credential) showLobby()
connect()
