import { expect, test } from '@playwright/test'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { routeDemoMp4, routeMuxMedia } from './media-fixtures.js'

async function session(browser, baseURL, options = {}) {
  const context = await browser.newContext({ baseURL, ...options })
  const page = await context.newPage()
  await Promise.all([routeDemoMp4(page), routeMuxMedia(page)])
  const inbound = []
  const outbound = []
  const requests = []
  const errors = []
  const mediaErrors = []
  page.on('websocket', (ws) => {
    ws.on('framereceived', ({ payload }) => inbound.push(JSON.parse(payload)))
    ws.on('framesent', ({ payload }) => outbound.push(JSON.parse(payload)))
  })
  page.on('request', (request) => requests.push({ url: request.url(), type: request.resourceType() }))
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('requestfailed', (request) => {
    if (request.url().startsWith('https://')) mediaErrors.push(request.failure()?.errorText)
  })
  return {
    context, page, inbound, outbound, requests, errors, mediaErrors,
    states: () => inbound.filter((message) => message.type === 'state').map((message) => message.state),
  }
}

async function createRoom(page, title = '周末电影') {
  await page.goto('/')
  await page.getByLabel('房间名称').fill(title)
  await page.getByLabel('你的昵称').fill('房主阿林')
  await page.getByRole('button', { name: '创建房间' }).click()
  await expect(page.getByRole('heading', { name: title })).toBeVisible()
}

