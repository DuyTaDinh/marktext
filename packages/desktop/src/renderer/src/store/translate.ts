import { defineStore } from 'pinia'
import { reactive, ref, shallowReactive } from 'vue'
import {
  TRANSLATE_MAX_SEGMENT_CHARS,
  type TranslateEngine,
  type TranslateEngineStatus,
  type TranslateErrorCode,
  type TranslateRequest,
  type TranslateResult,
  type TranslateStreamChunk
} from '@shared/types/translate'
import { usePreferencesStore } from './preferences'
import { clampSegment, translationKey } from '@/util/translatePlan'

/** A failed request as shown to the user; `cancelled` never reaches this. */
export interface TranslateFailure {
  code: Exclude<TranslateErrorCode, 'cancelled'>
  message: string
  /** Engine the failed request used, which may differ from the preference for one-off retries. */
  engine: TranslateEngine
}

export interface TranslateSettings {
  engine: TranslateEngine
  source: string
  target: string
}

// Upper bound on remembered translations; the oldest are dropped first.
const MEMORY_LIMIT = 20000

/**
 * Finished translations for this window, keyed by `translationKey`. Main keeps
 * its own persistent cache; this one lets the panel show known translations
 * without an IPC round trip and stops follow mode from asking twice. Reactive
 * per key, so a panel item re-renders only when its own entry changes.
 */
export const translationMemory = shallowReactive(new Map<string, string>())

export const rememberTranslation = (key: string, text: string): void => {
  translationMemory.delete(key)
  translationMemory.set(key, text)
  if (translationMemory.size <= MEMORY_LIMIT) return
  const oldest = translationMemory.keys().next()
  if (!oldest.done) translationMemory.delete(oldest.value)
}

let requestSequence = 0
export const createTranslateRequestId = (): string =>
  `tr-${Date.now().toString(36)}-${(++requestSequence).toString(36)}`

type StreamHandler = (chunk: TranslateStreamChunk) => void
const streamHandlers = new Map<string, StreamHandler>()
let unsubscribeStream: (() => void) | null = null

const dispatchStreamChunk = (_event: unknown, chunk: TranslateStreamChunk): void => {
  streamHandlers.get(chunk.requestId)?.(chunk)
}

/**
 * Sends one request to main and resolves with its result. `onChunk` receives
 * the full text so far for each segment while the engine streams. IPC
 * failures (for example main without a handler) resolve as an `http` error
 * rather than rejecting.
 */
export const requestTranslation = async(
  request: TranslateRequest,
  onChunk?: StreamHandler
): Promise<TranslateResult> => {
  if (!unsubscribeStream) {
    unsubscribeStream = window.electron.ipcRenderer.on('mt::translate::stream', dispatchStreamChunk)
  }
  if (onChunk) streamHandlers.set(request.requestId, onChunk)
  try {
    return await window.electron.ipcRenderer.invoke('mt::translate::text', request)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, requestId: request.requestId, error: 'http', message }
  } finally {
    streamHandlers.delete(request.requestId)
  }
}

/** Asks main to drop a queued or running request; its promise then resolves as `cancelled`. */
export const cancelTranslation = (requestId: string): void => {
  streamHandlers.delete(requestId)
  window.electron.ipcRenderer.invoke('mt::translate::cancel', requestId).catch(() => {})
}

