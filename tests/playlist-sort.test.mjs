import { test } from 'node:test'
import assert from 'node:assert/strict'

function makeClassList(initial = []) {
  const set = new Set(initial)
  return {
    add(...names) { names.forEach((n) => set.add(n)) },
    remove(...names) { names.forEach((n) => set.delete(n)) },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false }
        set.add(name)
        return true
      }
      if (force) set.add(name)
      else set.delete(name)
      return !!force
    },
    contains(name) { return set.has(name) },
  }
}

function makeElement(tag = 'div', initialClasses = []) {
  const attrs = new Map()
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
    classList: makeClassList(initialClasses),
    style: {},
    children: [],
    textContent: '',
    title: '',
    src: '',
    disabled: false,
    offsetParent: {},
    isConnected: true,
    _innerHTML: '',
    get innerHTML() { return this._innerHTML },
    set innerHTML(val) {
      this._innerHTML = String(val)
      if (this._innerHTML === '') {
        this.children.forEach((child) => { child.isConnected = false })
        this.children = []
      }
    },
    appendChild(child) {
      child.isConnected = true
      this.children.push(child)
      return child
    },
    setAttribute(name, val) { attrs.set(name, String(val)) },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null },
    removeAttribute(name) { attrs.delete(name) },
    querySelector() { return null },
    querySelectorAll() { return [] },
    addEventListener() {},
    removeEventListener() {},
    scrollIntoView() {},
    load() {},
    pause() {},
    play() { return Promise.resolve() },
  }
  return el
}

const elements = new Map()
function registerEl(id, tag = 'div', classes = []) {
  const el = makeElement(tag, classes)
  elements.set(id, el)
  return el
}

function resetDom() {
  elements.clear()
  registerEl('tab-mylist', 'div', ['tab-content', 'active'])
  registerEl('myPlaylistView')
  registerEl('mySongsView')
  registerEl('mySongsTitle', 'h1')
  registerEl('mySongsSummary')
  registerEl('mySongsList')
  registerEl('collectionPager')
  registerEl('togglePlaylistSortBtn', 'button')
  registerEl('snackbar')
  registerEl('audio', 'audio')
  registerEl('pbTitle', 'span')
  registerEl('pbArtist', 'span')
  registerEl('pbCover', 'img')
  registerEl('pbBitrate', 'span')
  registerEl('pbLyric', 'div')
  registerEl('pbCurrent', 'span')
  registerEl('pbTotal', 'span')
  registerEl('pbFill', 'div')
  registerEl('pbThumb', 'div')
  registerEl('fpSongTitle', 'div')
  registerEl('fpSongArtist', 'div')
  registerEl('fpCoverImg', 'img')
  registerEl('fpBgImage', 'div')
  registerEl('fpCurrentTime', 'span')
  registerEl('fpTotalTime', 'span')
  registerEl('fpProgressFill', 'div')
  registerEl('fpProgressThumb', 'div')
  registerEl('fpLyricsContainer', 'div')
}

globalThis.localStorage = {
  _m: {},
  getItem(k) { return this._m[k] ?? null },
  setItem(k, v) { this._m[k] = String(v) },
  removeItem(k) { delete this._m[k] },
}

globalThis.document = {
  getElementById(id) { return elements.get(id) || null },
  createElement(tag) { return makeElement(tag) },
  querySelector() { return null },
  querySelectorAll(selector) {
    if (selector === '#browserList .song-row, #mySongsList .song-row') {
      return elements.get('mySongsList')?.children || []
    }
    return []
  },
  addEventListener() {},
  removeEventListener() {},
}

globalThis.window = {
  location: { origin: 'http://localhost', pathname: '/' },
  addEventListener() {},
}

globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  text: async () => '',
  json: async () => ({ valid: true, bitrate: '' }),
})

// 轻量 HTML 卡片解析器（仅覆盖 parsePlaylistSongs / parseCollectionHeader 所需结构）
globalThis.DOMParser = class {
  parseFromString(html) {
    const cards = []
    const re = /<div class="song-card"([^>]*)><\/div>/g
    let m
    while ((m = re.exec(html))) {
      const attrs = m[1]
      const dataset = {}
      const attrRe = /data-([a-z]+)="([^"]*)"/g
      let am
      while ((am = attrRe.exec(attrs))) {
        dataset[am[1]] = am[2]
      }
      cards.push({ dataset })
    }
    return {
      querySelectorAll(sel) { return sel === '.song-card' ? cards : [] },
      querySelector() { return null },
    }
  }
}

