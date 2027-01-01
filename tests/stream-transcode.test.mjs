// Bilibili ftypiso5 转码流测试（由 npm test 预先用 esbuild 转译）
import { test } from 'node:test'
import assert from 'node:assert/strict'

const {
  isIsoBmff,
  parseContentRangeTotal,
  getHeader,
  sliceIntoChunks,
  canTranscodeStream,
  handleTranscodedStream,
  TRANSCODE_MAX_WRITE_BYTES,
  TRANSCODE_OUTPUT_PRESET,
} = await import('./.gen/stream-transcode.mjs')

function makeFtypBytes(size) {
  const buf = new Uint8Array(size)
  // 00 00 00 20 66 74 79 70 69 73 6f 35 ("ftypiso5")
  buf.set([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x35], 0)
  for (let i = 12; i < size; i++) buf[i] = i & 0xff
  return buf
}

function makeMp3Bytes(size) {
  const buf = new Uint8Array(size)
  buf.set([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00], 0) // "ID3"
  return buf
}

function makeMockStreamFromBytes(bytes, status, headers) {
  let pos = 0
  let cancelled = false
  return {
    get cancelled() { return cancelled },
    response: Promise.resolve({ status, headers }),
    read: async () => {
      if (cancelled || pos >= bytes.byteLength) return null
      const end = Math.min(pos + 16384, bytes.byteLength)
      const slice = bytes.slice(pos, end)
      pos = end
      return slice
    },
    cancel: async () => { cancelled = true },
  }
}

function makeMockResponseStream() {
  let closeHandler = null
  let resolveDone
  const done = new Promise((r) => { resolveDone = r })
  const state = {
    stream: { streamId: 'mock-resp-1' },
    streamId: 'mock-resp-1',
    responded: null,
    writes: [],
    ended: false,
    aborted: false,
    done,
    respond: async (r) => { state.responded = r },
    write: async (data, opts) => { state.writes.push({ data, opts }) },
    end: async () => { state.ended = true; resolveDone() },
    abort: async () => { state.aborted = true; resolveDone() },
    onClose: (fn) => { closeHandler = fn },
    triggerClose: () => { if (closeHandler) closeHandler({ reason: 'client disconnected' }) },
  }
  return state
}

function makeMockTranscoder(onInputComplete) {
  const writtenChunks = []
  let inputClosed = false
  let cancelled = false
  let outEmitted = false
  let waitClose
  const closedPromise = new Promise((r) => { waitClose = r })
  return {
    writtenChunks,
    get inputClosed() { return inputClosed },
    get cancelled() { return cancelled },
    write: async (data) => {
      assert.ok(data.byteLength <= TRANSCODE_MAX_WRITE_BYTES, `write exceeded 64KiB: ${data.byteLength}`)
      writtenChunks.push(data.slice())
    },
    closeInput: async () => {
      inputClosed = true
      if (onInputComplete) onInputComplete()
      waitClose()
    },
    read: async (opts) => {
      assert.deepEqual(opts, { base64: true })
      if (cancelled) return null
      if (!inputClosed) {
        await closedPromise
        if (cancelled) return null
      }
      if (outEmitted) return null
      outEmitted = true
      return Buffer.from([0xff, 0xfb, 0xb4, 0x64]).toString('base64')
    },
    result: async () => ({ exitCode: 0, stderr: '', error: '' }),
    cancel: async () => {
      cancelled = true
      waitClose()
    },
  }
}

test('纯函数：isIsoBmff / parseContentRangeTotal / getHeader / sliceIntoChunks', () => {
  assert.equal(isIsoBmff(makeFtypBytes(16)), true)
  assert.equal(isIsoBmff(makeMp3Bytes(16)), false)
  assert.equal(isIsoBmff(new Uint8Array(7)), false)
  assert.equal(parseContentRangeTotal('bytes 0-65535/3145728'), 3145728)
  assert.equal(parseContentRangeTotal('bytes 0-65535/*'), null)
  assert.equal(parseContentRangeTotal(''), null)
  assert.equal(getHeader({ 'Content-Type': ['audio/mpeg'] }, 'content-type'), 'audio/mpeg')
  assert.equal(getHeader({ 'content-range': 'bytes 0-1/2' }, 'Content-Range'), 'bytes 0-1/2')
  const slices = sliceIntoChunks(new Uint8Array(150000), 65536)
  assert.deepEqual(slices.map((s) => s.byteLength), [65536, 65536, 18928])
})

