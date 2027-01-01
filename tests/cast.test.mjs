import { test } from 'node:test'
import assert from 'node:assert/strict'

// 构造最小浏览器环境（DOM + localStorage + setInterval + Date.now + fetch），直接驱动真实的 cast.js
function createEnv() {
  const elements = new Map()
  const storage = new Map()
  let now = 1_000_000
  let nextTimerId = 1
  const intervals = new Map()
  const calls = []
  let fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, data: {} }),
  })

  function makeEl(id) {
    const el = {
      id,
      textContent: '',
      innerHTML: '',
      value: '',
      style: {},
      className: '',
      src: '',
      paused: true,
      classList: {
        _set: new Set(),
        add(c) {
          this._set.add(c)
        },
        remove(c) {
          this._set.delete(c)
        },
        toggle(c, force) {
          if (force === undefined) {
            if (this._set.has(c)) this._set.delete(c)
            else this._set.add(c)
          } else if (force) {
            this._set.add(c)
          } else {
            this._set.delete(c)
          }
        },
        contains(c) {
          return this._set.has(c)
        },
      },
      attributes: {},
      setAttribute(k, v) {
        this.attributes[k] = v
      },
      removeAttribute(k) {
        delete this.attributes[k]
        if (k === 'src') this.src = ''
      },
      addEventListener() {},
      removeEventListener() {},
      pause() {
        this.paused = true
      },
      play() {
        this.paused = false
        return Promise.resolve()
      },
      load() {},
      querySelector() {
        return null
      },
      querySelectorAll() {
        return []
      },
      contains() {
        return false
      },
    }
    elements.set(id, el)
    return el
  }

  for (const id of [
    'audio',
    'pbTitle',
    'pbArtist',
    'pbLyric',
    'pbCover',
    'pbCurrent',
    'pbTotal',
    'pbFill',
    'pbThumb',
    'pbBitrate',
    'pbStopBtn',
    'fpSongTitle',
    'fpSongArtist',
    'fpCoverImg',
    'fpBgImage',
    'fpCurrentTime',
    'fpTotalTime',
    'fpProgressFill',
    'fpProgressThumb',
    'fpLyricsContainer',
    'fpVolumeIcon',
    'castBtn',
    'castDisconnectBtn',
    'castCloseBtn',
    'castVolumeRow',
    'castVolumeSlider',
    'castVolumeValue',
    'snackbar',
  ]) {
    makeEl(id)
  }
  const pbIcon = makeEl('pbPlayIcon')
  const fpIcon = makeEl('fpPlayIcon')

  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  }
  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => {
      if (sel === '#pbPlayBtn .material-symbols-outlined') return pbIcon
      if (sel === '#fpPlayBtn .material-symbols-outlined') return fpIcon
      return null
    },
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    createElement: () => makeEl(`dyn-${Math.random()}`),
  }
  globalThis.setInterval = (fn) => {
    const id = nextTimerId++
    intervals.set(id, fn)
    return id
  }
  globalThis.clearInterval = (id) => {
    intervals.delete(id)
  }
  globalThis.setTimeout = () => 0
  globalThis.clearTimeout = () => {}
  globalThis.Date.now = () => now
  globalThis.fetch = async (url, opts = {}) => {
    const entry = {
      url: String(url),
      method: opts.method || 'GET',
      body: opts.body ? JSON.parse(opts.body) : null,
    }
    calls.push(entry)
    return fetchImpl(entry)
  }

  return {
    elements,
    pbIcon,
    fpIcon,
    calls,
    storage,
    setNow: (v) => {
      now = v
    },
    advance: (ms) => {
      now += ms
    },
    setFetch: (fn) => {
      fetchImpl = fn
    },
    tickPoll: async () => {
      for (const fn of [...intervals.values()]) {
        await fn()
      }
    },
    clearIntervals: () => intervals.clear(),
    countCalls: (substr) => calls.filter((c) => c.url.includes(substr)).length,
    getCalls: (substr) => calls.filter((c) => c.url.includes(substr)),
  }
}