async function makeInvite(page) {
  await page.getByRole('button', { name: '管理邀请' }).click()
  await page.getByRole('button', { name: '生成邀请链接' }).click()
  const input = page.getByLabel('邀请链接', { exact: true })
  await expect(input).toHaveValue(/#invite=[\w-]{43}$/)
  return input.inputValue()
}

async function joinRoom(page, invite, name) {
  await page.goto(invite)
  await page.getByLabel('你的昵称').fill(name)
  await page.getByRole('button', { name: '加入房间' }).click()
  await expect(page.getByText(name, { exact: true })).toBeVisible()
  expect(new URL(page.url()).hash).toBe('')
}

const media = (page) => page.locator('video').evaluate((video) => ({
  time: video.currentTime, duration: video.duration, paused: video.paused, ended: video.ended,
  ready: video.readyState, width: video.videoWidth,
}))
const position = async (page) => (await media(page)).time

async function openChat(page) {
  if (!await page.locator('#chat-drawer').evaluate((drawer) => drawer.open)) await page.locator('#chat-drawer summary').click()
}
async function sendMessage(page, mode, text) {
  const danmaku = mode === '弹幕'
  if (!danmaku) await openChat(page)
  await page.getByLabel(danmaku ? '弹幕内容' : '聊天内容', { exact: true }).fill(text)
  await page.getByRole('button', { name: danmaku ? '发送弹幕' : '发送', exact: true }).click()
}

test('member progress shows actual device positions and flags old samples', async ({ browser, baseURL }) => {
  const host = await session(browser, baseURL)
  const guest = await session(browser, baseURL, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  try {
    await createRoom(host.page)
    const invite = await makeInvite(host.page)
    await host.page.getByRole('button', { name: '关闭邀请' }).click()
    await joinRoom(guest.page, invite, '朋友小雨')
    await guest.page.getByRole('button', { name: '加入并播放' }).click()
    await expect.poll(async () => (await media(guest.page)).paused).toBe(false)
    await expect.poll(async () => (await media(host.page)).width).toBeGreaterThan(0)
    await host.page.getByRole('button', { name: '暂停', exact: true }).click()
    await expect.poll(async () => (await media(guest.page)).paused).toBe(true)
    for (const [page, seconds] of [[host.page, 15], [guest.page, 7]]) {
      // Hold two different device positions while the room clock is paused.
      await page.locator('video').evaluate((video, time) => {
        Object.defineProperty(video, 'currentTime', { configurable: true, get: () => time })
      }, seconds)
      await page.getByText('成员进度', { exact: true }).click()
    }

    const hostRows = host.page.getByRole('list', { name: '成员实际播放进度' }).getByRole('listitem')
    const guestRows = guest.page.getByRole('list', { name: '成员实际播放进度' }).getByRole('listitem')
    await expect(hostRows.first()).toContainText('房主阿林（你）')
    await expect(hostRows.first().locator('.progress-time')).toHaveText('0:15')
    await expect(hostRows.last().locator('.progress-time')).toHaveText('0:07')
    await expect(hostRows.last()).toContainText('落后约 8 秒')
    await expect(guestRows.last()).toContainText('领先约 8 秒')
    expect(await hostRows.last().locator('progress').evaluate((bar) => bar.value)).toBeCloseTo(7, 1)
    expect(await guest.page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)

    const snapshots = process.env.WATCH_PROGRESS_SCREENSHOTS
    if (snapshots) {
      await host.page.locator('#player-card').screenshot({ path: join(snapshots, 'member-progress-desktop.png') })
      await guest.page.locator('#player-card').screenshot({ path: join(snapshots, 'member-progress-mobile.png') })
    }

    await host.page.getByRole('button', { name: '全屏', exact: true }).click()
    await expect(host.page.locator('#player-card')).toHaveClass(/is-fullscreen/)
    await expect(hostRows.last()).toContainText('落后约 8 秒')
    await host.page.getByRole('button', { name: '退出全屏' }).click()
    await expect(host.page.locator('#player-card')).not.toHaveClass(/is-fullscreen/)

    await Promise.all([host.page, guest.page].map((page) => page.locator('video').evaluate((video) => { delete video.currentTime })))
    await host.page.getByRole('button', { name: '播放', exact: true }).click()
    await expect(hostRows.last()).toContainText('播放中')
    await guest.page.locator('video').evaluate((video) => video.dispatchEvent(new Event('waiting')))
    await expect(hostRows.last()).toContainText('缓冲中')
    await guest.page.locator('video').evaluate((video) => video.dispatchEvent(new Event('playing')))
    await expect(hostRows.last()).toContainText('播放中')
    await guest.page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }))
    await expect(hostRows.last()).toContainText('进度未更新', { timeout: 7000 })
    await expect(hostRows.last()).not.toContainText(/领先|落后|相差/)
    await guest.page.evaluate(() => {
      delete document.hidden
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await expect(hostRows.last()).not.toContainText('进度未更新')

    await host.page.getByText('其他片源', { exact: true }).click()
    await host.page.getByRole('button', { name: /Big Buck Bunny/ }).click()
    await expect(host.page.getByRole('heading', { name: 'Big Buck Bunny' })).toBeVisible()
    await expect(hostRows.last().locator('.progress-time')).toHaveText('0:00')
    await guest.context.close()
    await expect(hostRows).toHaveCount(1)
  } finally {
    await Promise.all([host.context.close(), guest.context.close()])
  }
})

test('a slow viewer can be waited for or skipped after the seek prompt', async ({ browser, baseURL }) => {
  const host = await session(browser, baseURL)
  const guest = await session(browser, baseURL)
  await guest.context.addInitScript(() => {
    window.WebSocket = class extends window.WebSocket {
      constructor(...options) {
        super(...options)
        window.seekTestSocket = this
      }
      send(data) {
        if (JSON.parse(data).type !== 'seek:ready') super.send(data)
      }
      sendReadiness(state) {
        super.send(JSON.stringify({ type: 'seek:ready', epoch: state.epoch, seekRevision: state.seekRevision }))
      }
    }
  })
  try {
    await createRoom(host.page)
    const invite = await makeInvite(host.page)
    await host.page.getByRole('button', { name: '关闭邀请' }).click()
    await joinRoom(guest.page, invite, '等待加载测试')
    await host.page.getByRole('button', { name: '播放', exact: true }).click()
    await guest.page.getByRole('button', { name: '加入并播放' }).click()
    await expect.poll(() => position(guest.page)).toBeGreaterThan(1)
    await expect.poll(() => guest.outbound.some(message => message.type === 'progress:report' && message.status === 'playing')).toBe(true)

    const slider = host.page.getByRole('slider', { name: '播放进度' })
    const seekTo = (target) => slider.evaluate((input, seconds) => {
      input.value = String(seconds)
      input.dispatchEvent(new Event('input'))
      input.dispatchEvent(new Event('change'))
    }, target)
    const continueButton = host.page.getByRole('button', { name: '先播放' })
    await seekTo(12)
    await expect(host.page.locator('#seek-wait')).toBeVisible()
    await expect(continueButton).toBeHidden()
    const first = host.states().at(-1)
    expect(first.playing).toBe(false)
    await seekTo(20)
    await expect.poll(() => host.states().at(-1).position).toBeCloseTo(20)
    await guest.page.evaluate((state) => window.seekTestSocket.sendReadiness(state), first)
    await expect(host.page.getByText('已就绪，等待其他成员加载…')).toBeVisible()
    await expect(continueButton).toBeVisible({ timeout: 8000 })
    expect(host.states().at(-1).playing).toBe(false)
    expect((await media(host.page)).paused).toBe(true)
    await continueButton.click()
    await expect(host.page.locator('#seek-wait')).toBeHidden()
    await expect(guest.page.locator('#seek-wait')).toBeHidden()
    await expect.poll(() => position(host.page)).toBeGreaterThan(20.1)
    await expect.poll(() => position(guest.page)).toBeGreaterThan(20.1)
  } finally {
    await Promise.all([host.context.close(), guest.context.close()])
  }
})

test('the home page restores owned and invited rooms using existing memberships', async ({ page, browser, baseURL }) => {
  const guest = await browser.newContext({ baseURL, viewport: { width: 390, height: 840 }, hasTouch: true })
  try {
    const guestPage = await guest.newPage()
    await Promise.all([page, guestPage].map((peer) => peer.route('https://media.w3.org/**', (route) => route.abort())))
    await createRoom(page, '周六观影')
    const ownedPath = new URL(page.url()).pathname
    const invite = await makeInvite(page)
    await createRoom(guestPage, '周日观影')
    const guestOwnedPath = new URL(guestPage.url()).pathname
    await joinRoom(guestPage, invite, '访客小满')
    await page.getByRole('button', { name: '撤销邀请' }).click()
    await expect(page.getByText('当前没有有效邀请。')).toBeVisible()

    await guestPage.getByRole('link', { name: 'Watching 2gether 首页' }).click()
    const saved = guestPage.getByRole('region', { name: '我的房间' })
    await expect(guestPage.getByRole('button', { name: '创建房间' })).toBeEnabled()
    await expect(saved.getByRole('link', { name: '周日观影 我创建的' })).toHaveAttribute('href', guestOwnedPath)
    await saved.getByRole('link', { name: '周六观影 受邀加入' }).tap()
    await expect(guestPage.getByText('访客小满', { exact: true })).toBeVisible()
    await expect(guestPage).toHaveURL(new URL(ownedPath, baseURL).href)

    await page.evaluate(({ ownedPath, guestOwnedPath }) => {
      const key = (path) => 'watch:member:' + path.split('/').at(-1)
      localStorage.setItem(key(guestOwnedPath), localStorage.getItem(key(ownedPath)))
    }, { ownedPath, guestOwnedPath })
    await page.goto('/')
    const hostRooms = page.getByRole('region', { name: '我的房间' })
    await expect(hostRooms.getByRole('link')).toHaveCount(1)
    await hostRooms.getByRole('link', { name: '周六观影 我创建的' }).click()
    await expect(page.getByRole('button', { name: '管理邀请' })).toBeVisible()
  } finally {
    await guest.close()
  }
})

test('volume and mute are local and survive re-entering a room', async ({ page, browser, baseURL }) => {
  const guest = await browser.newContext({ baseURL })
  try {
    const guestPage = await guest.newPage()
    await Promise.all([page, guestPage].map((peer) => peer.route('https://media.w3.org/**', (route) => route.abort())))
    await createRoom(page)
    await joinRoom(guestPage, await makeInvite(page), '访客小满')
    await page.getByRole('button', { name: '关闭邀请' }).click()
    const volumeButton = page.locator('#volume-control summary')
    const slider = page.getByRole('slider', { name: '播放音量' })
    const video = page.locator('video')
    await volumeButton.click()
    await slider.fill('37')
    await expect(video).toHaveJSProperty('volume', 0.37)
    await expect(slider).toHaveAttribute('aria-valuetext', '37%')
    await expect(guestPage.locator('video')).toHaveJSProperty('volume', 1)
    await slider.fill('0')
    await expect(video).toHaveJSProperty('muted', true)
    await expect(guestPage.locator('video')).toHaveJSProperty('muted', false)

    await page.reload()
    await volumeButton.click()
    await expect(slider).toHaveValue('0')
    await page.getByRole('button', { name: '取消静音' }).click()
    await expect(slider).toHaveValue('37')
    await expect(video).toHaveJSProperty('muted', false)
    await slider.press('Escape')
    await expect(slider).toBeHidden()
    await expect(volumeButton).toBeFocused()
  } finally {
    await guest.close()
  }
})

test('a room name and recovery code restore the same identity in another browser', async ({ page, browser, baseURL }) => {
  const newBrowser = await browser.newContext({ baseURL, viewport: { width: 390, height: 840 } })
  try {
    const restored = await newBrowser.newPage()
    await Promise.all([page, restored].map((peer) => peer.route('https://media.w3.org/**', (route) => route.abort())))
    await createRoom(page, '周末放映')
    const roomUrl = page.url()
    await createRoom(page, '周末放映')
    expect(page.url()).not.toBe(roomUrl)
    await page.goto(roomUrl)
    await page.getByRole('button', { name: '换浏览器' }).click()
    await page.getByRole('button', { name: '生成恢复码', exact: true }).click()
    const codeInput = page.getByRole('dialog').getByLabel('恢复码', { exact: true })
    await expect(codeInput).toBeVisible()
    const code = await codeInput.inputValue()
    await page.getByRole('button', { name: '关闭恢复码' }).click()

    await restored.goto('/')
    await restored.getByText('用房间名找回', { exact: true }).click()
    const title = restored.getByLabel('要找回的房间名')
    const recovery = restored.locator('#restore-form').getByLabel('恢复码', { exact: true })
    const submit = restored.getByRole('button', { name: '找回并进入' })
    await title.fill('另一个房间')
    await recovery.fill(code)
    await submit.click()
    await expect(restored.getByRole('alert')).toHaveText(/房间名称或恢复码不匹配/)

    await title.fill('周末放映')
    await submit.click()
    await expect(restored).toHaveURL(roomUrl)
    await expect(restored.getByText('房主阿林 · 房主')).toBeVisible()
    await expect(restored.getByText('1 人在线')).toBeVisible()
    await restored.getByRole('link', { name: 'Watching 2gether 首页' }).click()
    await restored.getByRole('link', { name: '周末放映 我创建的' }).click()
    await expect(restored.getByRole('button', { name: '管理邀请' })).toBeVisible()

    await restored.getByRole('button', { name: '换浏览器' }).click()
    await restored.getByRole('button', { name: '撤销恢复码' }).click()
    await expect(restored.getByText('当前没有有效恢复码。')).toBeVisible()
    await restored.getByRole('button', { name: '关闭恢复码' }).click()
    await restored.goto('/')
    await restored.getByText('用房间名找回', { exact: true }).click()
    await title.fill('周末放映')
    await recovery.fill(code)
    await submit.click()
    await expect(restored.getByRole('alert')).toHaveText(/恢复码已撤销/)
    await restored.getByRole('link', { name: '周末放映 我创建的' }).click()
    await expect(restored.getByRole('button', { name: '管理邀请' })).toBeVisible()
  } finally {
    await newBrowser.close()
  }
})

test('three independent sessions synchronize playback, chat and live danmaku', async ({ browser, baseURL }, testInfo) => {
  const [host, friend, third] = await Promise.all([
    session(browser, baseURL, { permissions: ['clipboard-read', 'clipboard-write'] }),
    session(browser, baseURL),
    session(browser, baseURL, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }),
  ])
  await friend.context.addInitScript(() => {
    const NativeWebSocket = window.WebSocket
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args) {
        super(...args)
        window.watchTestSocket = this
      }
    }
  })
  const peers = [host, friend, third]
  let releaseBuffer
  try {
    await createRoom(host.page)
    const invite = await makeInvite(host.page)
    await host.page.getByRole('button', { name: '复制邀请链接' }).click()
    await expect(host.page.getByRole('button', { name: '已复制' })).toBeVisible()
    expect(await host.page.evaluate(() => navigator.clipboard.readText())).toBe(invite)
    await host.page.getByRole('button', { name: '关闭邀请' }).click()
    await Promise.all([joinRoom(friend.page, invite, '朋友小白'), joinRoom(third.page, invite, '朋友小夏')])
    await expect(host.page.getByText('3 人在线')).toBeVisible()
    await expect(friend.page.getByRole('button', { name: '管理邀请' })).toBeHidden()
    await expect(third.page.getByRole('button', { name: '加入并播放' })).toBeVisible()
    const mobileOverflow = await third.page.evaluate(() => document.documentElement.scrollWidth > innerWidth)
    expect(mobileOverflow).toBe(false)

    await host.page.getByRole('button', { name: '播放', exact: true }).click()
    await expect.poll(() => position(host.page), { timeout: 25_000 }).toBeGreaterThan(0.25)
    await Promise.all([friend, third].map(({ page }) => page.getByRole('button', { name: '加入并播放' }).click()))
    await expect.poll(async () => {
      const readings = await Promise.all(peers.map(({ page }) => media(page)))
      const times = readings.map((player) => player.time)
      return readings.every((player) => !player.paused && player.width > 0) && Math.max(...times) - Math.min(...times) < 2
    }, { timeout: 25_000 }).toBe(true)

    await friend.page.getByRole('button', { name: '暂停', exact: true }).click()
    await expect.poll(async () => (await Promise.all(peers.map(({ page }) => media(page)))).every((player) => player.paused)).toBe(true)
    const slider = host.page.getByRole('slider', { name: '播放进度' })
    const bounds = await slider.boundingBox()
    const beforeDrag = host.outbound.filter(({ type }) => type === 'seek').length
    await host.page.mouse.move(bounds.x + bounds.width * 0.30, bounds.y + bounds.height / 2)
    await host.page.mouse.down()
    await host.page.mouse.move(bounds.x + bounds.width * 0.61, bounds.y + bounds.height / 2, { steps: 8 })
    expect(host.outbound.filter(({ type }) => type === 'seek')).toHaveLength(beforeDrag)
    await host.page.mouse.up()
    await expect.poll(() => host.outbound.filter(({ type }) => type === 'seek').length).toBe(beforeDrag + 1)
    const seek = host.outbound.filter(({ type }) => type === 'seek').at(-1)
    expect(seek.position).toBeGreaterThan(30)
    await expect.poll(async () => Math.max(...await Promise.all(peers.map(async ({ page }) => Math.abs(await position(page) - seek.position))))).toBeLessThan(0.5)

    const touch = await third.context.newCDPSession(third.page)
    const frame = await third.page.locator('#screen').boundingBox()
    const touchPoint = (fraction) => [{ x: frame.x + frame.width * fraction, y: frame.y + frame.height / 2 }]
    const touchSeeks = () => third.outbound.filter(({ type }) => type === 'seek')
    const beforeSwipe = touchSeeks().length
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touchPoint(.76) })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touchPoint(.51) })
    await expect(third.page.locator('#scrub-preview')).toBeVisible()
    expect(touchSeeks()).toHaveLength(beforeSwipe)
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect.poll(() => touchSeeks().length).toBe(beforeSwipe + 1)
    await expect.poll(async () => Math.abs(await position(host.page) - touchSeeks().at(-1).position)).toBeLessThan(0.5)

    const beforeRace = host.states().at(-1)
    await Promise.all([
      host.page.getByRole('slider').press('ArrowLeft'),
      third.page.getByRole('slider').press('ArrowRight'),
    ])
    await expect.poll(() => host.states().at(-1).revision).toBe(beforeRace.revision + 2)
    const race = host.states().filter((state) => state.revision > beforeRace.revision)
    expect([...new Set(race.map((state) => state.revision))]).toEqual([beforeRace.revision + 1, beforeRace.revision + 2])
    expect(race.every(state => state.seekRevision === state.revision)).toBe(true)
    await expect.poll(async () => Math.abs(await position(friend.page) - race.at(-1).position)).toBeLessThan(0.5)

    await sendMessage(friend.page, '聊天', '准备好啦 <今晚开场>')
    for (const { page } of peers) {
      await openChat(page)
      await expect(page.getByText('准备好啦 <今晚开场>')).toBeVisible()
    }
    await third.page.getByLabel('显示弹幕').uncheck()
    await sendMessage(host.page, '弹幕', '干杯！')
    await expect(host.page.locator('#danmaku-layer')).toContainText('干杯！')
    await expect(friend.page.locator('#danmaku-layer')).toContainText('干杯！')
    await expect(third.page.locator('.danmaku-line')).toHaveCount(0)
    await expect(third.page.locator('#messages li').filter({ hasText: '干杯！' })).toContainText('弹幕')

    const mp4State = host.states().at(-1)
    await third.page.locator('#custom-episode summary').click()
    await third.page.getByRole('button', { name: 'Big Buck Bunny · HLS' }).click()
    await expect(host.page.locator('#episode-title')).toHaveText('Big Buck Bunny')
    await expect(friend.page.locator('#episode-title')).toHaveText('Big Buck Bunny')
    const hlsState = host.states().at(-1)
    expect(hlsState.epoch).toBe(mp4State.epoch + 1)
    const snapshots = friend.states().filter((state) => state.revision === hlsState.revision).length
    await friend.page.evaluate((epoch) => {
      window.watchTestSocket.send(JSON.stringify({ type: 'seek', epoch, position: 55 }))
      window.watchTestSocket.send(JSON.stringify({ type: 'play', epoch }))
    }, mp4State.epoch)
    await expect.poll(() => friend.states().filter((state) => state.revision === hlsState.revision).length).toBeGreaterThanOrEqual(snapshots + 2)
    expect(host.states().at(-1)).toEqual(hlsState)
    for (const { page } of peers) await expect.poll(async () => (await media(page)).duration, { timeout: 30_000 }).toBeGreaterThan(100)

    await friend.context.setOffline(true)
    await friend.page.evaluate(() => window.watchTestSocket.close(4000, 'simulated disconnect'))
    await expect(host.page.getByText('2 人在线')).toBeVisible()
    await sendMessage(host.page, '聊天', '断线期间的消息')
    await host.page.getByRole('button', { name: '播放', exact: true }).click()
    await expect.poll(() => position(host.page), { timeout: 20_000 }).toBeGreaterThan(1.3)
    await friend.context.setOffline(false)
    await expect(host.page.getByText('3 人在线'), { timeout: 15_000 }).toBeVisible()
    await expect(friend.page.getByText('断线期间的消息')).toBeVisible()
    let offsets
    await expect.poll(async () => {
      const continueButton = friend.page.getByRole('button', { name: '点击继续' })
      if (await continueButton.isVisible()) await continueButton.click()
      const readings = await Promise.all(peers.map(({ page }) => media(page)))
      if (!readings.every((player) => !player.paused && player.ready >= 3 && player.time > 1)) return Infinity
      offsets = readings.map((player) => player.time)
      return Math.max(...offsets) - Math.min(...offsets)
    }, { timeout: 25_000 }).toBeLessThan(2)
    const reconnectSkew = Math.max(...offsets) - Math.min(...offsets)

    let fragmentHeld = false
    const bufferHold = new Promise((resolve) => { releaseBuffer = resolve })
    await third.page.route(/test-streams\.mux\.dev\/.*\.ts$/, async (route) => {
      fragmentHeld = true
      await bufferHold
      await route.fallback()
    })
    const hlsBounds = await slider.boundingBox()
    await host.page.mouse.click(hlsBounds.x + hlsBounds.width * 0.62, hlsBounds.y + hlsBounds.height / 2)
    await expect.poll(() => fragmentHeld, { timeout: 15_000 }).toBe(true)
    await expect.poll(() => position(host.page), { timeout: 15_000 }).toBeGreaterThan(385)
    await expect(host.page.getByText('已就绪，等待其他成员加载…')).toBeVisible()
    await expect(third.page.getByText('正在加载新位置…')).toBeVisible()
    expect(host.states().at(-1).playing).toBe(false)
    expect((await media(host.page)).paused).toBe(true)
    expect((await media(third.page)).ready).toBeLessThan(3)
    releaseBuffer()
    await expect.poll(async () => {
      const readings = await Promise.all(peers.map(({ page }) => media(page)))
      if (!readings.every((player) => !player.paused && player.ready >= 3)) return Infinity
      const times = readings.map((player) => player.time)
      return Math.max(...times) - Math.min(...times)
    }, { timeout: 25_000 }).toBeLessThan(0.75)

    await host.page.getByRole('button', { name: '管理邀请' }).click()
    await host.page.getByRole('button', { name: '撤销邀请' }).click()
    const denied = await browser.newPage({ baseURL })
    await denied.goto(invite)
    await denied.getByLabel('你的昵称').fill('新朋友')
    await denied.getByRole('button', { name: '加入房间' }).click()
    await expect(denied.getByRole('alert')).toContainText('邀请无效')
    await denied.close()
    await friend.page.reload()
    await openChat(friend.page)
    await expect(friend.page.locator('#messages')).toContainText('干杯！')
    await expect(friend.page.getByText('准备好啦 <今晚开场>')).toBeVisible()
    await expect(friend.page.locator('.danmaku-line')).toHaveCount(0)
    await third.page.reload()
    await expect(third.page.getByLabel('显示弹幕')).not.toBeChecked()

    for (const { requests, errors } of peers) {
      expect(errors).toEqual([])
      expect(requests.some(({ url }) => url === 'https://media.w3.org/2010/05/sintel/trailer.mp4')).toBe(true)
      expect(requests.some(({ url }) => /https:\/\/test-streams\.mux\.dev\/.*\.m3u8$/.test(url))).toBe(true)
      expect(requests.some(({ url }) => /https:\/\/test-streams\.mux\.dev\/.*\.ts$/.test(url))).toBe(true)
      expect(requests.filter(({ url, type }) => url.startsWith(baseURL) && type === 'media')).toEqual([])
    }
    console.log(`[${testInfo.project.name}] reconnect skew ${reconnectSkew.toFixed(3)} s`)
  } catch (error) {
    for (const [index, peer] of peers.entries()) {
      console.log(`[${testInfo.project.name}] peer ${index + 1}`, await media(peer.page), peer.mediaErrors)
    }
    throw error
  } finally {
    releaseBuffer?.()
    await Promise.all(peers.map(({ context }) => context.close()))
  }
})