test('canTranscodeStream：缺任意宿主能力均返回 false', () => {
  const prev = globalThis.songloft
  try {
    globalThis.songloft = {}
    assert.equal(canTranscodeStream({}), false)
    globalThis.songloft = {
      net: { httpStream: () => {} },
      transcode: { openStream: async () => {} },
    }
    assert.equal(canTranscodeStream({}), false)
    assert.equal(canTranscodeStream({ createStream: () => {} }), true)
  } finally {
    globalThis.songloft = prev
  }
})

test('ftypiso5 多段 Range 流经宿主转码器输出 CBR MP3', async () => {
  const prev = globalThis.songloft
  const fullData = makeFtypBytes(350_000)
  const ranges = []
  let openOpts = null
  const transcoder = makeMockTranscoder()
  const resStream = makeMockResponseStream()

  globalThis.songloft = {
    net: {
      httpStream: (_url, opts) => {
        const range = opts.headers.Range
        ranges.push(range)
        const m = /bytes=(\d+)-(\d+)/.exec(range)
        const start = Number(m[1])
        const end = Math.min(Number(m[2]), fullData.byteLength - 1)
        const slice = fullData.slice(start, end + 1)
        return makeMockStreamFromBytes(slice, 206, {
          'Content-Type': ['audio/mpeg'],
          'Content-Range': [`bytes ${start}-${end}/${fullData.byteLength}`],
        })
      },
    },
    transcode: {
      openStream: async (opts) => {
        openOpts = opts
        return transcoder
      },
    },
  }

  try {
    const req = { createStream: () => resStream }
    const ret = await handleTranscodedStream(req, 'http://example.local:8080/music/download?id=BV1%7C1&source=bilibili&stream=1')
    assert.equal(ret, resStream)
    await resStream.done

    assert.deepEqual(openOpts, { input: { format: 'auto' }, output: { preset: TRANSCODE_OUTPUT_PRESET } })
    assert.ok(ranges.length >= 2, `expected multi-range fetch, got ${ranges.length}`)
    assert.equal(ranges[0], 'bytes=0-65535')
    assert.equal(ranges[1], 'bytes=65536-327679')
    assert.equal(transcoder.inputClosed, true)
    assert.equal(transcoder.cancelled, true)
    const fedBytes = transcoder.writtenChunks.reduce((n, c) => n + c.byteLength, 0)
    assert.equal(fedBytes, fullData.byteLength)
    assert.deepEqual(resStream.responded, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'no-store',
        'Accept-Ranges': 'none',
      },
    })
    assert.equal(resStream.writes.length, 1)
    assert.deepEqual(resStream.writes[0].opts, { base64: true })
    assert.equal(resStream.ended, true)
  } finally {
    globalThis.songloft = prev
  }
})

test('非 ftyp 首部（如 ID3 MP3）跳过转码器直接透传', async () => {
  const prev = globalThis.songloft
  const fullData = makeMp3Bytes(70_000)
  let openCalls = 0
  const resStream = makeMockResponseStream()

  globalThis.songloft = {
    net: {
      httpStream: (_url, opts) => {
        const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.Range)
        const start = Number(m[1])
        const end = Math.min(Number(m[2]), fullData.byteLength - 1)
        return makeMockStreamFromBytes(fullData.slice(start, end + 1), 206, {
          'Content-Type': ['audio/mpeg'],
          'Content-Range': [`bytes ${start}-${end}/${fullData.byteLength}`],
        })
      },
    },
    transcode: {
      openStream: async () => { openCalls++; throw new Error('should not open') },
    },
  }

  try {
    await handleTranscodedStream({ createStream: () => resStream }, 'http://example.local:8080/music/download')
    await resStream.done
    assert.equal(openCalls, 0)
    const totalOut = resStream.writes.reduce((n, w) => n + w.data.byteLength, 0)
    assert.equal(totalOut, fullData.byteLength)
    assert.equal(resStream.ended, true)
  } finally {
    globalThis.songloft = prev
  }
})

