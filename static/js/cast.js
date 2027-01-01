// cast.js — 投放到 MIoT 音箱
// 通过跨插件 HTTP（宿主同源 /api/v1/jsplugin/miot/mina/*）复用 miot 插件的控制面：
// 设备列表 / play-url / pause / resume / stop / volume / status。
// 交互遵循蓝牙隐喻：连接后所有播放转由音箱发声，断开时从音箱进度无缝回本地。
// 已知限制（v1，见可行性分析）：
//   1) MiNA 云端无 seek 命令 → 投放时禁用拖动进度（fullscreen.js 拦截）；
//   2) /mina/status 无曲目标识 → 语音打断/他人投放无法检测，UI 可能失真；
//   3) 音箱必须能直连宿主（直链由后端 /cast/stream-url 做 host 推导，失败则降级提示）。
import { store } from './state.js'
import { fmtTime, showSnackbar, escapeHtml } from './util.js'
import { API, hostPluginFetch } from './api.js'
import {
  getAudio,
  setPlayIcon,
  setBar,
  startAudio,
  updateNowPlaying,
  nextSong,
  resetNowPlayingUI,
} from './player.js'
import { highlightLyric } from './lyrics.js'
import { readStoredJson, writeStoredJson, clearPlaybackState } from './persist.js'

const CAST_KEY = 'gmd-cast-state'
const MIOT_BASE = '/api/v1/jsplugin/miot/mina'
const MIOT_API_BASE = '/api/v1/jsplugin/miot/api'
const GROUP_CACHE_TTL_MS = 60_000
const POLL_MS = 1500 // miot /mina/status 底层有 5s 缓存 + 位置外推，1.5s 轮询即够
// play-url 或 resume 下发后的保护窗口；期间忽略瞬态 paused/unknown/stopped，避免误判
const PLAY_CONFIRM_MS = 8000
// 同曲播放请求短防抖窗口（覆盖双击/触控重复触发）
const PLAY_DEDUPE_MS = 800
// 保护窗口结束后，需跨过 miot 5s 状态缓存窗口再次确认 paused 且进度未前进，才采信设备已暂停
const PAUSED_CONFIRM_MS = 6000

// 投放会话状态（不持久化；持久化的只有连接选择）
const cast = {
  playing: false, // 我方最后一次指令期望的播放态
  awaitingPlay: false, // play-url/resume 已下发，等待 status 确认
  playDispatched: false, // 当前播放请求是否已发出 miot 指令（取链阶段为 false）
  issuedAt: 0,
  pausedAt: 0, // 最近一次我方成功发送 pause 的时间戳
  pausedSince: 0, // 保护窗口后首次观测到 paused 的时间戳
  pausedSamplePos: null, // pausedSince 时刻的设备上报进度
  progressAnchorPos: 0, // 单调外推基准进度（秒）
  progressAnchorAt: 0, // 单调外推基准时间戳（0 表示不外推）
  lastVolume: null, // 最近一次已知的音箱音量（静音恢复用）
  muted: false,
}
let pollTimer = null
let pollInFlight = false
let playSeq = 0 // 单调递增控制序号：使被新指令取代的取链/下发/轮询自动失效
let playInFlightKey = ''
let toggleInFlight = false
let lastPlayKey = ''
let lastPlayAt = 0
let groupPeersCache = { key: '', fetchedAt: 0, peers: [] }

function resetGroupCache() {
  groupPeersCache = { key: '', fetchedAt: 0, peers: [] }
}

function castSongKey(song) {
  if (!song) return ''
  if (
    song.source != null &&
    song.id != null &&
    (song.source !== '' || song.id !== '')
  ) {
    return `${song.source}__${song.id}`
  }
  return `${song.name || ''}__${song.artist || ''}`
}

function resetPollTracking(anchorPos = 0, anchorAt = 0) {
  cast.pausedSince = 0
  cast.pausedSamplePos = null
  cast.progressAnchorPos = Math.max(0, Number(anchorPos) || 0)
  cast.progressAnchorAt = anchorAt
}

function extrapolatedPosition(now) {
  if (!cast.progressAnchorAt) return cast.progressAnchorPos
  const elapsed = Math.max(0, (now - cast.progressAnchorAt) / 1000)
  return cast.progressAnchorPos + elapsed
}