test('continuous playback corrects drift with speed until a user seeks', async ({ browser, baseURL }, testInfo) => {
  const host = await session(browser, baseURL)
  const guest = await session(browser, baseURL)
  try {
    await createRoom(host.page)
    const invite = await makeInvite(host.page)
    await host.page.getByRole('button', { name: '关闭邀请' }).click()
    await joinRoom(guest.page, invite, '进度测试')
    await host.page.getByRole('button', { name: '播放', exact: true }).click()
    await guest.page.getByRole('button', { name: '加入并播放' }).click()
    await expect.poll(() => position(guest.page), { timeout: 25_000 }).toBeGreaterThan(5)

    const video = guest.page.locator('video')
    await video.evaluate((element) => {
      const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')
      window.syncSeeks = []
      window.rates = []
      window.waitsAfterRecovery = 0
      element.addEventListener('ratechange', () => window.rates.push(element.playbackRate))
      element.addEventListener('waiting', () => { if (window.countCorrectionWaits) window.waitsAfterRecovery++ })
      Object.defineProperty(element, 'currentTime', {
        get: () => time.get.call(element),
        set: (value) => { window.syncSeeks.push(value); time.set.call(element, value) },
      })
      // Use the native setter for the test disturbance so only application seeks are counted.
      window.placeBehind = (state, seconds) => new Promise((resolve) => {
        element.addEventListener('seeked', resolve, { once: true })
        time.set.call(element, state.position + (Date.now() - state.at) / 1000 - seconds)
      })
    })
    const placeBehind = (seconds) => guest.page.evaluate(([state, lag]) => window.placeBehind(state, lag), [guest.states().at(-1), seconds])
    const waitForSnapshots = async (count) => {
      const before = guest.states().length
      await expect.poll(() => guest.states().length, { timeout: (count + 1) * 4000 }).toBeGreaterThanOrEqual(before + count)
    }
    // Give the reference device a known starting point independent of its startup delay.
    await host.page.locator('video').evaluate((v, state) => new Promise((resolve) => {
      v.addEventListener('seeked', resolve, { once: true })
      v.currentTime = state.position + (Date.now() - state.at) / 1000
    }), host.states().at(-1))
    await placeBehind(1.5)
    await video.evaluate((element) => {
      element.dispatchEvent(new Event('waiting'))
      element.dispatchEvent(new Event('playing'))
    })
    await waitForSnapshots(3)
    const skew = async () => {
      const [a, b] = await Promise.all([position(host.page), position(guest.page)])
      return Math.abs(a - b)
    }
    const stableSkew = await skew()
    expect(stableSkew).toBeLessThan(2)
    expect(stableSkew).toBeGreaterThan(1)
    expect(await guest.page.evaluate(() => window.rates)).toEqual([])
    expect(await guest.page.evaluate(() => window.syncSeeks.length)).toBe(0)

    await placeBehind(5.5)
    await guest.page.evaluate(() => { window.countCorrectionWaits = true })
    // Expose only a thin range, then enough at the playhead but none around the room target.
    const limitBuffer = (seconds) => video.evaluate((element, ahead) => {
      Object.defineProperty(element, 'buffered', {
        configurable: true, get: () => ({ length: 1, start: () => 0, end: () => element.currentTime + ahead }),
      })
    }, seconds)
    await limitBuffer(0.5)
    await waitForSnapshots(2)
    expect(await video.evaluate((element) => element.playbackRate)).toBe(1)
    await limitBuffer(3)
    await waitForSnapshots(2)
    expect(await video.evaluate((element) => element.playbackRate)).toBeCloseTo(1.03)
    expect(await guest.page.evaluate(() => window.syncSeeks.length)).toBe(0)
    await video.evaluate((element) => { delete element.buffered })
    await waitForSnapshots(2)
    expect(await video.evaluate((element) => element.playbackRate)).toBeGreaterThan(1.03)
    expect(await guest.page.evaluate(() => window.syncSeeks.length)).toBe(0)
    const recoveredSkew = await skew()
    expect(recoveredSkew).toBeLessThan(5.5)
    const waits = await guest.page.evaluate(() => window.waitsAfterRecovery)
    expect(waits).toBe(0)
    console.log(`[${testInfo.project.name}] stable skew ${stableSkew.toFixed(2)} s, corrected skew ${recoveredSkew.toFixed(2)} s, subsequent waits ${waits}`)
    // A manual room seek must apply immediately during a speed correction.
    const slider = host.page.getByRole('slider')
    const bounds = await slider.boundingBox()
    await host.page.mouse.click(bounds.x + bounds.width * 0.2, bounds.y + bounds.height / 2)
    await expect.poll(() => position(guest.page)).toBeLessThan(20)
    await expect.poll(skew).toBeLessThan(1)
    expect(await guest.page.evaluate(() => window.syncSeeks.length)).toBe(1)
  } finally {
    await Promise.all([host.context.close(), guest.context.close()])
  }
})

