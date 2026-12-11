const byId = (id) => document.getElementById(id)
const video = byId('video')
const playerCard = byId('player-card')
const playerControls = byId('player-controls')
const fullscreen = byId('fullscreen-toggle')
const fullscreenError = byId('fullscreen-error')
const chatDrawer = byId('chat-drawer')
const progressDrawer = byId('progress-drawer')
const roomPanel = byId('room-panel')
const mute = byId('mute')
const volumeControl = byId('volume-control')
const volume = byId('volume')
const volumePercent = byId('volume-percent')
const seek = byId('seek')
const seekWaitPanel = byId('seek-wait')
const seekWaitStatus = byId('seek-wait-status')
const seekContinue = byId('seek-continue')
const screen = byId('screen')
const preview = byId('scrub-preview')
const toggle = byId('play-toggle')
const time = byId('time')
const startOverlay = byId('start-overlay')
const startButton = byId('start-playback')
const mediaStatus = byId('media-status')
const danmakuLayer = byId('danmaku-layer')
const showDanmaku = byId('show-danmaku')
const toleratedDrift = 2
const largeDrift = 4
const bufferHeadroom = 2
const recoveryGraceMs = 4000
const stalledRangeRetryMs = 8000
const recoverySeekCooldownMs = 30000
const lateJoinDrift = 15
const lanes = Array.from({ length: 4 }, () => {
  const lane = document.createElement('div')
  lane.className = 'danmaku-lane'
  danmakuLayer.append(lane)
  return lane
})

export function formatTime(seconds) {
  const whole = Math.floor(seconds || 0)
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor(whole / 60) % 60
  if (hours) return `${hours}:${String(minutes).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`
  return `${minutes}:${String(whole % 60).padStart(2, '0')}`
}

