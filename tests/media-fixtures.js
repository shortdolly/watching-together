const sintel = 'https://media.w3.org/2010/05/sintel/trailer.mp4'
const mux = 'https://test-streams.mux.dev/x36xhzz/url_6/193039199_mp4_h264_aac_hq_7.m3u8'
const live = process.env.WATCH_TEST_LIVE === '1'
let sample
const muxFiles = new Map()

async function sampleMp4() {
  const response = await fetch(sintel, { signal: AbortSignal.timeout(25_000) })
  if (!response.ok) throw new Error(`Could not load the public MP4 test sample (HTTP ${response.status})`)
  return Buffer.from(await response.arrayBuffer())
}

export async function routeDemoMp4(page) {
  if (live) return
  await page.route(sintel, async (route) => {
    sample ??= sampleMp4()
    const bytes = await sample
    const range = route.request().headers()['range']?.match(/^bytes=(\d+)-(\d*)$/)
    const start = range ? Number(range[1]) : 0
    const end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1
    if (start > end) {
      await route.fulfill({ status: 416, headers: { 'content-range': `bytes */${bytes.length}` } })
      return
    }
    const headers = { 'accept-ranges': 'bytes', 'access-control-allow-origin': '*' }
    if (range) headers['content-range'] = `bytes ${start}-${end}/${bytes.length}`
    await route.fulfill({
      status: range ? 206 : 200,
      contentType: 'video/mp4',
      headers,
      body: bytes.subarray(start, end + 1),
    })
  })
}

export async function routeCatalogMedia(page) {
  if (live) return
  await routeMuxMedia(page)
  await page.route(/^https:\/\/(?:vip\.ffzy-plays?\.com|svip\.xgplay\d*\.com|xgplay\d*\.dibgrt\.com)\/[^?]+\.m3u8(?:\?|$)/, (route) => route.fulfill({
    contentType: 'application/vnd.apple.mpegurl',
    headers: { 'access-control-allow-origin': '*' },
    body: `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=836280\n${mux}\n`,
  }))
}

export async function routeMuxMedia(page) {
  if (live) return
  await page.route(/^https:\/\/test-streams\.mux\.dev\/.*\.(?:m3u8|ts)$/, async (route) => {
    const url = route.request().url()
    if (!muxFiles.has(url)) {
      muxFiles.set(url, fetch(url, { signal: AbortSignal.timeout(25_000) }).then(async (response) => {
        if (!response.ok) throw new Error(`Could not load the public HLS test sample (HTTP ${response.status})`)
        return {
          contentType: response.headers.get('content-type'),
          body: Buffer.from(await response.arrayBuffer()),
        }
      }).catch((error) => {
        muxFiles.delete(url)
        throw error
      }))
    }
    await route.fulfill({ ...await muxFiles.get(url), headers: { 'access-control-allow-origin': '*' } })
  })
}