function currentSongDuration() {
  const song = store.queue[store.currentIndex]
  return Number(song && song.duration) || 0
}

// ---------- 连接选择持久化（gmd- 前缀键名，所有插件与宿主同源共享 localStorage） ----------

function persistCastState() {
  writeStoredJson(CAST_KEY, { v: 1, ...store.cast })
}

// ---------- miot 调用 ----------

async function miotPost(action, body) {
  try {
    const j = await hostPluginFetch(`${MIOT_BASE}/${action}`, {
      method: 'POST',
      body: JSON.stringify(body),
    })
    return !!(j && j.success)
  } catch {
    return false
  }
}

async function fetchStatusFor(accountId, deviceId) {
  try {
    const q =
      `account_id=${encodeURIComponent(accountId)}` +
      `&device_id=${encodeURIComponent(deviceId)}`
    const j = await hostPluginFetch(`${MIOT_BASE}/status?${q}`)
    return j && j.success ? j.data : null
  } catch {
    return null
  }
}

// 查一次主音箱物理状态（含缓存 + 位置外推）；失败返回 null（按 miot 集成指南：保持轮询不销毁上下文）
function fetchStatusOnce() {
  return fetchStatusFor(store.cast.accountId, store.cast.deviceId)
}

async function getGroupPeers(accountId, deviceId) {
  const key = `${accountId}__${deviceId}`
  const now = Date.now()
  if (
    groupPeersCache.key === key &&
    groupPeersCache.fetchedAt > 0 &&
    now - groupPeersCache.fetchedAt < GROUP_CACHE_TTL_MS
  ) {
    return groupPeersCache.peers
  }
  const peerMap = new Map()
  try {
    const j = await hostPluginFetch(`${MIOT_API_BASE}/groups`)
    const groups = j && j.success && Array.isArray(j.data) ? j.data : []
    for (const g of groups) {
      const members = g && Array.isArray(g.members) ? g.members : []
      const matched = members.some(
        (m) => m && m.account_id === accountId && m.device_id === deviceId,
      )
      if (!matched) continue
      for (const m of members) {
        if (!m || !m.account_id || !m.device_id) continue
        const mKey = `${m.account_id}__${m.device_id}`
        if (mKey === key || peerMap.has(mKey)) continue
        peerMap.set(mKey, { accountId: m.account_id, deviceId: m.device_id })
      }
    }
  } catch {
    // 分组接口不可用时退化为单设备轮询
  }
  const peers = [...peerMap.values()]
  if (store.cast.accountId === accountId && store.cast.deviceId === deviceId) {
    groupPeersCache = { key, fetchedAt: now, peers }
  }
  return peers
}

function fuseGroupStatuses(primary, peerResults) {
  const samples = []
  if (primary) samples.push(primary)
  for (const st of peerResults) {
    if (st) samples.push(st)
  }
  if (!samples.length) return null

  const numPos = (d) =>
    d && d.position != null && Number.isFinite(Number(d.position))
      ? Number(d.position)
      : null
  const maxPosOf = (list) => {
    let best = null
    for (const d of list) {
      const p = numPos(d)
      if (p != null && (best == null || p > best)) best = p
    }
    return best
  }

  let volume = null
  if (
    primary &&
    primary.volume != null &&
    Number.isFinite(Number(primary.volume))
  ) {
    volume = Number(primary.volume)
  } else {
    for (const d of samples) {
      if (d.volume != null && Number.isFinite(Number(d.volume))) {
        volume = Number(d.volume)
        break
      }
    }
  }

  const playing = samples.filter((d) => d.state === 'playing')
  const paused = samples.filter((d) => d.state === 'paused')
  const allStopped = samples.every((d) => d.state === 'stopped')

  let state = 'unknown'
  let position = null
  if (playing.length) {
    state = 'playing'
    position = maxPosOf(playing)
  } else if (paused.length) {
    state = 'paused'
    position = maxPosOf(paused)
  } else if (allStopped) {
    state = 'stopped'
    position = maxPosOf(samples)
  } else {
    position = maxPosOf(samples)
  }

  const out = { state, is_playing: state === 'playing' }
  if (position != null) out.position = position
  if (volume != null) out.volume = volume
  return out
}