export function createPlayer(send, serverNow, sendProgress) {
  let state
  let connected = false
  let hls
  let sourceReady = false
  let buffering = false
  let failure = ''
  let gate = ''
  let previewEpoch = null
  let cancelSeek = false
  let gesture
  let playAttempt = null
  let pendingRoomSeek = false
  let readySeekRevision
  let seekOfferTimer
  let startTimer
  let initialPositionPending = true
  let finishing = false
  let waitingSince = null
  let stalledRangeTimer
  let driftSample
  let lastRecoverySeekAt = -Infinity
  let settleUntil = 0
  let fullscreenTimer
  let progressTimer
  let lastProgress
  let chatWasOpen = false
  let danmakuEnabled = localStorage.getItem('watch:danmaku') !== 'off'
  showDanmaku.checked = danmakuEnabled
  const savedVolume = Number(localStorage.getItem('watch:volume'))
  video.volume = 0.5
  const canAdjustVolume = video.volume === 0.5
  if (canAdjustVolume) video.volume = savedVolume > 0 && savedVolume <= 1 ? savedVolume : 1
  video.muted = localStorage.getItem('watch:muted') === 'on'
  byId('volume-level').hidden = !canAdjustVolume
  byId('volume-device').hidden = canAdjustVolume

  function renderVolume() {
    const muted = video.muted || video.volume === 0
    const percent = muted ? 0 : Math.round(video.volume * 100)
    volume.value = percent
    volumePercent.textContent = `${percent}%`
    volume.setAttribute('aria-valuetext', volumePercent.textContent)
    volumeControl.dataset.muted = String(muted)
    mute.setAttribute('aria-pressed', String(muted))
    mute.textContent = muted ? '取消静音' : '静音'
  }

  function saveVolume() {
    if (canAdjustVolume) localStorage.setItem('watch:volume', String(video.volume))
    localStorage.setItem('watch:muted', video.muted ? 'on' : 'off')
    renderVolume()
  }

  renderVolume()
  video.addEventListener('volumechange', renderVolume)

  const duration = () => Number.isFinite(video.duration) ? video.duration : 0
  const targetPosition = () => {
    const elapsed = state.playing ? Math.max(0, serverNow() - state.at) / 1000 : 0
    return Math.min(state.position + elapsed, duration() || Infinity)
  }

  function getProgress() {
    if (!state) return null
    const total = duration()
    const status = failure ? 'error' : gate ? 'blocked' : !video.readyState || !total ? 'loading' :
      video.seeking ? 'seeking' : video.ended ? 'ended' :
      buffering || (!video.paused && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) ? 'buffering' :
      video.paused ? 'paused' : 'playing'
    const hasPosition = ['playing', 'paused', 'buffering', 'ended'].includes(status)
    return {
      epoch: state.epoch, status, duration: hasPosition ? total : null,
      position: hasPosition ? Math.min(Math.max(video.currentTime, 0), total) : null,
    }
  }

  function reportProgress(force = true) {
    if (!sendProgress || !connected || document.hidden) return
    const sample = getProgress()
    if (!sample || (!force && lastProgress?.epoch === sample.epoch && lastProgress.status === sample.status)) return
    if (!sendProgress(sample)) return
    lastProgress = sample
    clearTimeout(progressTimer)
    progressTimer = setTimeout(reportProgress, 1000)
  }

  function renderSeekWait() {
    const wait = state?.seekWait
    seekWaitPanel.hidden = !wait
    if (!wait) {
      clearTimeout(seekOfferTimer)
      seekOfferTimer = undefined
      return
    }
    const total = duration()
    const nearEnd = total && state.position >= total
    const ready = sourceReady && !failure && !gate && !pendingRoomSeek && !video.seeking && total > 0 &&
      video.readyState >= (nearEnd ? HTMLMediaElement.HAVE_CURRENT_DATA : HTMLMediaElement.HAVE_FUTURE_DATA) &&
      Math.abs(video.currentTime - Math.min(state.position, total)) <= 0.25
    if (ready && connected && !document.hidden && readySeekRevision !== state.seekRevision) {
      if (send({ type: 'seek:ready', epoch: state.epoch, seekRevision: state.seekRevision })) readySeekRevision = state.seekRevision
    }
    const label = !connected ? '正在重新连接…' :
      ready ? '已就绪，等待其他成员加载…' : '正在加载新位置…'
    if (seekWaitStatus.textContent !== label) seekWaitStatus.textContent = label
    const delay = wait.offerAt - serverNow()
    seekContinue.hidden = delay > 0
    seekContinue.disabled = !connected
    if (delay > 0 && !seekOfferTimer) {
      seekOfferTimer = setTimeout(() => {
        seekOfferTimer = undefined
        renderSeekWait()
      }, Math.ceil(delay))
    }
  }

  function render() {
    const total = duration()
    seek.disabled = !connected || !total || Boolean(failure)
    toggle.disabled = !connected || !sourceReady || Boolean(failure || state?.seekWait)
    const playing = state?.playing || finishing
    toggle.setAttribute('aria-label', playing ? '暂停' : '播放')
    toggle.firstElementChild.textContent = playing ? 'Ⅱ' : '▶'
    if (previewEpoch === null) {
      seek.max = total || 1
      seek.value = gate && state?.playing ? targetPosition() : video.currentTime
    }
    renderTime(total)
    startOverlay.hidden = !failure && (!sourceReady || Boolean(state?.seekWait) || (!gate && playing))
    startButton.textContent = failure ? '重试片源' : gate === 'join' ? '加入并播放' : gate ? '点击继续' : '开始播放'
    startButton.disabled = !connected
    mediaStatus.textContent = failure || (gate ? '点击画面中的按钮启用播放' :
      !video.readyState ? '载入视频中' : video.seeking ? '正在跳转' :
      state?.seekWait ? '等待同步开播' : buffering ? '本机缓冲中' : !connected ? '等待重新连接' :
      finishing ? '正在播完片尾' : state?.playing ? '同步播放中' : '已暂停')
    renderSeekWait()
    reportProgress(false)
  }

  function renderTime(total) {
    const current = formatTime(Number(seek.value))
    time.value = `${current} / ${formatTime(total)}`
    seek.setAttribute('aria-valuetext', time.value)
    seek.style.setProperty('--played', (total ? Number(seek.value) / total * 100 : 0) + '%')
    preview.hidden = previewEpoch === null || cancelSeek
    if (!preview.hidden) preview.value = current
  }

  function load() {
    playAttempt = null
    hls?.destroy()
    hls = undefined
    video.pause()
    resetCorrection()
    video.removeAttribute('src')
    video.load()
    sourceReady = false
    buffering = false
    failure = ''
    pendingRoomSeek = false
    initialPositionPending = true
    finishing = false
    clearWaiting()
    lastRecoverySeekAt = -Infinity
    settleUntil = 0
    cancelSeek = previewEpoch !== null
    if (gesture) clearGesture()
    clearDanmaku()
    const { format, url } = state.episode
    const nativeHls = video.canPlayType('application/vnd.apple.mpegurl')
    const useHlsEngine = window.Hls?.isSupported() && !(nativeHls && navigator.vendor === 'Apple Computer, Inc.')
    const useNativeSource = () => {
      hls?.destroy()
      hls = undefined
      playAttempt = null
      buffering = false
      video.src = url
      sourceReady = true
    }
    if (format === 'mp4' || (nativeHls && !useHlsEngine)) {
      useNativeSource()
    } else if (useHlsEngine) {
      const engine = new window.Hls({ startPosition: targetPosition() })
      hls = engine
      engine.on(window.Hls.Events.MEDIA_ATTACHED, () => {
        if (hls !== engine) return
        sourceReady = true
        engine.loadSource(url)
        render()
      })
      engine.on(window.Hls.Events.ERROR, (_event, error) => {
        if (hls === engine && error.fatal) {
          if (error.type === 'networkError' && nativeHls) useNativeSource()
          else failure = error.type === 'networkError' ? 'HLS 加载失败，请检查地址、网络及片源 CORS 设置' : 'HLS 播放失败，请检查片源格式'
          render()
        }
      })
      engine.attachMedia(video)
    } else {
      failure = '当前浏览器无法播放 HLS'
    }
    render()
  }

  function tryPlaying(fromClick = false) {
    if (!sourceReady || failure || (!fromClick && (playAttempt || gate || !video.paused || video.ended))) return
    const attempt = video.play()
    playAttempt = attempt
    attempt.catch((error) => {
      if (playAttempt !== attempt) return
      if (error.name === 'NotAllowedError') gate = 'resume'
      render()
    }).finally(() => {
      if (playAttempt === attempt) playAttempt = null
    })
  }

  function resetCorrection() {
    driftSample = undefined
    if (video.playbackRate !== 1) video.playbackRate = 1
  }

  function seekTo(target) {
    resetCorrection()
    video.currentTime = target
  }

  function bufferedAhead(position) {
    const ranges = video.buffered
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= position && position < ranges.end(i)) return ranges.end(i) - position
    }
    return 0
  }

  function followClock(delta) {
    const distance = Math.abs(delta)
    const now = performance.now()
    const direction = Math.sign(delta)
    if (distance <= 1 || now < settleUntil || bufferedAhead(video.currentTime) < bufferHeadroom) {
      resetCorrection()
      return
    }

    // Only count distinct observations, even if media and socket events arrive together.
    if (driftSample && now - driftSample.at < 3000) return
    const previous = driftSample?.direction === direction ? driftSample : undefined
    const growing = previous && distance > previous.distance + 0.08 ? previous.growing + 1 : 0
    driftSample = { direction, distance, growing, at: now }
    // Preserve continuous playback. Larger offsets can recover faster with ample buffer.
    let adjustment = 0
    if (distance > toleratedDrift || growing >= 2) adjustment = 0.03
    if (distance > largeDrift && bufferedAhead(video.currentTime) >= 4) {
      adjustment = Math.min(0.12, distance / 75)
    }
    const rate = 1 + direction * adjustment
    if (video.playbackRate !== rate) video.playbackRate = rate
  }

  function clearWaiting() {
    clearTimeout(stalledRangeTimer)
    waitingSince = null
  }

  function recoverWhileWaiting() {
    if (waitingSince === null || !state?.playing || !connected || gate || document.hidden ||
        failure || video.paused || !duration() || video.seeking ||
        video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA || bufferedAhead(video.currentTime) >= 0.25) return
    const now = performance.now()
    const target = targetPosition()
    const waited = now - waitingSince
    const lag = target - video.currentTime
    // Retry an exhausted range only during a sustained stall. A completed seek can emit canplay before playing.
    if (waited >= stalledRangeRetryMs && lag >= 8 && now - lastRecoverySeekAt >= recoverySeekCooldownMs) {
      clearWaiting()
      lastRecoverySeekAt = now
      seekTo(target)
    }
  }

  function align() {
    clearTimeout(startTimer)
    if (!state || !sourceReady || failure) return
    if (finishing) {
      render()
      return
    }
    if (!state.playing) {
      clearWaiting()
      playAttempt = null
      resetCorrection()
      if (!video.paused) video.pause()
      if (video.paused && !video.seeking) buffering = false
    }
    if (video.readyState >= 1 && duration()) {
      const target = targetPosition()
      const delta = target - video.currentTime
      const initial = initialPositionPending
      initialPositionPending = false
      const starting = state.playing && (initial || (connected && !document.hidden && !gate &&
        video.paused && !video.ended && !buffering && !playAttempt))
      if (pendingRoomSeek || (initial && !state.playing)) {
        pendingRoomSeek = false
        if (Math.abs(delta) > 0.01) {
          clearWaiting()
          seekTo(target)
        }
      } else if (starting && !video.seeking && Math.abs(delta) > largeDrift &&
                 (Math.abs(delta) >= lateJoinDrift || bufferedAhead(target) >= bufferHeadroom)) {
        seekTo(target)
      } else if (video.ended && state.playing && connected && !gate && target >= duration()) {
        // A browser running slightly ahead may have reported its end before the room reached it.
        send({ type: 'ended', duration: duration(), epoch: state.epoch })
      } else if (buffering) {
        recoverWhileWaiting()
      } else if (state.playing && connected && !gate && !document.hidden && !video.seeking &&
                 !video.paused && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
        followClock(delta)
      }
    }
    if (connected && state.playing && document.visibilityState !== 'hidden') {
      const delay = state.at - serverNow()
      if (delay > 0) startTimer = setTimeout(align, Math.ceil(delay))
      else tryPlaying()
    }
    render()
  }

  function setState(next, { join = false, reconnect = false } = {}) {
    const previous = state
    state = next
    if (join) gate = 'join'
    const sourceChanged = previous?.epoch !== next.epoch
    if (sourceChanged || (reconnect && failure)) load()
    if (!sourceChanged && (next.seekRevision ?? 0) > (previous.seekRevision ?? 0)) pendingRoomSeek = true
    finishing = next.finished && !sourceChanged && !pendingRoomSeek && !gate &&
      (previous.playing || finishing) && !video.paused && !video.ended
    if (finishing) resetCorrection()
    align()
    if (Boolean(previous?.seekWait) !== Boolean(next.seekWait)) showFullscreenControls()
  }

  function manualPlay() {
    if (!state || !connected) return
    if (failure) {
      load()
      align()
      return
    }
    if (state.seekWait) return
    const unlocking = Boolean(gate)
    gate = ''
    if (unlocking && state.finished) {
      render()
      return
    }
    const replay = !state.playing && duration() && targetPosition() >= duration() - 0.1
    if (replay) {
      send({ type: 'seek', position: 0, epoch: state.epoch })
      seekTo(0)
    }
    if (!state.playing) send({ type: 'play', epoch: state.epoch })
    // Call play within the click handler so WebKit can grant audible playback.
    if (state.playing) align()
    else tryPlaying(true)
    render()
  }

  toggle.addEventListener('click', () => {
    if (finishing) {
      finishing = false
      video.pause()
      render()
    } else if (state?.playing) send({ type: 'pause', epoch: state.epoch })
    else manualPlay()
  })
  startButton.addEventListener('click', manualPlay)
  seekContinue.addEventListener('click', () => {
    if (state?.seekWait) send({ type: 'seek:continue', epoch: state.epoch, seekRevision: state.seekRevision })
  })

  seek.addEventListener('pointerdown', () => {
    previewEpoch = state?.epoch ?? null
    cancelSeek = false
  })
  seek.addEventListener('input', () => {
    previewEpoch ??= state?.epoch ?? null
    renderTime(duration())
  })
  seek.addEventListener('change', () => {
    if (!cancelSeek && previewEpoch === state?.epoch) {
      send({ type: 'seek', position: Number(seek.value), epoch: previewEpoch })
    }
    previewEpoch = null
    cancelSeek = false
    render()
  })
  seek.addEventListener('pointerup', () => {
    // A press without a value change does not emit change.
    setTimeout(() => {
      previewEpoch = null
      cancelSeek = false
      render()
    }, 0)
  })
  seek.addEventListener('pointercancel', () => {
    previewEpoch = null
    cancelSeek = false
    render()
  })

  function clearGesture() {
    gesture = undefined
    previewEpoch = null
    cancelSeek = false
  }
  screen.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || seek.disabled || event.target.closest('#start-overlay')) return
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, position: Number(seek.value), epoch: state.epoch }
    screen.setPointerCapture(event.pointerId)
  })
  screen.addEventListener('pointermove', (event) => {
    if (gesture?.id !== event.pointerId) return
    const dx = event.clientX - gesture.x
    if (previewEpoch === null) {
      const dy = Math.abs(event.clientY - gesture.y)
      if (Math.max(Math.abs(dx), dy) < 8) return
      if (dy > Math.abs(dx)) return clearGesture()
      previewEpoch = gesture.epoch
    }
    const seconds = dx / screen.clientWidth * Math.min(duration(), 120)
    seek.value = Math.max(0, Math.min(duration(), gesture.position + seconds))
    renderTime(duration())
  })
  screen.addEventListener('pointerup', (event) => {
    if (gesture?.id !== event.pointerId) return
    if (!seek.disabled && previewEpoch === state.epoch) {
      send({ type: 'seek', position: Number(seek.value), epoch: previewEpoch })
    }
    clearGesture()
    render()
  })
  screen.addEventListener('lostpointercapture', (event) => {
    if (gesture?.id === event.pointerId) {
      clearGesture()
      render()
    }
  })

  video.addEventListener('loadedmetadata', () => {
    if (!duration()) {
      failure = '请使用有固定时长、可跳转的点播片源'
      video.pause()
      render()
      return
    }
    align()
  })
  video.addEventListener('waiting', () => {
    if (state?.playing) {
      if (waitingSince === null) {
        waitingSince = performance.now()
        stalledRangeTimer = setTimeout(recoverWhileWaiting, stalledRangeRetryMs)
      }
      buffering = true
      resetCorrection()
    }
    render()
  })
  for (const event of ['progress', 'canplay']) video.addEventListener(event, recoverWhileWaiting)
  video.addEventListener('playing', () => {
    clearWaiting()
    if (buffering) settleUntil = performance.now() + recoveryGraceMs
    buffering = false
    render()
  })
  video.addEventListener('timeupdate', () => {
    // Stop a speed adjustment as the buffer drains, even between room snapshots.
    if (video.playbackRate !== 1 && bufferedAhead(video.currentTime) < bufferHeadroom) resetCorrection()
    render()
  })
  for (const event of ['durationchange', 'canplay', 'seeked', 'seeking', 'pause']) {
    video.addEventListener(event, render)
  }
  video.addEventListener('error', () => {
    if (!video.error || !sourceReady) return
    failure = '视频无法播放，请检查地址、网络或编码'
    render()
  })
  video.addEventListener('ended', () => {
    finishing = false
    render()
    if (state?.playing && duration()) send({ type: 'ended', duration: duration(), epoch: state.epoch })
  })

  mute.addEventListener('click', () => {
    const muted = video.muted || video.volume === 0
    if (canAdjustVolume && video.volume === 0) video.volume = 1
    video.muted = !muted
    saveVolume()
  })
  volume.addEventListener('input', () => {
    const level = volume.valueAsNumber
    if (level > 0) video.volume = level / 100
    video.muted = level === 0
    saveVolume()
  })
  document.addEventListener('pointerdown', (event) => {
    if (!volumeControl.contains(event.target)) volumeControl.open = false
  })
  volumeControl.addEventListener('focusout', (event) => {
    if (event.relatedTarget && !volumeControl.contains(event.relatedTarget)) volumeControl.open = false
  })
  volumeControl.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !volumeControl.open) return
    event.preventDefault()
    event.stopPropagation()
    volumeControl.open = false
    volumeControl.querySelector('summary').focus()
  })

  function showFullscreenControls() {
    if (!playerCard.classList.contains('is-fullscreen')) return
    clearTimeout(fullscreenTimer)
    playerCard.classList.remove('controls-hidden')
    fullscreenTimer = setTimeout(() => {
      const focused = document.activeElement
      const usingControls = playerControls.contains(focused) &&
        (focused !== fullscreen || fullscreen.matches(':focus-visible'))
      if (!state?.seekWait && !chatDrawer.open && !progressDrawer.open && !volumeControl.open && !usingControls) playerCard.classList.add('controls-hidden')
    }, 3000)
  }

  function setFullscreen(active, inPage = false) {
    if (active === playerCard.classList.contains('is-fullscreen')) return
    volumeControl.open = false
    playerCard.classList.toggle('is-fullscreen', active)
    playerCard.classList.toggle('fullscreen-in-page', inPage)
    document.body.classList.toggle('player-fullscreen-in-page', inPage)
    fullscreen.textContent = active ? '退出' : '全屏'
    fullscreen.title = active ? '退出全屏' : '全屏'
    fullscreen.setAttribute('aria-label', fullscreen.title)
    fullscreenError.hidden = true
    if (active) {
      chatWasOpen = chatDrawer.open
      chatDrawer.open = false
      playerControls.append(chatDrawer)
      showFullscreenControls()
    } else {
      clearTimeout(fullscreenTimer)
      playerCard.classList.remove('controls-hidden')
      roomPanel.prepend(chatDrawer)
      chatDrawer.open = chatWasOpen
    }
  }

  fullscreen.addEventListener('click', async () => {
    if (document.fullscreenElement === playerCard) {
      try { await document.exitFullscreen() } catch { fullscreenError.hidden = false }
    } else if (playerCard.classList.contains('fullscreen-in-page')) {
      setFullscreen(false)
    } else {
      if (document.fullscreenEnabled && typeof playerCard.requestFullscreen === 'function') {
        try {
          await playerCard.requestFullscreen()
          return
        } catch { /* Use the page viewport. */ }
      }
      setFullscreen(true, true)
    }
  })
  document.addEventListener('fullscreenchange', () => {
    if (!playerCard.classList.contains('fullscreen-in-page')) setFullscreen(document.fullscreenElement === playerCard)
  })
  for (const event of ['focusin', 'focusout', 'pointerenter', 'pointerleave']) {
    playerControls.addEventListener(event, showFullscreenControls)
  }
  screen.addEventListener('click', showFullscreenControls)
  chatDrawer.addEventListener('toggle', showFullscreenControls)
  progressDrawer.addEventListener('toggle', showFullscreenControls)
  volumeControl.addEventListener('toggle', showFullscreenControls)
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && playerCard.classList.contains('fullscreen-in-page')) setFullscreen(false)
    if (event.key === 'Tab') showFullscreenControls()
  })
  showDanmaku.addEventListener('change', () => {
    danmakuEnabled = showDanmaku.checked
    localStorage.setItem('watch:danmaku', danmakuEnabled ? 'on' : 'off')
    if (!danmakuEnabled) clearDanmaku()
  })

  function clearDanmaku() {
    lanes.forEach((lane) => lane.replaceChildren())
  }

  function addDanmaku(message) {
    if (!danmakuEnabled || message.epoch !== state?.epoch || document.hidden) return
    const lane = lanes.find((candidate) => !candidate.firstChild)
    if (!lane) return
    const line = document.createElement('span')
    line.className = 'danmaku-line'
    line.textContent = message.text
    lane.append(line)
    const distance = danmakuLayer.clientWidth + line.offsetWidth
    const animation = line.animate(
      [{ transform: 'translateX(0)' }, { transform: `translateX(-${distance}px)` }],
      { duration: Math.max(5000, distance * 9), easing: 'linear' },
    )
    animation.onfinish = () => line.remove()
  }

  return {
    setState, addDanmaku, getProgress, reportProgress,
    setConnected(value) {
      connected = value
      if (!value) {
        resetCorrection()
        clearTimeout(startTimer)
        clearTimeout(progressTimer)
        readySeekRevision = undefined
        lastProgress = undefined
      }
      if (!value && previewEpoch !== null) cancelSeek = true
      if (!value && gesture) clearGesture()
      render()
    },
  }
}