export const useTranslateStore = defineStore('translate', () => {
  const preferences = usePreferencesStore()

  /** Last answer for the local engine; null until the first check finishes. */
  const localStatus = ref<TranslateEngineStatus | null>(null)
  let statusSequence = 0

  const selection = reactive({
    /** Text that was sent, after trimming and clamping. */
    source: '',
    /** The selection was longer than one segment and only its start was sent. */
    truncated: false,
    translation: '',
    /** Partial output while the engine streams. */
    streaming: '',
    pending: false,
    error: null as TranslateFailure | null,
    /** Engine behind `translation`/`error`. */
    engine: null as TranslateEngine | null,
    /** `translationKey` of `source` with the settings it was sent with. */
    key: '',
    requestId: null as string | null
  })

  const followProgress = reactive({ done: 0, total: 0 })
  /** User paused rest-of-document prefetching for this window. */
  const prefetchPaused = ref(false)

  const currentSettings = (): TranslateSettings => ({
    engine: preferences.translateEngine,
    source: preferences.translateSourceLanguage || 'auto',
    target: preferences.translateTargetLanguage || 'vi'
  })

  const refreshLocalStatus = async(): Promise<void> => {
    const sequence = ++statusSequence
    let status: TranslateEngineStatus
    try {
      status = await window.electron.ipcRenderer.invoke('mt::translate::status', 'local')
    } catch (error) {
      status = { engine: 'local', available: false, message: error instanceof Error ? error.message : String(error) }
    }
    if (sequence === statusSequence) localStatus.value = status
  }

  const startingLocalEngine = ref(false)

  const startLocalEngine = async(): Promise<void> => {
    if (startingLocalEngine.value) return
    const sequence = ++statusSequence
    startingLocalEngine.value = true
    let status: TranslateEngineStatus
    try {
      status = await window.electron.ipcRenderer.invoke('mt::translate::start-engine')
    } catch (error) {
      status = { engine: 'local', available: false, message: error instanceof Error ? error.message : String(error) }
    } finally {
      startingLocalEngine.value = false
    }
    if (sequence === statusSequence) localStatus.value = status
  }

  const cancelSelection = (): void => {
    if (selection.requestId) cancelTranslation(selection.requestId)
    selection.requestId = null
    selection.pending = false
    selection.streaming = ''
  }

  /**
   * Translates `text` for selection mode, replacing any request still in
   * flight. `engine` overrides the preference for this request only.
   */
  const translateSelection = async(text: string, engine?: TranslateEngine): Promise<void> => {
    const trimmed = text.trim()
    if (!trimmed) return
    const settings = { ...currentSettings(), ...(engine ? { engine } : {}) }
    const segment = clampSegment(trimmed)
    const key = translationKey(segment, settings.engine, settings.source, settings.target)
    cancelSelection()
    selection.source = segment
    selection.key = key
    selection.truncated = trimmed.length > TRANSLATE_MAX_SEGMENT_CHARS
    selection.engine = settings.engine
    selection.error = null
    const remembered = translationMemory.get(key)
    if (remembered !== undefined) {
      selection.translation = remembered
      return
    }
    selection.translation = ''
    selection.pending = true
    const requestId = createTranslateRequestId()
    selection.requestId = requestId
    const result = await requestTranslation(
      { requestId, segments: [segment], ...settings, priority: 'selection', stream: true },
      (chunk) => {
        if (selection.requestId === requestId && chunk.segmentIndex === 0) selection.streaming = chunk.text
      }
    )
    if (selection.requestId !== requestId) return
    selection.requestId = null
    selection.pending = false
    selection.streaming = ''
    if (result.ok) {
      const translation = result.segments[0] ?? ''
      selection.translation = translation
      rememberTranslation(key, translation)
    } else if (result.error !== 'cancelled') {
      selection.error = { code: result.error, message: result.message, engine: settings.engine }
    }
  }

  /** Whether `text` with the current settings is what selection mode already shows or is fetching. */
  const isSelectionCurrent = (text: string): boolean => {
    const { engine, source, target } = currentSettings()
    return (
      translationKey(clampSegment(text.trim()), engine, source, target) === selection.key &&
      (selection.pending || selection.translation !== '' || selection.error !== null)
    )
  }

  const setFollowProgress = (done: number, total: number): void => {
    followProgress.done = done
    followProgress.total = total
  }

  const setPrefetchPaused = (paused: boolean): void => {
    prefetchPaused.value = paused
  }

  return {
    localStatus,
    selection,
    followProgress,
    prefetchPaused,
    currentSettings,
    refreshLocalStatus,
    startingLocalEngine,
    startLocalEngine,
    translateSelection,
    cancelSelection,
    isSelectionCurrent,
    setFollowProgress,
    setPrefetchPaused
  }
})
