import { expect, test } from '@playwright/test'
import { createCatalog } from '../catalog.mjs'
import { routeCatalogMedia } from './media-fixtures.js'

test('a failed main directory request falls back to the same FFZY library', async () => {
  const calls = []
  const query = createCatalog(async (url) => {
    calls.push(url)
    if (url.hostname === 'ffzy5.tv') return new Response(null, { status: 503 })
    return Response.json({
      code: 1, page: '2', pagecount: '3',
      list: [{ vod_id: 17, vod_name: '测试电影', type_name: '科幻片', vod_remarks: 'HD' }],
    })
  })
  const result = await query({ provider: 'ffzy', action: 'search', keyword: ' 流浪地球 ', page: 2 })
  expect(calls.map((url) => url.hostname)).toEqual(['ffzy5.tv', 'api.ffzyapi.com'])
  expect(calls.map((url) => Object.fromEntries(url.searchParams))).toEqual([
    { wd: '流浪地球', ac: 'detail', pg: '2' },
    { wd: '流浪地球', ac: 'detail', pg: '2' },
  ])
  expect(result).toEqual({
    items: [{ id: 17, title: '测试电影', category: '科幻片', status: 'HD', year: '', poster: undefined, area: '', updated: '' }],
    page: 2, pages: 3, total: 0,
  })
})

test('selects the direct HLS list when ffm3u8 is listed twice', async () => {
  const query = createCatalog(async () => Response.json({
    code: 1,
    list: [{
      vod_id: 17, vod_name: '测试电影',
      vod_play_from: 'ffm3u8$$$ffm3u8',
      vod_play_url: '正片$https://example.com/share/title$$$正片$https://example.com/a.m3u8?mode=$test',
    }],
  }))
  const result = await query({ provider: 'ffzy', action: 'detail', id: 17 })
  expect(result.episodes).toEqual([{ title: '正片', url: 'https://example.com/a.m3u8?mode=$test' }])
})

test('uses the Xigua directory and selects its direct HLS line', async () => {
  const query = createCatalog(async (url) => {
    expect(url.hostname).toBe('caiji.xgzyapi.com')
    expect(url.searchParams.get('ids')).toBe('78495')
    return Response.json({ code: 1, list: [{
      vod_id: 78495, vod_name: '爱情怎么翻译？',
      vod_play_from: 'xigua$$$ffm3u8$$$xiguam3u8',
      vod_play_url: '第06集$https://example.com/embedded$$$第06集$https://example.com/other.m3u8$$$第06集$https://example.com/xigua.m3u8',
    }] })
  })
  const result = await query({ provider: 'xigua', action: 'detail', id: 78495 })
  expect(result.episodes).toEqual([{ title: '第06集', url: 'https://example.com/xigua.m3u8' }])
})

async function createRoom(page, title) {
  await page.goto('/')
  await page.getByLabel('房间名称').fill(title)
  await page.getByLabel('你的昵称').fill('目录房主')
  await page.getByRole('button', { name: '创建房间' }).click()
  await expect(page.getByRole('heading', { name: title })).toBeVisible()
}

async function inviteGuest(page) {
  await page.getByRole('button', { name: '管理邀请' }).click()
  await page.getByRole('button', { name: '生成邀请链接' }).click()
  await page.getByRole('button', { name: '复制邀请链接' }).waitFor()
  const invite = await page.getByLabel('邀请链接', { exact: true }).inputValue()
  await page.getByRole('button', { name: '关闭邀请' }).click()
  return invite
}

const readVideo = (page) => page.locator('#video').evaluate((video) => ({
  seconds: video.currentTime, ready: video.readyState, paused: video.paused,
}))

