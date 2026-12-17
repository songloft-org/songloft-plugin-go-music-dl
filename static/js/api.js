// api.js — 网络/HTTP 层
import { store, effectiveQuality } from './state.js'

// go-music-dl 接口都在 base path（默认 /music）前缀下，根地址按 Base Path 拼接，
// 避免拼出 /search 之类 404。basePath 缺省时读 store.config.basePath（上游
// --base-path 改过挂载路径时由配置页填写）。
// 注意：后端 src/config.ts 有一份同实现拷贝（QuickJS/WebView 两个运行时无法共享
// 模块），两处需同步修改。
export function normalizeBaseUrl(raw, basePath) {
  let p = basePath !== undefined && basePath !== null ? String(basePath) : (store.config.basePath || '/music')
  p = (p || '').trim().replace(/\/+$/, '')
  if (!p) p = '/music'
  if (!p.startsWith('/')) p = '/' + p
  let u = (raw || '').trim().replace(/\/+$/, '')
  if (!u) return ''
  if (!u.endsWith(p)) u += p
  return u
}

// go-music-api 的 /api/v1/* 挂在服务根下，不带网页 Base Path 前缀。
// api 模式下封面/探测等直连必须用根地址，否则会拼成 /music/api/v1/... 而 404。
// 后端 src/config.ts 有同名同实现（两个运行时无法共享模块，改动需同步）。
export function rootBaseUrl(raw) {
  return (raw || '').trim().replace(/\/+$/, '')
}

// 判定 hostname 是否为内网（私有/回环）地址：用于「外网访问自动切换 go-music-dl 地址」
export function isInternalHostname(h) {
  if (!h) return true
  h = String(h).toLowerCase()
  return (
    h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' ||
    /^192\.168\./.test(h) || /^10\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  )
}
// 当前是否以外网方式访问主程序（浏览器 hostname 非内网）
export function isExternalAccess() {
  return !isInternalHostname(location.hostname)
}

// 上游 401（前端直连功能）统一文案：直连请求不经过插件后端，无法用「gmd 管理员账号」
// 自动登录（凭据仅对走插件后端的链路生效），故口径是关闭登录/换地址。
// 后端链路的 401 文案在 src/client.ts fetchText（那边填凭据可自愈），两侧口径不同是有意区分。
export const UPSTREAM_AUTH_HINT =
  'go-music-dl 启用了登录鉴权，此功能不可用；请在 go-music-dl 端关闭登录，或改用免鉴权地址'

// 宿主会把 access_token 注入 localStorage['songloft-auth']，插件 API 需要带 Bearer 头
function getAuthHeaders() {
  const headers = { 'Content-Type': 'application/json' }
  try {
    const raw = localStorage.getItem('songloft-auth')
    if (raw) {
      const auth = JSON.parse(raw)
      if (auth && auth.accessToken) {
        headers['Authorization'] = 'Bearer ' + auth.accessToken
      }
    }
  } catch (e) {}
  return headers
}

export async function fetchAuth(url, opts = {}) {
  // opts.headers 与默认鉴权头合并（而非整体覆盖）：sync/import 等长耗时请求
  // 需要额外带 X-Plugin-Timeout-Ms 放宽宿主网关的 30s 调用上限，
  // 若直接展开 opts 会把 Authorization 头挤掉导致 401。
  const { headers: extraHeaders, ...rest } = opts
  const res = await fetch(url, {
    ...rest,
    headers: { ...getAuthHeaders(), ...(extraHeaders || {}) },
  })
  if (res.status === 401) {
    throw new Error('401 未授权：请刷新插件页面后重试')
  }
  if (!res.ok) {
    // 后端会把真实错误放在 { error: "...", detail: "..." } 里，优先展示它们
    let msg = `HTTP ${res.status}`
    try {
      const j = await res.json()
      if (j && j.error) msg = j.error
      if (j && j.detail && j.detail !== j.error) msg += `: ${j.detail}`
    } catch (e) {}
    throw new Error(msg)
  }
  return res.json()
}

