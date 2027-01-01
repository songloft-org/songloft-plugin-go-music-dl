// app.js — 入口：初始化播放器/标签页、绑定事件、启动应用。
// 其余业务逻辑拆分到同目录的 ES Module 中，由 builder（esbuild）打包为单个 app.bundle.js。
import { store, MAX_AUDIO_RETRY, MAX_AUDIO_SWITCH } from './state.js'
import {
  getAudio,
  setPlayIcon,
  syncProgress,
  nextSong,
  togglePlay,
  prevSong,
  startAudio,
  restoreLastPlayback,
} from './player.js'
import { initPlaybackPersist } from './persist.js'
import { initCast } from './cast.js'
import {
  openFullscreenPlayer,
  closeFullscreenPlayer,
  bindSeek,
  initVolumeControl,
} from './fullscreen.js'
import { testConnection, switchSource } from './api.js'
import { applySwitchedSong } from './songlist.js'
import { showSnackbar, hideSnackbar } from './util.js'
import {
  loadConfig,
  saveConfig,
  setAllSources,
  autoFillServerHost,
  runDiagnostics,
  clearGmdAuthPass,
} from './config.js'
import { initQrLogin } from './qrlogin.js'
import {
  openSyncPanel,
  closeSyncPanel,
  selectAllSync,
  selectUnsyncedSync,
  runSync,
} from './syncPanel.js'
import {
  doSearch,
  loadRecommend,
  showBrowserHome,
  backToBrowserHome,
} from './search.js'
import {
  loadUserPlaylists,
  backToPlaylists,
  importEntireCollection,
  togglePlaylistSort,
  updatePlaylistSortButton,
} from './playlists.js'
import {
  loadDiscoverRecommend,
  loadDiscoverCategories,
  loadDiscoverToplists,
} from './discover.js'
import {
  openImportPanel,
  closeImportPanel,
  importToLibrary,
  importToPlaylist,
  createNewPlaylist,
  closeNewPlaylistDialog,
  confirmNewPlaylist,
  setSelectMode,
  updateBatchBar,
  openImportPanelForBatch,
} from './imports.js'

function initTabs() {
  document.querySelectorAll('.tab-item').forEach((tab) => {
    tab.onclick = () => {
      // 切换 tab 时收起歌单详情全屏浮层，并把歌单列表视图恢复可见。
      // 否则若此前从「搜索」页进入详情（songsBackToMyList=false），backToPlaylists 不会恢复
      // myPlaylistView，回到「我的歌单」时列表视图仍为 display:none → 整页白屏（只能刷新）。
      document.getElementById('mySongsView').style.display = 'none'
      document.getElementById('myPlaylistView').style.display = 'block'
      document
        .querySelectorAll('.tab-item')
        .forEach((t) => t.classList.remove('active'))
      document
        .querySelectorAll('.tab-content')
        .forEach((c) => c.classList.remove('active'))
      tab.classList.add('active')
      document
        .getElementById('tab-' + tab.dataset.tab)
        .classList.add('active')
      if (tab.dataset.tab === 'mylist' && !store.myListLoaded) loadUserPlaylists()
      if (tab.dataset.tab === 'discover' && !store.discoverRecommendLoaded)
        loadDiscoverRecommend()
      if (tab.dataset.tab === 'browser') showBrowserHome()
    }
  })
}