test('a guest with FFZY selected loads the same Xigua episode as the room', async ({ page, browser, baseURL }) => {
  const xiguaManifest = /^https:\/\/(?:svip\.xgplay\d*\.com|xgplay\d*\.dibgrt\.com)\/[^?]+\.m3u8(?:\?|$)/
  await routeCatalogMedia(page)
  await createRoom(page, '西瓜分集验收')
  const invite = await inviteGuest(page)
  const guest = await browser.newPage({ baseURL })
  try {
    await routeCatalogMedia(guest)
    await guest.goto(invite)
    await guest.getByLabel('你的昵称').fill('西瓜观众')
    await guest.getByRole('button', { name: '加入房间' }).click()
    await expect(guest.locator('#catalog-provider')).toHaveValue('ffzy')

    await page.locator('#catalog-provider').selectOption('xigua')
    await page.getByLabel('片名或关键词').fill('爱情怎么翻译')
    await page.locator('#catalog').getByRole('button', { name: '搜索', exact: true }).click()
    await page.locator('#catalog-results strong').and(page.getByText('爱情怎么翻译？', { exact: true })).click()
    await page.locator('#episode-grid').getByRole('button', { name: '第06集', exact: true }).click()

    const requests = Promise.all([page, guest].map((client) => client.waitForRequest(xiguaManifest)))
    await page.getByRole('button', { name: '在房间播放' }).click()
    const [hostRequest, guestRequest] = await requests
    expect(guestRequest.url()).toBe(hostRequest.url())
    await expect(guest.locator('#catalog-provider')).toHaveValue('ffzy')
    for (const client of [page, guest]) {
      await expect(client.locator('#episode-title')).toHaveText('爱情怎么翻译？ · 第06集')
      await expect(client.getByLabel('切换剧集')).toHaveValue('5')
    }
    await expect.poll(async () => {
      for (const client of [page, guest]) {
        const gate = client.locator('#start-playback')
        if (await gate.isVisible()) await gate.click()
      }
      const [a, b] = await Promise.all([readVideo(page), readVideo(guest)])
      return !a.paused && !b.paused && a.seconds > 0.5 && b.seconds > 0.5 && Math.abs(a.seconds - b.seconds) < 2
    }, { timeout: 28_000 }).toBe(true)
  } finally {
    await guest.close()
  }
})