// 调宿主上其他插件的 HTTP 路由（根绝对路径，同源，带 Bearer；common.js 的
// apiGet 因 API_BASE='.' 只能命中本插件路由，跨插件须用本函数直连）。
// 404/503（宿主对未加载插件返回 plugin_unavailable）归一为 miot_missing，
// 便于上层给出「未安装 MIoT 插件」的明确提示。
export async function hostPluginFetch(path, opts = {}) {
  let res
  try {
    res = await fetch(path, { headers: getAuthHeaders(), ...opts })
  } catch (e) {
    const err = new Error('网络异常：' + ((e && e.message) || e))
    err.category = 'network'
    throw err
  }
  if (res.status === 404 || res.status === 503) {
    const err = new Error('未检测到 MIoT 插件，请先安装并启用「智能音箱」插件')
    err.category = 'miot_missing'
    throw err
  }
  if (res.status === 401) {
    const err = new Error('401 未授权：请刷新插件页面后重试')
    err.category = 'auth'
    throw err
  }
  const j = await res.json().catch(() => null)
  if (j && j.success === false) {
    const err = new Error(j.error || 'MIoT 调用失败')
    err.category = 'miot_error'
    throw err
  }
  if (!res.ok) {
    const err = new Error('MIoT 请求失败: HTTP ' + res.status)
    err.category = 'miot_error'
    throw err
  }
  return j
}

// 把音源原始封面 CDN 地址转成封面代理地址：
// gmd → /music/cover_proxy；go-music-api → /api/v1/music/cover（同为图片代理）。
// 规避网易云/QQ 等封面的防盗链 403 裂图（代理在中转时去掉了 Referer 限制）。
// 幂等：已代理地址 / data: / blob: / 空值 直接返回原值，避免重复代理。
export function buildCoverUrl(raw) {
  if (!raw) return ''
  if (/^(data:|blob:)/i.test(raw)) return raw
  const base = normalizeBaseUrl(store.config.baseUrl)
  if (!base) return raw
  if (raw.startsWith(base)) return raw // 已是本实例代理地址
  if (store.config.backendType === 'api') {
    return `${rootBaseUrl(store.config.baseUrl)}/api/v1/music/cover?url=${encodeURIComponent(raw)}`
  }
  return `${base}/cover_proxy?url=${encodeURIComponent(raw)}`
}

