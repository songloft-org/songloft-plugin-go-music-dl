// 鉴权链路集成测试（issue #8 修复）：fetchText / probeDownloadable 在上游
// requireAuth=true 场景下的 Cookie 携带、401 清缓存重登重试、无凭据直通与错误文案。
// 由 npm test 预先用 esbuild 转译到 tests/.gen/client.mjs 与 tests/.gen/import-core.mjs。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { searchSongs, fetchUpstreamResponse } from './.gen/client.mjs'
import { probeDownloadable } from './.gen/import-core.mjs'

const GMD_CONFIG = {
  baseUrl: 'http://gmd.test',
  basePath: '/music',
  gmdAuthUser: 'u',
  gmdAuthPass: 'p',
}
const AUTH_MSG = /已开启登录鉴权/

const OK_HTML = { ok: true, status: 200, text: async () => '<html>no-cards</html>' }
const UNAUTHORIZED = { ok: false, status: 401, statusText: 'Unauthorized' }
const INSPECT_OK = {
  ok: true,
  status: 200,
  json: async () => ({ valid: true, url: 'http://upstream/x.mp3', size: 1, bitrate: 320 }),
}

/** mock 宿主环境（内存 storage + 登录恒 302 带 Set-Cookie）；返回登录计数 */
function mockLogin() {
  const store = new Map()
  const state = { loginCalls: 0 }
  globalThis.songloft = {
    storage: {
      get: async (k) => (store.has(k) ? store.get(k) : null),
      set: async (k, v) => {
        store.set(k, v)
      },
    },
    net: {
      httpStream: () => {
        state.loginCalls++
        return {
          response: Promise.resolve({
            status: 302,
            headers: { 'Set-Cookie': [`music_dl_session=sess.${state.loginCalls}`] },
          }),
          cancel: () => {},
        }
      },
    },
  }
  return state
}

/** mock 业务 fetch：按脚本依次返回响应，超出脚本长度复用最后一项；记录每次调用 */
function mockFetch(script) {
  const calls = []
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, headers: (opts && opts.headers) || {} })
    const step = script[Math.min(calls.length - 1, script.length - 1)]
    return step
  }
  return calls
}

test('fetchText：携带会话 Cookie；401 清缓存重登后重试成功', async () => {
  const login = mockLogin()
  const calls = mockFetch([UNAUTHORIZED, OK_HTML])
  const songs = await searchSongs('周杰伦', GMD_CONFIG)
  assert.deepEqual(songs, [])
  assert.equal(login.loginCalls, 2) // 初始登录 + 401 后重登
  assert.equal(calls.length, 2)
  assert.match(calls[0].headers.Cookie, /music_dl_session=sess\.1/)
  assert.match(calls[1].headers.Cookie, /music_dl_session=sess\.2/)
})

test('fetchText：无凭据 401 直接抛鉴权提示，不触发登录', async () => {
  const login = mockLogin()
  mockFetch([UNAUTHORIZED])
  await assert.rejects(
    () => searchSongs('周杰伦', { baseUrl: 'http://gmd.test', basePath: '/music' }),
    AUTH_MSG,
  )
  assert.equal(login.loginCalls, 0)
})

test('fetchText：凭据错误时 401 抛出登录失败原因（区分「填错」与「没填」）', async () => {
  mockLogin()
  globalThis.songloft.net.httpStream = () => ({
    // 登录端点返回 200（登录页错误形态：凭据错误），无 Set-Cookie
    response: Promise.resolve({ status: 200, headers: {} }),
    cancel: () => {},
  })
  mockFetch([UNAUTHORIZED])
  await assert.rejects(
    () => searchSongs('周杰伦', GMD_CONFIG),
    /自动登录失败.*用户名或密码不正确/,
  )
})

test('fetchText：重登后仍 401 → 抛鉴权提示，只重试一次', async () => {
  const login = mockLogin()
  const calls = mockFetch([UNAUTHORIZED])
  await assert.rejects(() => searchSongs('周杰伦', GMD_CONFIG), AUTH_MSG)
  assert.equal(login.loginCalls, 2)
  assert.equal(calls.length, 2)
})

test('fetchUpstreamResponse：HTTP 错误状态不抛错，透传 status 与原文（代理路由依赖此语义）', async () => {
  mockLogin()
  mockFetch([{ ok: false, status: 404, text: async () => 'not found' }])
  const r = await fetchUpstreamResponse(GMD_CONFIG, 'http://gmd.test/music/search?q=x', 5000)
  assert.equal(r.status, 404)
  assert.equal(r.text, 'not found')
})

// —— probeDownloadable（导入前 inspect 探测，独立 fetch 点） ——

const SONG = {
  id: 'abc123',
  name: '歌',
  artist: '手',
  album: '',
  cover: '',
  source: 'netease',
  duration: 100,
  extra: {},
}

test('probeDownloadable：带会话探测；401 重登重试后成功 → ok', async () => {
  const login = mockLogin()
  const calls = mockFetch([UNAUTHORIZED, INSPECT_OK])
  const verdict = await probeDownloadable(SONG, GMD_CONFIG)
  assert.equal(verdict, 'ok')
  assert.equal(login.loginCalls, 2)
  assert.match(calls[0].headers.Cookie, /music_dl_session=sess\.1/)
  assert.match(calls[1].headers.Cookie, /music_dl_session=sess\.2/)
  assert.match(calls[0].url, /\/music\/inspect/)
})

test('probeDownloadable：重登后仍 401 → unknown 放行（鉴权问题不误判歌曲失效）', async () => {
  const login = mockLogin()
  mockFetch([UNAUTHORIZED])
  const verdict = await probeDownloadable(SONG, GMD_CONFIG)
  assert.equal(verdict, 'unknown')
  assert.equal(login.loginCalls, 2)
})

test('probeDownloadable：api 后端无站点鉴权，不携带 Cookie 也不登录', async () => {
  const login = mockLogin()
  const calls = mockFetch([INSPECT_OK])
  const verdict = await probeDownloadable(SONG, { ...GMD_CONFIG, backendType: 'api' })
  assert.equal(verdict, 'ok')
  assert.equal(login.loginCalls, 0)
  assert.equal(calls[0].headers.Cookie, undefined)
  assert.match(calls[0].url, /\/api\/v1\/music\/inspect/)
})