async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function jsonRes(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

const origDateNow = Date.now

function setupBase(env, store) {
  env.clearIntervals()
  env.calls.length = 0
  env.setNow(1_000_000)
  env.storage.clear()
  env.pbIcon.textContent = 'play_arrow'
  env.fpIcon.textContent = 'play_arrow'
  env.elements.get('pbCurrent').textContent = '0:00'
  env.elements.get('snackbar').textContent = ''
  store.config.baseUrl = ''
  store.queue = [
    { id: '1', source: 'netease', name: 'Song A', artist: 'A', duration: 240 },
    { id: '2', source: 'netease', name: 'Song B', artist: 'B', duration: 200 },
  ]
  store.currentIndex = 0
  store.fpLyrics = []
  store.cast = {
    connected: false,
    accountId: 'acc1',
    deviceId: 'dev1',
    deviceName: 'Speaker',
  }
  store.castPosition = 0
}

function connectStore(store) {
  store.cast = {
    connected: true,
    accountId: 'acc1',
    deviceId: 'dev1',
    deviceName: 'Speaker',
  }
}

test('castPlaySong 去重：并发同曲只发一次 stream-url 和 play-url，且短防抖窗口内忽略重复触发', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    connectStore(store)
    initCast()
    const streamDef = deferred()
    env.setFetch(async (req) => {
      if (req.url.includes('/cast/stream-url')) return streamDef.promise
      if (req.url.includes('/mina/play-url')) return jsonRes({ success: true })
      if (req.url.includes('/mina/status')) {
        return jsonRes({
          success: true,
          data: { state: 'playing', position: 0, volume: 20, is_playing: true },
        })
      }
      return jsonRes({ success: true })
    })

    const p1 = store.castHooks.play(store.queue[0], 0)
    const p2 = store.castHooks.play(store.queue[0], 0)
    streamDef.resolve(jsonRes({ url: 'http://example.invalid/stream/1' }))
    await Promise.all([p1, p2])

    assert.equal(env.countCalls('/cast/stream-url'), 1)
    assert.equal(env.countCalls('/mina/play-url'), 1)

    // 500ms 内再次点击同一首歌仍被忽略（即使轮询已返回 playing）
    env.advance(500)
    await store.castHooks.play(store.queue[0], 0)
    assert.equal(env.countCalls('/cast/stream-url'), 1)
    assert.equal(env.countCalls('/mina/play-url'), 1)

    // 超过 800ms 防抖窗口后允许重新播放同曲
    env.advance(400)
    await store.castHooks.play(store.queue[0], 0)
    assert.equal(env.countCalls('/cast/stream-url'), 2)
    assert.equal(env.countCalls('/mina/play-url'), 2)

    await disconnectCast()
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})

test('castPlaySong 代际令牌：切歌时过期取链结果被丢弃，不覆盖新曲', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    connectStore(store)
    initCast()
    const streamA = deferred()
    const streamB = deferred()
    env.setFetch(async (req) => {
      if (req.url.includes('/cast/stream-url')) {
        return req.body.item.id === '1' ? streamA.promise : streamB.promise
      }
      if (req.url.includes('/mina/play-url')) return jsonRes({ success: true })
      if (req.url.includes('/mina/status')) {
        return jsonRes({
          success: true,
          data: { state: 'playing', position: 0, volume: 20, is_playing: true },
        })
      }
      return jsonRes({ success: true })
    })

    const pA = store.castHooks.play(store.queue[0], 0)
    const pB = store.castHooks.play(store.queue[1], 1)
    streamB.resolve(jsonRes({ url: 'http://example.invalid/stream/2' }))
    await pB
    streamA.resolve(jsonRes({ url: 'http://example.invalid/stream/1' }))
    await pA

    const playCalls = env.getCalls('/mina/play-url')
    assert.equal(playCalls.length, 1)
    assert.equal(playCalls[0].body.url, 'http://example.invalid/stream/2')

    await disconnectCast()
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})