test('increasing lead slows playback gently and an early end settles at the room end', async ({ browser, baseURL }) => {
  const host = await session(browser, baseURL)
  const { page } = host
  try {
    await createRoom(page)
    await page.getByRole('button', { name: '播放', exact: true }).click()
    await expect.poll(() => position(page), { timeout: 25_000 }).toBeGreaterThan(5)
    const video = page.locator('video')
    const anchor = host.states().at(-1)
    // Vary just the observed clock. Seeking the decoder for each sample would simulate a new stall.
    await video.evaluate((v, state) => {
      window.lead = 1.15
      Object.defineProperty(v, 'currentTime', { configurable: true,
        get: () => state.position + (Date.now() - state.at) / 1000 + window.lead,
      })
    }, anchor)
    for (const [lead, rate] of [[1.15, 1], [1.45, 1], [1.75, 0.97], [1.75, 1]]) {
      await page.evaluate((seconds) => { window.lead = seconds }, lead)
      const before = host.states().length
      await expect.poll(() => host.states().length, { timeout: 6000 }).toBeGreaterThan(before)
      await expect.poll(() => video.evaluate((v) => v.playbackRate)).toBeCloseTo(rate, 3)
    }
    await video.evaluate((v) => { delete v.currentTime })
    const duration = (await media(page)).duration
    await page.getByRole('slider').evaluate((slider, target) => {
      slider.value = String(target)
      slider.dispatchEvent(new Event('input'))
      slider.dispatchEvent(new Event('change'))
    }, duration - 4)
    await expect.poll(() => position(page)).toBeGreaterThan(duration - 4.1)
    await video.evaluate((v) => { v.currentTime = v.duration - 0.4 })
    await expect.poll(() => host.outbound.some((message) => message.type === 'ended')).toBe(true)
    await expect.poll(() => host.states().at(-1).playing, { timeout: 10_000 }).toBe(false)
    expect(host.states().at(-1).position).toBeCloseTo(duration)
    expect(host.states().at(-1).finished).toBe(true)
  } finally {
    await host.context.close()
  }
})