const { store, cardData } = await import('../static/js/state.js')
const { nextSong, prevSong } = await import('../static/js/player.js')
const { loadPlaybackSnapshot } = await import('../static/js/persist.js')
const { hideSnackbar } = await import('../static/js/util.js')
const { inspectCard } = await import('../static/js/songlist.js')
const {
  PLAYLIST_SORT_KEY,
  normalizePlaylistSortOrder,
  sortPlaylistSongs,
  readPlaylistSortOrder,
  writePlaylistSortOrder,
  openSongsView,
  openCollection,
  togglePlaylistSort,
} = await import('../static/js/playlists.js')

function makeSong(id, name = `Song ${id}`) {
  return {
    id: String(id),
    source: 'netease',
    name,
    artist: 'Artist',
    album: 'Album',
    cover: '',
    duration: 180,
    extra: {},
  }
}

function sampleSongs(prefix = '', count = 3) {
  return Array.from({ length: count }, (_, i) => makeSong(`${prefix}${i + 1}`))
}

function buildPlaylistHtml(songs, page, totalPages, pageStart, pageEnd, total) {
  const cards = songs
    .map(
      (s) =>
        `<div class="song-card" data-id="${s.id}" data-source="${s.source}" data-name="${s.name}" data-artist="${s.artist}" data-album="${s.album}" data-cover="" data-duration="${s.duration}"></div>`,
    )
    .join('')
  return `${cards}<div class="page-summary">当前第 ${page} / ${totalPages} 页，显示 ${pageStart} - ${pageEnd} / ${total}</div>`
}

function resetState() {
  hideSnackbar()
  localStorage._m = {}
  resetDom()
  store.config.baseUrl = ''
  store.config.backendType = 'gmd'
  store.queue = []
  store.currentIndex = -1
  store.selectMode = false
  store.cast.connected = false
  store.castHooks = null
}

function parsePageParam(url) {
  const m = String(url).match(/[?&]page=(\d+)/)
  return m ? Number(m[1]) : 1
}

function createThreePageServer() {
  const pages = {
    1: [makeSong('1'), makeSong('2')],
    2: [makeSong('3'), makeSong('4')],
    3: [makeSong('5')],
  }
  const calls = []
  return {
    calls,
    handler: async (url) => {
      if (!String(url).includes('/playlist?')) {
        return {
          ok: true,
          status: 200,
          text: async () => '',
          json: async () => ({ items: [], valid: true, bitrate: '' }),
        }
      }
      const page = parsePageParam(url)
      calls.push(page)
      const items = pages[page] || []
      const start = (page - 1) * 2 + 1
      const end = start + items.length - 1
      return {
        ok: true,
        status: 200,
        text: async () => buildPlaylistHtml(items, page, 3, start, end, 5),
      }
    },
  }
}

test('sortPlaylistSongs 返回新数组且不修改原数组', () => {
  const original = sampleSongs('', 3)
  const snapshotIds = original.map((s) => s.id)

  const asc = sortPlaylistSongs(original, 'asc')
  assert.deepEqual(asc.map((s) => s.id), ['1', '2', '3'])
  assert.notEqual(asc, original)

  const desc = sortPlaylistSongs(original, 'desc')
  assert.deepEqual(desc.map((s) => s.id), ['3', '2', '1'])
  assert.notEqual(desc, original)
  assert.deepEqual(original.map((s) => s.id), snapshotIds)

  const restored = sortPlaylistSongs(original, 'asc')
  assert.deepEqual(restored.map((s) => s.id), snapshotIds)

  assert.deepEqual(sortPlaylistSongs([], 'desc'), [])
  assert.deepEqual(sortPlaylistSongs(null, 'desc'), [])
  assert.equal(normalizePlaylistSortOrder('desc'), 'desc')
  assert.equal(normalizePlaylistSortOrder('asc'), 'asc')
  assert.equal(normalizePlaylistSortOrder('invalid'), 'asc')
})