test('castToggle 并发防抖 + resume 后瞬态 paused 保护与跨缓存窗口确认', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    initCast()
    connectStore(store)
    let statusResp = { state: 'paused', position: 21, volume: 18, is_playing: false }
    const statusGate = deferred()
    let gateUsed = false
    env.setFetch(async (req) => {
      if (req.url.includes('/mina/status')) {
        if (!gateUsed) {
          gateUsed = true
          return statusGate.promise
        }
        return jsonRes({ success: true, data: statusResp })
      }
      return jsonRes({ success: true })
    })

    // 连续点击两次恢复：只发一次 status + 一次 resume
    const t1 = store.castHooks.toggle()
    const t2 = store.castHooks.toggle()
    statusGate.resolve(jsonRes({ success: true, data: statusResp }))
    await Promise.all([t1, t2])
    await flush()
    assert.equal(env.countCalls('/mina/resume'), 1)
    assert.equal(env.pbIcon.textContent, 'pause')

    // t=5.5s（保护窗口 8s 内）：云端回到静态 paused(21)，保持播放态并单调推进进度
    env.advance(5500)
    await env.tickPoll()
    assert.equal(env.pbIcon.textContent, 'pause')
    assert.ok(store.castPosition >= 26, `expected monotonic progress >= 26, got ${store.castPosition}`)

    // t=9.0s（刚过保护窗口，首次记录 pausedSamplePos=21）：仍保持播放态
    env.advance(3500)
    await env.tickPoll()
    assert.equal(env.pbIcon.textContent, 'pause')

    // t=11.0s（仍在同一 5s 状态缓存窗口内）：仍保持播放态
    env.advance(2000)
    await env.tickPoll()
    assert.equal(env.pbIcon.textContent, 'pause')

    // t=12.5s：即便 state 仍为 paused，只要进度前进（21 -> 28）即重置确认并保持播放
    statusResp = { state: 'paused', position: 28, volume: 18, is_playing: false }
    env.advance(1500)
    await env.tickPoll()
    assert.equal(env.pbIcon.textContent, 'pause')
    assert.equal(store.castPosition, 28)

    // 再次进入静态 paused：首次 t=14.0s 记录 28，t=20.0s（跨 6s）仍为 28 才确认暂停
    env.advance(1500)
    await env.tickPoll()
    assert.equal(env.pbIcon.textContent, 'pause')
    env.advance(6000)
    await env.tickPoll()
    assert.equal(env.pbIcon.textContent, 'play_arrow')
    assert.equal(store.castPosition, 28)

    await disconnectCast()
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})

test('unknown 状态不回退图标、不误重播；cast.playing 时 toggle 始终发 pause', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    initCast()
    connectStore(store)
    let statusResp = { state: 'unknown', position: 0, volume: 18, is_playing: false }
    env.setFetch(async (req) => {
      if (req.url.includes('/mina/status')) {
        return jsonRes({ success: true, data: statusResp })
      }
      if (req.url.includes('/cast/stream-url')) {
        return jsonRes({ url: 'http://example.invalid/stream/1' })
      }
      return jsonRes({ success: true })
    })

    // 未播态下遇 unknown：尝试 resume 而非从 0 重发 play-url
    await store.castHooks.toggle()
    await flush()
    assert.equal(env.countCalls('/mina/resume'), 1)
    assert.equal(env.countCalls('/mina/play-url'), 0)
    assert.equal(env.pbIcon.textContent, 'pause')

    // 轮询遇 unknown：保持播放图标不回退，不切歌
    env.advance(10_000)
    await env.tickPoll()
    assert.equal(env.pbIcon.textContent, 'pause')
    assert.equal(store.currentIndex, 0)

    // 即使外部手动把图标改回 play_arrow，只要 cast.playing 为真，toggle 仍发 pause
    env.pbIcon.textContent = 'play_arrow'
    await store.castHooks.toggle()
    assert.equal(env.countCalls('/mina/pause'), 1)
    assert.equal(env.pbIcon.textContent, 'play_arrow')

    await disconnectCast()
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})