test('join, reconnect, pause and the room end preserve local playback continuity', async ({ page }) => {
  await page.route('**/app.js', route => route.fulfill({ contentType: 'text/javascript', body: '' }))
  await page.goto('/')
  const result = await page.evaluate(async () => {
    const { createPlayer } = await import('/player.js')
    const video = document.querySelector('video')
    let position = 30
    let paused = true
    const seeks = []
    const messages = []
    Object.defineProperties(video, {
      src: { set() {} }, duration: { value: 100 }, readyState: { value: 4 },
      paused: { get: () => paused },
      currentTime: { get: () => position, set: value => { position = value; seeks.push(value) } },
      buffered: { get: () => ({ length: 1, start: () => 0, end: () => position + 0.2 }) },
    })
    video.load = () => {}
    video.pause = () => { paused = true }
    video.play = async () => { paused = false }
    const player = createPlayer(message => messages.push(message), () => 0)
    const base = { epoch: 1, at: 0, episode: { format: 'mp4', url: '' } }
    const apply = (revision, position, playing, fields = {}, options = {}) =>
      player.setState({ ...base, revision, position, playing, ...fields }, options)
    player.setConnected(true)
    apply(1, 30, false, {}, { join: true })
    apply(2, 36, true)
    document.querySelector('#start-playback').click()
    const joined = { paused, position }
    apply(4, 36.25, true, {}, { reconnect: true })
    apply(5, 38, false)
    const stopped = { paused, position }
    apply(7, 65, true, { seekRevision: 6 }, { reconnect: true })
    const resumed = { paused, position }
    apply(8, 100, false, { seekRevision: 6, finished: true })
    apply(8, 100, false, { seekRevision: 6, finished: true })
    const tail = { paused, position }
    return { joined, stopped, resumed, tail, seeks, messages }
  })
  expect(result).toEqual({
    joined: { paused: false, position: 30 }, stopped: { paused: true, position: 30 },
    resumed: { paused: false, position: 65 }, tail: { paused: false, position: 65 },
    seeks: [65], messages: [],
  })
})