export const API = {
  config: () => fetchAuth('./config'),
  saveConfig: (cfg) =>
    fetchAuth('./config', { method: 'POST', body: JSON.stringify(cfg) }),
  diagnostics: () => fetchAuth('./diagnostics'),
  search: (q, type, page = 1) =>
    fetchAuth(
      `./search?q=${encodeURIComponent(q)}${
        type ? `&type=${encodeURIComponent(type)}` : ''
      }&page=${page}`,
    ),
  import: (item) =>
    fetchAuth('./import', {
      method: 'POST',
      body: JSON.stringify({ item }),
    }),
  // 批量导入：一次请求写整批歌曲（后端抽样校验 + 一次性批量写宿主），
  // 替代逐首串行 /import，把大歌单从「分钟级」压到「秒级」。
  // X-Plugin-Timeout-Ms：宿主网关默认 30s 就把插件调用掐成 504（上限 300s），
  // 慢速容错路径（逐首探测）可能超过 30s，显式放宽到 180s（与后端 deadline 匹配）。
  importBatch: (items) =>
    fetchAuth('./import/batch', {
      method: 'POST',
      headers: { 'X-Plugin-Timeout-Ms': '180000' },
      body: JSON.stringify({ items }),
    }),
  // 音箱投放：让后端为该歌生成指向 /stream/:token 的对外可达直链
  // （宿主网络地址/网卡信息仅后端可得，前端无法自行推导）
  castStreamUrl: (item) =>
    fetchAuth('./cast/stream-url', {
      method: 'POST',
      body: JSON.stringify({ item }),
    }),
  // ---------- 歌单同步（引擎在后端 src/sync.ts，begin + 循环 step 分步协议） ----------
  // 绑定列表：同步面板渲染「已绑定/上次同步时间」
  syncBindings: () => fetchAuth('./sync/bindings'),
  // 开始同步单张远端歌单：创建会话 + 抓首页（登录失效/网络错误在此快速失败）。
  // X-Plugin-Timeout-Ms：宿主网关默认 30s 就把插件调用掐成 504（调度器
  // defaultCallTimeout=30s，上限 300s），首页抓取最坏可达 30s，放宽到 60s 兜底。
  syncBegin: (pl) =>
    fetchAuth('./sync/begin', {
      method: 'POST',
      headers: { 'X-Plugin-Timeout-Ms': '60000' },
      body: JSON.stringify(pl),
    }),
  // 推进同步会话一步（每步抓一页 / 比对 / 导入 16 首），返回实时进度：
  // { done, phase, pagesDone, totalPages, songsFetched, processed, total, added, dead }
  // 或 { done: true, result }。前端循环调用并逐步刷新行内进度条。
  syncStep: (sessionId) =>
    fetchAuth('./sync/step', {
      method: 'POST',
      headers: { 'X-Plugin-Timeout-Ms': '60000' },
      body: JSON.stringify({ sessionId }),
    }),
  // ---------- 扫码登录（Cookie 由 go-music-dl 落库，插件只做 UI 代理） ----------
  qrSources: () => fetchAuth('./qr/sources'),
  // 创建扫码会话；gmd 侧创建最坏可达 10s+，放宽网关超时到 60s
  qrStart: (source) =>
    fetchAuth('./qr/start', {
      method: 'POST',
      headers: { 'X-Plugin-Timeout-Ms': '60000' },
      body: JSON.stringify({ source }),
    }),
  // 轮询扫码状态：{ status: waiting|scanned|success|expired|failed, message, cookie_saved }
  qrPoll: (source, key) =>
    fetchAuth(`./qr/poll?source=${encodeURIComponent(source)}&key=${encodeURIComponent(key)}`),
  // ---------- 排行榜（仅 go-music-dl 后端有） ----------
  toplists: (sources) =>
    fetchAuth(
      './toplists' + (sources && sources.length ? '?sources=' + sources.map(encodeURIComponent).join(',') : ''),
    ),
  toplistSongs: (source, id) =>
    fetchAuth(
      `./toplist_songs?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}`,
    ),
  // ---------- 下载记录（已下载标记） ----------
  downloadRecords: () => fetchAuth('./downloads/records'),
  // ---------- go-music-api 模式发现页/我的歌单 JSON 转发 ----------
  backendRecommend: (sources) =>
    fetchAuth('./backend/recommend' + (sources && sources.length ? '?sources=' + sources.map(encodeURIComponent).join(',') : '')),
  backendCategories: (sources) =>
    fetchAuth('./backend/categories' + (sources && sources.length ? '?sources=' + sources.map(encodeURIComponent).join(',') : '')),
  backendCategoryPlaylists: (source, categoryId, page = 1) =>
    fetchAuth(`./backend/category_playlists?source=${encodeURIComponent(source)}&categoryId=${encodeURIComponent(categoryId)}&page=${page}`),
  backendUserPlaylists: (sources) =>
    fetchAuth('./backend/user_playlists' + (sources && sources.length ? '?sources=' + sources.map(encodeURIComponent).join(',') : '')),
  // 歌单/专辑详情（api 模式 JSON 全量）
  backendCollectionSongs: (kind, id, source) =>
    fetchAuth(`./backend/collection_songs?kind=${kind}&id=${encodeURIComponent(id)}&source=${encodeURIComponent(source)}`),
}