test('resume 后保护窗口内遇瞬态 stopped 不触发自动切歌', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    initCast()
    connectStore(store)
    let statusResp = { state: 'paused', position: 10, volume: 18, is_playing: false }
    env.setFetch(async (req) => {
      if (req.url.includes('/mina/status')) {
        return jsonRes({ success: true, data: statusResp })
      }
      if (req.url.includes('/cast/stream-url')) {
        return jsonRes({ url: 'http://example.invalid/stream/2' })
      }
      return jsonRes({ success: true })
    })

    await store.castHooks.toggle()
    await flush()
    assert.equal(env.countCalls('/mina/resume'), 1)

    // t=1.5s 乐观 playing 清掉 awaitingPlay；t=5.5s 缓存过期返回 stopped，仍在 8s 保护窗口内
    statusResp = { state: 'playing', position: 11.5, volume: 18, is_playing: true }
    env.advance(1500)
    await env.tickPoll()
    statusResp = { state: 'stopped', position: 0, volume: 18, is_playing: false }
    env.advance(4000)
    await env.tickPoll()
    assert.equal(store.currentIndex, 0)
    assert.equal(env.pbIcon.textContent, 'pause')

    // 超过 8s 保护窗口后仍为 stopped，才自动切下一首
    env.advance(3000)
    await env.tickPoll()
    assert.equal(store.currentIndex, 1)

    await disconnectCast()
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})

test('confirmed stopped 时 toggle 从头重播当前曲', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    initCast()
    connectStore(store)
    env.setFetch(async (req) => {
      if (req.url.includes('/mina/status')) {
        return jsonRes({
          success: true,
          data: { state: 'stopped', position: 0, volume: 18, is_playing: false },
        })
      }
      if (req.url.includes('/cast/stream-url')) {
        return jsonRes({ url: 'http://example.invalid/stream/1' })
      }
      return jsonRes({ success: true })
    })

    await store.castHooks.toggle()
    assert.equal(env.countCalls('/cast/stream-url'), 1)
    assert.equal(env.countCalls('/mina/play-url'), 1)
    assert.equal(env.countCalls('/mina/resume'), 0)

    await disconnectCast()
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})

test('取链期间点暂停直接取消下发；pause 后过期轮询结果不覆盖暂停态', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    initCast()
    connectStore(store)
    const streamDef = deferred()
    const stalePollDef = deferred()
    let pollCount = 0
    env.setFetch(async (req) => {
      if (req.url.includes('/cast/stream-url')) return streamDef.promise
      if (req.url.includes('/mina/status')) {
        pollCount++
        if (pollCount === 1) return stalePollDef.promise
        return jsonRes({
          success: true,
          data: { state: 'playing', position: 10, volume: 18, is_playing: true },
        })
      }
      return jsonRes({ success: true })
    })

    // 1) 取链未完成时点暂停：递增代际取消下发，不触发 play-url 或 pause
    const pPlay = store.castHooks.play(store.queue[0], 0)
    await store.castHooks.toggle()
    streamDef.resolve(jsonRes({ url: 'http://example.invalid/stream/1' }))
    await pPlay
    assert.equal(env.countCalls('/mina/play-url'), 0)
    assert.equal(env.countCalls('/mina/pause'), 0)
    assert.equal(env.pbIcon.textContent, 'play_arrow')

    // 2) 正常下发播放后，pause 完成前发起的旧轮询结果被丢弃，不把图标改回 pause
    env.setFetch(async (req) => {
      if (req.url.includes('/cast/stream-url')) {
        return jsonRes({ url: 'http://example.invalid/stream/1' })
      }
      if (req.url.includes('/mina/status')) return stalePollDef.promise
      return jsonRes({ success: true })
    })
    env.advance(1000)
    await store.castHooks.play(store.queue[0], 0)
    await flush()
    await store.castHooks.toggle()
    assert.equal(env.countCalls('/mina/pause'), 1)
    assert.equal(env.pbIcon.textContent, 'play_arrow')
    stalePollDef.resolve(
      jsonRes({
        success: true,
        data: { state: 'playing', position: 12, volume: 18, is_playing: true },
      }),
    )
    await flush()
    assert.equal(env.pbIcon.textContent, 'play_arrow')

    await disconnectCast()
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})