test('buffer recovery waits for a real stall and leaves a playable frame alone', async ({ page }) => {
  await page.route('**/app.js', route => route.fulfill({ contentType: 'text/javascript', body: '' }))
  await page.goto('/')
  const result = await page.evaluate(async () => {
    const { createPlayer } = await import('/player.js')
    const video = document.querySelector('video')
    const monotonicNow = performance.now.bind(performance)
    let elapsed = 0
    let readyState = 4
    let seeking = false
    let position = 10
    const seeks = []
    Object.defineProperty(performance, 'now', { configurable: true, value: () => monotonicNow() + elapsed })
    Object.defineProperties(video, {
      src: { set() {} }, duration: { value: 100 }, paused: { value: false },
      readyState: { get: () => readyState }, seeking: { get: () => seeking },
      currentTime: { get: () => position, set: value => { position = value; seeks.push(value) } },
      buffered: { get: () => readyState >= 3 ? { length: 1, start: () => 0, end: () => 40 } : { length: 0 } },
    })
    video.pause = () => {}
    video.load = () => {}
    const player = createPlayer(() => {}, () => elapsed)
    player.setConnected(true)
    player.setState({ epoch: 1, revision: 1, at: 0, position: 10, playing: true, episode: { format: 'mp4', url: '' } })
    readyState = 1
    video.dispatchEvent(new Event('waiting'))
    elapsed = 5200
    readyState = 3
    video.dispatchEvent(new Event('canplay'))
    const playableSeeks = seeks.length
    video.dispatchEvent(new Event('playing'))
    readyState = 1
    seeking = true
    video.dispatchEvent(new Event('waiting'))
    elapsed = 15_000
    video.dispatchEvent(new Event('progress'))
    const pendingSeeks = seeks.length
    seeking = false
    video.dispatchEvent(new Event('progress'))
    delete performance.now
    return { playableSeeks, pendingSeeks, seeks }
  })
  expect(result).toEqual({ playableSeeks: 0, pendingSeeks: 0, seeks: [25] })
})

