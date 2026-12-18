import path from 'node:path'
import { app, ipcMain, net, type WebContents } from 'electron'
import log from 'electron-log'
import { preferenceDefaults } from '../../preferences/preferenceFile'
import { TranslationCache } from './cache'
import { localServerRoot } from './local'
import { findOllamaExecutable, isLocalServer, spawnOllamaServe } from './ollamaLauncher'
import { createTranslateService, type TranslateSettings } from './service'

const CACHE_FILE_NAME = 'translation-cache.json'
const MAX_LOCAL_CONCURRENCY = 8

// These handlers are registered before preferences exist, so the store is
// wired in once it does; until then the bundled defaults apply.
let readPreference: ((key: string) => unknown) | null = null
let defaults: Record<string, unknown> | null = null

export const setTranslatePreferenceSource = (reader: (key: string) => unknown): void => {
  readPreference = reader
}

const preference = (key: string): unknown => {
  const value = readPreference?.(key)
  if (value !== undefined) return value
  if (!defaults) defaults = preferenceDefaults()
  return defaults[key]
}

export const readTranslateSettings = (): TranslateSettings => {
  const endpoint = preference('translateLocalEndpoint')
  const model = preference('translateLocalModel')
  const concurrency = Math.floor(Number(preference('translateLocalConcurrency')))
  return {
    endpoint: typeof endpoint === 'string' ? endpoint : '',
    model: typeof model === 'string' ? model : '',
    localConcurrency: concurrency >= 1 ? Math.min(concurrency, MAX_LOCAL_CONCURRENCY) : 1
  }
}

export const registerTranslateHandlers = (): void => {
  const cache = new TranslationCache({
    filePath: () => path.join(app.getPath('userData'), CACHE_FILE_NAME),
    warn: (message, error) => log.warn(message, error)
  })
  const service = createTranslateService({
    fetch: (url, init) => net.fetch(url, init),
    settings: readTranslateSettings,
    cache,
    localLauncher: {
      canLaunch: (endpoint) => {
        const root = localServerRoot(endpoint)
        return root !== null && isLocalServer(root) && findOllamaExecutable() !== null
      },
      launch: spawnOllamaServe
    }
  })
  const watchedSenders = new WeakSet<WebContents>()

  ipcMain.handle('mt::translate::text', (event, request: unknown) => {
    const { sender } = event
    if (!watchedSenders.has(sender)) {
      watchedSenders.add(sender)
      // A closed window cannot cancel its own queued work.
      sender.once('destroyed', () => service.cancelFrom(sender))
    }
    return service.translate(request, sender)
  })
  ipcMain.handle('mt::translate::cancel', (_event, requestId: unknown) => {
    if (typeof requestId === 'string') service.cancel(requestId)
  })
  ipcMain.handle('mt::translate::status', (_event, engine: unknown) => service.status(engine))
  ipcMain.handle('mt::translate::start-engine', () => service.startLocalEngine())
  app.on('will-quit', () => cache.flushSync())
}
