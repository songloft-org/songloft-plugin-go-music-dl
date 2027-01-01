// /stream 直链 token 的签名/过期测试（由 npm test 预先用 esbuild 转译）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'

// 模拟宿主注入：签名原语 + 持久化 storage
const store = new Map()
globalThis.songloft = {
  storage: {
    get: async (k) => (store.has(k) ? store.get(k) : null),
    set: async (k, v) => { store.set(k, v) },
  },
}
globalThis.__go_crypto_sha256 = (s) => createHash('sha256').update(s).digest('hex')
globalThis.__go_crypto_random_bytes = (n) => randomBytes(n).toString('hex')

const {
  encodeStreamToken,
  decodeStreamToken,
  slimSongForStreamToken,
  StreamTokenError,
  STREAM_TOKEN_TTL_MS,
  resetStreamSecretForTest,
} = await import('./.gen/stream-token.mjs')
const { buildDownloadUrl } = await import('./.gen/client.mjs')

const song = { id: '123', source: 'netease', name: '晴天' }
const now = 1_700_000_000_000

test('签名 token 往返且密钥已持久化', async () => {
  const tok = await encodeStreamToken(song, now)
  assert.equal(tok.split('.').length, 2)
  assert.deepEqual(await decodeStreamToken(tok, now), song)
  assert.ok([...store.values()][0])
})

test('篡改 body 或签名一律拒绝', async () => {
  const tok = await encodeStreamToken(song, now)
  const [body, sig] = tok.split('.')
  await assert.rejects(() => decodeStreamToken(`${body}x.${sig}`, now), StreamTokenError)
  await assert.rejects(() => decodeStreamToken(`${body}.deadbeef`, now), StreamTokenError)
})

test('过期 token 与历史无签名 token 均拒绝', async () => {
  const tok = await encodeStreamToken(song, now)
  await assert.rejects(
    () => decodeStreamToken(tok, now + STREAM_TOKEN_TTL_MS + 1),
    StreamTokenError,
  )
  // 旧版 token 是单段 base64url(JSON)，既无签名也无 exp
  await assert.rejects(() => decodeStreamToken('eyJpZCI6IjEyMyJ9', now), StreamTokenError)
})

test('不同歌曲生成不同 token，同一密钥下均可解码', async () => {
  const a = await encodeStreamToken(song, now)
  const b = await encodeStreamToken({ ...song, id: '456' }, now)
  assert.notEqual(a, b)
  assert.equal((await decodeStreamToken(b, now)).id, '456')
})

test('CSPRNG 不可用（空串/过短）时不签发直链、拒绝校验，且不落盘弱密钥', async () => {
  resetStreamSecretForTest()
  store.clear()
  const origRandom = globalThis.__go_crypto_random_bytes
  globalThis.__go_crypto_random_bytes = () => ''
  try {
    // 编码端：无安全密钥 → 返回 null（调用方走入库播放回退，绝不回退 Math.random）
    assert.equal(await encodeStreamToken(song, now), null)
    // 解码端：格式有效的 token 也拒绝，且此时密钥不可用不触发签名退化
    await assert.rejects(() => decodeStreamToken('aaaa.bbbb', now), StreamTokenError)
    // 过短密钥同样拒绝
    globalThis.__go_crypto_random_bytes = () => 'short'
    assert.equal(await encodeStreamToken(song, now), null)
    // 不落盘空/弱密钥
    assert.equal(store.size, 0)
  } finally {
    globalThis.__go_crypto_random_bytes = origRandom
    resetStreamSecretForTest()
  }
})

test('格式非法的 token 不触发密钥生成/storage 写入', async () => {
  resetStreamSecretForTest()
  store.clear()
  const calls = { get: 0, set: 0 }
  globalThis.songloft.storage = {
    get: async (k) => { calls.get++; return store.has(k) ? store.get(k) : null },
    set: async (k, v) => { calls.set++; store.set(k, v) },
  }
  try {
    await assert.rejects(() => decodeStreamToken('not-a-signed-token', now), StreamTokenError)
    assert.equal(calls.get, 0)
    assert.equal(calls.set, 0)
  } finally {
    resetStreamSecretForTest()
  }
})