// 宿主歌单 API：经插件后端代理（/playlists...）调用，避免 common.js 的
// API_BASE='.' 把 /api/v1 拼成相对路径导致 404。插件后端用宿主绝对地址转发。
export const Host = {
  playlists: {
    // 带 _t 防缓存：每次打开面板都拉最新歌单，避免浏览器缓存了创建前的旧列表
    list: () => window.SongloftPlugin.apiGet('/playlists?_t=' + Date.now()),
    create: (playlist) => window.SongloftPlugin.apiPost('/playlists', playlist),
    addSongs: (id, songIds) =>
      window.SongloftPlugin.apiPost(`/playlists/${id}/songs`, {
        song_ids: songIds,
      }),
  },
}

// go-music-dl 是跨域 HTTP 服务；WebView 默认可能附带凭据发起跨域请求，
// 而服务端同时返回 `Access-Control-Allow-Origin: *` 与 `Allow-Credentials: true`，
// 浏览器对「凭据请求 + *」组合会直接拒绝 CORS。显式 credentials:'omit' 让请求变为
// 非凭据，使 * 生效，规避「due to access control checks」报错。
export function gmdFetch(url, opts = {}) {
  return fetch(url, { credentials: 'omit', ...opts })
}

// 上游是否已确认开启站点鉴权（首次直连 401 后置位）：置位后跳过注定 401 的直连，
// 直接走插件代理。仅页面会话内存态，重载插件页后重新探测一次，代价一次 401 往返。
let upstreamAuthRequired = false

// gmdFetchSmart — 前端直连的「401 自动回退代理」包装（issue #8 方案 B）。
// 优先直连 go-music-dl：未开鉴权的部署行为与历史完全一致（不触发任何新路径）；
// 直连返回 401（上游开启 requireAuth）时记住状态，改走插件后端代理
// （/backend/gmd 白名单转发，插件侧自动携带管理员会话并支持 401 重登重试）。
// 返回与 fetch Response 同形的最小对象（ok/status/text/json），调用点无感切换。
// params 可带或不带前导 '?'（discover 的 cat.query 自带）。
export async function gmdFetchSmart(path, params) {
  const q = params ? String(params).replace(/^\?+/, '') : ''
  if (!upstreamAuthRequired) {
    const b = normalizeBaseUrl(store.config.baseUrl)
    const res = await gmdFetch(`${b}${path}${q ? '?' + q : ''}`, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    })
    if (res.status !== 401) return res
    upstreamAuthRequired = true
  }
  // 回退代理：X-Plugin-Timeout-Ms 放宽宿主网关 30s 默认值（后端 fetch 上游上限 30s）
  const r = await fetchAuth(
    `./backend/gmd?path=${encodeURIComponent(path)}${q ? '&' + q : ''}`,
    { headers: { 'X-Plugin-Timeout-Ms': '45000' } },
  )
  const status = Number(r && r.status) || 0
  const body = String((r && r.body) ?? '')
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    json: async () => JSON.parse(body),
  }
}

// 判断 fetch 失败是否为网络层错误（地址错误/服务未启动/CORS 等），便于给出友好提示。
// 注意：不能只看 e.name === 'TypeError'——任何 TypeError（如 xxx.find is not a function）
// 都会被误判为网络错误，导致代码 bug 伪装成「请检查服务地址」；必须匹配 fetch 在
// 各浏览器下的真实网络异常文案（Chrome: Failed to fetch / Firefox: NetworkError... /
// Safari: Load failed）。
export function isNetworkError(e) {
  const msg = (e && e.message) || ''
  return /failed to fetch|networkerror|network request failed|load failed/i.test(msg)
}

