/**
 * Translation side panel contract shared by main (engines, queue, cache) and
 * renderer (panel, selection and follow-scroll modes).
 */

export type TranslateEngine = 'local' | 'google'

export type TranslateMode = 'selection' | 'follow'

/**
 * Scheduling class, highest first. The main-process queue always starts the
 * highest pending class next, so a fresh selection overtakes follow-mode work.
 */
export type TranslatePriority = 'selection' | 'reading' | 'visible' | 'prefetch' | 'background'

export const TRANSLATE_PRIORITY_ORDER: readonly TranslatePriority[] = [
  'selection',
  'reading',
  'visible',
  'prefetch',
  'background'
]

/** Longest single segment main accepts; longer input fails with `too-long`. */
export const TRANSLATE_MAX_SEGMENT_CHARS = 5000

export interface TranslateRequest {
  /** Renderer-chosen unique id; stream events and `mt::translate::cancel` refer to it. */
  requestId: string
  /** One entry per paragraph/block. Results keep the same order and length. */
  segments: string[]
  /** BCP-47-ish code such as `en`, or `auto` to let the engine detect it. */
  source: string
  /** Code such as `vi`. */
  target: string
  engine: TranslateEngine
  priority: TranslatePriority
  /** Push partial output through `mt::translate::stream` while generating. */
  stream?: boolean
}

export type TranslateErrorCode =
  | 'engine-unavailable'
  | 'model-missing'
  | 'timeout'
  | 'cancelled'
  | 'http'
  | 'parse'
  | 'too-long'

export type TranslateResult =
  | {
    ok: true
    requestId: string
      /** Same length and order as `TranslateRequest.segments`. */
    segments: string[]
      /** Per segment: true when served from the cache without calling the engine. */
    fromCache: boolean[]
    detectedSource?: string
  }
  | {
    ok: false
    requestId: string
    error: TranslateErrorCode
    message: string
  }

/** Partial output for one segment; `text` is the full translation so far, not a delta. */
export interface TranslateStreamChunk {
  requestId: string
  segmentIndex: number
  text: string
}

export interface TranslateEngineStatus {
  engine: TranslateEngine
  available: boolean
  /** Local engine: model names the server reports. */
  models?: string[]
  /** Local engine: whether the configured `translateLocalModel` is among `models`. */
  modelReady?: boolean
  /** Local engine: not running, but installed on this computer and startable from the panel. */
  canStart?: boolean
  message?: string
}

/** Display names keyed by language code; the local model prompt needs the English name. */
export const TRANSLATE_LANGUAGES: Readonly<Record<string, string>> = {
  auto: 'Auto detect',
  en: 'English',
  vi: 'Vietnamese',
  'zh-CN': 'Chinese (Simplified)',
  'zh-TW': 'Chinese (Traditional)',
  ja: 'Japanese',
  ko: 'Korean',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  ru: 'Russian',
  th: 'Thai',
  id: 'Indonesian'
}
