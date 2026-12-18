// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildTranslatePrompt, maxTokensFor } from 'main_renderer/ipc/translate/prompt'
import { SseDecoder } from 'main_renderer/ipc/translate/sse'
import {
  fetchLocalStatus,
  localServerRoot,
  translateLocalSegment,
  type LocalSegmentJob
} from 'main_renderer/ipc/translate/local'
import type { TranslateFetch } from 'main_renderer/ipc/translate/engine'

const encoder = new TextEncoder()

const streamBody = (chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
      controller.close()
    }
  })

const sseResponse = (chunks: Array<string | Uint8Array>): Response =>
  new Response(streamBody(chunks), { headers: { 'content-type': 'text/event-stream' } })

const delta = (content: string): string =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`

const job = (overrides: Partial<LocalSegmentJob> = {}): LocalSegmentJob => ({
  endpoint: 'http://127.0.0.1:11434',
  model: 'hy-mt3-en-vi',
  text: 'Hello',
  target: 'vi',
  signal: new AbortController().signal,
  ...overrides
})

describe('translation prompt', () => {
  it('uses the exact training format with the English target name', () => {
    expect(buildTranslatePrompt('Hello world', 'vi')).toBe(
      'Translate the following text into Vietnamese. Note that you should only output the translated result without any additional explanation:\n\nHello world'
    )
    expect(buildTranslatePrompt('x', 'zh-CN')).toContain('into Chinese (Simplified).')
  })

  it('passes unknown language codes through', () => {
    expect(buildTranslatePrompt('x', 'pt')).toContain('into pt.')
  })

  it('sizes the token budget from the input and caps it', () => {
    expect(maxTokensFor('abc')).toBe(70)
    expect(maxTokensFor('a'.repeat(5000))).toBe(2048)
  })
})

describe('SSE decoder', () => {
  it('reassembles lines and events split across chunks', () => {
    const decoder = new SseDecoder()
    expect(decoder.push('da')).toEqual([])
    expect(decoder.push('ta: {"a":')).toEqual([])
    expect(decoder.push('1}\r\n')).toEqual([])
    expect(decoder.push('\r\ndata: [DONE]\n\n')).toEqual(['{"a":1}', '[DONE]'])
  })

  it('joins multi-line data and ignores comments and other fields', () => {
    const decoder = new SseDecoder()
    expect(decoder.push(': keep-alive\nevent: message\nid: 3\ndata: one\ndata:two\n\n')).toEqual(['one\ntwo'])
  })

  it('flushes an unterminated last event at the end of the body', () => {
    const decoder = new SseDecoder()
    expect(decoder.push('data: tail')).toEqual([])
    expect(decoder.end()).toEqual(['tail'])
  })
})

describe('localServerRoot', () => {
  it.each([
    ['http://127.0.0.1:11434', 'http://127.0.0.1:11434'],
    ['http://127.0.0.1:11434/', 'http://127.0.0.1:11434'],
    ['http://localhost:8080/v1/', 'http://localhost:8080'],
    [' https://example.com/llm/v1 ', 'https://example.com/llm']
  ])('normalises %s', (input, expected) => {
    expect(localServerRoot(input)).toBe(expected)
  })

  it.each(['', 'not a url', 'file:///tmp/x'])('rejects %s', (input) => {
    expect(localServerRoot(input)).toBeNull()
  })
})

describe('local engine', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('posts one chat completion and accumulates streamed deltas', async() => {
    const fetchImpl = vi.fn<TranslateFetch>(async() => sseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] })}\n\n`,
      delta('  Xin'),
      'data: not json\n\n',
      delta(' chào'),
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
      delta(' ignored after done')
    ]))
    const seen: string[] = []
    const text = await translateLocalSegment(job({ text: 'Hello', onText: (soFar) => seen.push(soFar) }), fetchImpl)

    expect(text).toBe('Xin chào')
    expect(seen).toEqual(['  Xin', '  Xin chào'])
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('http://127.0.0.1:11434/v1/chat/completions')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'hy-mt3-en-vi',
      messages: [{ role: 'user', content: buildTranslatePrompt('Hello', 'vi') }],
      stream: true,
      temperature: 0,
      max_tokens: maxTokensFor('Hello')
    })
  })

  it('decodes UTF-8 characters split between network chunks', async() => {
    const bytes = encoder.encode(delta('chào'))
    const cut = bytes.indexOf(0xc3) + 1
    const text = await translateLocalSegment(job(), async() => sseResponse([bytes.slice(0, cut), bytes.slice(cut)]))
    expect(text).toBe('chào')
  })

  it('accepts a plain JSON completion when the server ignores stream', async() => {
    const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: ' Xin chào \n' } }] })
    const text = await translateLocalSegment(job(), async() =>
      new Response(body, { headers: { 'content-type': 'application/json' } }))
    expect(text).toBe('Xin chào')
  })

  it('reports a refused connection as engine-unavailable', async() => {
    await expect(translateLocalSegment(job(), async() => { throw new TypeError('fetch failed') }))
      .rejects.toMatchObject({ code: 'engine-unavailable' })
  })

  it('reports an invalid endpoint as engine-unavailable without fetching', async() => {
    const fetchImpl = vi.fn<TranslateFetch>()
    await expect(translateLocalSegment(job({ endpoint: 'nope' }), fetchImpl))
      .rejects.toMatchObject({ code: 'engine-unavailable' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([
    [new Response('{"error":{"message":"model \\"x\\" not found, try pulling it first"}}', { status: 404 }), 'model-missing'],
    [new Response('{"error":"model \'x\' not found"}', { status: 400 }), 'model-missing'],
    [new Response('Not Found', { status: 404 }), 'model-missing'],
    [new Response('overloaded', { status: 503 }), 'http']
  ])('maps error responses (%#)', async(response, code) => {
    await expect(translateLocalSegment(job(), async() => response)).rejects.toMatchObject({ code })
  })

  it('maps an error event inside the stream', async() => {
    const response = sseResponse(['data: {"error":{"message":"model runner crashed"}}\n\n'])
    await expect(translateLocalSegment(job(), async() => response)).rejects.toMatchObject({ code: 'http' })
  })

  it('rejects with cancelled when the caller aborts mid-stream', async() => {
    const controller = new AbortController()
    const fetchImpl: TranslateFetch = async(_url, init) => new Response(new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(encoder.encode(delta('Xin')))
        init.signal?.addEventListener('abort', () => stream.error(new DOMException('aborted', 'AbortError')))
      }
    }), { headers: { 'content-type': 'text/event-stream' } })
    const result = translateLocalSegment(job({ signal: controller.signal, onText: () => controller.abort() }), fetchImpl)
    await expect(result).rejects.toMatchObject({ code: 'cancelled' })
  })

  const hangingFetch: TranslateFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
  })

  it('times out when no byte arrives within 30 s', async() => {
    vi.useFakeTimers()
    const result = translateLocalSegment(job(), hangingFetch)
    const assertion = expect(result).rejects.toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
  })

  it('times out a stream that outlasts 120 s', async() => {
    vi.useFakeTimers()
    let pump: ReturnType<typeof setInterval> | undefined
    const fetchImpl: TranslateFetch = async(_url, init) => new Response(new ReadableStream<Uint8Array>({
      start(stream) {
        pump = setInterval(() => stream.enqueue(encoder.encode(delta('a'))), 1000)
        init.signal?.addEventListener('abort', () => {
          clearInterval(pump)
          stream.error(new DOMException('aborted', 'AbortError'))
        })
      }
    }), { headers: { 'content-type': 'text/event-stream' } })
    const result = translateLocalSegment(job(), fetchImpl)
    const assertion = expect(result).rejects.toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.advanceTimersByTimeAsync(60_000)
    await assertion
    clearInterval(pump)
  })
})