test('分组融合：主音箱卡在 paused(1) 而同组成员 playing(103) 时保持 playing 且进度取 103', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    initCast()
    store.cast = {
      connected: true,
      accountId: 'acc1',
      deviceId: 'grp-primary-1',
      deviceName: 'Primary',
    }
    env.setFetch(async (req) => {
      if (req.url.includes('/api/groups')) {
        return jsonRes({
          success: true,
          data: [
            {
              id: 'g1',
              name: 'Room',
              members: [
                { account_id: 'acc1', device_id: 'grp-primary-1' },
                { account_id: 'acc1', device_id: 'grp-peer-1' },
              ],
            },
          ],
        })
      }
      if (req.url.includes('device_id=grp-primary-1')) {
        return jsonRes({
          success: true,
          data: { state: 'paused', position: 1, volume: 20, is_playing: false },
        })
      }
      if (req.url.includes('device_id=grp-peer-1')) {
        return jsonRes({
          success: true,
          data: { state: 'playing', position: 103, volume: 18, is_playing: true },
        })
      }
      if (req.url.includes('/cast/stream-url')) {
        return jsonRes({ url: 'http://example.invalid/stream/1' })
      }
      return jsonRes({ success: true })
    })

    await store.castHooks.play(store.queue[0], 0)
    await flush()
    // 即使超过 14s 保护+确认窗口，仍按成员真实 playing 状态显示 103s（主音箱音量优先保留 20）
    env.advance(20_000)
    await env.tickPoll()
    assert.equal(env.pbIcon.textContent, 'pause')
    assert.equal(store.castPosition, 103)
    assert.equal(env.elements.get('pbCurrent').textContent, '1:43')
    assert.equal(env.elements.get('castVolumeValue').textContent, '20%')

    // 断开续播同样读取融合后的真实进度 103，而非主音箱卡住的 1
    await disconnectCast()
    assert.equal(store.cast.connected, false)
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})

test('主音箱报告 playing 时不额外请求分组接口或成员状态', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    initCast()
    store.cast = {
      connected: true,
      accountId: 'acc1',
      deviceId: 'grp-primary-2',
      deviceName: 'Primary',
    }
    env.setFetch(async (req) => {
      if (req.url.includes('/api/groups')) {
        return jsonRes({
          success: true,
          data: [
            {
              id: 'g2',
              name: 'Room',
              members: [
                { account_id: 'acc1', device_id: 'grp-primary-2' },
                { account_id: 'acc1', device_id: 'grp-peer-2' },
              ],
            },
          ],
        })
      }
      if (req.url.includes('device_id=grp-primary-2')) {
        return jsonRes({
          success: true,
          data: { state: 'playing', position: 30, volume: 20, is_playing: true },
        })
      }
      if (req.url.includes('/cast/stream-url')) {
        return jsonRes({ url: 'http://example.invalid/stream/1' })
      }
      return jsonRes({ success: true })
    })

    await store.castHooks.play(store.queue[0], 0)
    await flush()
    env.advance(2000)
    await env.tickPoll()
    assert.equal(env.countCalls('/api/groups'), 0)
    assert.equal(env.countCalls('grp-peer-2'), 0)
    assert.equal(store.castPosition, 30)

    await disconnectCast()
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})

