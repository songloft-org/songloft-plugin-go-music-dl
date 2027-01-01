// playlists.js — 我的歌单、歌单/专辑详情
import {
  store,
  ALL_SOURCES,
  sourceLabel,
  FALLBACK_COVER,
  PLUGIN_ICON,
} from './state.js'
import { escapeHtml, showSnackbar } from './util.js'
import {
  normalizeBaseUrl,
  gmdFetchSmart,
  isNetworkError,
  buildCoverUrl,
  friendlyError,
  UPSTREAM_AUTH_HINT,
} from './api.js'
import { renderSong, scheduleInspect } from './songlist.js'
import { importCollectionAsPlaylist } from './imports.js'
import { API } from './api.js'
import { readStoredJson, writeStoredJson, savePlaybackState } from './persist.js'
import { highlightCurrentInList } from './player.js'

export const PLAYLIST_SORT_KEY = 'gmd-playlist-sort'
export const MAX_COLLECTION_PAGES = 50
const PLAYLIST_SORT_VERSION = 1
const COLLECTION_FETCH_CONCURRENCY = 3

const SORT_ICON_ASC =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>'
const SORT_ICON_DESC =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6"/></svg>'

export function normalizePlaylistSortOrder(order) {
  return order === 'desc' ? 'desc' : 'asc'
}

// 按指定顺序返回新的歌曲数组，保持入参原序不变，便于随时切回正序。
export function sortPlaylistSongs(songs, order = 'asc') {
  if (!Array.isArray(songs)) return []
  return normalizePlaylistSortOrder(order) === 'desc'
    ? [...songs].reverse()
    : [...songs]
}

export function readPlaylistSortOrder() {
  const saved = readStoredJson(PLAYLIST_SORT_KEY)
  return normalizePlaylistSortOrder(saved && saved.order)
}

export function writePlaylistSortOrder(order) {
  const normalized = normalizePlaylistSortOrder(order)
  writeStoredJson(PLAYLIST_SORT_KEY, { v: PLAYLIST_SORT_VERSION, order: normalized })
  return normalized
}

export function updatePlaylistSortButton(order = readPlaylistSortOrder()) {
  const btn = document.getElementById('togglePlaylistSortBtn')
  if (!btn) return
  const normalized = normalizePlaylistSortOrder(order)
  const isDesc = normalized === 'desc'
  const label = isDesc ? '倒序' : '正序'
  const title = isDesc ? '当前倒序，点击切换为正序' : '当前正序，点击切换为倒序'
  btn.innerHTML = `${isDesc ? SORT_ICON_DESC : SORT_ICON_ASC}<span>${label}</span>`
  btn.classList.toggle('is-desc', isDesc)
  btn.setAttribute('aria-pressed', isDesc ? 'true' : 'false')
  btn.setAttribute('aria-label', title)
  btn.title = title
}

