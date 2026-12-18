import { TranslateError, createDeadline, errorMessage, field, type TranslateFetch } from './engine'

// Unofficial endpoint used by the Google Translate web widget: no key, but
// rate limited and free to change without notice.
const GOOGLE_URL = 'https://translate.googleapis.com/translate_a/single'
const CALL_TIMEOUT_MS = 30_000

// Google keeps a line of pilcrows in place and translates around it, so it
// can join several segments into one call. Segments that contain the mark
// are sent alone (see planGoogleBatches).
const SEPARATOR_MARK = '¶¶¶'
export const GOOGLE_BATCH_SEPARATOR = `\n\n${SEPARATOR_MARK}\n\n`
const SEPARATOR_SPLIT_RE = /\s*¶¶¶\s*/

/** Largest text sent in one call; joined batches stay under it, a single longer segment goes alone. */
export const GOOGLE_MAX_CALL_CHARS = 4000

export interface GoogleTranslation {
  text: string
  detectedSource?: string
}

/**
 * Reads a `translate_a/single?dt=t` response: `json[0]` holds
 * `[translated, original, ...]` sentence parts, `json[2]` the source language
 * Google used. Returns null when the shape is not recognised.
 */
export const parseGoogleResponse = (json: unknown): GoogleTranslation | null => {
  const parts = field(json, 0)
  if (!Array.isArray(parts)) return null
  const text = parts
    .map((part) => field(part, 0))
    .filter((piece): piece is string => typeof piece === 'string')
    .join('')
  const detected = field(json, 2)
  return typeof detected === 'string' ? { text, detectedSource: detected } : { text }
}

/**
 * Groups segment indexes into calls of at most `maxChars`, counting the
 * separators, in input order.
 */
export const planGoogleBatches = (texts: string[], maxChars = GOOGLE_MAX_CALL_CHARS): number[][] => {
  const batches: number[][] = []
  let current: number[] = []
  let currentChars = 0
  texts.forEach((text, index) => {
    if (text.includes(SEPARATOR_MARK)) {
      batches.push([index])
      return
    }
    if (current.length > 0 && currentChars + GOOGLE_BATCH_SEPARATOR.length + text.length > maxChars) {
      batches.push(current)
      current = []
      currentChars = 0
    }
    currentChars += (current.length === 0 ? 0 : GOOGLE_BATCH_SEPARATOR.length) + text.length
    current.push(index)
  })
  if (current.length > 0) batches.push(current)
  return batches
}

/** Splits a joined translation back into `count` trimmed segments, or null when Google lost or added a separator. */
export const splitGoogleBatch = (text: string, count: number): string[] | null => {
  const parts = text.trim().split(SEPARATOR_SPLIT_RE)
  return parts.length === count ? parts.map((part) => part.trim()) : null
}

const callGoogle = async(
  text: string,
  source: string,
  target: string,
  signal: AbortSignal,
  fetchImpl: TranslateFetch
): Promise<GoogleTranslation> => {
  const query = `client=gtx&sl=${encodeURIComponent(source || 'auto')}&tl=${encodeURIComponent(target)}&dt=t`
  const deadline = createDeadline(signal, CALL_TIMEOUT_MS)
  try {
    let response: Response
    try {
      // POST keeps long text out of the URL.
      response = await fetchImpl(`${GOOGLE_URL}?${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: new URLSearchParams({ q: text }).toString(),
        signal: deadline.signal,
        credentials: 'omit'
      })
    } catch (error) {
      throw deadline.abortReason() ??
        new TranslateError('engine-unavailable', `Cannot reach Google Translate: ${errorMessage(error)}`)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new TranslateError('http', `Google Translate returned HTTP ${response.status}`)
    }
    let json: unknown
    try {
      json = await response.json()
    } catch {
      throw deadline.abortReason() ?? new TranslateError('parse', 'Google Translate returned malformed JSON')
    }
    const translation = parseGoogleResponse(json)
    if (!translation) throw new TranslateError('parse', 'Unexpected Google Translate response')
    return translation
  } finally {
    deadline.dispose()
  }
}

export interface GoogleBatchJob {
  /** Non-empty segments, best grouped by `planGoogleBatches`. */
  texts: string[]
  /** Language code, or `auto`. */
  source: string
  target: string
  signal: AbortSignal
}

/**
 * Translates the segments with one call, falling back to one call per segment
 * when the joined answer does not split back cleanly. Resolves with trimmed
 * translations in input order; rejects with a `TranslateError`.
 */
export const translateGoogleBatch = async(
  job: GoogleBatchJob,
  fetchImpl: TranslateFetch
): Promise<{ texts: string[]; detectedSource?: string }> => {
  const { texts, source, target, signal } = job
  const joined = await callGoogle(texts.join(GOOGLE_BATCH_SEPARATOR), source, target, signal, fetchImpl)
  const split = texts.length === 1 ? [joined.text.trim()] : splitGoogleBatch(joined.text, texts.length)
  if (split) return { texts: split, detectedSource: joined.detectedSource }

  const translated: string[] = []
  for (const text of texts) {
    const single = await callGoogle(text, source, target, signal, fetchImpl)
    translated.push(single.text.trim())
  }
  return { texts: translated, detectedSource: joined.detectedSource }
}
