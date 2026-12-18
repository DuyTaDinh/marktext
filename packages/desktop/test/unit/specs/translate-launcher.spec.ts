// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TranslationCache } from 'main_renderer/ipc/translate/cache'
import type { TranslateFetch } from 'main_renderer/ipc/translate/engine'
import { hiddenServeArgs, isLocalServer, parseOllamaRegistryEnv } from 'main_renderer/ipc/translate/ollamaLauncher'
import { createTranslateService, type LocalLauncher } from 'main_renderer/ipc/translate/service'

const encoder = new TextEncoder()
const MODEL = 'hy-mt3-en-vi'

/** A local server that refuses connections until `start()` is called. */
const fakeOllama = () => {
  let running = false
  const fetchImpl: TranslateFetch = async(url) => {
    if (!running) throw new TypeError('fetch failed: ECONNREFUSED')
    if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: MODEL }] })
    if (url.endsWith('/api/generate')) return Response.json({ done: true })
    const delta = `data: ${JSON.stringify({ choices: [{ delta: { content: 'Xin chào' } }] })}\n\n`
    return new Response(encoder.encode(`${delta}data: [DONE]\n\n`), {
      headers: { 'content-type': 'text/event-stream' }
    })
  }
  return { fetchImpl, start: () => { running = true } }
}

let dir: string

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'mt-translate-launcher-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const makeService = (fetchImpl: TranslateFetch, localLauncher?: LocalLauncher) => {
  const cache = new TranslationCache({ filePath: () => path.join(dir, 'cache.json'), writeDelayMs: 60_000 })
  return createTranslateService({
    fetch: fetchImpl,
    settings: () => ({ endpoint: 'http://127.0.0.1:11434', model: MODEL, localConcurrency: 2 }),
    cache,
    localLauncher
  })
}

describe('local engine launcher', () => {
  it('starts an installed server when the status check finds it offline', async() => {
    const server = fakeOllama()
    const launch = vi.fn(async() => { server.start(); return true })
    const service = makeService(server.fetchImpl, { canLaunch: () => true, launch })

    const status = await service.status('local')

    expect(launch).toHaveBeenCalledTimes(1)
    expect(status).toMatchObject({ available: true, modelReady: true, canStart: false })
  })

  it('offers a manual start and does not respawn on every retry after a failed start', async() => {
    const server = fakeOllama()
    const launch = vi.fn(async() => false)
    const service = makeService(server.fetchImpl, { canLaunch: () => true, launch })

    expect(await service.status('local')).toMatchObject({ available: false, canStart: true })
    expect(await service.status('local')).toMatchObject({ available: false, canStart: true })
    expect(launch).toHaveBeenCalledTimes(1)

    launch.mockImplementation(async() => { server.start(); return true })
    expect(await service.startLocalEngine()).toMatchObject({ available: true })
    expect(launch).toHaveBeenCalledTimes(2)
  })

  it('starts the server and retries a local translation that found it offline', async() => {
    const server = fakeOllama()
    const launch = vi.fn(async() => { server.start(); return true })
    const service = makeService(server.fetchImpl, { canLaunch: () => true, launch })

    const result = await service.translate({
      requestId: 'r1',
      segments: ['Hello'],
      source: 'en',
      target: 'vi',
      engine: 'local',
      priority: 'selection'
    })

    expect(launch).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ ok: true, segments: ['Xin chào'] })
  })

  it('reports no start option when the server cannot be launched here', async() => {
    const server = fakeOllama()
    const service = makeService(server.fetchImpl)

    expect(await service.status('local')).toMatchObject({ available: false, canStart: false })
  })

  it('reads current Ollama settings from the Windows registry, user over machine', () => {
    const machine = '\r\nHKEY_LOCAL_MACHINE\\...\\Environment\r\n    OLLAMA_MODELS    REG_SZ    C:\\models\r\n    Path    REG_EXPAND_SZ    C:\\Windows\r\n'
    const user = '\r\nHKEY_CURRENT_USER\\Environment\r\n    OLLAMA_MODELS    REG_SZ    D:\\ollama\\models\r\n    OLLAMA_KEEP_ALIVE    REG_SZ    30m\r\n'

    expect(parseOllamaRegistryEnv([machine, user])).toEqual({
      OLLAMA_MODELS: 'D:\\ollama\\models',
      OLLAMA_KEEP_ALIVE: '30m'
    })
  })

  it('starts the Windows server in a hidden console, quoting a path with spaces', () => {
    expect(hiddenServeArgs('C:\\Program Files\\Ollama\\ollama.exe')).toEqual([
      '/d', '/s', '/c', '"start "" /b "C:\\Program Files\\Ollama\\ollama.exe" serve"'
    ])
  })

  it('only launches servers on this computer', () => {
    expect(isLocalServer('http://127.0.0.1:11434')).toBe(true)
    expect(isLocalServer('http://localhost:11434')).toBe(true)
    expect(isLocalServer('http://192.168.1.20:11434')).toBe(false)
    expect(isLocalServer('not a url')).toBe(false)
  })
})