// 优先查主音箱；仅当主音箱未报告 playing 且属于音箱组时，再补查同组成员并融合状态
async function fetchFusedStatus() {
  const { accountId, deviceId } = store.cast
  const primary = await fetchStatusFor(accountId, deviceId)
  if (primary && primary.state === 'playing') return primary
  if (
    !store.cast.connected ||
    store.cast.accountId !== accountId ||
    store.cast.deviceId !== deviceId
  ) {
    return primary
  }
  const peers = await getGroupPeers(accountId, deviceId)
  if (!peers.length) return primary
  if (
    !store.cast.connected ||
    store.cast.accountId !== accountId ||
    store.cast.deviceId !== deviceId
  ) {
    return primary
  }
  const peerResults = await Promise.all(
    peers.map((p) => fetchStatusFor(p.accountId, p.deviceId)),
  )
  return fuseGroupStatuses(primary, peerResults)
}

// ---------- 设备列表 ----------

// 归一化 GET /mina/devices：
// { success, data: [{ account_id, account_name?, last_selected_device_id?, devices: [DeviceInfo] }] }
// DeviceInfo 关键字段：deviceID / name / alias / model / presence
function normalizeDevices(payload) {
  const data = (payload && payload.data) || []
  const out = []
  for (const acc of Array.isArray(data) ? data : []) {
    if (!acc || !acc.account_id) continue
    const accountName = acc.account_name || acc.account_id
    for (const dev of Array.isArray(acc.devices) ? acc.devices : []) {
      if (!dev || !dev.deviceID) continue
      out.push({
        accountId: acc.account_id,
        accountName,
        deviceId: dev.deviceID,
        name: dev.name || dev.alias || dev.model || '未命名音箱',
        model: dev.model || '',
        presence: dev.presence || '',
      })
    }
  }
  return out
}

export async function loadCastDevices() {
  const listEl = document.getElementById('castDeviceList')
  const hintEl = document.getElementById('castHint')
  if (!listEl) return
  listEl.innerHTML = '<div class="empty-state">正在获取音箱…</div>'
  if (hintEl) hintEl.style.display = 'none'
  let devices
  try {
    const payload = await hostPluginFetch(`${MIOT_BASE}/devices`)
    devices = normalizeDevices(payload)
  } catch (e) {
    listEl.innerHTML = ''
    if (hintEl) {
      hintEl.textContent = (e && e.message) || '获取音箱失败'
      hintEl.style.display = 'block'
    }
    return
  }
  if (!devices.length) {
    listEl.innerHTML = ''
    if (hintEl) {
      hintEl.textContent = '未发现音箱设备：请确认已在「智能音箱」插件登录小米账号'
      hintEl.style.display = 'block'
    }
    return
  }
  listEl.innerHTML = ''
  devices.forEach((dev) => {
    const active =
      store.cast.connected &&
      dev.accountId === store.cast.accountId &&
      dev.deviceId === store.cast.deviceId
    const item = document.createElement('div')
    item.className =
      'import-playlist-item cast-device-item' + (active ? ' active' : '')
    item.innerHTML = `
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
        <path d="M17 2H7c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-5 2c1.1 0 2 .9 2 2s-.9 2-2 2-2-.9-2-2 .9-2 2-2zm0 15c-2.21 0-4-1.79-4-4s1.79-4 4-4 4 1.79 4 4-1.79 4-4 4zm0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/>
      </svg>
      <div class="cast-dev-meta">
        <div class="cast-dev-name">${escapeHtml(dev.name)}${active ? '（已连接）' : ''}</div>
        <div class="cast-dev-sub">${escapeHtml([dev.model, dev.presence].filter(Boolean).join(' · '))}</div>
      </div>`
    item.onclick = () => {
      if (!active) connectDevice(dev)
    }
    listEl.appendChild(item)
  })
}

// ---------- 连接 / 断开 ----------