test('上游返回 200（忽略 Range）时首包不足 8 字节仍可正确探测 ftyp 并完整转码', async () => {
  const prev = globalThis.songloft
  const fullData = makeFtypBytes(10_000)
  const transcoder = makeMockTranscoder()
  const resStream = makeMockResponseStream()
  let readIdx = 0
  const pieces = [fullData.slice(0, 4), fullData.slice(4, 12), fullData.slice(12)]

  globalThis.songloft = {
    net: {
      httpStream: () => ({
        response: Promise.resolve({ status: 200, headers: { 'Content-Type': ['audio/mpeg'] } }),
        read: async () => (readIdx < pieces.length ? pieces[readIdx++] : null),
        cancel: async () => {},
      }),
    },
    transcode: {
      openStream: async () => transcoder,
    },
  }

  try {
    await handleTranscodedStream({ createStream: () => resStream }, 'http://example.local:8080/music/download')
    await resStream.done
    assert.equal(transcoder.inputClosed, true)
    const fedBytes = transcoder.writtenChunks.reduce((n, c) => n + c.byteLength, 0)
    assert.equal(fedBytes, fullData.byteLength)
    assert.equal(resStream.ended, true)
  } finally {
    globalThis.songloft = prev
  }
})

test('上游 404/502 或转码器打开失败在 createStream 前返回对应状态码', async () => {
  const prev = globalThis.songloft
  let created = 0
  const req = { createStream: () => { created++; return makeMockResponseStream() } }

  try {
    globalThis.songloft = {
      net: {
        httpStream: () => ({
          response: Promise.resolve({ status: 404, headers: {} }),
          read: async () => null,
          cancel: async () => {},
        }),
      },
      transcode: { openStream: async () => { throw new Error('unused') } },
    }
    const r404 = await handleTranscodedStream(req, 'http://example.local:8080/music/download')
    assert.equal(r404.statusCode, 404)
    assert.equal(created, 0)

    const ftyp = makeFtypBytes(16)
    globalThis.songloft = {
      net: {
        httpStream: () => makeMockStreamFromBytes(ftyp, 206, {
          'Content-Type': ['audio/mpeg'],
          'Content-Range': ['bytes 0-15/16'],
        }),
      },
      transcode: { openStream: async () => { throw new Error('max 4 concurrent transcode streams') } },
    }
    const r503 = await handleTranscodedStream(req, 'http://example.local:8080/music/download')
    assert.equal(r503.statusCode, 503)
    assert.equal(created, 0)
  } finally {
    globalThis.songloft = prev
  }
})

test('客户端断开触发 onClose 时取消上游拉流与转码会话', async () => {
  const prev = globalThis.songloft
  const resStream = makeMockResponseStream()
  let cancelledCount = 0
  let releaseRead
  const transcoder = {
    write: async () => {},
    closeInput: async () => {},
    read: () => new Promise((resolve) => { releaseRead = () => resolve(null) }),
    result: async () => ({ exitCode: 0, stderr: '' }),
    cancel: async () => {
      cancelledCount++
      if (releaseRead) releaseRead()
    },
  }
  const ftyp = makeFtypBytes(200_000)
  let httpCancelled = false
  let firstCall = true

  globalThis.songloft = {
    net: {
      httpStream: () => {
        if (firstCall) {
          firstCall = false
          return makeMockStreamFromBytes(ftyp.slice(0, 65536), 206, {
            'Content-Type': ['audio/mpeg'],
            'Content-Range': [`bytes 0-65535/${ftyp.byteLength}`],
          })
        }
        let rejectResp
        return {
          response: new Promise((_resolve, reject) => { rejectResp = reject }),
          read: async () => null,
          cancel: async () => {
            httpCancelled = true
            if (rejectResp) rejectResp(new Error('cancelled'))
          },
        }
      },
    },
    transcode: { openStream: async () => transcoder },
  }

  try {
    await handleTranscodedStream({ createStream: () => resStream }, 'http://example.local:8080/music/download')
    await new Promise((r) => setTimeout(r, 10))
    resStream.triggerClose()
    await resStream.done
    assert.ok(cancelledCount >= 1)
    assert.equal(httpCancelled, true)
  } finally {
    globalThis.songloft = prev
  }
})