// 失败原因分类：网络 / 鉴权 / 音源失效 / 未知
export const ERR_NETWORK = 'network'
export const ERR_AUTH = 'auth'
export const ERR_SOURCE = 'source'
export const ERR_UNKNOWN = 'unknown'
// 把异常归为四类之一，并返回原始 detail（后端真实错误信息），供上层拼装友好文案
export function classifyError(e) {
  const msg = e && e.message ? String(e.message) : ''
  const name = (e && e.name) || ''
  // 1) 鉴权失效：401 未授权 / 登录态过期 / cookie 失效
  // token/cookie 仅匹配明确的失效语义（"invalid token"、业务错误里的 cookie 字样
  // 不应一律归为鉴权问题）；401/未授权/登录失效仍直接命中
  if (/401|未授权|未登录|登录失效|鉴权|token (expired|invalid)|cookie (失效|过期)/i.test(msg) || name === 'AuthError') {
    return { category: ERR_AUTH, detail: msg }
  }
  // 2) 音源失效：后端明确告知音源不可用 / 已下架
  if (/音源已失效|资源已失效|链接失效|已下架|无可用音源|版权/i.test(msg)) {
    return { category: ERR_SOURCE, detail: msg }
  }
  // 3) 网络层：fetch 抛 TypeError（CORS/地址错/服务未启）、超时/Abort
  if (isNetworkError(e) || name === 'AbortError' || /timeout|超时|aborted/i.test(msg)) {
    return { category: ERR_NETWORK, detail: msg }
  }
  return { category: ERR_UNKNOWN, detail: msg }
}

// 把错误转成「带分类 + 修复建议」的友好文案，统一失败提示口径
export function friendlyError(e, fallback) {
  const { category, detail } = classifyError(e)
  const tail = detail ? `（${detail}）` : ''
  switch (category) {
    case ERR_NETWORK:
      return `网络异常，无法连接服务${tail}请检查服务地址是否正确、go-music-dl 是否已启动`
    case ERR_AUTH:
      return `鉴权失效${tail}请刷新插件页面后重试`
    case ERR_SOURCE:
      return `音源失效，该音源已不可用${tail}已自动尝试换源`
    default:
      return (fallback || '操作失败') + tail
  }
}

// 轻量探测服务是否可达：GET 带结尾斜杠的 /music/ 地址，避免裸 /music 触发 301
// 重定向（重定向响应无 CORS 头会被浏览器拦截）；带 4s 超时。
export async function probeService(base) {
  const norm = normalizeBaseUrl(base)
  if (!norm) return { ok: false }
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 4000)
    const res = await gmdFetch(norm + '/', {
      method: 'GET',
      signal: ctrl.signal,
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    })
    clearTimeout(timer)
    return { ok: true, status: res.status }
  } catch (e) {
    return { ok: false }
  }
}

export function setConnStatus(text, kind) {
  const el = document.getElementById('connStatus')
  if (!el) return
  el.textContent = text
  el.className = 'conn-status ' + (kind || '')
}

// 设置页「测试连接」：内网与外网地址并发探测，分别显示结果（外网为空则提示共用内网）
export async function testConnection() {
  const internal = (store.config.internalBaseUrl || store.config.baseUrl || '').trim()
  const external = (store.config.externalBaseUrl || '').trim()
  if (!internal) {
    setConnStatus('请先填写内网/默认服务地址', 'err')
    return
  }
  setConnStatus('正在连接…', 'pending')
  const [ri, re] = await Promise.all([
    probeService(internal),
    external ? probeService(external) : Promise.resolve(null),
  ])
  const parts = [ri.ok ? '内网 ✓' : '内网 ✗']
  if (external) parts.push(re && re.ok ? '外网 ✓' : '外网 ✗')
  else parts.push('外网 未填（共用内网）')
  const allOk = ri.ok && (external ? re && re.ok : true)
  setConnStatus(parts.join(' ｜ '), allOk ? 'ok' : 'err')
}