test('readPlaylistSortOrder / writePlaylistSortOrder 持久化与异常兜底', () => {
  resetState()
  assert.equal(readPlaylistSortOrder(), 'asc')

  assert.equal(writePlaylistSortOrder('desc'), 'desc')
  assert.deepEqual(JSON.parse(localStorage.getItem(PLAYLIST_SORT_KEY)), { v: 1, order: 'desc' })
  assert.equal(readPlaylistSortOrder(), 'desc')

  assert.equal(writePlaylistSortOrder('asc'), 'asc')
  assert.equal(readPlaylistSortOrder(), 'asc')

  localStorage.setItem(PLAYLIST_SORT_KEY, '{bad json')
  assert.equal(readPlaylistSortOrder(), 'asc')

  localStorage.setItem(PLAYLIST_SORT_KEY, JSON.stringify({ v: 99, order: 'desc' }))
  assert.equal(readPlaylistSortOrder(), 'asc')

  localStorage.setItem(PLAYLIST_SORT_KEY, JSON.stringify({ v: 1, order: 'random' }))
  assert.equal(readPlaylistSortOrder(), 'asc')
})

test('openSongsView + togglePlaylistSort 切换顺序、同步队列与当前曲索引', async () => {
  resetState()
  const songs = sampleSongs('', 3)
  const listEl = elements.get('mySongsList')
  const sortBtn = elements.get('togglePlaylistSortBtn')

  openSongsView('测试歌单', songs)
  assert.deepEqual(store.queue.map((s) => s.id), ['1', '2', '3'])
  assert.deepEqual(listEl.children.map((card) => cardData.get(card).song.id), ['1', '2', '3'])
  assert.deepEqual(listEl.children.map((card) => cardData.get(card).index), [0, 1, 2])
  assert.equal(sortBtn.getAttribute('aria-pressed'), 'false')
  assert.match(sortBtn.innerHTML, /正序/)

  // 播放第 1 首（id=1），切换到倒序后 currentIndex 应迁至 2
  listEl.children[0].onclick()
  assert.equal(store.currentIndex, 0)
  assert.equal(store.queue[store.currentIndex].id, '1')

  const detachedOldCard = listEl.children[0]
  assert.equal(await togglePlaylistSort(), 'desc')
  assert.equal(detachedOldCard.isConnected, false)
  assert.equal(readPlaylistSortOrder(), 'desc')
  assert.equal(sortBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(sortBtn.classList.contains('is-desc'), true)
  assert.match(sortBtn.innerHTML, /倒序/)

  assert.deepEqual(songs.map((s) => s.id), ['1', '2', '3'])
  assert.deepEqual(store.queue.map((s) => s.id), ['3', '2', '1'])
  assert.deepEqual(listEl.children.map((card) => cardData.get(card).song.id), ['3', '2', '1'])
  assert.deepEqual(listEl.children.map((card) => cardData.get(card).index), [0, 1, 2])
  assert.equal(store.currentIndex, 2)
  assert.equal(store.queue[store.currentIndex].id, '1')
  assert.equal(loadPlaybackSnapshot().currentIndex, 2)

  // 点击倒序下第一项（id=3），上一首/下一首沿倒序队列推进
  listEl.children[0].onclick()
  assert.equal(store.currentIndex, 0)
  nextSong()
  assert.equal(store.currentIndex, 1)
  assert.equal(store.queue[store.currentIndex].id, '2')
  prevSong()
  assert.equal(store.currentIndex, 0)
  assert.equal(store.queue[store.currentIndex].id, '3')

  // 切回正序后恢复原顺序并同步 currentIndex（id=3 -> 2）
  assert.equal(await togglePlaylistSort(), 'asc')
  assert.deepEqual(store.queue.map((s) => s.id), ['1', '2', '3'])
  assert.equal(store.currentIndex, 2)
  assert.equal(sortBtn.getAttribute('aria-pressed'), 'false')
  assert.equal(sortBtn.classList.contains('is-desc'), false)
})

test('多页 gmd 歌单切至倒序时拉取全部分页并全局倒序，翻页与切回正序均复用缓存', async () => {
  resetState()
  store.config.baseUrl = 'http://127.0.0.1:8080'
  const server = createThreePageServer()
  globalThis.fetch = server.handler

  const listEl = elements.get('mySongsList')
  const pagerEl = elements.get('collectionPager')
  const summaryEl = elements.get('mySongsSummary')

  await openCollection({ id: '200', source: 'netease', title: '三页歌单' }, 'playlist', true, 1)
  assert.deepEqual(server.calls, [1])
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['1', '2'])
  assert.deepEqual(store.queue.map((s) => s.id), ['1', '2'])

  // 切换至倒序：复用第 1 页并拉取第 2、3 页，共 3 次请求
  assert.equal(await togglePlaylistSort(), 'desc')
  assert.deepEqual([...server.calls].sort(), [1, 2, 3])
  assert.equal(server.calls.length, 3)

  // 第 1 页显示 [5, 4]，完整播放队列为 [5, 4, 3, 2, 1]
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['5', '4'])
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).index), [0, 1])
  assert.deepEqual(store.queue.map((s) => s.id), ['5', '4', '3', '2', '1'])
  assert.match(summaryEl.innerHTML, /共 5 首/)
  assert.match(summaryEl.innerHTML, /当前第 1 \/ 3 页，显示 1 - 2 \/ 5/)

  // 点击第 1 首（id=5），下一首应跨页连续播放 4 -> 3 -> 2 -> 1
  listEl.children[0].onclick()
  assert.equal(store.currentIndex, 0)
  nextSong()
  assert.equal(store.queue[store.currentIndex].id, '4')
  nextSong()
  assert.equal(store.queue[store.currentIndex].id, '3')
  nextSong()
  assert.equal(store.queue[store.currentIndex].id, '2')
  nextSong()
  assert.equal(store.queue[store.currentIndex].id, '1')

  // 翻至第 2 页与第 3 页：零额外请求
  const fetchCountAfterDesc = server.calls.length
  pagerEl.children[2].onclick()
  assert.equal(server.calls.length, fetchCountAfterDesc)
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['3', '2'])
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).index), [2, 3])
  assert.match(summaryEl.innerHTML, /当前第 2 \/ 3 页，显示 3 - 4 \/ 5/)

  pagerEl.children[2].onclick()
  assert.equal(server.calls.length, fetchCountAfterDesc)
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['1'])
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).index), [4])
  assert.match(summaryEl.innerHTML, /当前第 3 \/ 3 页，显示 5 - 5 \/ 5/)

  // 切回正序：直接从缓存恢复第 1 页 [1, 2]，零额外请求
  assert.equal(await togglePlaylistSort(), 'asc')
  assert.equal(server.calls.length, fetchCountAfterDesc)
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['1', '2'])
  assert.deepEqual(store.queue.map((s) => s.id), ['1', '2', '3', '4', '5'])
  assert.equal(store.currentIndex, 0)
  assert.match(summaryEl.innerHTML, /当前第 1 \/ 3 页，显示 1 - 2 \/ 5/)
})

