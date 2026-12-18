import {
  TRANSLATE_MAX_SEGMENT_CHARS,
  TRANSLATE_PRIORITY_ORDER,
  type TranslateEngine,
  type TranslateEngineStatus,
  type TranslateErrorCode,
  type TranslatePriority,
  type TranslateRequest,
  type TranslateResult,
  type TranslateStreamChunk
} from '@shared/types/translate'
import { translationCacheKey, type TranslationCache } from './cache'
import { cancelledError, toTranslateError, type TranslateFetch } from './engine'
import { planGoogleBatches, translateGoogleBatch } from './google'
import { fetchLocalStatus, translateLocalSegment, warmUpLocalModel } from './local'
import { TranslateQueue } from './queue'

const GOOGLE_CONCURRENCY = 2
const STREAM_INTERVAL_MS = 50
// Status checks run on every panel open; one warm-up a minute is enough to keep the model loaded.
const WARM_UP_INTERVAL_MS = 60_000
const LAUNCH_POLL_MS = 500
const LAUNCH_WAIT_MS = 20_000
// After an automatic start fails, the panel's status retries must not respawn the server each time.
const AUTO_LAUNCH_COOLDOWN_MS = 120_000

export interface TranslateSettings {
  /** `translateLocalEndpoint`. */
  endpoint: string
  /** `translateLocalModel`. */
  model: string
  /** `translateLocalConcurrency`: parallel calls to the local server. */
  localConcurrency: number
}

/** The part of `WebContents` that stream chunks go to. */
export interface StreamTarget {
  isDestroyed(): boolean
  send(channel: 'mt::translate::stream', chunk: TranslateStreamChunk): void
}

export interface TranslateServiceDeps {
  fetch: TranslateFetch
  /** Read once per request (concurrency: before every queue start), so preference changes apply without a restart. */
  settings: () => TranslateSettings
  cache: TranslationCache
  /** Starts the local server when it is installed but not running; omitted in tests that need no launcher. */
  localLauncher?: LocalLauncher
}

export interface LocalLauncher {
  /** Whether a server at `endpoint` is one this computer can start. */
  canLaunch(endpoint: string): boolean
  /** Resolves false when the server could not be started. */
  launch(): Promise<boolean>
}

export interface TranslateService {
  /** Handles `mt::translate::text`; never rejects. */
  translate(input: unknown, sender?: StreamTarget): Promise<TranslateResult>
  /** Pending `translate` calls for the request resolve with `cancelled`. */
  cancel(requestId: string): void
  /** Cancels every unfinished request that `sender` issued. */
  cancelFrom(sender: StreamTarget): void
  status(engine: unknown): Promise<TranslateEngineStatus>
  /** Starts the local server on request, ignoring the automatic-start cooldown. */
  startLocalEngine(): Promise<TranslateEngineStatus>
}

type RequestCheck = { ok: true; request: TranslateRequest } | { ok: false; result: TranslateResult }

const isEngine = (value: unknown): value is TranslateEngine => value === 'local' || value === 'google'

const isPriority = (value: unknown): value is TranslatePriority =>
  (TRANSLATE_PRIORITY_ORDER as readonly unknown[]).includes(value)

/**
 * Checks an untrusted `mt::translate::text` payload. A malformed request
 * fails with `parse`; a segment over `TRANSLATE_MAX_SEGMENT_CHARS` with
 * `too-long`.
 */
export const checkTranslateRequest = (input: unknown): RequestCheck => {
  const candidate = (input ?? {}) as Partial<Record<keyof TranslateRequest, unknown>>
  const requestId = typeof candidate.requestId === 'string' ? candidate.requestId : ''
  const fail = (error: TranslateErrorCode, message: string): RequestCheck =>
    ({ ok: false, result: { ok: false, requestId, error, message } })
  const { segments, source, target, engine, priority } = candidate
  if (
    !requestId ||
    !Array.isArray(segments) ||
    segments.length === 0 ||
    !segments.every((segment): segment is string => typeof segment === 'string') ||
    typeof source !== 'string' ||
    typeof target !== 'string' ||
    !target ||
    target === 'auto' ||
    !isEngine(engine) ||
    !isPriority(priority)
  ) {
    return fail('parse', 'Invalid translate request')
  }
  const tooLong = segments.findIndex((segment) => segment.length > TRANSLATE_MAX_SEGMENT_CHARS)
  if (tooLong !== -1) {
    return fail(
      'too-long',
      `Segment ${tooLong + 1} has ${segments[tooLong].length} characters; the limit is ${TRANSLATE_MAX_SEGMENT_CHARS}`
    )
  }
  return {
    ok: true,
    request: { requestId, segments, source: source || 'auto', target, engine, priority, stream: candidate.stream === true }
  }
}