async function connectDevice(dev) {
  playSeq++
  playInFlightKey = ''
  resetGroupCache()
  cast.playing = false
  cast.awaitingPlay = false
  cast.playDispatched = false
  cast.pausedAt = 0
  resetPollTracking(0, 0)
  store.cast = {
    connected: true,
    accountId: dev.accountId,
    deviceId: dev.deviceId,
    deviceName: dev.name,
  }
  persistCastState()
  updateCastButton()
  closeCastPanel()
  startPolling()
  initVolumeUI()
  showSnackbar(`已连接「${dev.name}」，播放将转由音箱发声`)
  // 本地正在播：立即转移到音箱（MiNA 无 seek，音箱从当前曲开头播）
  const audio = getAudio()
  if (audio.src && !audio.paused) {
    const song = store.queue[store.currentIndex]
    if (song) {
      await castPlaySong(song)
      return
    }
  }
  audio.pause()
}

// 断开连接：取音箱最后进度 → 停音箱 → 本地从该进度无缝续播
export async function disconnectCast() {
  if (!store.cast.connected) return
  playSeq++
  playInFlightKey = ''
  const song = store.queue[store.currentIndex]
  const wasPlaying = cast.playing
  const st = await fetchFusedStatus() // 必须在 stop 之前取：stop 会把设备位置清零
  const pos = st && Number(st.position) > 0 ? Number(st.position) : 0
  const wasActive =
    wasPlaying || (st && (st.state === 'playing' || st.state === 'paused'))
  stopPolling()
  await miotPost('stop', {
    account_id: store.cast.accountId,
    device_id: store.cast.deviceId,
  })
  resetGroupCache()
  cast.playing = false
  cast.awaitingPlay = false
  cast.playDispatched = false
  cast.pausedAt = 0
  resetPollTracking(0, 0)
  store.cast.connected = false
  persistCastState()
  updateCastButton()
  if (wasActive && song) {
    // 复用本地续播机制：startAudio 在元数据就绪后 seek 到 pos
    showSnackbar('已断开音箱，本地续播中…')
    startAudio(song, 0, pos)
  } else {
    showSnackbar('已断开音箱')
  }
}

// ---------- 播放指令（player.js 经 store.castHooks 调用） ----------

// 投放播歌：本地静音 → 生成音箱可达直链 → miot play-url → 轮询接管进度/歌词
async function castPlaySong(song) {
  if (!song || !store.cast.connected) return
  const key = castSongKey(song)
  const now = Date.now()
  // 同曲请求已在途，或在刚下发播放的短防抖窗口内重复触发时直接忽略
  if (key && key === playInFlightKey) return
  if (
    key &&
    cast.playing &&
    key === lastPlayKey &&
    now - lastPlayAt < PLAY_DEDUPE_MS
  ) {
    return
  }
  const seq = ++playSeq
  playInFlightKey = key
  lastPlayKey = key
  lastPlayAt = now
  cast.playing = true
  cast.awaitingPlay = true
  cast.playDispatched = false
  cast.issuedAt = now
  cast.pausedAt = 0
  resetPollTracking(0, now)
  store.castPosition = 0
  try {
    // 本地立刻静音并停止取流，避免连接/切歌瞬间双声
    const audio = getAudio()
    if (audio && audio.src) {
      audio.pause()
      audio.removeAttribute('src')
      try {
        audio.load()
      } catch {
        /* ignore */
      }
    }
    updateNowPlaying(song, song.cover || '')
    setPlayIcon(true) // 乐观显示，随后由轮询按实际状态校正
    let url = null
    try {
      const j = await API.castStreamUrl(song)
      url = j && j.url
    } catch (e) {
      if (seq !== playSeq || !store.cast.connected) return
      cast.playing = false
      cast.awaitingPlay = false
      cast.playDispatched = false
      resetPollTracking(0, 0)
      showSnackbar('生成音箱播放地址失败：' + ((e && e.message) || e))
      setPlayIcon(false)
      return
    }
    if (seq !== playSeq || !store.cast.connected) return
    if (!url) {
      cast.playing = false
      cast.awaitingPlay = false
      cast.playDispatched = false
      resetPollTracking(0, 0)
      showSnackbar(
        '无法生成音箱可访问的地址：请在「插件设置 → 对外可达地址」填写局域网地址',
      )
      setPlayIcon(false)
      return
    }
    cast.playDispatched = true
    const ok = await miotPost('play-url', {
      account_id: store.cast.accountId,
      device_id: store.cast.deviceId,
      url,
    })
    if (seq !== playSeq || !store.cast.connected) return
    if (!ok) {
      cast.playing = false
      cast.awaitingPlay = false
      cast.playDispatched = false
      resetPollTracking(0, 0)
      showSnackbar('投放到音箱失败，请检查音箱是否在线')
      setPlayIcon(false)
      return
    }
    const dispatchedAt = Date.now()
    cast.issuedAt = dispatchedAt
    cast.progressAnchorAt = dispatchedAt
    startPolling()
  } finally {
    if (seq === playSeq) playInFlightKey = ''
  }
}