function initPlayer() {
  const audio = getAudio()
  audio.addEventListener('loadedmetadata', () => {
    // 加载成功：若此前显示「重试/换源中」的进行态提示（含 spinner），清除它
    const sb = document.getElementById('snackbar')
    if (sb && sb.querySelector('.snackbar-spinner')) hideSnackbar()
    store.audioRetry = 0
    syncProgress()
  })
  audio.addEventListener('timeupdate', syncProgress)
  audio.addEventListener('play', () => setPlayIcon(true))
  audio.addEventListener('pause', () => setPlayIcon(false))
  audio.addEventListener('ended', nextSong)
  audio.addEventListener('error', async () => {
    const song = store.queue[store.currentIndex]
    if (!song || store.audioSwitching) return
    // 先原样重试（处理偶发网络抖动）
    if (store.audioRetry < MAX_AUDIO_RETRY) {
      store.audioRetry++
      showSnackbar(`加载失败，正在重试 (${store.audioRetry}/${MAX_AUDIO_RETRY})…`, true)
      setTimeout(() => startAudio(song, store.audioRetry), 700 * store.audioRetry)
      return
    }
    // 原样重试仍失败 → 自动换源再播（增强体验，无需用户手动操作）
    if (store.audioSwitchRetry < MAX_AUDIO_SWITCH) {
      store.audioSwitching = true
      store.audioSwitchRetry++
      showSnackbar(
        `当前音源不可播放，正在自动换源 (${store.audioSwitchRetry}/${MAX_AUDIO_SWITCH})…`,
        true,
      )
      try {
        const alt = await switchSource(song, { current: song.source })
        if (alt && typeof alt === 'object') {
          store.queue[store.currentIndex] = alt
          const card = document.querySelectorAll('#browserList .song-row')[
            store.currentIndex
          ]
          if (card) applySwitchedSong(card, alt)
          store.audioRetry = 0
          startAudio(alt, 0)
          return
        }
      } catch (e) {
        /* 换源异常，落到最终提示 */
      } finally {
        store.audioSwitching = false
      }
    }
    showSnackbar('播放失败：已尝试换源仍无法播放，可换一首或稍后重试。')
  })

  document.getElementById('pbPlayBtn').onclick = togglePlay
  document.getElementById('fpPlayBtn').onclick = togglePlay
  document.getElementById('fpPrevBtn').onclick = prevSong
  document.getElementById('fpNextBtn').onclick = nextSong

  bindSeek('pbTrack')
  bindSeek('fpProgressTrack')
  initVolumeControl()
  // 播放进度节流持久化 + 页面收尾（刷新/隐藏）flush
  initPlaybackPersist(audio)

  // 供 index.html 内联 onclick 调用
  window.openFullscreenPlayer = openFullscreenPlayer
  window.closeFullscreenPlayer = closeFullscreenPlayer
  window.openImportPanel = openImportPanel
  window.closeImportPanel = closeImportPanel
  window.importToLibrary = importToLibrary
  window.importToPlaylist = importToPlaylist
  window.createNewPlaylist = createNewPlaylist
  window.closeNewPlaylistDialog = closeNewPlaylistDialog
  window.confirmNewPlaylist = confirmNewPlaylist
  // 歌单同步面板（内联 onclick：backdrop 关闭）
  window.openSyncPanel = openSyncPanel
  window.closeSyncPanel = closeSyncPanel
}

