// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TranslationCache, translationCacheKey } from 'main_renderer/ipc/translate/cache'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'mt-translate-cache-'))
  file = path.join(dir, 'translation-cache.json')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

const storedKeys = (): string[] =>
  (JSON.parse(readFileSync(file, 'utf8')) as { entries: Array<[string, string]> }).entries.map(([key]) => key)

describe('translation cache key', () => {
  const base = { engine: 'local' as const, model: 'm1', source: 'en', target: 'vi', text: 'Hello' }

  it('is a sha256 hex digest that depends on every part', () => {
    const key = translationCacheKey(base)
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    expect(translationCacheKey({ ...base })).toBe(key)
    for (const change of [{ model: 'm2' }, { source: 'auto' }, { target: 'ja' }, { text: 'Hello!' }, { engine: 'google' as const }]) {
      expect(translationCacheKey({ ...base, ...change })).not.toBe(key)
    }
  })

  it('ignores the model for Google', () => {
    expect(translationCacheKey({ ...base, engine: 'google', model: 'a' }))
      .toBe(translationCacheKey({ ...base, engine: 'google', model: 'b' }))
  })
})

describe('translation cache', () => {
  it('returns stored values and misses unknown keys', async() => {
    const cache = new TranslationCache({ filePath: () => file })
    await cache.ready()
    expect(cache.get('k')).toBeUndefined()
    cache.set('k', 'v')
    expect(cache.get('k')).toBe('v')
  })

  it('never stores empty output', async() => {
    const cache = new TranslationCache({ filePath: () => file })
    await cache.ready()
    cache.set('k', '')
    expect(cache.get('k')).toBeUndefined()
    expect(cache.size).toBe(0)
  })

  it('evicts the least recently used entries past the total limit', async() => {
    const cache = new TranslationCache({ filePath: () => file, memoryLimit: 2, fileLimit: 3 })
    await cache.ready()
    cache.set('a', '1')
    cache.set('b', '2')
    cache.set('c', '3')
    expect(cache.get('a')).toBe('1') // `a` becomes the most recent; `b` is now the oldest
    cache.set('d', '4')
    expect(cache.size).toBe(3)
    expect(cache.get('b')).toBeUndefined()
    expect(['a', 'c', 'd'].map((key) => cache.get(key))).toEqual(['1', '3', '4'])
  })

  it('persists debounced writes and reloads them in recency order', async() => {
    vi.useFakeTimers()
    const cache = new TranslationCache({ filePath: () => file, writeDelayMs: 2000 })
    await cache.ready()
    cache.set('a', '1')
    cache.set('b', '2')
    await vi.advanceTimersByTimeAsync(1999)
    expect(() => readFileSync(file)).toThrow()
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()
    await vi.waitFor(() => expect(storedKeys()).toEqual(['a', 'b']))

    const reloaded = new TranslationCache({ filePath: () => file, memoryLimit: 1, fileLimit: 2 })
    await reloaded.ready()
    expect(reloaded.get('a')).toBe('1')
    expect(reloaded.get('b')).toBe('2')
  })

  it('flushes synchronously and caps the file', async() => {
    const cache = new TranslationCache({ filePath: () => file, memoryLimit: 1, fileLimit: 2, writeDelayMs: 60_000 })
    await cache.ready()
    cache.set('a', '1')
    cache.set('b', '2')
    cache.set('c', '3')
    cache.flushSync()
    expect(storedKeys()).toEqual(['b', 'c'])
  })

  it('keeps only the newest entries of an oversized file', async() => {
    writeFileSync(file, JSON.stringify({ version: 1, entries: [['a', '1'], ['b', '2'], ['c', '3'], [1, 'bad']] }))
    const cache = new TranslationCache({ filePath: () => file, memoryLimit: 1, fileLimit: 2 })
    await cache.ready()
    expect(cache.size).toBe(2)
    expect(cache.get('a')).toBeUndefined()
    expect(cache.get('c')).toBe('3')
  })

  it.each(['{not json', '[]', '{"version":2,"entries":[]}'])('starts empty and warns on a corrupt file (%s)', async(contents) => {
    writeFileSync(file, contents)
    const warn = vi.fn()
    const cache = new TranslationCache({ filePath: () => file, warn })
    await cache.ready()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('corrupt'), expect.any(Error))
    expect(cache.size).toBe(0)
    cache.set('k', 'v')
    cache.flushSync()
    expect(storedKeys()).toEqual(['k'])
  })

  it('starts empty without warning when the file does not exist', async() => {
    const warn = vi.fn()
    const cache = new TranslationCache({ filePath: () => file, warn })
    await cache.ready()
    expect(warn).not.toHaveBeenCalled()
    cache.flushSync()
    expect(() => readFileSync(file)).toThrow()
  })
})