async function castToggle() {
  if (toggleInFlight || !store.cast.connected) return
  toggleInFlight = true
  try {
    // 会话期望处于播放态时始终优先暂停（即使图标因云端抖动误显）
    if (cast.playing) {
      const abortBeforeDispatch = !!playInFlightKey && !cast.playDispatched
      const seq = ++playSeq
      playInFlightKey = ''
      if (abortBeforeDispatch) {
        cast.playing = false
        cast.awaitingPlay = false
        cast.playDispatched = false
        cast.pausedAt = Date.now()
        resetPollTracking(0, 0)
        setPlayIcon(false)
        return
      }
      const ok = await miotPost('pause', {
        account_id: store.cast.accountId,
        device_id: store.cast.deviceId,
      })
      if (seq !== playSeq || !store.cast.connected) return
      if (ok) {
        cast.playing = false
        cast.awaitingPlay = false
        cast.playDispatched = false
        cast.pausedAt = Date.now()
        cast.pausedSince = 0
        cast.pausedSamplePos = null
        cast.progressAnchorAt = 0
        setPlayIcon(false)
      }
      return
    }
    const seq = playSeq
    const st = await fetchFusedStatus()
    if (seq !== playSeq || !store.cast.connected) return
    if (st && st.state === 'playing') {
      const now = Date.now()
      cast.playing = true
      cast.awaitingPlay = false
      cast.playDispatched = true
      cast.pausedAt = 0
      resetPollTracking(Number(st.position) || store.castPosition || 0, now)
      setPlayIcon(true)
      startPolling()
      return
    }
    // 仅在设备明确处于 stopped 时才从开头重新下发，避免瞬态 unknown 误重播
    if (st && st.state === 'stopped') {
      const song = store.queue[store.currentIndex]
      if (song) await castPlaySong(song)
      return
    }
    if (st && (st.state === 'paused' || st.state === 'unknown')) {
      const cmdSeq = ++playSeq
      const ok = await miotPost('resume', {
        account_id: store.cast.accountId,
        device_id: store.cast.deviceId,
      })
      if (cmdSeq !== playSeq || !store.cast.connected) return
      if (ok) {
        const now = Date.now()
        const resumePos = Math.max(
          Number(st.position) || 0,
          store.castPosition || 0,
        )
        cast.playing = true
        cast.awaitingPlay = true
        cast.playDispatched = true
        cast.issuedAt = now
        cast.pausedAt = 0
        resetPollTracking(resumePos, now)
        setPlayIcon(true)
        startPolling()
      } else if (st.state === 'unknown') {
        showSnackbar('暂无法确认音箱状态，请稍后重试')
      }
      return
    }
    showSnackbar('暂无法获取音箱状态，请稍后重试')
  } finally {
    toggleInFlight = false
  }
}

// stopPlay 分支：停音箱 + 复位 UI（连接保持；本地持久化状态一并清除，与本地停播一致）
async function castStopAll() {
  playSeq++
  playInFlightKey = ''
  stopPolling()
  cast.playing = false
  cast.awaitingPlay = false
  cast.playDispatched = false
  cast.pausedAt = 0
  resetPollTracking(0, 0)
  setPlayIcon(false)
  clearPlaybackState()
  resetNowPlayingUI()
  miotPost('stop', {
    account_id: store.cast.accountId,
    device_id: store.cast.deviceId,
  }) // 尽力而为，不阻塞 UI
}