test('a blocked autoplay can be resumed with the on-screen button', async ({ browser, baseURL, page }) => {
  await routeDemoMp4(page)
  await createRoom(page, '自动播放测试')
  const invite = await makeInvite(page)
  await page.getByRole('button', { name: '关闭邀请' }).click()
  await page.getByRole('button', { name: '播放', exact: true }).click()
  const guest = await browser.newPage({ baseURL })
  await routeDemoMp4(guest)
  await guest.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play
    let clicked = false
    document.addEventListener('click', (event) => {
      if (event.target.id === 'start-playback') clicked = true
    }, { capture: true })
    HTMLMediaElement.prototype.play = function () {
      if (!clicked) return Promise.reject(new DOMException('Blocked by test autoplay policy', 'NotAllowedError'))
      return play.call(this)
    }
  })
  try {
    await joinRoom(guest, invite, '需要手动播放')
    await guest.getByRole('button', { name: '加入并播放' }).click()
    await expect.poll(async () => (await media(guest)).paused).toBe(false)
    await guest.reload()
    await expect(guest.getByRole('button', { name: '点击继续' })).toBeVisible()
    await guest.getByRole('button', { name: '点击继续' }).click()
    await expect.poll(async () => (await media(guest)).paused).toBe(false)
  } finally {
    await guest.close()
  }
})

