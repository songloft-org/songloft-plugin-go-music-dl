// Bilibili DASH (ftypiso5 fMP4/M4S) 实时转码为 CBR MP3（走宿主 songloft.transcode +
// req.createStream() + songloft.net.httpStream）。
//
// 背景：go-music-dl 的 /download?source=bilibili&stream=1 返回 ftypiso5 容器但
// Content-Type 仍标 audio/mpeg，部分硬件音箱无法解码。这里在插件内探测首段字节：
// 命中 ftyp 容器则经宿主托管 FFmpeg 转为 CBR 192k MP3 流式返回，避免依赖外部进程；
// 上游采用 Range 分片拉取（规避 songloft.net.httpStream 单请求 30s 硬超时）。
// 老宿主缺任意能力时由调用方回退到 302 重定向。

import type { HTTPRequest, HTTPResponse } from '@songloft/plugin-sdk'
import { jsonResponse } from '@songloft/plugin-sdk'

export const INITIAL_RANGE_BYTES = 64 * 1024
export const RANGE_CHUNK_BYTES = 256 * 1024
export const TRANSCODE_MAX_WRITE_BYTES = 64 * 1024
export const HTTP_STREAM_TIMEOUT_MS = 25_000
export const RESPONSE_WRITE_TIMEOUT_MS = 30_000
export const TRANSCODE_OUTPUT_PRESET = 'mp3-192k'

interface HttpStreamResponse {
  status: number
  headers: Record<string, string[] | string>
}

interface HttpStreamHandle {
  response: Promise<HttpStreamResponse>
  read(): Promise<Uint8Array | null>
  cancel(): Promise<void>
}

interface TranscodeStreamHandle {
  write(data: Uint8Array): Promise<void>
  read(options: { base64: true }): Promise<string | null>
  closeInput(): Promise<void>
  result(): Promise<{ exitCode: number; stderr: string; error?: string }>
  cancel(): Promise<void>
}

interface ResponseStreamHandle {
  stream: { streamId: string }
  streamId: string
  respond(response: { status: number; headers: Record<string, string> }): Promise<void>
  write(data: Uint8Array | string, options?: { base64?: boolean }): Promise<void>
  end(): Promise<void>
  abort(): Promise<void>
  onClose(handler: (info?: unknown) => void): void
}

type HttpStreamFn = (
  url: string,
  options?: { method?: string; headers?: Record<string, string>; timeoutMs?: number },
) => HttpStreamHandle

type OpenTranscodeFn = (options: {
  input: { format: string; codec?: string }
  output: { preset: string }
}) => Promise<TranscodeStreamHandle>

type CreateResponseStreamFn = (options?: { writeTimeoutMs?: number }) => ResponseStreamHandle

export function canTranscodeStream(req: HTTPRequest): boolean {
  const g = globalThis as any
  return (
    typeof (req as any)?.createStream === 'function' &&
    typeof g?.songloft?.transcode?.openStream === 'function' &&
    typeof g?.songloft?.net?.httpStream === 'function'
  )
}

/** ISO BMFF 容器探测（ftyp box 位于偏移 4..8，覆盖 ftypiso5 / M4S / M4A 等）。 */
export function isIsoBmff(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[4] === 0x66 && // f
    bytes[5] === 0x74 && // t
    bytes[6] === 0x79 && // y
    bytes[7] === 0x70 // p
  )
}

export function getHeader(
  headers: Record<string, string[] | string> | undefined,
  name: string,
): string {
  if (!headers) return ''
  const target = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== target) continue
    const val = headers[key]
    if (Array.isArray(val)) return String(val[0] || '')
    return String(val || '')
  }
  return ''
}

export function parseContentRangeTotal(contentRange: string): number | null {
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(String(contentRange || ''))
  if (!m) return null
  const total = Number(m[1])
  return Number.isFinite(total) && total >= 0 ? total : null
}

export function concatChunks(chunks: Uint8Array[], totalLen?: number): Uint8Array {
  let len = totalLen
  if (len === undefined) {
    len = 0
    for (const c of chunks) len += c.byteLength
  }
  const out = new Uint8Array(len)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

export function sliceIntoChunks(bytes: Uint8Array, maxSize = TRANSCODE_MAX_WRITE_BYTES): Uint8Array[] {
  if (bytes.byteLength <= maxSize) return bytes.byteLength ? [bytes] : []
  const out: Uint8Array[] = []
  for (let offset = 0; offset < bytes.byteLength; offset += maxSize) {
    out.push(bytes.subarray(offset, Math.min(offset + maxSize, bytes.byteLength)))
  }
  return out
}

async function readStreamAll(handle: HttpStreamHandle): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const chunk = await handle.read()
    if (chunk === null) break
    if (chunk.byteLength > 0) {
      chunks.push(chunk)
      total += chunk.byteLength
    }
  }
  return concatChunks(chunks, total)
}