// 音量/静音映射到音箱全局音量（投放模式下本地 <audio> 不出声，无可 mute）
async function castToggleMute() {
  let vol = cast.lastVolume
  if (vol == null) {
    const st = await fetchStatusOnce()
    vol = st && st.volume != null ? Number(st.volume) : 50
  }
  if (!cast.muted) {
    if (vol > 0) cast.lastVolume = vol
    const ok = await miotPost('volume', {
      account_id: store.cast.accountId,
      device_id: store.cast.deviceId,
      volume: 0,
    })
    if (ok) {
      cast.muted = true
      setVolumeIcon(false)
      setVolumeUI(0)
    }
  } else {
    const v = cast.lastVolume && cast.lastVolume > 0 ? cast.lastVolume : 50
    const ok = await miotPost('volume', {
      account_id: store.cast.accountId,
      device_id: store.cast.deviceId,
      volume: v,
    })
    if (ok) {
      cast.muted = false
      setVolumeIcon(true)
      setVolumeUI(v)
    }
  }
}

function setVolumeIcon(up) {
  const icon = document.getElementById('fpVolumeIcon')
  if (icon) icon.textContent = up ? 'volume_up' : 'volume_off'
}

// ---------- 面板内音量滑杆 ----------
// 音箱音量是设备全局值（0-100 整数），走 miot /mina/volume 云端 API：
// 拖动中不能每个刻度都打一次云端，采用「600ms 节流 + 松手(change)立即按最终值下发」。

let volSendTimer = null
let volLastSent = 0
let volumeInteractedAt = 0 // 用户最近一次操作滑杆的时间；4s 内轮询不回写，避免拖动被云端回值打断

function setVolumeUI(v) {
  const slider = document.getElementById('castVolumeSlider')
  const label = document.getElementById('castVolumeValue')
  if (!slider || !label) return
  slider.value = v
  label.textContent = v + '%'
}

function updateVolumeRowVisibility() {
  const row = document.getElementById('castVolumeRow')
  if (row) row.style.display = store.cast.connected ? 'flex' : 'none'
}

// 打开面板/刚连接时初始化滑杆：优先用轮询已知的音量，否则查一次状态
async function initVolumeUI() {
  updateVolumeRowVisibility()
  if (!store.cast.connected) return
  if (cast.lastVolume != null) {
    setVolumeUI(cast.lastVolume)
    return
  }
  const st = await fetchStatusOnce()
  if (st && st.volume != null) {
    cast.lastVolume = Number(st.volume)
    setVolumeUI(cast.lastVolume)
  }
}

function doSendVolume(v) {
  const val = Math.max(0, Math.min(100, Math.round(v)))
  miotPost('volume', {
    account_id: store.cast.accountId,
    device_id: store.cast.deviceId,
    volume: val,
  }).then((ok) => {
    if (ok) {
      cast.lastVolume = val
      cast.muted = val === 0
      setVolumeIcon(val > 0)
    } else {
      showSnackbar('音量设置失败，请检查音箱是否在线')
    }
  })
}

function onVolumeInput() {
  const slider = document.getElementById('castVolumeSlider')
  if (!slider) return
  const v = Number(slider.value)
  volumeInteractedAt = Date.now()
  cast.lastVolume = v
  setVolumeUI(v) // 刻度实时上屏
  const wait = Math.max(0, 600 - (Date.now() - volLastSent))
  clearTimeout(volSendTimer)
  volSendTimer = setTimeout(() => {
    volLastSent = Date.now()
    doSendVolume(Number(slider.value))
  }, wait)
}

function onVolumeChange() {
  const slider = document.getElementById('castVolumeSlider')
  if (!slider) return
  volumeInteractedAt = Date.now()
  clearTimeout(volSendTimer)
  volLastSent = Date.now()
  doSendVolume(Number(slider.value))
}

// ---------- 状态轮询：进度条/歌词/播完自动切歌 ----------

function startPolling() {
  if (pollTimer) return
  pollTimer = setInterval(pollOnce, POLL_MS)
  pollOnce()
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  pollInFlight = false
}