describe('local engine status', () => {
  const modelsResponse = (ids: string[]): Response =>
    Response.json({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) })

  it('lists models and treats name and name:latest as the same model', async() => {
    const fetchImpl = vi.fn<TranslateFetch>(async() => modelsResponse(['hy-mt3-en-vi:latest', 'qwen3:4b']))
    expect(await fetchLocalStatus('http://127.0.0.1:11434/', 'hy-mt3-en-vi', fetchImpl)).toEqual({
      engine: 'local', available: true, models: ['hy-mt3-en-vi:latest', 'qwen3:4b'], modelReady: true
    })
    expect(fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:11434/v1/models')
    expect((await fetchLocalStatus('http://h', 'other', async() => modelsResponse(['hy-mt3-en-vi']))).modelReady)
      .toBe(false)
  })

  it('reports an unreachable server', async() => {
    const status = await fetchLocalStatus('http://127.0.0.1:1', 'm', async() => { throw new TypeError('fetch failed') })
    expect(status).toMatchObject({ engine: 'local', available: false })
    expect(status.message).toContain('fetch failed')
  })

  it('gives up after 2 s', async() => {
    vi.useFakeTimers()
    try {
      const status = fetchLocalStatus('http://127.0.0.1:11434', 'm', (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      }))
      await vi.advanceTimersByTimeAsync(2000)
      expect(await status).toMatchObject({ available: false, message: expect.stringContaining('2 s') })
    } finally {
      vi.useRealTimers()
    }
  })
})
