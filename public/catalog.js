const byId = (id) => document.getElementById(id)

export function createSourceBrowser(send, onEpisode, currentEpisode) {
  const dialog = byId('catalog-detail')
  const provider = byId('catalog-provider')
  const search = byId('catalog-search')
  const parent = byId('catalog-parent')
  const child = byId('catalog-child')
  const results = byId('catalog-results')
  const grid = byId('episode-grid')
  let connected = false
  let providers = []
  let groups = []
  let sequence = 0
  let categoriesRequest
  let pending
  let failed
  let listQuery
  let listPage
  let detail
  let selected = 0

  byId('open-catalog').onclick = () => {
    byId('catalog').scrollIntoView({ block: 'start' })
    byId('catalog').focus({ preventScroll: true })
  }

  function status(message, error = false) {
    const output = byId('catalog-status')
    output.textContent = message
    output.hidden = !message
    output.dataset.error = String(error)
    byId('catalog-retry').hidden = !error
  }

  function renderControls() {
    search.querySelector('button').disabled = !connected || !provider.value
    parent.disabled = child.disabled = !connected || !groups.length
    byId('catalog-prev').disabled = !connected || !listPage || listPage.page <= 1 || Boolean(pending)
    byId('catalog-next').disabled = !connected || !listPage || listPage.page >= listPage.pages || Boolean(pending)
    byId('catalog-play').disabled = !connected
    results.setAttribute('aria-busy', String(Boolean(pending)))
  }

  function query(action, parameters = {}) {
    if (!connected || !provider.value) return
    const request = { ...parameters, type: 'catalog:query', requestId: ++sequence, provider: provider.value, action }
    if (!send(request)) return
    if (action === 'categories') categoriesRequest = request
    else pending = request
    failed = undefined
    status(action === 'detail' ? '正在读取影片详情…' : '正在加载片库…')
    renderControls()
  }

  function card(item) {
    const entry = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'catalog-result'
    const cover = document.createElement('span')
    cover.className = 'cover'
    const fallback = document.createElement('span')
    fallback.className = 'poster-type'
    fallback.setAttribute('aria-hidden', 'true')
    fallback.textContent = item.title
    cover.append(fallback)
    if (item.poster) {
      const image = new Image()
      image.alt = ''
      image.loading = 'lazy'
      image.decoding = 'async'
      image.onerror = () => image.remove()
      image.src = item.poster
      cover.append(image)
    }
    if (item.status) {
      const badge = document.createElement('small')
      badge.className = 'cover-status'
      badge.textContent = item.status
      cover.append(badge)
    }
    const title = document.createElement('strong')
    title.textContent = item.title
    const meta = document.createElement('small')
    meta.textContent = [item.year, item.area, item.category].filter(Boolean).join(' · ')
    button.append(cover, title, meta)
    button.onclick = () => query('detail', { id: item.id })
    entry.append(button)
    return entry
  }

  function showResults(data, request) {
    const changedPage = listPage && listQuery?.action === request.action && listPage.page !== data.page
    listPage = data
    listQuery = request
    results.replaceChildren(...data.items.map(card))
    byId('list-title').textContent = request.action === 'search' ? '“' + request.keyword + '”的结果' : child.selectedOptions[0]?.text || '分类影片'
    byId('result-count').textContent = data.total ? data.total + ' 部' : ''
    byId('catalog-pages').hidden = data.pages <= 1
    byId('catalog-page').value = data.page + ' / ' + data.pages
    if (!data.items.length) status('没有找到影片，试试其他片名或分类。')
    byId('catalog').scrollTop = 0
    if (changedPage) byId('catalog').scrollIntoView({ block: 'start' })
  }

  function browse() {
    if (!child.value) return
    search.reset()
    query('browse', { category: Number(child.value), page: 1 })
  }

  function updateChildren() {
    const group = groups.find(({ id }) => String(id) === parent.value)
    child.replaceChildren(...(group?.children ?? []).map(({ id, title }) => new Option(title, id)))
  }

  function showDetail(data) {
    detail = data
    const current = currentEpisode()
    selected = current?.id === data.id && current.provider === provider.value && data.episodes[current.index] ? current.index : 0
    byId('catalog-title').textContent = data.title
    byId('catalog-meta').textContent = [data.year, data.area, data.category, data.status].filter(Boolean).join(' · ')
    const credits = byId('catalog-credits')
    credits.replaceChildren()
    for (const [key, value] of [['类型', data.genres], ['导演', data.director], ['主演', data.cast], ['编剧', data.writer], ['语言', data.language], ['片长', data.duration], ['上映', data.released], ['别名', data.alternate], ['更新', data.updated]]) {
      if (!value || value === '0') continue
      const label = document.createElement('dt')
      const info = document.createElement('dd')
      label.textContent = key
      info.textContent = value
      credits.append(label, info)
    }
    byId('catalog-description').textContent = data.description
    const poster = byId('catalog-poster')
    poster.hidden = !data.poster
    poster.onerror = () => { poster.hidden = true }
    if (data.poster) poster.src = data.poster
    else poster.removeAttribute('src')
    byId('catalog-episode-label').textContent = data.episodes.length ? '剧集（' + data.episodes.length + '）' : '暂无可播放剧集'
    grid.replaceChildren(...data.episodes.map(({ title }, index) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = title
      button.setAttribute('aria-pressed', String(index === selected))
      button.onclick = () => {
        grid.children[selected].setAttribute('aria-pressed', 'false')
        selected = index
        button.setAttribute('aria-pressed', 'true')
      }
      return button
    }))
    byId('catalog-play').hidden = !data.episodes.length
    if (!dialog.open) dialog.showModal()
    dialog.scrollTop = 0
    grid.scrollTop = grid.children[selected]?.offsetTop - grid.offsetTop || 0
  }

  function setProviders(values) {
    const previous = provider.value
    providers = values
    provider.replaceChildren(...values.map(({ name, id }) => new Option(name, id)))
    if (values.some(({ id }) => id === previous)) provider.value = previous
    byId('catalog').hidden = byId('open-catalog').hidden = !values.length
    renderControls()
  }

  byId('catalog-back').onclick = () => dialog.close()
  byId('catalog-play').onclick = () => {
    if (detail && onEpisode({ provider: provider.value, id: detail.id, index: selected })) {
      dialog.close()
      byId('screen').scrollIntoView({ block: 'nearest' })
    }
  }
  provider.onchange = () => {
    groups = []
    categoriesRequest = pending = listPage = listQuery = undefined
    parent.replaceChildren()
    child.replaceChildren()
    results.replaceChildren()
    byId('catalog-pages').hidden = true
    byId('result-count').textContent = ''
    query('categories')
  }
  search.onsubmit = (event) => {
    event.preventDefault()
    const keyword = search.elements.keyword.value.trim()
    if (keyword) query('search', { keyword, page: 1 })
  }
  parent.onchange = () => { updateChildren(); browse() }
  child.onchange = browse
  byId('catalog-retry').onclick = () => { if (failed) query(failed.action, failed) }
  function turnPage(step) {
    if (listQuery && listPage) query(listQuery.action, { ...listQuery, page: listPage.page + step })
  }
  byId('catalog-prev').onclick = () => turnPage(-1)
  byId('catalog-next').onclick = () => turnPage(1)

  return {
    setProviders,
    setConnected(value) {
      connected = value
      if (!connected) {
        failed = pending || categoriesRequest || failed
        categoriesRequest = pending = undefined
        if (failed) status('连接中断，请在恢复后重新加载。', true)
      } else if (providers.length && !groups.length && !categoriesRequest && !listPage) query('categories')
      renderControls()
    },
    receive(message) {
      const isCategories = categoriesRequest?.requestId === message.requestId
      const request = isCategories ? categoriesRequest : pending
      if (!request || message.requestId !== request.requestId) return
      if (isCategories) categoriesRequest = undefined
      else pending = undefined
      if (message.type === 'error') {
        if (!isCategories || (!pending && !listPage)) {
          failed = request
          status(message.message, true)
        }
      } else if (isCategories) {
        groups = message.result.groups
        parent.replaceChildren(...groups.map(({ id, title }) => new Option(title, id)))
        updateChildren()
        if (!pending && !listQuery) {
          if (groups.length) browse()
          else status('当前目录没有可浏览的分类，可以按片名搜索。')
        }
      } else {
        status('')
        if (request.action === 'detail') showDetail(message.result)
        else showResults(message.result, request)
      }
      renderControls()
    },
  }
}