test('slimSongForStreamToken：酷狗最坏情况完整 URL 远低于 1023 字节（< 500 字节）', async () => {
  const fullKugou = {
    id: '83368470292244265486BF864701222C',
    source: 'kugou',
    name: '这是一首标题特别特别特别特别长的测试歌曲 (Live 演唱会特别版)',
    artist: '测试歌手甲 / 测试歌手乙 / 测试歌手丙',
    album: '这是一张名字特别特别特别长的专辑名称 Deluxe Edition',
    cover: 'http://imge.kugou.com/stdmusic/400/20260101/20260101120000123456.jpg',
    duration: 289,
    extra: {
      hash: '83368470292244265486BF864701222C',
      sq_hash: '11111111111111111111111111111111',
      hq_hash: '22222222222222222222222222222222',
      res_hash: '33333333333333333333333333333333',
      ogg_320_hash: '44444444444444444444444444444444',
      ogg_128_hash: '55555555555555555555555555555555',
      file_hash: '66666666666666666666666666666666',
      mv_hash: '77777777777777777777777777777777',
      hash_128: '88888888888888888888888888888888',
      hash_320: '99999999999999999999999999999999',
      hash_flac: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      album_audio_id: '1234567890',
      audio_id: '1234567891',
      album_id: '9876543210',
      privilege: '10',
      quality: 'flac',
      extName: 'flac',
      bitRate: 999,
    },
  }
  const basePrefix = 'http://192.0.2.10:58091/api/v1/jsplugin/go-music-dl/stream/'
  const rawTok = await encodeStreamToken(fullKugou, now)
  const slimmed = slimSongForStreamToken(fullKugou)
  const slimTok = await encodeStreamToken(slimmed, now)
  const rawUrl = `${basePrefix}${rawTok}`
  const slimUrl = `${basePrefix}${slimTok}`

  assert.ok(rawUrl.length > 1023, `baseline url expected > 1023, got ${rawUrl.length}`)
  assert.ok(slimUrl.length < 500, `slim url expected < 500, got ${slimUrl.length}`)
  assert.deepEqual(await decodeStreamToken(slimTok, now), {
    id: '83368470292244265486BF864701222C',
    source: 'kugou',
    extra: {
      album_audio_id: '1234567890',
      audio_id: '1234567891',
      album_id: '9876543210',
      privilege: '10',
      quality: 'flac',
    },
  })

  // 当 extra.hash 与 id 不同时必须保留
  const diffHash = slimSongForStreamToken({
    ...fullKugou,
    extra: { ...fullKugou.extra, hash: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' },
  })
  assert.equal(diffHash.extra.hash, 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB')
  const diffHashUrl = `${basePrefix}${await encodeStreamToken(diffHash, now)}`
  assert.ok(diffHashUrl.length < 500, `diff-hash kugou url expected < 500, got ${diffHashUrl.length}`)
})

test('slimSongForStreamToken：保留各音源 buildDownloadUrl 所需的最小 extra 字段', () => {
  const cases = [
    {
      song: {
        id: 'BV1xx411c7mD|123456',
        source: 'bilibili',
        name: 'Video',
        artist: 'UP',
        album: '',
        cover: 'http://i0.hdslb.com/a.jpg',
        duration: 210,
        extra: { bvid: 'BV1xx411c7mD', cid: '123456', desc: 'long description', aid: '99' },
      },
      expectedExtra: { bvid: 'BV1xx411c7mD', cid: '123456' },
    },
    {
      song: {
        id: '186016',
        source: 'netease',
        name: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        cover: 'http://p1.music.126.net/a.jpg',
        duration: 269,
        extra: { song_id: '186016', level: 'exhigh', br: 320000, unused: 'x' },
      },
      expectedExtra: { song_id: '186016', level: 'exhigh' },
    },
    {
      song: {
        id: '0039MnYb0qxYhV',
        source: 'qq',
        name: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        cover: 'http://y.gtimg.cn/a.jpg',
        duration: 269,
        extra: { songmid: '0039MnYb0qxYhV', media_mid: '001', strMediaMid: '002', quality: '320' },
      },
      expectedExtra: { songmid: '0039MnYb0qxYhV', quality: '320' },
    },
    {
      song: {
        id: '999',
        source: 'custom-future-source',
        name: 'Song',
        artist: 'Artist',
        album: 'Album',
        cover: 'http://cdn/a.jpg',
        duration: 100,
        extra: { token: 'abc', empty: '' },
      },
      expectedExtra: { token: 'abc' },
    },
  ]

  for (const { song, expectedExtra } of cases) {
    const slim = slimSongForStreamToken(song)
    assert.deepEqual(slim, { id: song.id, source: song.source, extra: expectedExtra })
    const expectedUrl = buildDownloadUrl({ ...song, extra: expectedExtra }, 'http://example.local:8080', '/music', false)
    const actualUrl = buildDownloadUrl(
      { id: slim.id, source: slim.source, name: '', artist: '', album: '', cover: '', duration: 0, extra: slim.extra || {} },
      'http://example.local:8080',
      '/music',
      false,
    )
    assert.equal(actualUrl, expectedUrl)
  }
})