/**
 * Pushes the running translation of one text to the requesting window at most
 * every STREAM_INTERVAL_MS. `segmentIndexes` lists every segment of the
 * request with that exact text.
 */
class SegmentStream {
  private latest = ''
  private sent = ''
  private sentAt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  constructor(
    private readonly target: StreamTarget,
    private readonly requestId: string,
    private readonly segmentIndexes: number[]
  ) {}

  update(text: string): void {
    this.latest = text
    if (this.closed || this.timer) return
    const wait = this.sentAt + STREAM_INTERVAL_MS - Date.now()
    if (wait <= 0) {
      this.push()
      return
    }
    this.timer = setTimeout(() => {
      this.timer = null
      this.push()
    }, wait)
  }

  /** Sends the final text unless it was the last one sent, then stops. */
  finish(text: string): void {
    this.latest = text
    this.push()
    this.close()
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.closed = true
  }

  private push(): void {
    if (this.closed || this.latest === this.sent || this.target.isDestroyed()) return
    for (const segmentIndex of this.segmentIndexes) {
      this.target.send('mt::translate::stream', { requestId: this.requestId, segmentIndex, text: this.latest })
    }
    this.sent = this.latest
    this.sentAt = Date.now()
  }
}

/**
 * Translation requests on top of the cache and one queue per engine. Local
 * requests become one queued call per distinct segment, because the small
 * fine-tuned model does not reliably keep batch delimiters; Google requests
 * are grouped into a few calls each.
 */
