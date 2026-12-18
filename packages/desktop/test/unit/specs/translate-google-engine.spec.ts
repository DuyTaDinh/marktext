// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  GOOGLE_BATCH_SEPARATOR,
  parseGoogleResponse,
  planGoogleBatches,
  splitGoogleBatch,
  translateGoogleBatch
} from 'main_renderer/ipc/translate/google'
import type { TranslateFetch } from 'main_renderer/ipc/translate/engine'

// Shape of a real `client=gtx&dt=t` answer, trimmed.
const googleJson = (parts: string[], detected = 'en'): unknown => [
  parts.map((part) => [part, 'original', null, null, 3]),
  null,
  detected,
  null,
  null,
  null,
  1,
  []
]

const job = (texts: string[]) => ({ texts, source: 'auto', target: 'vi', signal: new AbortController().signal })

describe('Google response parsing', () => {
  it('joins the translated parts and reads the detected source', () => {
    expect(parseGoogleResponse(googleJson(['Xin chào thế giới. ', 'Đây là thử nghiệm.']))).toEqual({
      text: 'Xin chào thế giới. Đây là thử nghiệm.', detectedSource: 'en'
    })
  })

  it('skips parts without text and tolerates a missing source', () => {
    expect(parseGoogleResponse([[['a'], [null, 'x'], ['b']]])).toEqual({ text: 'ab' })
  })

  it.each([null, {}, 'text', [null]])('rejects %j', (json) => {
    expect(parseGoogleResponse(json)).toBeNull()
  })
})

describe('Google batching', () => {
  it('groups segments under the character limit, counting separators', () => {
    const sep = GOOGLE_BATCH_SEPARATOR.length
    expect(planGoogleBatches(['aaaa', 'bbbb', 'cccc'], 8 + sep)).toEqual([[0, 1], [2]])
    expect(planGoogleBatches(['a'.repeat(50), 'b'], 10)).toEqual([[0], [1]])
    expect(planGoogleBatches([], 10)).toEqual([])
  })

  it('sends a segment containing the separator mark alone', () => {
    expect(planGoogleBatches(['a', 'x ¶¶¶ y', 'b'])).toEqual([[1], [0, 2]])
  })

  it('splits a joined translation back, tolerating spacing changes', () => {
    expect(splitGoogleBatch('Một\n\n¶¶¶\n\nHai đoạn.\n\nVẫn hai ¶¶¶Ba ', 3)).toEqual(['Một', 'Hai đoạn.\n\nVẫn hai', 'Ba'])
    expect(splitGoogleBatch('Một ¶¶¶ Hai', 3)).toBeNull()
  })

  it('translates a batch with one POST call', async() => {
    const fetchImpl = vi.fn<TranslateFetch>(async() =>
      Response.json(googleJson(['Một\n\n¶¶¶\n\n', 'Hai'], 'en')))
    const result = await translateGoogleBatch(job(['One', 'Two']), fetchImpl)

    expect(result).toEqual({ texts: ['Một', 'Hai'], detectedSource: 'en' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=vi&dt=t')
    expect(init.method).toBe('POST')
    expect(new URLSearchParams(String(init.body)).get('q')).toBe(`One${GOOGLE_BATCH_SEPARATOR}Two`)
  })

  it('falls back to one call per segment when the separator is lost', async() => {
    const answers = [googleJson(['Một Hai']), googleJson(['Một']), googleJson(['Hai'])]
    const fetchImpl = vi.fn<TranslateFetch>(async() => Response.json(answers.shift()))
    expect(await translateGoogleBatch(job(['One', 'Two']), fetchImpl)).toEqual({
      texts: ['Một', 'Hai'], detectedSource: 'en'
    })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(new URLSearchParams(String(fetchImpl.mock.calls[2][1].body)).get('q')).toBe('Two')
  })

  it.each([
    [async() => { throw new TypeError('fetch failed') }, 'engine-unavailable'],
    [async() => new Response('busy', { status: 429 }), 'http'],
    [async() => new Response('<html>', { headers: { 'content-type': 'text/html' } }), 'parse'],
    [async() => Response.json({ unexpected: true }), 'parse']
  ] as Array<[TranslateFetch, string]>)('maps failures (%#)', async(fetchImpl, code) => {
    await expect(translateGoogleBatch(job(['One']), fetchImpl)).rejects.toMatchObject({ code })
  })

  it('rejects with cancelled when aborted', async() => {
    const controller = new AbortController()
    const fetchImpl: TranslateFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })
    const result = translateGoogleBatch({ ...job(['One']), signal: controller.signal }, fetchImpl)
    controller.abort()
    await expect(result).rejects.toMatchObject({ code: 'cancelled' })
  })
})