async function pollOnce() {
  if (pollInFlight || !store.cast.connected) return
  pollInFlight = true
  const seq = playSeq
  try {
    const st = await fetchFusedStatus()
    if (!st || seq !== playSeq || !store.cast.connected) return
    const now = Date.now()
    if (st.volume != null) {
      const v = Number(st.volume)
      if (v > 0) {
        cast.lastVolume = v
        if (cast.muted) cast.muted = false // 音箱端音量被外部调高则解除静音标记
      }
      setVolumeIcon(v > 0)
      // 滑杆同步：用户 4s 内操作过则不覆盖（避免拖动中被云端回值打断，4s 与 miot 音量锁定期对齐）
      if (now - volumeInteractedAt > 4000) setVolumeUI(v)
    }
    const hasPos = st.position != null && Number.isFinite(Number(st.position))
    const rawPos = hasPos ? Number(st.position) : null
    const inGraceWindow =
      cast.issuedAt > 0 && now - cast.issuedAt < PLAY_CONFIRM_MS

    if (st.state === 'playing') {
      cast.awaitingPlay = false
      cast.pausedSince = 0
      cast.pausedSamplePos = null
      if (!cast.playing && now - cast.pausedAt >= PLAY_CONFIRM_MS) {
        cast.playing = true
      }
      const pos = rawPos != null ? rawPos : store.castPosition || 0
      cast.progressAnchorPos = Math.max(0, pos)
      cast.progressAnchorAt = now
      renderCastProgress(pos)
      setPlayIcon(cast.playing)
      return
    }

    if (st.state === 'stopped') {
      if (cast.awaitingPlay) {
        if (now - cast.issuedAt >= PLAY_CONFIRM_MS) {
          cast.awaitingPlay = false
          cast.playing = false
          cast.playDispatched = false
          resetPollTracking(0, 0)
          setPlayIcon(false)
          showSnackbar('音箱未能播放该歌曲（音源可能已失效），可换一首试试')
          renderCastProgress(0)
        } else {
          renderCastProgress(extrapolatedPosition(now))
          setPlayIcon(true)
        }
        return
      }
      if (cast.playing) {
        if (now - cast.issuedAt < PLAY_CONFIRM_MS) {
          renderCastProgress(extrapolatedPosition(now))
          setPlayIcon(true)
          return
        }
        cast.playing = false
        cast.playDispatched = false
        resetPollTracking(0, 0)
        nextSong()
        return
      }
      const pos = rawPos != null ? rawPos : 0
      resetPollTracking(pos, 0)
      renderCastProgress(pos)
      setPlayIcon(false)
      return
    }

    if (st.state === 'unknown') {
      // 瞬态未知状态：保持当前期望态与单调进度，不回退播放图标
      if (cast.playing) {
        renderCastProgress(extrapolatedPosition(now))
        setPlayIcon(true)
      } else {
        setPlayIcon(false)
      }
      return
    }

    // st.state === 'paused'（或未识别的非 playing/stopped/unknown 状态）
    if (cast.playing) {
      // 保护窗口内忽略瞬态 paused，保持播放态与单调进度
      if (inGraceWindow) {
        renderCastProgress(extrapolatedPosition(now))
        setPlayIcon(true)
        return
      }
      // 即使云端仍报 paused，只要进度实际前进就视为播放中
      if (
        rawPos != null &&
        cast.pausedSamplePos != null &&
        rawPos > cast.pausedSamplePos
      ) {
        cast.awaitingPlay = false
        cast.pausedSince = 0
        cast.pausedSamplePos = null
        cast.progressAnchorPos = Math.max(0, rawPos)
        cast.progressAnchorAt = now
        renderCastProgress(rawPos)
        setPlayIcon(true)
        return
      }
      if (!cast.pausedSince) {
        cast.pausedSince = now
        cast.pausedSamplePos = rawPos
      } else if (cast.pausedSamplePos == null && rawPos != null) {
        cast.pausedSamplePos = rawPos
      }
      if (now - cast.pausedSince >= PAUSED_CONFIRM_MS) {
        const pos = rawPos != null ? rawPos : store.castPosition || 0
        cast.playing = false
        cast.awaitingPlay = false
        cast.playDispatched = false
        resetPollTracking(pos, 0)
        renderCastProgress(pos)
        setPlayIcon(false)
        return
      }
      renderCastProgress(extrapolatedPosition(now))
      setPlayIcon(true)
      return
    }

    const pos = rawPos != null ? rawPos : 0
    resetPollTracking(pos, 0)
    renderCastProgress(pos)
    setPlayIcon(false)
  } finally {
    pollInFlight = false
  }
}