async function readAtLeast(handle: HttpStreamHandle, minBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  while (total < minBytes) {
    const chunk = await handle.read()
    if (chunk === null) break
    if (chunk.byteLength > 0) {
      chunks.push(chunk)
      total += chunk.byteLength
    }
  }
  return concatChunks(chunks, total)
}

async function fetchRangeChunk(
  httpStream: HttpStreamFn,
  url: string,
  start: number,
  end: number,
): Promise<{
  status: number
  contentType: string
  total: number | null
  data: Uint8Array
  isRange: boolean
  handle?: HttpStreamHandle
}> {
  const handle = httpStream(url, {
    method: 'GET',
    headers: { Range: `bytes=${start}-${end}` },
    timeoutMs: HTTP_STREAM_TIMEOUT_MS,
  })
  let keepHandle = false
  try {
    const res = await handle.response
    const status = Number(res.status) || 0
    const contentType = getHeader(res.headers, 'content-type')
    if (status === 206) {
      const total = parseContentRangeTotal(getHeader(res.headers, 'content-range'))
      const data = await readStreamAll(handle)
      return { status, contentType, total, data, isRange: true }
    }
    if (status === 200) {
      const data = await readAtLeast(handle, 8)
      const lenHeader = Number(getHeader(res.headers, 'content-length'))
      const total = Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : null
      keepHandle = true
      return { status, contentType, total, data, isRange: false, handle }
    }
    return { status, contentType, total: null, data: new Uint8Array(0), isRange: false }
  } finally {
    if (!keepHandle) {
      await handle.cancel().catch(() => {})
    }
  }
}

/**
 * 代理拉取上游音频；若首部为 ISO BMFF (ftyp*) 则实时转码为 CBR MP3，否则透传。
 * 调用前应已通过 canTranscodeStream(req) 检查宿主能力。
 */
