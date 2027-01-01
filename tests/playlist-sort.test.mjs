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

function sampleSongs(prefix = '', count = 3) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i + 1}`,
    source: 'netease',
    name: `Song ${prefix}${i + 1}`,
    artist: 'Artist',
    album: 'Album',
    cover: '',
    duration: 180 + i,
    extra: {},
  }))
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

test('togglePlaylistSort 切换顺序、同步播放队列与当前曲索引', () => {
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

  // 播放第 1 首（id=1），随后切换到倒序：currentIndex 应跟随该曲迁至 2
  listEl.children[0].onclick()
  assert.equal(store.currentIndex, 0)
  assert.equal(store.queue[store.currentIndex].id, '1')

  const detachedOldCard = listEl.children[0]
  assert.equal(togglePlaylistSort(), 'desc')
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

  // 点击倒序下第一项（id=3），上一首/下一首应沿倒序队列推进
  listEl.children[0].onclick()
  assert.equal(store.currentIndex, 0)
  assert.equal(store.queue[store.currentIndex].id, '3')
  nextSong()
  assert.equal(store.currentIndex, 1)
  assert.equal(store.queue[store.currentIndex].id, '2')
  prevSong()
  assert.equal(store.currentIndex, 0)
  assert.equal(store.queue[store.currentIndex].id, '3')

  // 切回正序后恢复原顺序并同步 currentIndex（id=3 -> 2）
  assert.equal(togglePlaylistSort(), 'asc')
  assert.deepEqual(store.queue.map((s) => s.id), ['1', '2', '3'])
  assert.equal(store.currentIndex, 2)
  assert.equal(store.queue[store.currentIndex].id, '3')
  assert.equal(sortBtn.getAttribute('aria-pressed'), 'false')
  assert.equal(sortBtn.classList.contains('is-desc'), false)
})

test('openCollection 翻页与重新打开保持已保存排序', async () => {
  resetState()
  store.config.baseUrl = 'http://127.0.0.1:8080'
  writePlaylistSortOrder('desc')

  const page1 = sampleSongs('p1-', 2)
  const page2 = sampleSongs('p2-', 2)
  globalThis.fetch = async (url) => {
    const html = String(url).includes('page=2')
      ? buildPlaylistHtml(page2, 2, 2, 3, 4, 4)
      : buildPlaylistHtml(page1, 1, 2, 1, 2, 4)
    return { ok: true, status: 200, text: async () => html }
  }

  const listEl = elements.get('mySongsList')
  await openCollection({ id: '100', source: 'netease', title: '分页歌单' }, 'playlist', true, 1)
  assert.deepEqual(store.queue.map((s) => s.id), ['p1-2', 'p1-1'])
  assert.deepEqual(listEl.children.map((card) => cardData.get(card).index), [0, 1])

  await openCollection({ id: '100', source: 'netease', title: '分页歌单' }, 'playlist', true, 2)
  assert.deepEqual(store.queue.map((s) => s.id), ['p2-2', 'p2-1'])
  assert.deepEqual(listEl.children.map((card) => cardData.get(card).index), [0, 1])

  assert.equal(togglePlaylistSort(), 'asc')
  assert.deepEqual(store.queue.map((s) => s.id), ['p2-1', 'p2-2'])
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
