// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TranslationCache } from 'main_renderer/ipc/translate/cache'
import type { TranslateFetch } from 'main_renderer/ipc/translate/engine'
import { GOOGLE_BATCH_SEPARATOR } from 'main_renderer/ipc/translate/google'
import {
  createTranslateService,
  type StreamTarget,
  type TranslateSettings
} from 'main_renderer/ipc/translate/service'
import type { TranslateRequest, TranslateStreamChunk } from '@shared/types/translate'

const encoder = new TextEncoder()
const delta = (content: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`

/** Fake local server: answers each prompt with `vi(<text>)`, streamed in two pieces. */
const promptText = (init: RequestInit): string => {
  const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> }
  return body.messages[0].content.split('\n\n').slice(1).join('\n\n')
}
const localServer: TranslateFetch = async(_url, init) => {
  const text = promptText(init)
  return new Response(encoder.encode(`${delta('vi(')}${delta(`${text})`)}data: [DONE]\n\n`), {
    headers: { 'content-type': 'text/event-stream' }
  })
}

/** A fetch that never answers until aborted; records each call's signal. */
const hangingServer = (signals: AbortSignal[]): TranslateFetch => (_url, init) => new Promise((_resolve, reject) => {
  if (init.signal) signals.push(init.signal)
  init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
})

/** Lets I/O callbacks and stream reads run; setImmediate stays real under the fake timers used here. */
const settle = async(): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

let dir: string
let settings: TranslateSettings

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'mt-translate-service-'))
  settings = { endpoint: 'http://127.0.0.1:11434', model: 'hy-mt3-en-vi', localConcurrency: 4 }
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

const makeService = (fetchImpl: TranslateFetch) => {
  const cache = new TranslationCache({ filePath: () => path.join(dir, 'cache.json'), writeDelayMs: 60_000 })
  return createTranslateService({ fetch: fetchImpl, settings: () => settings, cache })
}

const request = (overrides: Partial<TranslateRequest> = {}): TranslateRequest => ({
  requestId: 'r1',
  segments: ['Hello'],
  source: 'en',
  target: 'vi',
  engine: 'local',
  priority: 'selection',
  ...overrides
})

const fakeSender = () => {
  const chunks: TranslateStreamChunk[] = []
  let destroyed = false
  const sender: StreamTarget = {
    isDestroyed: () => destroyed,
    send: (_channel, chunk) => { chunks.push(chunk) }
  }
  return { sender, chunks, destroy: () => { destroyed = true } }
}

describe('translate service: validation', () => {
  it.each([
    [undefined, 'parse'],
    [{ ...request(), segments: [] }, 'parse'],
    [{ ...request(), segments: ['ok', 3] }, 'parse'],
    [{ ...request(), engine: 'deepl' }, 'parse'],
    [{ ...request(), priority: 'urgent' }, 'parse'],
    [{ ...request(), target: 'auto' }, 'parse'],
    [request({ segments: ['ok', 'x'.repeat(5001)] }), 'too-long']
  ])('rejects a bad request (%#)', async(input, error) => {
    const fetchImpl = vi.fn<TranslateFetch>()
    const result = await makeService(fetchImpl).translate(input)
    expect(result).toMatchObject({ ok: false, error })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('accepts a segment of exactly the limit', async() => {
    const result = await makeService(localServer).translate(request({ segments: ['x'.repeat(5000)] }))
    expect(result.ok).toBe(true)
  })
})

describe('translate service: local engine', () => {
  it('translates distinct segments once each, in order, and serves repeats from the cache', async() => {
    const fetchImpl = vi.fn<TranslateFetch>(localServer)
    const service = makeService(fetchImpl)

    const first = await service.translate(request({ segments: ['One', '  ', 'Two', 'One'] }))
    expect(first).toEqual({
      ok: true, requestId: 'r1', segments: ['vi(One)', '', 'vi(Two)', 'vi(One)'], fromCache: [false, false, false, false]
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    const second = await service.translate(request({ requestId: 'r2', segments: ['Two', 'Three'] }))
    expect(second).toMatchObject({ ok: true, segments: ['vi(Two)', 'vi(Three)'], fromCache: [true, false] })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('keys the cache by model', async() => {
    const fetchImpl = vi.fn<TranslateFetch>(localServer)
    const service = makeService(fetchImpl)
    await service.translate(request())
    settings = { ...settings, model: 'other-model' }
    const result = await service.translate(request({ requestId: 'r2' }))
    expect(result).toMatchObject({ fromCache: [false] })
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1].body)).model).toBe('other-model')
  })

  it('does not call the engine for whitespace-only requests', async() => {
    const fetchImpl = vi.fn<TranslateFetch>()
    expect(await makeService(fetchImpl).translate(request({ segments: ['', ' \n'] })))
      .toEqual({ ok: true, requestId: 'r1', segments: ['', ''], fromCache: [false, false] })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns the first failure and caches nothing from it', async() => {
    const fetchImpl = vi.fn<TranslateFetch>(async() => { throw new TypeError('fetch failed') })
    const service = makeService(fetchImpl)
    expect(await service.translate(request())).toMatchObject({ ok: false, requestId: 'r1', error: 'engine-unavailable' })
    fetchImpl.mockImplementation(localServer)
    expect(await service.translate(request({ requestId: 'r2' }))).toMatchObject({ ok: true, fromCache: [false] })
  })

  it('limits parallel local calls to the configured concurrency', async() => {
    settings = { ...settings, localConcurrency: 2 }
    const signals: AbortSignal[] = []
    const service = makeService(hangingServer(signals))
    const pending = service.translate(request({ segments: ['a', 'b', 'c', 'd'] }))
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    service.cancel('r1')
    expect(await pending).toMatchObject({ ok: false, error: 'cancelled' })
    expect(signals).toHaveLength(2)
  })

  it('cancels in-flight and queued calls of a request', async() => {
    settings = { ...settings, localConcurrency: 1 }
    const signals: AbortSignal[] = []
    const service = makeService(hangingServer(signals))
    const pending = service.translate(request({ segments: ['a', 'b'] }))
    await vi.waitFor(() => expect(signals).toHaveLength(1))

    service.cancel('r1')
    expect(await pending).toEqual({ ok: false, requestId: 'r1', error: 'cancelled', message: 'Translation cancelled' })
    expect(signals[0].aborted).toBe(true)
    expect(signals).toHaveLength(1)
  })

  it('honours a cancel that arrives while the cache is still loading', async() => {
    const fetchImpl = vi.fn<TranslateFetch>(localServer)
    const service = makeService(fetchImpl)
    const pending = service.translate(request())
    service.cancel('r1')
    expect(await pending).toMatchObject({ ok: false, error: 'cancelled' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('cancels every request of a closed window', async() => {
    const signals: AbortSignal[] = []
    const service = makeService(hangingServer(signals))
    const { sender } = fakeSender()
    const mine = service.translate(request({ requestId: 'mine' }), sender)
    const other = service.translate(request({ requestId: 'other', segments: ['Other'] }), fakeSender().sender)
    await vi.waitFor(() => expect(signals).toHaveLength(2))

    service.cancelFrom(sender)
    expect(await mine).toMatchObject({ ok: false, error: 'cancelled' })
    expect(signals.filter((signal) => signal.aborted)).toHaveLength(1)
    service.cancel('other')
    await other
  })

  it('streams running text, throttled, then the final text of each segment', async() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let started = false
    let pushPiece: (piece: string) => void = () => {}
    let endStream: () => void = () => {}
    const fetchImpl: TranslateFetch = async() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        started = true
        pushPiece = (piece) => controller.enqueue(encoder.encode(delta(piece)))
        endStream = () => {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        }
      }
    }), { headers: { 'content-type': 'text/event-stream' } })
    const service = makeService(fetchImpl)
    const { sender, chunks } = fakeSender()
    const pending = service.translate(request({ segments: ['Hi', 'Hi'], stream: true }), sender)
    while (!started) await settle()

    pushPiece(' Xin')
    await settle()
    pushPiece(' chào')
    await settle()
    expect(chunks.map((chunk) => chunk.text)).toEqual(['Xin', 'Xin'])
    await vi.advanceTimersByTimeAsync(50)
    expect(chunks.slice(2)).toEqual([
      { requestId: 'r1', segmentIndex: 0, text: 'Xin chào' },
      { requestId: 'r1', segmentIndex: 1, text: 'Xin chào' }
    ])

    pushPiece('! ')
    endStream()
    expect(await pending).toMatchObject({ ok: true, segments: ['Xin chào!', 'Xin chào!'] })
    expect(chunks.slice(-2).map((chunk) => chunk.text)).toEqual(['Xin chào!', 'Xin chào!'])
  })

  it('pushes cached segments at once and nothing to a destroyed window', async() => {
    const service = makeService(localServer)
    await service.translate(request({ segments: ['Cached'] }))

    const live = fakeSender()
    await service.translate(request({ requestId: 'r2', segments: ['Cached', 'New'], stream: true }), live.sender)
    expect(live.chunks).toContainEqual({ requestId: 'r2', segmentIndex: 0, text: 'vi(Cached)' })
    expect(live.chunks).toContainEqual({ requestId: 'r2', segmentIndex: 1, text: 'vi(New)' })

    const closed = fakeSender()
    closed.destroy()
    const result = await service.translate(request({ requestId: 'r3', segments: ['Fresh'], stream: true }), closed.sender)
    expect(result.ok).toBe(true)
    expect(closed.chunks).toEqual([])
  })

  it('does not stream when the request did not ask for it', async() => {
    const { sender, chunks } = fakeSender()
    await makeService(localServer).translate(request(), sender)
    expect(chunks).toEqual([])
  })
})

describe('translate service: Google engine', () => {
  it('batches misses into one call and reports the detected source', async() => {
    const fetchImpl = vi.fn<TranslateFetch>(async(_url, init) => {
      const q = new URLSearchParams(String(init.body)).get('q') ?? ''
      const translated = q.split(GOOGLE_BATCH_SEPARATOR).map((text) => `g(${text})`).join(GOOGLE_BATCH_SEPARATOR)
      return Response.json([[[translated, q]], null, 'en'])
    })
    const service = makeService(fetchImpl)
    const result = await service.translate(request({ engine: 'google', source: 'auto', segments: ['A', 'B', 'A', ''] }))
    expect(result).toEqual({
      ok: true,
      requestId: 'r1',
      segments: ['g(A)', 'g(B)', 'g(A)', ''],
      fromCache: [false, false, false, false],
      detectedSource: 'en'
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe('translate service: status', () => {
  it('reports Google as available without a request', async() => {
    const fetchImpl = vi.fn<TranslateFetch>()
    expect(await makeService(fetchImpl).status('google')).toEqual({ engine: 'google', available: true })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('probes the configured local endpoint and model', async() => {
    settings = { ...settings, endpoint: 'http://localhost:8080/v1' }
    const fetchImpl = vi.fn<TranslateFetch>(async() => Response.json({ data: [{ id: 'hy-mt3-en-vi' }] }))
    expect(await makeService(fetchImpl).status('local')).toEqual({
      engine: 'local', available: true, models: ['hy-mt3-en-vi'], modelReady: true, canStart: false
    })
    expect(fetchImpl.mock.calls[0][0]).toBe('http://localhost:8080/v1/models')
  })
})