test('分组 stopped：仅在全部可达成员均为 stopped 时才触发自动切歌', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    initCast()
    store.cast = {
      connected: true,
      accountId: 'acc1',
      deviceId: 'grp-primary-3',
      deviceName: 'Primary',
    }
    let peerState = { state: 'playing', position: 45, volume: 20, is_playing: true }
    env.setFetch(async (req) => {
      if (req.url.includes('/api/groups')) {
        return jsonRes({
          success: true,
          data: [
            {
              id: 'g3',
              name: 'Room',
              members: [
                { account_id: 'acc1', device_id: 'grp-primary-3' },
                { account_id: 'acc1', device_id: 'grp-peer-3' },
              ],
            },
          ],
        })
      }
      if (req.url.includes('device_id=grp-primary-3')) {
        return jsonRes({
          success: true,
          data: { state: 'stopped', position: 0, volume: 20, is_playing: false },
        })
      }
      if (req.url.includes('device_id=grp-peer-3')) {
        return jsonRes({ success: true, data: peerState })
      }
      if (req.url.includes('/cast/stream-url')) {
        return jsonRes({ url: 'http://example.invalid/stream/2' })
      }
      return jsonRes({ success: true })
    })

    await store.castHooks.play(store.queue[0], 0)
    await flush()
    env.advance(10_000)
    await env.tickPoll()
    assert.equal(store.currentIndex, 0)
    assert.equal(env.pbIcon.textContent, 'pause')
    assert.equal(store.castPosition, 45)

    // 全部可达成员均报告 stopped 后才切下一首
    peerState = { state: 'stopped', position: 0, volume: 20, is_playing: false }
    env.advance(2000)
    await env.tickPoll()
    assert.equal(store.currentIndex, 1)

    await disconnectCast()
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})

test('停止按钮经 stopPlay 在投放态下即使显示 paused 也发送 /mina/stop', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast } = await import('../static/js/cast.js')
  const { stopPlay } = await import('../static/js/player.js')
  try {
    setupBase(env, store)
    connectStore(store)
    env.storage.set(
      'gmd-cast-state',
      JSON.stringify({
        v: 1,
        connected: true,
        accountId: 'acc1',
        deviceId: 'stop-dev-1',
        deviceName: 'Speaker',
      }),
    )
    env.setFetch(async (req) => {
      if (req.url.includes('/mina/status')) {
        return jsonRes({
          success: true,
          data: { state: 'paused', position: 1, volume: 20, is_playing: false },
        })
      }
      return jsonRes({ success: true })
    })

    initCast()
    await flush()
    assert.equal(env.elements.get('pbStopBtn').style.display, '')
    assert.equal(env.pbIcon.textContent, 'play_arrow')

    stopPlay()
    await flush()
    assert.equal(env.countCalls('/mina/stop'), 1)
    assert.equal(env.pbIcon.textContent, 'play_arrow')
    assert.equal(env.elements.get('pbTitle').textContent, '暂无播放')
  } finally {
    Date.now = origDateNow
  }
})

test('/api/groups 失败或未匹配分组时优雅退化为单设备轮询', async () => {
  const env = createEnv()
  const { store } = await import('../static/js/state.js')
  const { initCast, disconnectCast } = await import('../static/js/cast.js')
  try {
    setupBase(env, store)
    initCast()
    store.cast = {
      connected: true,
      accountId: 'acc1',
      deviceId: 'solo-dev-1',
      deviceName: 'Solo',
    }
    env.setFetch(async (req) => {
      if (req.url.includes('/api/groups')) {
        return jsonRes({ success: false, error: 'not found' }, 404)
      }
      if (req.url.includes('/mina/status')) {
        return jsonRes({
          success: true,
          data: { state: 'paused', position: 12, volume: 30, is_playing: false },
        })
      }
      if (req.url.includes('/cast/stream-url')) {
        return jsonRes({ url: 'http://example.invalid/stream/1' })
      }
      return jsonRes({ success: true })
    })

    await store.castHooks.play(store.queue[0], 0)
    await flush()
    assert.equal(env.countCalls('/api/groups'), 1)
    // 60s 缓存期内不再重复请求失败的 /api/groups；需跨过保护窗口和 6s 确认窗口才切为暂停
    env.advance(20_000)
    await env.tickPoll()
    assert.equal(env.countCalls('/api/groups'), 1)
    assert.equal(env.pbIcon.textContent, 'pause')
    env.advance(6000)
    await env.tickPoll()
    assert.equal(env.countCalls('/api/groups'), 1)
    assert.equal(env.pbIcon.textContent, 'play_arrow')
    assert.equal(store.castPosition, 12)

    await disconnectCast()
  } finally {
    await store.castHooks?.stop?.()
    Date.now = origDateNow
  }
})