test('an expired invite cannot admit a new member', async ({ page, browser, baseURL }) => {
  await createRoom(page, '邀请过期测试')
  const invite = await makeInvite(page)
  const roomId = new URL(invite).pathname.split('/').at(-1)
  const database = new DatabaseSync(join(process.env.WATCH_TEST_DATA, 'rooms.sqlite'))
  database.prepare('UPDATE rooms SET invite_until = ? WHERE id = ?').run(Date.now() - 1000, roomId)
  database.close()
  const guest = await browser.newPage({ baseURL })
  try {
    await guest.goto(invite)
    await guest.getByLabel('你的昵称').fill('来晚了')
    await guest.getByRole('button', { name: '加入房间' }).click()
    await expect(guest.getByRole('alert')).toContainText('已过期')
  } finally {
    await guest.close()
  }
})

test('older rooms stay accessible after removing the embedded source', async ({ page, browser, baseURL }) => {
  await page.route('https://media.w3.org/**', (route) => route.abort())
  await createRoom(page, '旧房间')
  const invite = await makeInvite(page)
  await page.getByRole('button', { name: '关闭邀请' }).click()
  await sendMessage(page, '聊天', '原来的聊天记录')
  await expect(page.getByText('原来的聊天记录')).toBeVisible()

  const roomId = new URL(page.url()).pathname.split('/').at(-1)
  const database = new DatabaseSync(join(process.env.WATCH_TEST_DATA, 'rooms.sqlite'))
  const readRoom = database.prepare('SELECT state FROM rooms WHERE id = ?')
  const writeRoom = database.prepare('UPDATE rooms SET state = ? WHERE id = ?')
  const original = JSON.parse(readRoom.get(roomId).state)
  const legacy = { ...original, position: 15, playing: false }
  const bilibili = { bvid: 'BV1eu4y1K7Nv', cid: 1376234556, page: 2, duration: 40 }
  const guest = await browser.newPage({ baseURL })
  try {
    await guest.route(original.episode.url, (route) => route.abort())
    writeRoom.run(JSON.stringify({ ...legacy, episode: { title: '旧投稿', format: 'bilibili', bilibili } }), roomId)
    await page.reload()
    await expect(page.locator('#episode-title')).toHaveText(original.episode.title)
    await openChat(page)
    await expect(page.getByText('原来的聊天记录')).toBeVisible()
    await expect(page.locator('iframe')).toHaveCount(0)
    const updated = JSON.parse(readRoom.get(roomId).state)
    expect(updated).toMatchObject({ epoch: original.epoch + 1, revision: original.revision + 1, position: 0, playing: false })

    const direct = { ...original.episode, title: '原直链', bilibili }
    await page.goto('/')
    writeRoom.run(JSON.stringify({ ...updated, position: 15, episode: direct }), roomId)
    await joinRoom(guest, invite, '使用原邀请')
    await expect(guest.locator('#episode-title')).toHaveText('原直链')
    await openChat(guest)
    await expect(guest.getByText('原来的聊天记录')).toBeVisible()
    await expect(guest.locator('video')).toHaveAttribute('src', original.episode.url)
    const migrated = JSON.parse(readRoom.get(roomId).state)
    expect(migrated).toMatchObject({ epoch: updated.epoch, revision: updated.revision, position: 15 })
    expect(migrated.episode).toEqual({ ...original.episode, title: '原直链' })
  } finally {
    database.close()
    await guest.close()
  }
})