// 用音箱状态驱动进度条/时间/歌词（音频元素未参与，等价于本地 syncProgress）
function renderCastProgress(position) {
  const dur = currentSongDuration()
  const raw = Math.max(0, Number(position) || 0)
  const pos = dur > 0 ? Math.min(raw, dur) : raw
  store.castPosition = pos
  const pct = dur > 0 ? Math.min((pos / dur) * 100, 100) : 0
  setBar('pbFill', 'pbThumb', pct)
  setBar('fpProgressFill', 'fpProgressThumb', pct)
  const cs = fmtTime(pos)
  const ts = fmtTime(dur)
  const setText = (id, v) => {
    const el = document.getElementById(id)
    if (el) el.textContent = v
  }
  setText('pbCurrent', cs)
  setText('pbTotal', ts)
  setText('fpCurrentTime', cs)
  setText('fpTotalTime', ts)
  // 歌词高亮与迷你条歌词行（与本地播放共用同一套逻辑）
  if (store.fpLyrics.length) highlightLyric(pos)
}

// ---------- 面板与入口 ----------

let panelOutsideBound = false

export function openCastPanel() {
  const panel = document.getElementById('castPanel')
  if (!panel) return
  panel.classList.add('show')
  loadCastDevices()
  updateCastButton()
  initVolumeUI()
  if (!panelOutsideBound) {
    panelOutsideBound = true
    setTimeout(() => {
      document.addEventListener('click', onCastPanelOutside, true)
      document.addEventListener('keydown', onCastPanelEsc, true)
    }, 0)
  }
}

function onCastPanelOutside(e) {
  const panel = document.getElementById('castPanel')
  if (panel && panel.classList.contains('show') && !panel.contains(e.target)) {
    closeCastPanel()
  }
}

function onCastPanelEsc(e) {
  if (e.key === 'Escape') closeCastPanel()
}

export function closeCastPanel() {
  const panel = document.getElementById('castPanel')
  if (panel) panel.classList.remove('show')
  document.removeEventListener('click', onCastPanelOutside, true)
  document.removeEventListener('keydown', onCastPanelEsc, true)
  panelOutsideBound = false
}

function updateCastButton() {
  const btn = document.getElementById('castBtn')
  if (btn) btn.classList.toggle('cast-active', !!store.cast.connected)
  const stopBtn = document.getElementById('pbStopBtn')
  if (stopBtn) stopBtn.style.display = store.cast.connected ? '' : 'none'
  const discBtn = document.getElementById('castDisconnectBtn')
  if (discBtn)
    discBtn.style.display = store.cast.connected ? 'inline-block' : 'none'
  updateVolumeRowVisibility()
}

// 初始化：恢复连接选择、注册播放传输钩子、绑定面板事件
export function initCast() {
  const saved = readStoredJson(CAST_KEY)
  if (saved && saved.deviceId) {
    store.cast = {
      connected: !!saved.connected,
      accountId: saved.accountId || '',
      deviceId: saved.deviceId,
      deviceName: saved.deviceName || '',
    }
  }
  store.castHooks = {
    play: (song) => castPlaySong(song),
    toggle: castToggle,
    stop: castStopAll,
    toggleMute: castToggleMute,
  }
  const castBtn = document.getElementById('castBtn')
  if (castBtn) castBtn.onclick = openCastPanel
  const discBtn = document.getElementById('castDisconnectBtn')
  if (discBtn)
    discBtn.onclick = () => {
      closeCastPanel()
      disconnectCast()
    }
  const closeBtn = document.getElementById('castCloseBtn')
  if (closeBtn) closeBtn.onclick = closeCastPanel
  const volSlider = document.getElementById('castVolumeSlider')
  if (volSlider) {
    volSlider.addEventListener('input', onVolumeInput)
    volSlider.addEventListener('change', onVolumeChange)
  }
  updateCastButton()
  if (store.cast.connected) startPolling()
}