document.addEventListener('DOMContentLoaded', () => {
  initTabs()
  initPlayer()
  // 投放到音箱：恢复连接选择、注册播放传输钩子、绑定音箱按钮（须先于任何播放交互）
  initCast()
  // 配置加载后再恢复上次播放（封面代理 URL 依赖 store.config.baseUrl），
  // 恢复为暂停态：迷你条显示上次歌曲与进度，点播放续播，不自动出声
  loadConfig()
    .then(() => {
      // go-music-api 后端无榜单能力：隐藏发现页「排行榜」子入口（gmd 模式不受影响）
      if (store.config.backendType === 'api') {
        const tlBtn = document.querySelector('#discoverSubSwitch [data-sub=toplists]')
        if (tlBtn) tlBtn.style.display = 'none'
      }
      restoreLastPlayback()
      showBrowserHome()
    })
    .catch(() => showBrowserHome())
  document.getElementById('searchBtn').onclick = () => doSearch()
  document
    .getElementById('searchInput')
    .addEventListener('keydown', (e) => {
      if (e.key === 'Enter') doSearch()
    })
  // 搜索框「单曲 / 歌单 / 专辑」分段切换
  document.getElementById('searchTypeSwitch').querySelectorAll('.mylist-cat').forEach((btn) => {
    btn.onclick = () => {
      document
        .getElementById('searchTypeSwitch')
        .querySelectorAll('.mylist-cat')
        .forEach((b) => b.classList.remove('active'))
      btn.classList.add('active')
      store.currentSearchType = btn.dataset.type || 'song'
    }
  })
  // 保存配置：三个设置分组卡片各有一个保存按钮，统一走 saveConfig()（读取全部输入框）
  document.querySelectorAll('.save-config-btn').forEach((btn) => {
    btn.onclick = saveConfig
  })
  // 自动填充对外可达地址：只填不存，阻止冒泡避免误触发保存（本页其他按钮多为「即点即存」交互）
  const afBtn = document.getElementById('autoFillServerHostBtn')
  if (afBtn) {
    afBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      autoFillServerHost()
    })
  }
  document.getElementById('testConnBtn').onclick = testConnection
  const diagBtn = document.getElementById('diagnoseBtn')
  if (diagBtn) diagBtn.onclick = runDiagnostics
  const clearPassBtn = document.getElementById('clearGmdAuthPassBtn')
  if (clearPassBtn) clearPassBtn.onclick = clearGmdAuthPass
  // 全选 / 清空：切换勾选后立即保存，免去再点「保存配置」
  document.getElementById('selectAllSourcesBtn').onclick = () => { setAllSources(true); saveConfig() }
  document.getElementById('clearAllSourcesBtn').onclick = () => { setAllSources(false); saveConfig() }
  // 单个音源勾选变动也即时保存
  document.getElementById('configSources').addEventListener('change', () => saveConfig())
  // 默认音质下拉改动即时保存（与其他设置项一致），保存后同步 currentQuality 立即生效
  const dq = document.getElementById('configDefaultQuality')
  if (dq) dq.addEventListener('change', () => {
    store.config.defaultQuality = dq.value
    store.currentQuality = dq.value
    saveConfig()
  })
  // 头部「刷新」：按当前激活的 tab 刷新对应内容（统一入口，避免与卡片内刷新按钮重复）
  document.getElementById('refreshBtn').onclick = () => {
    const activeTab = document.querySelector('.tab-item.active')
    const tab = activeTab && activeTab.dataset.tab
    if (tab === 'browser') {
      if (document.getElementById('recommendCard').style.display !== 'none') {
        store.recommendLoaded = false
        loadRecommend()
      } else if (document.getElementById('searchInput').value.trim()) {
        // 搜索结果视图且搜索框有关键词：重新搜索
        doSearch()
      } else {
        // 搜索结果视图但搜索框已清空：收起结果、回到推荐首页，避免点刷新无反应
        // （showBrowserHome 在结果视图下会直接 return，故用 backToBrowserHome）
        backToBrowserHome()
      }
    } else if (tab === 'discover') {
      const subBtn = document.querySelector('#discoverSubSwitch .mylist-cat.active')
      const sub = subBtn && subBtn.dataset.sub
      if (sub === 'categories') loadDiscoverCategories()
      else if (sub === 'toplists') {
        store.discoverToplistsLoaded = false
        loadDiscoverToplists()
      } else loadDiscoverRecommend()
    } else if (tab === 'mylist') {
      loadUserPlaylists()
    } else if (tab === 'config') {
      loadConfig()
    }
  }
  // 发现页：每日推荐 / 分类歌单 / 排行榜 子切换
  const discoverSub = document.getElementById('discoverSubSwitch')
  if (discoverSub) {
    discoverSub.querySelectorAll('.mylist-cat').forEach((btn) => {
      btn.onclick = () => {
        discoverSub
          .querySelectorAll('.mylist-cat')
          .forEach((b) => b.classList.remove('active'))
        btn.classList.add('active')
        const sub = btn.dataset.sub
        document.getElementById('discoverRecommendSection').style.display =
          sub === 'recommend' ? 'block' : 'none'
        document.getElementById('discoverCategoriesSection').style.display =
          sub === 'categories' ? 'block' : 'none'
        document.getElementById('discoverToplistsSection').style.display =
          sub === 'toplists' ? 'block' : 'none'
        if (sub === 'recommend' && !store.discoverRecommendLoaded)
          loadDiscoverRecommend()
        if (sub === 'categories' && !store.discoverCatsLoaded)
          loadDiscoverCategories()
        if (sub === 'toplists' && !store.discoverToplistsLoaded)
          loadDiscoverToplists()
      }
    })
  }
  initQrLogin()
  // 设置页：服务连接 / 音源与音质 / 账号登录 / 网络进阶 二级分类切换（显隐分组卡片，保存逻辑不变）
  const configSub = document.getElementById('configSubSwitch')
  if (configSub) {
    const sections = {
      connection: document.getElementById('configConnectionSection'),
      sources: document.getElementById('configSourcesSection'),
      login: document.getElementById('configLoginSection'),
      advanced: document.getElementById('configAdvancedSection'),
    }
    configSub.querySelectorAll('.mylist-cat').forEach((btn) => {
      btn.onclick = () => {
        configSub
          .querySelectorAll('.mylist-cat')
          .forEach((b) => b.classList.remove('active'))
        btn.classList.add('active')
        const key = btn.dataset.cfg
        Object.keys(sections).forEach((k) => {
          if (sections[k]) sections[k].style.display = k === key ? 'block' : 'none'
        })
      }
    })
  }
  document.getElementById('backToPlaylistsBtn').onclick = backToPlaylists
  // 歌单同步面板：入口按钮 + 面板内快捷选择/开始同步
  const syncEntryBtn = document.getElementById('openSyncPanelBtn')
  if (syncEntryBtn) syncEntryBtn.onclick = openSyncPanel
  const syncSelAllBtn = document.getElementById('syncSelAllBtn')
  if (syncSelAllBtn) syncSelAllBtn.onclick = selectAllSync
  const syncSelUnsyncedBtn = document.getElementById('syncSelUnsyncedBtn')
  if (syncSelUnsyncedBtn) syncSelUnsyncedBtn.onclick = selectUnsyncedSync
  const syncRunBtn = document.getElementById('syncRunBtn')
  if (syncRunBtn) syncRunBtn.onclick = runSync
  const syncCloseBtn = document.getElementById('syncCloseBtn')
  if (syncCloseBtn) syncCloseBtn.onclick = closeSyncPanel
  // 歌单详情页排序切换（正序 / 倒序，偏好持久化至 localStorage）
  const sortToggleBtn = document.getElementById('togglePlaylistSortBtn')
  if (sortToggleBtn) {
    updatePlaylistSortButton()
    sortToggleBtn.onclick = togglePlaylistSort
  }
  // 歌单详情页「导入歌单」：整张歌单一次性批量导入（秒级，替代逐首串行）
  const importCollectionBtn = document.getElementById('importCollectionBtn')
  if (importCollectionBtn) importCollectionBtn.onclick = importEntireCollection
  // 搜索结果页「返回首页」：回到每日推荐，无需刷新整页
  document.getElementById('backToHomeBtn').onclick = backToBrowserHome
  const confirmNewPlaylistBtn = document.getElementById('confirmNewPlaylist')
  if (confirmNewPlaylistBtn) confirmNewPlaylistBtn.onclick = confirmNewPlaylist
  // 批量多选：切换多选模式 + 底部批量操作栏
  const batchToggleBtn = document.getElementById('batchToggleBtn')
  if (batchToggleBtn) batchToggleBtn.onclick = () => setSelectMode(!store.selectMode)
  const batchToLibraryBtn = document.getElementById('batchToLibraryBtn')
  if (batchToLibraryBtn) batchToLibraryBtn.onclick = () => {
    if (!store.selectedSongs.size) return
    store.batchImport = true
    store.batchList = [...store.selectedSongs.values()]
    importToLibrary()
  }
  const batchToPlaylistBtn = document.getElementById('batchToPlaylistBtn')
  if (batchToPlaylistBtn) batchToPlaylistBtn.onclick = () => openImportPanelForBatch()
  const batchClearBtn = document.getElementById('batchClearBtn')
  if (batchClearBtn) batchClearBtn.onclick = () => {
    store.selectedSongs.clear()
    updateBatchBar()
  }
})
