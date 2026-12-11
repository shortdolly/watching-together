import { readFileSync } from 'node:fs'

const { api_site: directory } = JSON.parse(readFileSync(new URL('./sources.json', import.meta.url), 'utf8'))
const sources = new Map(Object.entries({
  ffzy: {
    enabled: process.env.ENABLE_FFZY !== '0',
    name: directory['ffzyapi.com'].name,
    endpoints: ['https://ffzy5.tv/api.php/provide/vod', directory['ffzyapi.com'].api],
    line: 'ffm3u8', error: '非凡两个目录入口暂时不可用，请稍后重试',
  },
  xigua: {
    enabled: process.env.ENABLE_XIGUA !== '0',
    name: directory['xgzyapi.com'].name,
    endpoints: [directory['xgzyapi.com'].api],
    line: 'xiguam3u8', error: '西瓜目录暂时不可用，请稍后重试',
  },
}).filter(([, source]) => source.enabled))

export class CatalogError extends Error {}

export const catalogProviders = Array.from(sources, ([id, { name }]) => ({ id, name, categories: true }))

function plainText(value) {
  const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' }
  return String(value ?? '').replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|quot|apos|lt|gt|nbsp);/g, (_match, entity) => entities[entity])
    .replace(/\s+/g, ' ').trim()
}

function httpsLink(value) {
  if (typeof value !== 'string' || !value) return
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch {
    return
  }
}

function positiveInteger(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : 0
}

function keyword(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80) {
    throw new CatalogError('请输入 1 至 80 字的搜索词')
  }
  return value.trim()
}

function groups(raw) {
  const categories = raw.map((category) => ({
    id: positiveInteger(category.type_id), parent: positiveInteger(category.type_pid),
    title: plainText(category.type_name),
  })).filter((category) => category.id && category.title)
  return categories.filter((category) => !category.parent).map(({ id, title }) => {
    const children = categories.filter((category) => category.parent === id)
    return { id, title, children: (children.length ? children : [{ id, title }]).map(({ id, title }) => ({ id, title })) }
  })
}

function summarizeVideo(item) {
  return {
    id: positiveInteger(item.vod_id), title: plainText(item.vod_name), category: plainText(item.type_name),
    status: plainText(item.vod_remarks), year: plainText(item.vod_year),
    poster: httpsLink(item.vod_pic), area: plainText(item.vod_area), updated: plainText(item.vod_time),
  }
}

function parseEpisodes(playlist) {
  return (playlist || '').split('#').flatMap((entry) => {
    const separator = entry.indexOf('$')
    if (separator < 1) return []
    const title = plainText(entry.slice(0, separator))
    const url = httpsLink(entry.slice(separator + 1).trim())
    if (!title || !url || !new URL(url).pathname.toLowerCase().endsWith('.m3u8') || url.length > 4096) return []
    return [{ title, url }]
  })
}

function videoDetail(item, line) {
  const lines = String(item.vod_play_from ?? '').split('$$$')
  const addresses = String(item.vod_play_url ?? '').split('$$$')
  const episodes = lines.map((name, index) => name.trim() === line ? parseEpisodes(addresses[index]) : [])
    .find((line) => line.length) ?? []
  return {
    ...summarizeVideo(item), genres: plainText(item.vod_class), language: plainText(item.vod_lang),
    director: plainText(item.vod_director), cast: plainText(item.vod_actor),
    alternate: plainText(item.vod_sub), released: plainText(item.vod_pubdate),
    duration: plainText(item.vod_duration), writer: plainText(item.vod_writer),
    description: plainText(item.vod_content || item.vod_blurb), episodes,
  }
}

export function createCatalog(request = fetch) {
  async function requestCatalog(source, params, valid = () => true) {
    for (const endpoint of source.endpoints) {
      try {
        const url = new URL(endpoint)
        url.search = new URLSearchParams(params)
        const response = await request(url, { signal: AbortSignal.timeout(6000) })
        if (!response.ok) {
          await response.body?.cancel()
          continue
        }
        const data = await response.json()
        if (Number(data.code) === 1 && Array.isArray(data.list) && valid(data)) return data
      } catch {
        // A failed endpoint is retried against the mirror of the same library.
      }
    }
    throw new CatalogError(source.error)
  }

  async function listVideos(source, params, page) {
    const data = await requestCatalog(source, { ac: 'detail', ...params, pg: page })
    return {
      items: data.list.map(summarizeVideo).filter((item) => item.id && item.title),
      page: positiveInteger(data.page) || page, pages: positiveInteger(data.pagecount) || 1,
      total: positiveInteger(data.total),
    }
  }

  return async function query(message) {
    const { provider, action } = message
    const page = positiveInteger(message.page) || 1
    const source = sources.get(provider)
    if (!source) throw new CatalogError('该片源当前未启用')
    switch (action) {
      case 'search':
        return listVideos(source, { wd: keyword(message.keyword) }, page)
      case 'categories': {
        const data = await requestCatalog(source, { ac: 'list' }, (result) => Array.isArray(result.class))
        return { groups: groups(data.class) }
      }
      case 'browse': {
        const category = positiveInteger(message.category)
        if (!category) throw new CatalogError('请选择一个子分类')
        return listVideos(source, { t: category }, page)
      }
      case 'detail': {
        const id = positiveInteger(message.id)
        if (!id) throw new CatalogError('未识别影片编号')
        const data = await requestCatalog(source, { ac: 'detail', ids: id })
        const item = data.list.find((video) => positiveInteger(video.vod_id) === id)
        if (!item) throw new CatalogError('未找到影片详情，请重新搜索')
        return videoDetail(item, source.line)
      }
      default:
        throw new CatalogError('未知目录操作')
    }
  }
}