export async function handleTranscodedStream(
  req: HTTPRequest,
  upstreamUrl: string,
): Promise<HTTPResponse> {
  const g = globalThis as any
  const httpStream: HttpStreamFn = g.songloft.net.httpStream.bind(g.songloft.net)
  const openStream: OpenTranscodeFn = g.songloft.transcode.openStream.bind(g.songloft.transcode)
  const createStream: CreateResponseStreamFn = (req as any).createStream.bind(req)

  let first: Awaited<ReturnType<typeof fetchRangeChunk>>
  try {
    first = await fetchRangeChunk(httpStream, upstreamUrl, 0, INITIAL_RANGE_BYTES - 1)
  } catch (e) {
    return jsonResponse({ error: `upstream fetch failed: ${String((e as Error)?.message || e)}` }, 502)
  }

  if (first.status !== 200 && first.status !== 206) {
    const code = first.status === 404 ? 404 : 502
    return jsonResponse({ error: `upstream returned HTTP ${first.status || 'error'}` }, code)
  }

  const needsTranscode = isIsoBmff(first.data)
  let transcoder: TranscodeStreamHandle | null = null
  if (needsTranscode) {
    try {
      transcoder = await openStream({
        input: { format: 'auto' },
        output: { preset: TRANSCODE_OUTPUT_PRESET },
      })
    } catch (e) {
      await first.handle?.cancel().catch(() => {})
      return jsonResponse({ error: `transcode unavailable: ${String((e as Error)?.message || e)}` }, 503)
    }
  }

  const resStream = createStream({ writeTimeoutMs: RESPONSE_WRITE_TIMEOUT_MS })
  let aborted = false
  let responded = false
  let activeHttp: HttpStreamHandle | null = first.handle || null

  const cancelActive = (): void => {
    const h = activeHttp
    activeHttp = null
    if (h) void h.cancel().catch(() => {})
    if (transcoder) void transcoder.cancel().catch(() => {})
  }

  resStream.onClose(() => {
    aborted = true
    cancelActive()
  })

  const pumpRangeChunks = async (
    startOffset: number,
    total: number | null,
    onChunk: (data: Uint8Array) => Promise<void>,
  ): Promise<void> => {
    let offset = startOffset
    while (!aborted && (total === null || offset < total)) {
      const reqEnd =
        total !== null
          ? Math.min(offset + RANGE_CHUNK_BYTES - 1, total - 1)
          : offset + RANGE_CHUNK_BYTES - 1
      const expectedLen = reqEnd - offset + 1
      const h = httpStream(upstreamUrl, {
        method: 'GET',
        headers: { Range: `bytes=${offset}-${reqEnd}` },
        timeoutMs: HTTP_STREAM_TIMEOUT_MS,
      })
      activeHttp = h
      try {
        const res = await h.response
        const status = Number(res.status) || 0
        if (status === 416) break
        if (status !== 206 && status !== 200) {
          throw new Error(`upstream range chunk failed: HTTP ${status}`)
        }
        const chunk = await readStreamAll(h)
        if (chunk.byteLength === 0) break
        await onChunk(chunk)
        offset += chunk.byteLength
        if (status === 200) break
        if (total === null && chunk.byteLength < expectedLen) break
      } finally {
        if (activeHttp === h) activeHttp = null
        await h.cancel().catch(() => {})
      }
    }
  }

  const pumpSingleStream = async (
    handle: HttpStreamHandle,
    onChunk: (data: Uint8Array) => Promise<void>,
  ): Promise<void> => {
    try {
      while (!aborted) {
        const chunk = await handle.read()
        if (chunk === null) break
        if (chunk.byteLength > 0) await onChunk(chunk)
      }
    } finally {
      if (activeHttp === handle) activeHttp = null
      await handle.cancel().catch(() => {})
    }
  }

  void (async () => {
    try {
      await resStream.respond({
        status: 200,
        headers: {
          'Content-Type': needsTranscode ? 'audio/mpeg' : first.contentType || 'audio/mpeg',
          'Cache-Control': 'no-store',
          'Accept-Ranges': 'none',
        },
      })
      responded = true

      if (needsTranscode && transcoder) {
        const tc = transcoder
        const writeToTranscoder = async (data: Uint8Array): Promise<void> => {
          for (const slice of sliceIntoChunks(data, TRANSCODE_MAX_WRITE_BYTES)) {
            if (aborted) return
            await tc.write(slice)
          }
        }

        // stdin 写与 stdout 读必须并发运行，否则 FFmpeg 管道写满会互锁
        const outputTask = (async () => {
          try {
            while (!aborted) {
              const b64 = await tc.read({ base64: true })
              if (b64 === null || aborted) break
              await resStream.write(b64, { base64: true })
            }
          } catch (e) {
            aborted = true
            cancelActive()
            throw e
          }
        })()

        const inputTask = (async () => {
          try {
            if (first.data.byteLength > 0) {
              await writeToTranscoder(first.data)
            }
            if (first.isRange) {
              await pumpRangeChunks(first.data.byteLength, first.total, writeToTranscoder)
            } else if (first.handle) {
              await pumpSingleStream(first.handle, writeToTranscoder)
            }
            if (!aborted) {
              await tc.closeInput()
            }
          } catch (e) {
            aborted = true
            cancelActive()
            throw e
          }
        })()

        await Promise.all([inputTask, outputTask])
        if (!aborted) {
          try {
            const res = await tc.result()
            if (res.exitCode !== 0 || res.error) {
              console.log(
                `[stream] transcode ended with code=${res.exitCode} err=${res.error || ''} stderr=${res.stderr || ''}`,
              )
            }
          } catch {
            /* ignore result inspection failure */
          }
        }
      } else {
        if (first.data.byteLength > 0) {
          await resStream.write(first.data)
        }
        if (first.isRange) {
          await pumpRangeChunks(first.data.byteLength, first.total, async (chunk) => {
            await resStream.write(chunk)
          })
        } else if (first.handle) {
          await pumpSingleStream(first.handle, async (chunk) => {
            await resStream.write(chunk)
          })
        }
      }
    } catch (e) {
      if (!aborted) {
        console.log('[stream] transcoded stream failed:', (e as Error)?.message || String(e))
      }
    } finally {
      cancelActive()
      if (responded) {
        await resStream.end().catch(() => {})
      } else {
        await resStream.abort().catch(() => {})
      }
    }
  })()

  return resStream as unknown as HTTPResponse
}