test('browses FFZY categories, distinguishes versions and synchronizes a chosen film', async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000)
  const outbound = []
  const mediaRequests = []
  const mediaFailures = []
  function observeMedia(contextPage) {
    contextPage.on('request', (req) => {
      if (new URL(req.url()).pathname.endsWith('.m3u8')) mediaRequests.push(req.url())
    })
    contextPage.on('requestfailed', (req) => {
      if (/\.(?:m3u8|ts)$/.test(new URL(req.url()).pathname)) mediaFailures.push(req.failure()?.errorText)
    })
  }
  page.on('websocket', (ws) => ws.on('framesent', ({ payload }) => outbound.push(JSON.parse(payload))))
  await routeCatalogMedia(page)
  observeMedia(page)
  await createRoom(page, '非凡目录验收')
  const invite = await inviteGuest(page)
  const catalog = page.locator('#catalog')
  const detail = page.locator('#catalog-detail')
  const choose = (title) => catalog.locator('strong').and(catalog.getByText(title, { exact: true })).click()
  const search = async (keyword) => {
    await catalog.getByLabel('片名或关键词').fill(keyword)
    await catalog.getByRole('button', { name: '搜索', exact: true }).click()
  }

  await expect(catalog.locator('#catalog-child')).toHaveValue('6', { timeout: 16_000 })
  await expect(catalog.locator('#catalog-results li').first()).toBeVisible({ timeout: 18_000 })
  expect(outbound.some((message) => message.action === 'browse' && message.category === 6)).toBe(true)
  expect(outbound.some((message) => message.action === 'browse' && message.category === 1)).toBe(false)
  await catalog.getByRole('button', { name: '下一页' }).click()
  await expect(catalog.locator('#catalog-page')).toHaveText(/^2 \/ /, { timeout: 18_000 })

  await search('长安的荔枝')
  await choose('长安的荔枝2025')
  await expect(detail.locator('#catalog-episode-label')).toHaveText('剧集（1）', { timeout: 18_000 })
  await expect(detail.locator('#catalog-meta')).toContainText('剧情片')
  await expect(detail.locator('#catalog-description')).not.toBeEmpty()
  await expect(detail.locator('#catalog-credits')).toContainText('导演')
  await expect(detail.locator('#catalog-poster')).toHaveAttribute('src', /^https:/)
  await detail.getByRole('button', { name: '返回结果' }).click()
  await choose('长安的荔枝')
  await expect(detail.locator('#catalog-episode-label')).toHaveText('剧集（35）', { timeout: 18_000 })
  await expect(detail.locator('#catalog-meta')).toContainText('国产剧')
  await detail.getByRole('button', { name: '返回结果' }).click()

  await search('鬼灭之刃')
  for (const name of ['鬼灭之刃柱训练篇', '鬼灭之刃国语', '鬼灭之刃 剧场版 无限列车篇']) {
    await expect(catalog.locator('strong').filter({ hasText: new RegExp('^' + name + '$') })).toBeVisible({ timeout: 18_000 })
  }
  await choose('鬼灭之刃柱训练篇')
  const parts = detail.locator('#episode-grid button')
  await parts.nth(1).click({ timeout: 18_000 })
  const secondPart = await parts.nth(1).innerText()
  const firstPart = await parts.first().innerText()
  await detail.getByRole('button', { name: '在房间播放' }).click()
  await expect(page.locator('#episode-title')).toContainText(secondPart)
  await page.reload()
  await expect(page.getByLabel('切换剧集')).toHaveValue('1')
  const tablet = await browser.newPage({ baseURL, viewport: { width: 820, height: 1180 }, hasTouch: true })
  try {
    await routeCatalogMedia(tablet)
    await tablet.goto(invite)
    await tablet.getByLabel('你的昵称').fill('平板观众')
    await tablet.getByRole('button', { name: '加入房间' }).click()
    await expect(tablet.getByLabel('切换剧集')).toHaveValue('1')
    await tablet.getByRole('button', { name: '上一集' }).click()
    await expect(tablet.getByRole('button', { name: '上一集' })).toBeDisabled()
    await expect(page.getByLabel('切换剧集')).toHaveValue('0')
  } finally { await tablet.close() }
  await expect(page.locator('#episode-title')).toContainText(firstPart)

  await search('流浪地球')
  await choose('流浪地球')
  await detail.getByRole('button', { name: '在房间播放' }).click({ timeout: 18_000 })
  await expect(page.locator('#episode-title')).toHaveText('流浪地球')
  const unblock = page.getByRole('button', { name: '点击继续' })
  await expect.poll(async () => {
    if (await unblock.isVisible()) await unblock.click()
    return (await readVideo(page)).seconds
  }, { timeout: 26_000 }).toBeGreaterThan(0.5)

  const guest = await browser.newPage({ baseURL })
  try {
    await routeCatalogMedia(guest)
    observeMedia(guest)
    await guest.goto(invite)
    await guest.getByLabel('你的昵称').fill('晚加入')
    await guest.getByRole('button', { name: '加入房间' }).click()
    await expect(guest.locator('#episode-title')).toHaveText('流浪地球')
    await guest.getByRole('button', { name: '加入并播放' }).click()
    await expect.poll(async () => {
      const [a, b] = await Promise.all([readVideo(page), readVideo(guest)])
      if (a.paused || b.paused || a.ready < 3 || b.ready < 3) return Infinity
      return Math.abs(a.seconds - b.seconds)
    }, { timeout: 28_000 }).toBeLessThan(2)

    await guest.getByRole('button', { name: '暂停', exact: true }).click()
    await expect.poll(async () => (await readVideo(page)).paused).toBe(true)
    await page.getByRole('slider').evaluate((slider) => {
      slider.value = '100'
      slider.dispatchEvent(new Event('input', { bubbles: true }))
      slider.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await expect.poll(async () => {
      const [a, b] = await Promise.all([readVideo(page), readVideo(guest)])
      return Math.max(Math.abs(a.seconds - 100), Math.abs(b.seconds - 100))
    }, { timeout: 24_000 }).toBeLessThan(0.5)
    expect(mediaRequests.filter((url) => /vip\.ffzy/.test(url)).length).toBeGreaterThanOrEqual(2)
    expect(mediaRequests.every((url) => new URL(url).origin !== baseURL)).toBe(true)
  } catch (error) {
    console.log('Playback diagnostics', await Promise.all([page, guest].map(async (client) => ({
      ...await readVideo(client), status: await client.locator('#media-status').textContent(),
    }))), mediaFailures)
    throw error
  } finally {
    await guest.close()
  }
})