// 调 /switch_source 找可播替代音源。
// opts.current: 需排除的当前源（多轮换源时传上一次换到的源，服务端据此找下一个源）
// opts.target: 指定目标音源
// 返回：成功->新歌对象, 无可用->false, 网络错误->null
export async function switchSource(song, opts = {}) {
  const base = normalizeBaseUrl(store.config.baseUrl)
  if (!base) return null
  const p = new URLSearchParams({
    name: song.name || '',
    artist: song.artist || '',
    source: song.source || '',
    current: opts.current || song.source || '',
    duration: song.duration || 0,
  })
  if (opts.target) p.set('target', opts.target)
  try {
    const res = await gmdFetchSmart('/switch_source', p.toString())
    if (res.status === 404) return false
    if (!res.ok) return null
    const j = await res.json()
    if (!j || !j.id) return false
    return {
      id: j.id,
      source: j.source,
      name: j.name,
      artist: j.artist,
      album: j.album,
      cover: j.cover,
      duration: j.duration,
      extra: j.extra || {},
    }
  } catch {
    return null
  }
}

// 调上游 /inspect 拿歌曲可达性与比特率：{ valid, bitrate }
// valid=true 可播 / false 失效 / null 网络请求错误。统一放这里供 songlist（列表徽标）
// 与 player（播放条音质识别）共用——原先两处各写一份，曾出现实现漂移。
// gmd：/music/inspect（id/source/duration/extra）；go-music-api：/api/v1/music/inspect
// （仅 id/source/duration，端点路径与参数集不同——漏分流会把全部歌曲误标失效）。
// inspect 结果短 memo：同一首歌会被列表徽标（scheduleInspect 逐卡检测）、
// 切多选模式重渲染、播放条音质识别重复调用 2-3 次，45s 内直接复用结果。
// key 与 songlist.js songKey 同格式（source__id），两处需同步。
const INSPECT_MEMO_TTL = 45_000
const inspectMemo = new Map() // key -> { at, result }
function inspectMemoKey(song) {
  return `${(song && song.source) || ''}__${song && song.id != null ? song.id : ''}`
}

export async function inspectSong(song) {
  const base = normalizeBaseUrl(store.config.baseUrl)
  if (!base) return { valid: null, bitrate: '' }
  const memoKey = inspectMemoKey(song)
  const memoHit = inspectMemo.get(memoKey)
  if (memoHit && Date.now() - memoHit.at < INSPECT_MEMO_TTL) return memoHit.result
  // 与 buildStreamUrl 同款：网易云注入音质档位，使列表显示的 bitrate = 实际播放音质
  const extra = { ...(song.extra || {}) }
  if (song.source === 'netease') extra.level = effectiveQuality()
  try {
    const res =
      store.config.backendType === 'api'
        ? await gmdFetch(
            `${rootBaseUrl(store.config.baseUrl)}/api/v1/music/inspect?id=${encodeURIComponent(song.id)}&source=${encodeURIComponent(song.source)}&duration=${song.duration || 0}`,
            { headers: { 'X-Requested-With': 'XMLHttpRequest' } },
          )
        : await gmdFetchSmart(
            '/inspect',
            new URLSearchParams({
              id: song.id,
              source: song.source,
              duration: song.duration || 0,
              extra: JSON.stringify(extra),
            }).toString(),
          )
    const result = !res.ok
      ? { valid: false, bitrate: '' }
      : await res
          .json()
          .then((j) => ({ valid: !!(j && j.valid === true), bitrate: (j && j.bitrate) || '' }))
          .catch(() => ({ valid: false, bitrate: '' }))
    inspectMemo.set(memoKey, { at: Date.now(), result })
    // 容量兜底：Map 按插入序淘汰最旧（检查会话切换后旧条目不再有命中率）
    if (inspectMemo.size > 300) {
      const oldest = inspectMemo.keys().next().value
      if (oldest !== undefined) inspectMemo.delete(oldest)
    }
    return result
  } catch {
    return { valid: null, bitrate: '' }
  }
}