test('已保存倒序时重新打开多页歌单立即拉取全部分页并展示全局倒序', async () => {
  resetState()
  store.config.baseUrl = 'http://127.0.0.1:8080'
  writePlaylistSortOrder('desc')
  const server = createThreePageServer()
  globalThis.fetch = server.handler

  const listEl = elements.get('mySongsList')
  const sortBtn = elements.get('togglePlaylistSortBtn')
  await openCollection({ id: '201', source: 'netease', title: '重开歌单' }, 'playlist', true, 1)

  assert.deepEqual([...server.calls].sort(), [1, 2, 3])
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['5', '4'])
  assert.deepEqual(store.queue.map((s) => s.id), ['5', '4', '3', '2', '1'])
  assert.equal(sortBtn.getAttribute('aria-pressed'), 'true')
})

test('拉取全部分页期间切换歌单会丢弃过期响应，不覆盖新歌单', async () => {
  resetState()
  store.config.baseUrl = 'http://127.0.0.1:8080'
  writePlaylistSortOrder('desc')

  let resolveStalePage2
  const stalePage2Promise = new Promise((resolve) => { resolveStalePage2 = resolve })
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('id=A')) {
      if (u.includes('page=2')) return stalePage2Promise
      return {
        ok: true,
        status: 200,
        text: async () => buildPlaylistHtml([makeSong('a1'), makeSong('a2')], 1, 2, 1, 2, 4),
      }
    }
    return {
      ok: true,
      status: 200,
      text: async () => buildPlaylistHtml([makeSong('b1'), makeSong('b2')], 1, 1, 1, 2, 2),
    }
  }

  const openAPromise = openCollection({ id: 'A', source: 'netease', title: '歌单A' }, 'playlist', true, 1)
  await Promise.resolve()
  await Promise.resolve()

  await openCollection({ id: 'B', source: 'netease', title: '歌单B' }, 'playlist', true, 1)
  resolveStalePage2({
    ok: true,
    status: 200,
    text: async () => buildPlaylistHtml([makeSong('a3'), makeSong('a4')], 2, 2, 3, 4, 4),
  })
  await openAPromise

  const listEl = elements.get('mySongsList')
  assert.equal(elements.get('mySongsTitle').textContent, '歌单B')
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['b2', 'b1'])
  assert.deepEqual(store.queue.map((s) => s.id), ['b2', 'b1'])
})