export const createTranslateService = (deps: TranslateServiceDeps): TranslateService => {
  const localQueue = new TranslateQueue(() => deps.settings().localConcurrency)
  const googleQueue = new TranslateQueue(() => GOOGLE_CONCURRENCY)
  /** Unfinished requests and the window that issued each. */
  const active = new Map<string, StreamTarget | undefined>()
  /** Cancelled active requests; covers a cancel that lands while the cache loads, before any call is queued. */
  const cancelledEarly = new Set<string>()
  let lastWarmUpAt = 0

  const cancel = (requestId: string): void => {
    if (active.has(requestId)) cancelledEarly.add(requestId)
    localQueue.cancel(requestId)
    googleQueue.cancel(requestId)
  }

  /** Resolves with the translations, or rejects with the first failure. */
  const run = async(request: TranslateRequest, sender: StreamTarget | undefined): Promise<TranslateResult> => {
    const { requestId, engine, source, target, priority } = request
    const settings = deps.settings()
    await deps.cache.ready()
    if (cancelledEarly.has(requestId)) throw cancelledError()

    const keyOf = (text: string): string =>
      translationCacheKey({ engine, model: settings.model, source, target, text })
    const segments = request.segments.map(() => '')
    const fromCache = request.segments.map(() => false)
    // Identical segments in one request are translated once.
    const misses = new Map<string, number[]>()
    request.segments.forEach((text, index) => {
      if (!text.trim()) return
      const cached = deps.cache.get(keyOf(text))
      if (cached !== undefined) {
        segments[index] = cached
        fromCache[index] = true
        return
      }
      const indexes = misses.get(text)
      if (indexes) indexes.push(index)
      else misses.set(text, [index])
    })
    if (misses.size === 0) return { ok: true, requestId, segments, fromCache }

    const streamTarget = request.stream ? sender : undefined
    const streams: SegmentStream[] = []
    const openStream = (segmentIndexes: number[]): SegmentStream | undefined => {
      if (!streamTarget) return undefined
      const stream = new SegmentStream(streamTarget, requestId, segmentIndexes)
      streams.push(stream)
      return stream
    }
    const store = (text: string, translation: string): void => {
      for (const index of misses.get(text) ?? []) segments[index] = translation
      deps.cache.set(keyOf(text), translation)
    }

    const translateLocal = async(): Promise<undefined> => {
      const { endpoint, model } = settings
      await Promise.all([...misses].map(async([text, indexes]) => {
        const stream = openStream(indexes)
        const translation = await localQueue.run(requestId, priority, (signal) =>
          translateLocalSegment({
            endpoint,
            model,
            text,
            target,
            signal,
            onText: stream ? (soFar) => stream.update(soFar.trimStart()) : undefined
          }, deps.fetch)
        )
        store(text, translation)
        stream?.finish(translation)
      }))
      return undefined
    }

    const translateGoogle = async(): Promise<string | undefined> => {
      const texts = [...misses.keys()]
      let detectedSource: string | undefined
      await Promise.all(planGoogleBatches(texts).map(async(batch) => {
        const batchTexts = batch.map((index) => texts[index])
        const result = await googleQueue.run(requestId, priority, (signal) =>
          translateGoogleBatch({ texts: batchTexts, source, target, signal }, deps.fetch)
        )
        detectedSource ??= result.detectedSource
        batchTexts.forEach((text, index) => {
          store(text, result.texts[index])
          openStream(misses.get(text) ?? [])?.finish(result.texts[index])
        })
      }))
      return detectedSource
    }

    try {
      // Cached segments show at once instead of waiting for the slowest miss.
      fromCache.forEach((cached, index) => {
        if (cached) openStream([index])?.finish(segments[index])
      })
      const detectedSource = engine === 'google' ? await translateGoogle() : await translateLocal()
      return detectedSource
        ? { ok: true, requestId, segments, fromCache, detectedSource }
        : { ok: true, requestId, segments, fromCache }
    } finally {
      for (const stream of streams) stream.close()
    }
  }

  const translate = async(input: unknown, sender?: StreamTarget): Promise<TranslateResult> => {
    const check = checkTranslateRequest(input)
    if (!check.ok) return check.result
    const { requestId } = check.request
    active.set(requestId, sender)
    try {
      return await run(check.request, sender)
    } catch (error) {
      // The first failure decides the result, so the remaining calls are wasted work.
      cancel(requestId)
      const { code, message } = toTranslateError(error)
      return { ok: false, requestId, error: code, message }
    } finally {
      active.delete(requestId)
      cancelledEarly.delete(requestId)
    }
  }

  const cancelFrom = (sender: StreamTarget): void => {
    const requestIds = [...active].filter(([, owner]) => owner === sender).map(([requestId]) => requestId)
    for (const requestId of requestIds) cancel(requestId)
  }

  let launching: Promise<TranslateEngineStatus> | null = null
  let lastAutoLaunchFailedAt = 0

  const canLaunch = (endpoint: string): boolean => deps.localLauncher?.canLaunch(endpoint) === true

  const warmUp = (localStatus: TranslateEngineStatus, endpoint: string, model: string): void => {
    const now = Date.now()
    if (localStatus.available && localStatus.modelReady && now - lastWarmUpAt > WARM_UP_INTERVAL_MS) {
      lastWarmUpAt = now
      void warmUpLocalModel(endpoint, model, deps.fetch)
    }
  }

  /** Starts the server and waits until it answers; concurrent callers share one start. */
  const launchAndWait = (): Promise<TranslateEngineStatus> => {
    launching ??= (async() => {
      const { endpoint, model } = deps.settings()
      const spawned = await deps.localLauncher?.launch() ?? false
      let localStatus = await fetchLocalStatus(endpoint, model, deps.fetch)
      const deadline = Date.now() + LAUNCH_WAIT_MS
      while (spawned && !localStatus.available && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, LAUNCH_POLL_MS))
        localStatus = await fetchLocalStatus(endpoint, model, deps.fetch)
      }
      if (!localStatus.available) lastAutoLaunchFailedAt = Date.now()
      warmUp(localStatus, endpoint, model)
      return { ...localStatus, canStart: !localStatus.available && canLaunch(endpoint) }
    })().finally(() => {
      launching = null
    })
    return launching
  }

  const status = async(engine: unknown): Promise<TranslateEngineStatus> => {
    if (engine === 'google') return { engine: 'google', available: true }
    if (engine !== 'local') return { engine: 'local', available: false, message: 'Unknown translation engine' }
    const { endpoint, model } = deps.settings()
    const localStatus = await fetchLocalStatus(endpoint, model, deps.fetch)
    const startable = !localStatus.available && canLaunch(endpoint)
    if (startable && Date.now() - lastAutoLaunchFailedAt > AUTO_LAUNCH_COOLDOWN_MS) return launchAndWait()
    warmUp(localStatus, endpoint, model)
    return { ...localStatus, canStart: startable }
  }

  const startLocalEngine = async(): Promise<TranslateEngineStatus> => {
    const { endpoint, model } = deps.settings()
    if (!canLaunch(endpoint)) return fetchLocalStatus(endpoint, model, deps.fetch)
    return launchAndWait()
  }

  /** A local request that found no server starts it once and retries. */
  const translateWithLaunch = async(input: unknown, sender?: StreamTarget): Promise<TranslateResult> => {
    const result = await translate(input, sender)
    const isLocal = (input as Partial<TranslateRequest> | null)?.engine === 'local'
    if (result.ok || result.error !== 'engine-unavailable' || !isLocal || !canLaunch(deps.settings().endpoint)) {
      return result
    }
    const started = await launchAndWait()
    return started.available ? translate(input, sender) : result
  }

  return { translate: translateWithLaunch, cancel, cancelFrom, status, startLocalEngine }
}