// 解析 /music/user_playlists 返回的 HTML：
// 优先读卡片内「导入本地」按钮的 data-external-id / data-source（显式属性，无 & 转义问题）；
// 兜底再用 onclick 里的 detailURL 正则取 id/source（部分 WebView 不解码 &amp; 会导致正则失效）。
export function parsePlaylists(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const out = []
  doc.querySelectorAll('.playlist-card').forEach((card) => {
    const btn = card.querySelector('button[data-external-id]')
    let id = btn ? btn.getAttribute('data-external-id') : ''
    let source = btn ? btn.getAttribute('data-source') : ''
    if (!id || !source) {
      const onclick = card.getAttribute('onclick') || ''
      const idM = onclick.match(/[?&]id=([^&'"\s)]+)/)
      const srcM = onclick.match(/[?&]source=([^&'"\s)]+)/)
      if (idM) id = id || decodeURIComponent(idM[1])
      if (srcM) source = source || srcM[1]
    }
    if (!id || !source) return
    const coverEl = card.querySelector('.playlist-cover img')
    const cover = coverEl ? coverEl.getAttribute('src') : ''
    const titleEl = card.querySelector('.playlist-title')
    const title = titleEl ? titleEl.textContent.trim() : ''
    const authorEl = card.querySelector('.playlist-author')
    const creator = authorEl ? authorEl.textContent.trim() : ''
    // 数量可能不可信：go-music-dl 在「我的歌单」列表里 TrackCount 经常为 0，
    // 其原生 UI 用「进入查看」回避（模板 {{ if gt .TrackCount 0 }}）。这里只提取
    // 数字；无数字（如「进入查看」）或 0 都视为未知，由渲染层显示中性文案，
    // 避免误导显示「共 0 首」。
    const countEl = card.querySelector('.playlist-count')
    const countText = countEl ? countEl.textContent : ''
    const countM = countText.match(/(\d+)/)
    const count = countM ? countM[1] : ''
    const tagEl = card.querySelector('.tag')
    const tag = tagEl ? tagEl.textContent.trim() : source
    // 判定内容类型：优先取卡片内「导入本地」按钮的 data-content-type
    // （搜索歌单/专辑时后端会写入 playlist/album）；否则从 navigateTo 路由推断，
    // 仍无则默认 playlist（每日推荐、我的歌单均为歌单）。
    let contentType = 'playlist'
    const ctBtn = card.querySelector('[data-content-type]')
    if (ctBtn) {
      const ct = ctBtn.getAttribute('data-content-type')
      if (ct === 'album') contentType = 'album'
    } else {
      const nav = card.getAttribute('onclick') || ''
      if (/\/album\b/.test(nav)) contentType = 'album'
    }
    out.push({ id, source, title, cover, creator, count, tag, contentType })
  })
  return out
}

// 诊断 user_playlists：提取每个音源 tab 的真实返回（空提示 / 报错 / 卡片数），定位"已登录却取不到歌单"的根因
export function diagnoseUserPlaylists(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const text = (doc.body && doc.body.textContent) || ''
  const pages = []
  if (/登录 music-dl|初始化管理员账号|请输入用户名/.test(text)) {
    pages.push('响应是 go-music-dl 登录页：服务端鉴权已开启，插件请求未带会话 Cookie → 请在「插件设置」填入带鉴权的地址，或关闭 go-music-dl 鉴权')
  }
  if (/请先初始化管理员账号|setupRequired/.test(text)) {
    pages.push('go-music-dl 尚未初始化管理员账号（先去网页端 /setup 创建）')
  }
  const tabNameById = {}
  doc.querySelectorAll('.category-source-tab').forEach((t) => {
    const target = t.getAttribute('data-target')
    const nameEl = t.querySelector('.category-source-tab-name')
    if (target) tabNameById[target] = nameEl ? nameEl.textContent.trim() : target
  })
  const panels = []
  doc.querySelectorAll('.category-source-panel').forEach((p) => {
    const id = p.id || ''
    const name = tabNameById[id] || id
    const cards = p.querySelectorAll('.playlist-card').length
    let note = `找到 ${cards} 个歌单`
    if (cards === 0) {
      const emptyEl = p.querySelector('.category-source-empty')
      note = emptyEl ? emptyEl.textContent.trim() : '（panel 内无任何内容）'
    }
    panels.push({ name, cards, note })
  })
  const cards = panels.reduce((s, p) => s + p.cards, 0)
  let sampleOnclick = ''
  let sampleHtml = ''
  const firstCard = doc.querySelector('.playlist-card')
  if (firstCard) {
    sampleOnclick = firstCard.getAttribute('onclick') || ''
    sampleHtml = firstCard.outerHTML.slice(0, 500)
  }
  return { cards, panels, pages, sampleOnclick, sampleHtml }
}

// 解析 /music/playlist 返回的 HTML：.song-card 与搜索同结构，直接读 dataset
export function parsePlaylistSongs(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const out = []
  doc.querySelectorAll('.song-card').forEach((card) => {
    const ds = card.dataset
    if (!ds.id) return
    let extra = {}
    if (ds.extra) {
      try { extra = JSON.parse(ds.extra) } catch (e) { extra = {} }
    }
    out.push({
      id: ds.id,
      source: ds.source || '',
      name: ds.name || '',
      artist: ds.artist || '',
      album: ds.album || '',
      cover: ds.cover || '',
      duration: Number(ds.duration) || 0,
      extra,
    })
  })
  return out
}

// 解析歌单/专辑详情页 HTML 中的分页摘要（与 go-music-dl 网页端 page-summary 格式一致）：
// 「当前第 {page} / {totalPages} 页，显示 {pageStart} - {pageEnd} / {total}」
// 注意：后端 src/client.ts 有一份同实现拷贝（前端直连解析与后端抓取是两条数据通道，
// QuickJS/WebView 两个运行时无法共享模块），正则变更时两处需同步。
export function parsePagination(html) {
  const m = html.match(
    /当前第\s*(\d+)\s*\/\s*(\d+)\s*页，显示\s*(\d+)\s*-\s*(\d+)\s*\/\s*(\d+)/,
  )
  if (m) {
    return {
      page: Number(m[1]) || 1,
      totalPages: Number(m[2]) || 1,
      pageStart: Number(m[3]) || 0,
      pageEnd: Number(m[4]) || 0,
      total: Number(m[5]) || 0,
      inferred: true,
    }
  }
  // 摘要未渲染（单页歌单，或详情页模板未输出 page-summary）：总页数未知，
  // 调用方须依赖「下一页为空」终止，避免多页歌单静默丢歌（见 renderCollectionPagination）
  return { page: 1, totalPages: 1, pageStart: 0, pageEnd: 0, total: 0, inferred: false }
}

export function renderPlaylistRow(pl) {
  const card = document.createElement('div')
  card.className = 'playlist-card'
  const cover = buildCoverUrl(pl.cover) || PLUGIN_ICON
  const tagText = pl.tag || pl.source || ''
  const tag = escapeHtml(sourceLabel(tagText) || tagText)
  card.innerHTML = `
    <div class="playlist-cover">
      <img src="${escapeHtml(cover)}" referrerpolicy="no-referrer" onerror="this.onerror=null; this.src='${FALLBACK_COVER}'">
      ${tag ? `<span class="playlist-source-tag">${tag}</span>` : ''}
    </div>
    <div class="playlist-meta">
      <div class="playlist-title">${escapeHtml(pl.title)}</div>
      <div class="playlist-sub">${escapeHtml(pl.creator) || '未知'} · ${pl.count && Number(pl.count) > 0 ? `共 ${escapeHtml(pl.count)} 首` : '进入查看'}</div>
    </div>`
  card.onclick = () => {
    if (pl.contentType === 'album') openAlbum(pl)
    else openPlaylist(pl)
  }
  return card
}

// 按当前 allPlaylists 构建分类筛选条：全部 + 各音源（按 SOURCE_LABELS 顺序，缺失音源兜底）
export function buildPlaylistCats() {
  const bar = document.getElementById('myPlaylistCats')
  if (!bar) return
  const present = []
  const seen = new Set()
  for (const s of ALL_SOURCES) {
    if (store.allPlaylists.some((p) => p.source === s) && !seen.has(s)) {
      present.push(s)
      seen.add(s)
    }
  }
  store.allPlaylists.forEach((p) => {
    if (!seen.has(p.source)) {
      present.push(p.source)
      seen.add(p.source)
    }
  })
  const cats = [{ key: 'all', label: '全部' }]
  present.forEach((s) => cats.push({ key: s, label: sourceLabel(s) || s }))
  bar.innerHTML = ''
  cats.forEach((c) => {
    const count =
      c.key === 'all'
        ? store.allPlaylists.length
        : store.allPlaylists.filter((p) => p.source === c.key).length
    const chip = document.createElement('button')
    chip.className = 'mylist-cat' + (c.key === store.currentCat ? ' active' : '')
    chip.textContent = `${c.label} · ${count}`
    chip.onclick = () => {
      store.currentCat = c.key
      buildPlaylistCats()
      renderPlaylistsByCat()
    }
    bar.appendChild(chip)
  })
}

// 按当前选中分类过滤并渲染歌单列表
export function renderPlaylistsByCat() {
  const listEl = document.getElementById('myPlaylistList')
  if (!listEl) return
  const list =
    store.currentCat === 'all'
      ? store.allPlaylists
      : store.allPlaylists.filter((p) => p.source === store.currentCat)
  if (!list.length) {
    listEl.innerHTML = '<div class="empty-state">该分类下暂无歌单</div>'
    return
  }
  listEl.innerHTML = ''
  list.forEach((pl) => listEl.appendChild(renderPlaylistRow(pl)))
}

export async function loadUserPlaylists() {
  const base = normalizeBaseUrl(store.config.baseUrl)
  const listEl = document.getElementById('myPlaylistList')
  if (!base) {
    listEl.innerHTML = '<div class="empty-state">请先在「插件设置」中填写 go-music-dl 服务地址</div>'
    return
  }
  listEl.innerHTML = '<div class="empty-state">加载中…</div>'
  try {
    const sources = (store.config.sources && store.config.sources.length) ? store.config.sources : ALL_SOURCES
    // go-music-api 模式：走插件后端逐源聚合 JSON（未登录源自动跳过）
    if (store.config.backendType === 'api') {
      const r = await API.backendUserPlaylists(sources)
      const playlists = Array.isArray(r.items) ? r.items : []
      if (!playlists.length) {
        listEl.innerHTML = '<div class="empty-state">未获取到歌单：请先在上方「平台扫码登录」完成登录（未登录的平台会被跳过）</div>'
        return
      }
      listEl.innerHTML = ''
      playlists.forEach((pl) => listEl.appendChild(renderPlaylistRow(pl)))
      store.allPlaylists = playlists
      store.currentCat = 'all'
      buildPlaylistCats()
      renderPlaylistsByCat()
      store.myListLoaded = true
      return
    }
    const res = await gmdFetchSmart(
      '/user_playlists',
      `sources=${sources.map(encodeURIComponent).join('&sources=')}`,
    )
    if (res.status === 401) {
      listEl.innerHTML = `<div class="empty-state">${UPSTREAM_AUTH_HINT}</div>`
      return
    }
    if (!res.ok) {
      listEl.innerHTML = `<div class="empty-state">加载失败: HTTP ${res.status}</div>`
      return
    }
    const html = await res.text()
    const playlists = parsePlaylists(html)
    if (!playlists.length) {
      const diag = diagnoseUserPlaylists(html)
      const extra = []
      if (diag.pages.length) extra.push(...diag.pages)
      diag.panels.forEach((p) => extra.push(`${p.name}：${p.note}`))
      const detail = extra.length
        ? `<ul style="text-align:left;margin:8px 0 0;padding-left:18px;font-size:12px;line-height:1.6;">${extra.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>`
        : ''
      listEl.innerHTML = `<div class="empty-state">未获取到歌单。诊断信息：${detail}</div>`
      console.log('[我的歌单] user_playlists 响应长度', html.length, '诊断', JSON.stringify(diag))
      return
    }
    listEl.innerHTML = ''
    playlists.forEach((pl) => listEl.appendChild(renderPlaylistRow(pl)))
    store.allPlaylists = playlists
    store.currentCat = 'all'
    buildPlaylistCats()
    renderPlaylistsByCat()
    store.myListLoaded = true
  } catch (e) {
    if (isNetworkError(e)) {
      listEl.innerHTML = '<div class="empty-state">无法连接到服务地址，请检查 go-music-dl 服务是否启动、地址是否正确，或在「插件设置」中点击「测试连接」。</div>'
    } else {
      listEl.innerHTML = `<div class="empty-state">加载失败: ${escapeHtml(e.message)}</div>`
    }
  }
}

// 进入歌单/专辑详情：拉取歌曲列表并渲染。
// endpoint: 'playlist' | 'album'（go-music-dl 两接口同参：id/source）。
// showImport: 是否开放逐首「导入到库」。为保持一致性，搜索单曲、专辑详情、歌单详情均开放。
// 来源可能是「我的歌单」页或「搜索」页，返回时需回到对应视图（见 backToPlaylists）。
// 当前歌单/专辑详情上下文，供翻页与排序切换复用（songs/fullSongs 始终保存原始顺序）
let currentCollection = null
let activeCollectionToken = 0

function syncCurrentIndexForQueue(prevQueue, prevSong, nextQueue) {
  if (!prevSong) return
  if (prevQueue.includes(prevSong)) {
    const nextIdx = nextQueue.indexOf(prevSong)
    if (nextIdx >= 0) {
      store.currentIndex = nextIdx
      savePlaybackState()
    }
  }
}

function renderCollectionSongs(sourceSongs, opts = {}) {
  const listEl = document.getElementById('mySongsList')
  if (!listEl) return []
  const {
    order = readPlaylistSortOrder(),
    preserveCurrentIndex = false,
    queueSongs = null,
    queueOffset = 0,
    ...renderOpts
  } = opts
  const normalizedOrder = normalizePlaylistSortOrder(order)
  const displayed = sortPlaylistSongs(sourceSongs, normalizedOrder)
  const nextQueue = Array.isArray(queueSongs) ? queueSongs : displayed
  if (currentCollection) {
    currentCollection.songs = sourceSongs
    currentCollection.renderOpts = renderOpts
    currentCollection.effectiveOrder = normalizedOrder
  }
  updatePlaylistSortButton(normalizedOrder)
  if (preserveCurrentIndex) {
    const prevQueue = store.queue
    const prevSong = store.currentIndex >= 0 ? prevQueue[store.currentIndex] : null
    store.queue = nextQueue
    syncCurrentIndexForQueue(prevQueue, prevSong, nextQueue)
  } else {
    store.queue = nextQueue
  }
  listEl.innerHTML = ''
  displayed.forEach((s, i) => listEl.appendChild(renderSong(s, queueOffset + i, renderOpts)))
  if (preserveCurrentIndex) highlightCurrentInList()
  scheduleInspect(listEl)
  return displayed
}

function setCollectionLoadingText(text) {
  const listEl = document.getElementById('mySongsList')
  if (!listEl) return
  listEl.innerHTML = `<div class="empty-state">${escapeHtml(text)}</div>`
}

async function fetchCollectionPage(pl, endpoint, page) {
  const res = await gmdFetchSmart(
    `/${endpoint}`,
    `id=${encodeURIComponent(pl.id)}&source=${encodeURIComponent(pl.source)}&page=${page}`,
  )
  if (!res.ok) {
    throw new Error(`第 ${page} 页加载失败（HTTP ${res.status}）`)
  }
  const html = await res.text()
  return {
    html,
    songs: parsePlaylistSongs(html),
    pagination: parsePagination(html),
  }
}

function inferPageSize(page1Songs, pagination) {
  if (page1Songs && page1Songs.length > 0) return page1Songs.length
  if (
    pagination &&
    pagination.inferred &&
    pagination.pageStart > 0 &&
    pagination.pageEnd >= pagination.pageStart
  ) {
    return pagination.pageEnd - pagination.pageStart + 1
  }
  return 30
}

// 拉取歌单/专辑全部分页（保留原始顺序与重复条目，最多 MAX_COLLECTION_PAGES 页）。
// 若任一页请求失败则抛错，避免把残缺数据误当作完整列表缓存。
async function fetchFullCollectionSongs(pl, endpoint, opts = {}) {
  const {
    cachedPages = null,
    isCancelled = () => false,
    onProgress = null,
  } = opts
  const pages = []

  const getPage = async (page) => {
    if (cachedPages && cachedPages.has(page)) return cachedPages.get(page)
    return fetchCollectionPage(pl, endpoint, page)
  }

  const first = await getPage(1)
  if (isCancelled()) return null
  pages[0] = first.songs
  const pageSize = inferPageSize(first.songs, first.pagination)
  let truncated = false
  let serverTotalPages = first.pagination && first.pagination.inferred ? first.pagination.totalPages : 0

  if (first.pagination && first.pagination.inferred) {
    const targetPages = Math.min(Math.max(1, first.pagination.totalPages), MAX_COLLECTION_PAGES)
    truncated = first.pagination.totalPages > MAX_COLLECTION_PAGES
    if (onProgress && targetPages > 1) onProgress(1, targetPages)

    if (targetPages > 1) {
      const remaining = []
      for (let p = 2; p <= targetPages; p++) remaining.push(p)
      let cursor = 0
      let completed = 1
      let failed = null
      const workerCount = Math.min(COLLECTION_FETCH_CONCURRENCY, remaining.length)

      const workers = Array.from({ length: workerCount }, async () => {
        while (!failed && !isCancelled()) {
          const idx = cursor++
          if (idx >= remaining.length) return
          const pageNum = remaining[idx]
          try {
            const pageData = await getPage(pageNum)
            if (isCancelled()) return
            pages[pageNum - 1] = pageData.songs
            completed++
            if (onProgress) onProgress(completed, targetPages)
          } catch (e) {
            failed = e instanceof Error ? e : new Error(String(e))
            return
          }
        }
      })
      await Promise.all(workers)
      if (isCancelled()) return null
      if (failed) throw failed
    }
  } else if (first.songs.length > 0) {
    let pageNum = 2
    while (pageNum <= MAX_COLLECTION_PAGES) {
      if (onProgress) onProgress(pageNum - 1, null)
      const pageData = await getPage(pageNum)
      if (isCancelled()) return null
      if (!pageData.songs.length) break
      pages[pageNum - 1] = pageData.songs
      if (pageNum === MAX_COLLECTION_PAGES && pageData.songs.length >= pageSize) {
        truncated = true
      }
      pageNum++
    }
    serverTotalPages = pages.length
  }

  const fullSongs = pages.flat()
  return {
    songs: fullSongs,
    pageSize: Math.max(1, pageSize),
    headerHtml: first.html,
    pagination: first.pagination,
    truncated,
    loadedPages: pages.length,
    serverTotalPages: serverTotalPages || pages.length,
  }
}

function renderCollectionSummary(total, page, totalPages, start, end, note = '') {
  const el = document.getElementById('mySongsSummary')
  if (!el) return
  const lines = [`<div style="font-size:14px;font-weight:600;">共 ${total} 首</div>`]
  if (totalPages > 1 || note) {
    const summary = `当前第 ${page} / ${totalPages} 页，显示 ${start} - ${end} / ${total}`
    lines.push(`<div class="page-summary" style="padding-top:0;">${escapeHtml(summary)}</div>`)
  }
  if (note) {
    lines.push(`<div class="page-summary" style="padding-top:0;">${escapeHtml(note)}</div>`)
  }
  el.innerHTML = lines.join('')
  el.style.display = 'block'
}

function renderCachedCollectionPage(page = 1, opts = {}) {
  if (!currentCollection || !Array.isArray(currentCollection.fullSongs)) return []
  const {
    order = currentCollection.effectiveOrder || readPlaylistSortOrder(),
    preserveCurrentIndex = false,
    scrollToTop = false,
  } = opts
  const normalizedOrder = normalizePlaylistSortOrder(order)
  const fullOrdered = sortPlaylistSongs(currentCollection.fullSongs, normalizedOrder)
  if (!fullOrdered.length) {
    hideCollectionPager()
    return []
  }
  const showPager = currentCollection.endpoint !== 'all_songs' && store.config.backendType !== 'api'
  const pageSize = showPager
    ? Math.max(1, currentCollection.pageSize || 30)
    : fullOrdered.length
  const totalPages = Math.max(1, Math.ceil(fullOrdered.length / pageSize))
  const safePage = Math.max(1, Math.min(page, totalPages))
  const sliceStart = (safePage - 1) * pageSize
  const pageItems = fullOrdered.slice(sliceStart, sliceStart + pageSize)

  currentCollection.currentPage = safePage
  currentCollection.effectiveOrder = normalizedOrder

  const listEl = document.getElementById('mySongsList')
  const rendered = renderCollectionSongs(pageItems, {
    ...(currentCollection.renderOpts || { showImport: currentCollection.showImport }),
    order: 'asc',
    queueSongs: fullOrdered,
    queueOffset: sliceStart,
    startIndex: 1,
    preserveCurrentIndex,
  })
  // renderCollectionSongs 按传入切片渲染，这里同步按钮与上下文为真实排序方向
  currentCollection.effectiveOrder = normalizedOrder
  updatePlaylistSortButton(normalizedOrder)

  if (showPager) {
    const note = currentCollection.truncated
      ? `歌单超过 ${MAX_COLLECTION_PAGES} 页上限，当前仅加载前 ${currentCollection.loadedPages} 页`
      : ''
    renderCollectionSummary(
      fullOrdered.length,
      safePage,
      totalPages,
      sliceStart + 1,
      sliceStart + pageItems.length,
      note,
    )
    renderCollectionPagination(
      { page: safePage, totalPages, inferred: true },
      (targetPage) => renderCachedCollectionPage(targetPage, { scrollToTop: true }),
    )
  }
  if (scrollToTop && listEl) listEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
  return rendered
}

export async function togglePlaylistSort() {
  const baseOrder = currentCollection && currentCollection.effectiveOrder
    ? currentCollection.effectiveOrder
    : readPlaylistSortOrder()
  const nextOrder = baseOrder === 'desc' ? 'asc' : 'desc'

  if (!currentCollection) {
    writePlaylistSortOrder(nextOrder)
    updatePlaylistSortButton(nextOrder)
    return nextOrder
  }

  const col = currentCollection
  const openToken = activeCollectionToken
  const sortToken = ++col.sortToken

  // 已有完整列表缓存（全量接口、榜单内存列表、单页歌单或已完成拉取的多页歌单）：直接零请求重排
  if (Array.isArray(col.fullSongs) && col.fullSongs.length) {
    writePlaylistSortOrder(nextOrder)
    col.effectiveOrder = nextOrder
    renderCachedCollectionPage(1, { order: nextOrder, preserveCurrentIndex: true })
    return nextOrder
  }

  // 未加载完分页的 gmd 歌单切回正序：直接切回当前页正序
  if (nextOrder === 'asc') {
    writePlaylistSortOrder('asc')
    col.effectiveOrder = 'asc'
    updatePlaylistSortButton('asc')
    if (Array.isArray(col.pageSongs) && col.pageSongs.length) {
      renderCollectionSongs(col.pageSongs, {
        ...(col.renderOpts || { showImport: col.showImport }),
        order: 'asc',
        preserveCurrentIndex: true,
      })
    }
    return 'asc'
  }

  // 多页 gmd 歌单切换到倒序：拉取全部分页后再做全局倒序
  const cachedPages = new Map()
  if (col.currentPage && col.currentPageHtml && Array.isArray(col.pageSongs)) {
    cachedPages.set(col.currentPage, {
      html: col.currentPageHtml,
      songs: col.pageSongs,
      pagination: col.currentPagination || parsePagination(col.currentPageHtml),
    })
  }
  const prevPageSongs = col.pageSongs
  const prevPageHtml = col.currentPageHtml
  const prevPagination = col.currentPagination
  const prevPage = col.currentPage || 1
  const prevQueue = store.queue
  const prevCurrentIndex = store.currentIndex
  const isCancelled = () =>
    openToken !== activeCollectionToken ||
    currentCollection !== col ||
    col.sortToken !== sortToken

  writePlaylistSortOrder('desc')
  updatePlaylistSortButton('desc')
  setCollectionLoadingText('正在加载全部歌曲以倒序显示…')
  hideCollectionPager()

  try {
    const full = await fetchFullCollectionSongs(col.pl, col.endpoint, {
      cachedPages,
      isCancelled,
      onProgress: (done, total) => {
        if (isCancelled()) return
        setCollectionLoadingText(
          total ? `正在加载全部歌曲（${done}/${total} 页）…` : `正在加载全部歌曲（已读 ${done} 页）…`,
        )
      },
    })
    if (!full || isCancelled()) return col.effectiveOrder || readPlaylistSortOrder()

    col.fullSongs = full.songs
    col.pageSize = full.pageSize
    col.truncated = full.truncated
    col.loadedPages = full.loadedPages
    col.effectiveOrder = 'desc'
    if (full.truncated) {
      showSnackbar(`歌单超过 ${MAX_COLLECTION_PAGES} 页上限，当前仅对前 ${full.loadedPages} 页倒序显示`)
    }
    renderCachedCollectionPage(1, { order: 'desc', preserveCurrentIndex: true })
    return 'desc'
  } catch (e) {
    if (isCancelled()) return col.effectiveOrder || readPlaylistSortOrder()
    col.fullSongs = null
    col.effectiveOrder = 'asc'
    writePlaylistSortOrder('asc')
    updatePlaylistSortButton('asc')
    const msg = e && e.message ? e.message : '网络异常'
    showSnackbar(`加载完整歌单失败（${msg}），已保留当前页显示`)
    if (Array.isArray(prevPageSongs) && prevPageSongs.length) {
      store.queue = prevQueue
      store.currentIndex = prevCurrentIndex
      renderCollectionSongs(prevPageSongs, {
        ...(col.renderOpts || { showImport: col.showImport }),
        order: 'asc',
        startIndex: prevPagination ? prevPagination.pageStart : 1,
        preserveCurrentIndex: true,
      })
      if (prevPageHtml) renderCollectionHeader(prevPageHtml)
      if (prevPagination) {
        renderCollectionPagination({ ...prevPagination, page: prevPage })
      }
    }
    return 'asc'
  }
}

export async function openCollection(pl, endpoint, showImport, page = 1) {
  const token = ++activeCollectionToken
  const isCancelled = () => token !== activeCollectionToken
  if (store.swappedSongs) store.swappedSongs.clear()
  store.songsBackToMyList = !!document
    .getElementById('tab-mylist')
    .classList.contains('active')
  const desiredOrder = readPlaylistSortOrder()
  currentCollection = {
    pl,
    endpoint,
    showImport,
    songs: [],
    pageSongs: [],
    fullSongs: null,
    pageSize: 30,
    truncated: false,
    loadedPages: 0,
    currentPage: page,
    currentPageHtml: '',
    currentPagination: null,
    effectiveOrder: desiredOrder,
    renderOpts: { showImport },
    sortToken: 0,
  }
  const col = currentCollection
  document.getElementById('myPlaylistView').style.display = 'none'
  document.getElementById('mySongsView').style.display = 'block'
  document.getElementById('mySongsTitle').textContent =
    pl.title || (endpoint === 'album' ? '专辑歌曲' : '歌单歌曲')
  updatePlaylistSortButton(desiredOrder)
  const listEl = document.getElementById('mySongsList')
  hideCollectionPager()
  hideCollectionHeader()
  listEl.innerHTML = '<div class="empty-state">加载中…</div>'
  const base = normalizeBaseUrl(store.config.baseUrl)
  if (!base) {
    listEl.innerHTML = '<div class="empty-state">未配置服务地址</div>'
    return
  }
  // go-music-api 模式：详情走插件后端 JSON（全量返回，无分页）
  if (store.config.backendType === 'api') {
    try {
      const r = await API.backendCollectionSongs(endpoint === 'album' ? 'album' : 'playlist', pl.id, pl.source)
      if (isCancelled()) return
      const songs = Array.isArray(r.items) ? r.items : []
      if (!songs.length) {
        listEl.innerHTML = `<div class="empty-state">该${endpoint === 'album' ? '专辑' : '歌单'}暂无歌曲</div>`
        return
      }
      col.fullSongs = songs
      col.pageSize = songs.length
      col.effectiveOrder = desiredOrder
      renderCachedCollectionPage(1, { order: desiredOrder })
    } catch (e) {
      if (isCancelled()) return
      listEl.innerHTML = `<div class="empty-state">加载失败: ${escapeHtml(e.message)}</div>`
    }
    return
  }
  try {
    const first = await fetchCollectionPage(pl, endpoint, page)
    if (isCancelled()) return
    const { html, songs, pagination } = first
    col.pageSongs = songs
    col.currentPage = pagination ? pagination.page : page
    col.currentPageHtml = html
    col.currentPagination = pagination
    renderCollectionHeader(html)
    if (!songs.length) {
      listEl.innerHTML = `<div class="empty-state">该${endpoint === 'album' ? '专辑' : '歌单'}暂无歌曲</div>`
      return
    }

    // 单页歌单直接缓存完整列表
    if (pagination && pagination.inferred && pagination.totalPages <= 1 && page === 1) {
      col.fullSongs = songs
      col.pageSize = Math.max(1, songs.length)
      col.effectiveOrder = desiredOrder
      renderCachedCollectionPage(1, { order: desiredOrder })
      return
    }

    // 已保存为倒序时自动拉取全部分页，直接渲染全局倒序
    if (desiredOrder === 'desc') {
      const cachedPages = new Map([[col.currentPage, first]])
      try {
        const full = await fetchFullCollectionSongs(pl, endpoint, {
          cachedPages,
          isCancelled,
          onProgress: (done, total) => {
            if (isCancelled()) return
            setCollectionLoadingText(
              total ? `正在加载全部歌曲（${done}/${total} 页）…` : `正在加载全部歌曲（已读 ${done} 页）…`,
            )
          },
        })
        if (!full || isCancelled()) return
        col.fullSongs = full.songs
        col.pageSize = full.pageSize
        col.truncated = full.truncated
        col.loadedPages = full.loadedPages
        col.effectiveOrder = 'desc'
        if (full.truncated) {
          showSnackbar(`歌单超过 ${MAX_COLLECTION_PAGES} 页上限，当前仅对前 ${full.loadedPages} 页倒序显示`)
        }
        renderCachedCollectionPage(page, { order: 'desc', scrollToTop: page > 1 })
        return
      } catch (e) {
        if (isCancelled()) return
        col.fullSongs = null
        col.effectiveOrder = 'asc'
        const msg = e && e.message ? e.message : '网络异常'
        showSnackbar(`加载完整歌单失败（${msg}），当前仅显示第 ${col.currentPage} 页原序`)
        renderCollectionSongs(songs, {
          showImport,
          order: 'asc',
          startIndex: pagination ? pagination.pageStart : 1,
        })
        renderCollectionPagination(pagination)
        return
      }
    }

    const start = pagination ? pagination.pageStart : 1
    col.effectiveOrder = 'asc'
    renderCollectionSongs(songs, { showImport, order: 'asc', startIndex: start })
    renderCollectionPagination(pagination)
    // 翻页后滚动回列表顶部，避免停留在上一页底部
    if (page > 1) listEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
  } catch (e) {
    if (isCancelled()) return
    listEl.innerHTML = `<div class="empty-state">加载失败: ${escapeHtml(e.message)}</div>`
  }
}

// 隐藏歌单/专辑详情翻页条
function hideCollectionPager() {
  const pager = document.getElementById('collectionPager')
  if (pager) pager.style.display = 'none'
}

// 隐藏歌单/专辑详情头部摘要
function hideCollectionHeader() {
  const el = document.getElementById('mySongsSummary')
  if (el) el.style.display = 'none'
}

// 渲染歌单/专辑详情头部摘要（对齐 go-music-dl 原生 .list-header）：
// 「共 X 首」+「当前第 x / x 页，显示 x - x / x」。
// 原生头部还含排序控件与导入按钮，那部分已由 overlay-bar 的「导入歌单」承担，
// 此处只补充歌曲数量与分页摘要，避免标题重复。
function renderCollectionHeader(html) {
  const el = document.getElementById('mySongsSummary')
  if (!el) return
  const h = parseCollectionHeader(html)
  if (!h) {
    el.style.display = 'none'
    return
  }
  const m = h.countText.match(/共\s*(\d+)\s*首/)
  const lines = []
  if (m) lines.push(`<div style="font-size:14px;font-weight:600;">共 ${m[1]} 首</div>`)
  if (h.summaryText)
    lines.push(`<div class="page-summary" style="padding-top:0;">${escapeHtml(h.summaryText)}</div>`)
  if (!lines.length) {
    el.style.display = 'none'
    return
  }
  el.innerHTML = lines.join('')
  el.style.display = 'block'
}

// 解析 /playlist、/album 返回的 .list-header（对齐 go-music-dl 原生 song_list 头部）：
// result-count（共 X 首所在文本）+ page-summary（分页摘要）
function parseCollectionHeader(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const header = doc.querySelector('.list-header')
  if (!header) return null
  const countEl = header.querySelector('.result-count')
  const countText = countEl ? countEl.textContent.replace(/\s+/g, ' ').trim() : ''
  const summaryEl = header.querySelector('.page-summary')
  const summaryText = summaryEl ? summaryEl.textContent.replace(/\s+/g, ' ').trim() : ''
  return { countText, summaryText }
}

// 渲染歌单/专辑详情翻页条（与搜索页分页 UI 一致）
function renderCollectionPagination(p, onPageChange = null) {
  const pager = document.getElementById('collectionPager')
  if (!pager) return
  // 解析不到分页摘要（inferred=false）：总页数未知，详情页仍允许翻下一页，
  // 避免多页歌单看不到后续（下一页为空时 openCollection 显示空态）；
  // 已解析到真实摘要且只有一页时则隐藏翻页条。
  const unknown = !p || p.inferred === false
  if (!p || p.totalPages <= 1) {
    if (!unknown) {
      hideCollectionPager()
      return
    }
  }
  const page = p ? p.page : 1
  const navigate = (targetPage) => {
    if (onPageChange) {
      onPageChange(targetPage)
      return
    }
    if (currentCollection) {
      openCollection(
        currentCollection.pl,
        currentCollection.endpoint,
        currentCollection.showImport,
        targetPage,
      )
    }
  }
  pager.innerHTML = ''
  const prev = document.createElement('button')
  prev.type = 'button'
  prev.className = 'ctrl-btn primary'
  prev.innerHTML = '‹ 上一页'
  prev.disabled = page <= 1
  prev.onclick = () => navigate(page - 1)

  const text = document.createElement('span')
  text.className = 'pagination-text'
  text.textContent = unknown ? `第 ${page} 页` : `第 ${page} / ${p.totalPages} 页`

  const next = document.createElement('button')
  next.type = 'button'
  next.className = 'ctrl-btn primary'
  next.innerHTML = '下一页 ›'
  next.disabled = unknown ? false : page >= p.totalPages
  next.onclick = () => navigate(page + 1)

  pager.appendChild(prev)
  pager.appendChild(text)
  pager.appendChild(next)
  pager.style.display = 'flex'
}

export async function openPlaylist(pl) {
  return openCollection(pl, 'playlist', true)
}

export async function openAlbum(pl) {
  return openCollection(pl, 'album', true)
}

// 打开一首不缺的「内存歌曲列表」视图（榜单歌曲等已一次性拿全的数据）：
// 不走加载请求，直接渲染；currentCollection 记为 all_songs 端点，
// 使「导入歌单」按钮把当前列表整批导入（loadAllCollectionSongs 对该端点直返内存数据）。
export function openSongsView(title, songs) {
  activeCollectionToken++
  if (store.swappedSongs) store.swappedSongs.clear()
  store.songsBackToMyList = !!document
    .getElementById('tab-mylist')
    .classList.contains('active')
  const list = Array.isArray(songs) ? songs : []
  const desiredOrder = readPlaylistSortOrder()
  const pl = { title, songs: list, id: '', source: '' }
  currentCollection = {
    pl,
    endpoint: 'all_songs',
    showImport: true,
    songs: [],
    pageSongs: [],
    fullSongs: list,
    pageSize: Math.max(1, list.length),
    truncated: false,
    loadedPages: 1,
    currentPage: 1,
    currentPageHtml: '',
    currentPagination: null,
    effectiveOrder: desiredOrder,
    renderOpts: { showImport: true },
    sortToken: 0,
  }
  document.getElementById('myPlaylistView').style.display = 'none'
  document.getElementById('mySongsView').style.display = 'block'
  document.getElementById('mySongsTitle').textContent = title || '歌曲列表'
  updatePlaylistSortButton(desiredOrder)
  const listEl = document.getElementById('mySongsList')
  hideCollectionPager()
  hideCollectionHeader()
  listEl.innerHTML = ''
  if (!list.length) {
    listEl.innerHTML = '<div class="empty-state">暂无歌曲</div>'
    return
  }
  renderCachedCollectionPage(1, { order: desiredOrder })
}

export function backToPlaylists() {
  activeCollectionToken++
  document.getElementById('mySongsView').style.display = 'none'
  if (store.songsBackToMyList) {
    document.getElementById('myPlaylistView').style.display = 'block'
  }
}

// 抓取歌单/专辑的全部歌曲（跨分页，最多 100 页防异常死循环），
// 复用详情页同款解析逻辑，供「整张导入」入口一次性拿到全量 songs。
async function loadAllCollectionSongs(pl, endpoint) {
  // all_songs：榜单等内存列表，歌曲已在 pl.songs，直接返回
  if (endpoint === 'all_songs') return pl.songs || []
  // go-music-api 模式：详情 JSON 全量返回（无分页），一次请求拿全
  if (store.config.backendType === 'api') {
    try {
      const r = await API.backendCollectionSongs(endpoint === 'album' ? 'album' : 'playlist', pl.id, pl.source)
      return Array.isArray(r.items) ? r.items : []
    } catch {
      return []
    }
  }
  const base = normalizeBaseUrl(store.config.baseUrl)
  if (!base) return []
  const all = []
  let page = 1
  for (let guard = 0; guard < 100; guard++) {
    const url =
      `${base}/${endpoint}?id=${encodeURIComponent(pl.id)}` +
      `&source=${encodeURIComponent(pl.source)}&page=${page}`
    let html
    try {
      const res = await gmdFetchSmart(
        `/${endpoint}`,
        `id=${encodeURIComponent(pl.id)}&source=${encodeURIComponent(pl.source)}&page=${page}`,
      )
      if (!res.ok) break
      html = await res.text()
    } catch (e) {
      break
    }
    const songs = parsePlaylistSongs(html)
    if (!songs.length) break
    all.push(...songs)
    const p = parsePagination(html)
    if (!p || !p.totalPages || p.page >= p.totalPages) break
    page++
  }
  return all
}

// 歌单详情页「导入歌单」入口：读取整张歌单（全部分页）后，
// 走 importCollectionAsPlaylist（已优化为抽样校验 + 一次性批量写），把整张歌单秒级导入。
export async function importEntireCollection() {
  if (!currentCollection) return
  const { pl, endpoint } = currentCollection
  try {
    showSnackbar('正在读取歌单全部歌曲…', true)
    const songs = await loadAllCollectionSongs(pl, endpoint)
    if (!songs.length) {
      showSnackbar('歌单没有可导入的歌曲')
      return
    }
    // importCollectionAsPlaylist 内部已管理导入锁，直接委托即可
    await importCollectionAsPlaylist(pl, songs)
  } catch (e) {
    showSnackbar(friendlyError(e, '导入失败'))
  }
}