test('后续分页失败时提示错误且不缓存残缺列表，重试可成功拉全', async () => {
  resetState()
  store.config.baseUrl = 'http://127.0.0.1:8080'
  let failPage2 = true
  const baseServer = createThreePageServer()
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (!u.includes('/playlist?')) {
      return {
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({ items: [], valid: true, bitrate: '' }),
      }
    }
    const page = parsePageParam(u)
    if (failPage2 && page === 2) {
      return { ok: false, status: 500, text: async () => 'err' }
    }
    return baseServer.handler(url)
  }

  const listEl = elements.get('mySongsList')
  const sortBtn = elements.get('togglePlaylistSortBtn')
  const sb = elements.get('snackbar')

  // 场景 1：已打开正序页后切倒序失败 -> 提示错误、保留第 1 页正序、不缓存残缺结果
  await openCollection({ id: '300', source: 'netease', title: '容错歌单' }, 'playlist', true, 1)
  assert.equal(await togglePlaylistSort(), 'asc')
  assert.match(sb.textContent, /加载完整歌单失败/)
  assert.match(sb.className, /error/)
  assert.equal(readPlaylistSortOrder(), 'asc')
  assert.equal(sortBtn.getAttribute('aria-pressed'), 'false')
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['1', '2'])

  // 恢复网络后再次点击倒序 -> 重新拉取完整 3 页并成功全局倒序
  failPage2 = false
  assert.equal(await togglePlaylistSort(), 'desc')
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['5', '4'])
  assert.deepEqual(store.queue.map((s) => s.id), ['5', '4', '3', '2', '1'])

  // 场景 2：已保存倒序时重新打开遇到第 2 页失败 -> 提示错误并展示第 1 页原序，保留偏好供重试
  failPage2 = true
  await openCollection({ id: '301', source: 'netease', title: '重开失败歌单' }, 'playlist', true, 1)
  assert.match(sb.textContent, /加载完整歌单失败/)
  assert.equal(readPlaylistSortOrder(), 'desc')
  assert.equal(sortBtn.getAttribute('aria-pressed'), 'false')
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['1', '2'])

  failPage2 = false
  assert.equal(await togglePlaylistSort(), 'desc')
  assert.deepEqual(listEl.children.map((c) => cardData.get(c).song.id), ['5', '4'])
  assert.deepEqual(store.queue.map((s) => s.id), ['5', '4', '3', '2', '1'])
  hideSnackbar()
})

test('全量倒序保留歌单中的重复曲目', async () => {
  resetState()
  store.config.baseUrl = 'http://127.0.0.1:8080'
  writePlaylistSortOrder('desc')
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (!u.includes('/playlist?')) {
      return {
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({ items: [], valid: true, bitrate: '' }),
      }
    }
    const page = parsePageParam(u)
    const items = page === 1
      ? [makeSong('dup'), makeSong('mid')]
      : [makeSong('dup'), makeSong('end')]
    const start = page === 1 ? 1 : 3
    return {
      ok: true,
      status: 200,
      text: async () => buildPlaylistHtml(items, page, 2, start, start + 1, 4),
    }
  }

  await openCollection({ id: '400', source: 'netease', title: '重复曲目' }, 'playlist', true, 1)
  assert.deepEqual(store.queue.map((s) => s.id), ['end', 'dup', 'mid', 'dup'])
})

test('inspectCard 跳过已从 DOM 移除的旧卡片，避免覆盖重排后的队列', async () => {
  resetState()
  store.config.baseUrl = 'http://127.0.0.1:8080'
  let called = 0
  globalThis.fetch = async () => {
    called++
    return { ok: true, status: 200, json: async () => ({ valid: true, bitrate: '' }) }
  }
  const detachedCard = makeElement('div')
  detachedCard.isConnected = false
  cardData.set(detachedCard, { song: sampleSongs('', 1)[0], index: 0 })
  await inspectCard(detachedCard, new Map())
  assert.equal(called, 0)
})
