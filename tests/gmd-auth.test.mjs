// gmd-auth 测试（由 npm test 预先用 esbuild 转译到 tests/.gen/gmd-auth.mjs）
// 覆盖 Set-Cookie 解析（gmd music_dl_session，auth.go 同名契约）
// 与登录/缓存/并发单飞链路（issue #8 修复配套）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  extractCookieValue,
  parseSessionFromHeaders,
  getGmdCookieHeader,
} from './.gen/gmd-auth.mjs'

test('extractCookieValue：从 Set-Cookie 提取 music_dl_session 值', () => {
  const sc =
    'music_dl_session=abc.123; Path=/music; HttpOnly; SameSite=Lax; Max-Age=604800'
  assert.equal(extractCookieValue(sc, 'music_dl_session'), 'abc.123')
  // 混入其他 cookie：按名字精确匹配
  assert.equal(
    extractCookieValue('foo=1; music_dl_session=x.y', 'music_dl_session'),
    'x.y',
  )
  // 值含等号（base64url 不含 =，但防御性取第一个分号前的完整值）
  assert.equal(extractCookieValue('music_dl_session=a=b;c=d', 'music_dl_session'), 'a=b')
  assert.equal(extractCookieValue('other=1', 'music_dl_session'), '')
  assert.equal(extractCookieValue('', 'music_dl_session'), '')
})

test('parseSessionFromHeaders：Go http.Header JSON 形态（Set-Cookie 数组）', () => {
  const headers = {
    'Set-Cookie': [
      'music_dl_session=tok.ensig; Path=/music; HttpOnly',
      'other=2; Path=/music',
    ],
  }
  assert.equal(parseSessionFromHeaders(headers), 'tok.ensig')
})

test('parseSessionFromHeaders：小写键与单字符串形态兜底、缺失返回空', () => {
  assert.equal(
    parseSessionFromHeaders({ 'set-cookie': 'music_dl_session=low.1' }),
    'low.1',
  )
  assert.equal(
    parseSessionFromHeaders({ 'Set-Cookie': 'music_dl_session=str.2' }),
    'str.2',
  )
  assert.equal(parseSessionFromHeaders({}), '')
  assert.equal(parseSessionFromHeaders(null), '')
})

// —— 登录/缓存/并发单飞链路（mock 宿主 storage 与 net.httpStream） ——

const AUTH_CONFIG = {
  baseUrl: 'http://gmd.test',
  basePath: '/music',
  gmdAuthUser: 'u',
  gmdAuthPass: 'p',
}

/** 构造宿主环境 mock：内存 storage + 登录恒 302 带 Set-Cookie；返回登录计数 */
function mockHost() {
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
            headers: {
              'Set-Cookie': [`music_dl_session=sess.${state.loginCalls}; Path=/music; HttpOnly`],
            },
          }),
          cancel: () => {},
        }
      },
    },
  }
  return state
}

test('getGmdCookieHeader：并发 forceRefresh 合并为单次登录（单飞）', async () => {
  const env = mockHost()
  const [a, b, c] = await Promise.all([
    getGmdCookieHeader(AUTH_CONFIG, true),
    getGmdCookieHeader(AUTH_CONFIG, true),
    getGmdCookieHeader(AUTH_CONFIG, true),
  ])
  assert.equal(env.loginCalls, 1)
  assert.equal(a.Cookie, 'music_dl_session=sess.1')
  assert.equal(b.Cookie, a.Cookie)
  assert.equal(c.Cookie, a.Cookie)
})

test('getGmdCookieHeader：顺序 forceRefresh 各自重登', async () => {
  const env = mockHost()
  const first = await getGmdCookieHeader(AUTH_CONFIG, true)
  const second = await getGmdCookieHeader(AUTH_CONFIG, true)
  assert.equal(env.loginCalls, 2)
  assert.notEqual(first.Cookie, second.Cookie)
})

test('getGmdCookieHeader：非 force 复用缓存会话，不触发登录', async () => {
  const env = mockHost()
  await getGmdCookieHeader(AUTH_CONFIG, true)
  const cached = await getGmdCookieHeader(AUTH_CONFIG)
  assert.equal(env.loginCalls, 1)
  assert.equal(cached.Cookie, 'music_dl_session=sess.1')
})

test('getGmdCookieHeader：无凭据返回空对象且不登录', async () => {
  const env = mockHost()
  const headers = await getGmdCookieHeader({ baseUrl: 'http://gmd.test' })
  assert.deepEqual(headers, {})
  assert.equal(env.loginCalls, 0)
})
