import type { TranslateEngineStatus } from '@shared/types/translate'
import {
  TranslateError,
  createDeadline,
  errorMessage,
  field,
  type TranslateFetch
} from './engine'
import { buildTranslatePrompt, maxTokensFor } from './prompt'
import { SseDecoder } from './sse'

const FIRST_BYTE_TIMEOUT_MS = 30_000
const TOTAL_TIMEOUT_MS = 120_000
const STATUS_TIMEOUT_MS = 2000
const ERROR_DETAIL_CHARS = 300
const MODEL_MISSING_RE = /\bmodel\b.*\bnot found|\bnot found\b.*\bmodel\b/i

export interface LocalSegmentJob {
  /** `translateLocalEndpoint`, with or without a trailing `/v1`. */
  endpoint: string
  model: string
  text: string
  /** Language code such as `vi`. */
  target: string
  signal: AbortSignal
  /** Receives the untrimmed output generated so far after each new piece. */
  onText?: (textSoFar: string) => void
}

/** Server root such as `http://127.0.0.1:11434`, or null when the endpoint is not an http(s) URL. */
export const localServerRoot = (endpoint: string): string | null => {
  let url: URL
  try {
    url = new URL(endpoint.trim())
  } catch {
    return null
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '').replace(/\/v1$/, '')
}

/** Ollama lists `name:latest` for a model pulled or created as `name`. */
const sameModel = (a: string, b: string): boolean =>
  a.replace(/:latest$/, '') === b.replace(/:latest$/, '')

/**
 * Translates one segment through an OpenAI-compatible chat completion and
 * resolves with the trimmed output. Rejects with a `TranslateError`:
 * `engine-unavailable` when the server cannot be reached, `model-missing`,
 * `http` for other error responses, `parse`, `cancelled` when `job.signal`
 * aborts, and `timeout` after 30 s without output or 120 s in total.
 */
export const translateLocalSegment = async(
  job: LocalSegmentJob,
  fetchImpl: TranslateFetch
): Promise<string> => {
  const root = localServerRoot(job.endpoint)
  if (!root) throw new TranslateError('engine-unavailable', `Invalid local server URL: ${job.endpoint}`)

  const deadline = createDeadline(job.signal, TOTAL_TIMEOUT_MS, FIRST_BYTE_TIMEOUT_MS)
  try {
    let response: Response
    try {
      response = await fetchImpl(`${root}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream, application/json' },
        // Always streamed, even when the renderer wants no partial output, so
        // the first-byte limit catches a stalled server without capping how
        // long a long segment may take to generate.
        body: JSON.stringify({
          model: job.model,
          messages: [{ role: 'user', content: buildTranslatePrompt(job.text, job.target) }],
          stream: true,
          temperature: 0,
          max_tokens: maxTokensFor(job.text)
        }),
        signal: deadline.signal,
        credentials: 'omit'
      })
    } catch (error) {
      throw deadline.abortReason() ??
        new TranslateError('engine-unavailable', `Cannot reach the local translation server at ${root}: ${errorMessage(error)}`)
    }
    if (!response.ok) throw await responseError(response, job.model, root)
    const output = await readCompletion(response, deadline.markFirstByte, job.onText)
    return output.trim()
  } catch (error) {
    throw deadline.abortReason() ?? error
  } finally {
    deadline.dispose()
  }
}

const errorDetail = (body: string): string => {
  let detail = body
  try {
    const json: unknown = JSON.parse(body)
    const error = field(json, 'error')
    const message = field(error, 'message') ?? error ?? field(json, 'message')
    if (typeof message === 'string') detail = message
  } catch {
    // Not JSON: report the raw text.
  }
  return detail.trim().slice(0, ERROR_DETAIL_CHARS)
}

const modelMissingError = (model: string, root: string, detail: string): TranslateError =>
  new TranslateError('model-missing', `Model "${model}" is not available on ${root}${detail ? `: ${detail}` : ''}`)

const responseError = async(response: Response, model: string, root: string): Promise<TranslateError> => {
  const detail = errorDetail(await response.text().catch(() => ''))
  if (response.status === 404 || MODEL_MISSING_RE.test(detail)) return modelMissingError(model, root, detail)
  return new TranslateError('http', `Local translation server returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
}

/** Throws for an `{ error }` payload, which servers also send inside a stream. */
const assertNoError = (json: unknown): void => {
  const error = field(json, 'error')
  if (error === undefined || error === null) return
  const raw = field(error, 'message') ?? error
  const detail = typeof raw === 'string' ? raw : JSON.stringify(raw)
  if (MODEL_MISSING_RE.test(detail)) throw new TranslateError('model-missing', detail)
  throw new TranslateError('http', `Local translation server error: ${detail}`)
}

/** Content piece of one stream event, or '' for events that carry none (role, stop, usage). */
const deltaContent = (json: unknown): string => {
  assertNoError(json)
  const choice = field(field(json, 'choices'), 0)
  const content = field(field(choice, 'delta'), 'content') ?? field(field(choice, 'message'), 'content')
  return typeof content === 'string' ? content : ''
}

/**
 * Accumulates the completion text from a streamed (SSE) body, or from a plain
 * JSON body when the server ignored `stream: true`. Malformed events are
 * skipped; the stream ends at `data: [DONE]` or when the body closes.
 */
const readCompletion = async(
  response: Response,
  onFirstByte: () => void,
  onText?: (textSoFar: string) => void
): Promise<string> => {
  const reader = response.body?.getReader()
  if (!reader) throw new TranslateError('parse', 'Local translation server sent an empty response')
  const isEventStream = /text\/event-stream/i.test(response.headers.get('content-type') ?? '')
  const decoder = new TextDecoder()
  const sse = new SseDecoder()
  let plainBody = ''
  let output = ''
  let finished = false

  const readPayloads = (payloads: string[]): void => {
    for (const payload of payloads) {
      if (payload === '[DONE]') {
        finished = true
        return
      }
      let json: unknown
      try {
        json = JSON.parse(payload)
      } catch {
        continue
      }
      const piece = deltaContent(json)
      if (!piece) continue
      output += piece
      onText?.(output)
    }
  }

  try {
    while (!finished) {
      const { value, done } = await reader.read()
      if (done) break
      onFirstByte()
      const text = decoder.decode(value, { stream: true })
      if (isEventStream) readPayloads(sse.push(text))
      else plainBody += text
    }
  } finally {
    // Release the connection when [DONE] arrived before the body closed.
    await reader.cancel().catch(() => {})
  }

  if (isEventStream) {
    if (!finished) readPayloads(sse.end())
    return output
  }

  plainBody += decoder.decode()
  let json: unknown
  try {
    json = JSON.parse(plainBody)
  } catch {
    throw new TranslateError('parse', 'Local translation server sent a response that is neither SSE nor JSON')
  }
  return deltaContent(json)
}

const WARM_UP_KEEP_ALIVE = '30m'

/**
 * Asks an Ollama server to load `model` now and keep it resident, so the first
 * paragraph after the panel opens does not pay the multi-second model load.
 * Other OpenAI-compatible servers answer 404, which is ignored.
 */
export const warmUpLocalModel = async(endpoint: string, model: string, fetchImpl: TranslateFetch): Promise<void> => {
  const root = localServerRoot(endpoint)
  if (!root || !model) return
  try {
    const response = await fetchImpl(`${root}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: WARM_UP_KEEP_ALIVE }),
      credentials: 'omit'
    })
    await response.body?.cancel().catch(() => {})
  } catch {
    // Best effort: a failed warm-up only means the first translation loads the model.
  }
}

/**
 * Probes `GET {endpoint}/v1/models` with a 2 s limit. Never rejects: an
 * unreachable or misbehaving server yields `available: false` and a message.
 */
export const fetchLocalStatus = async(
  endpoint: string,
  model: string,
  fetchImpl: TranslateFetch
): Promise<TranslateEngineStatus> => {
  const root = localServerRoot(endpoint)
  if (!root) return { engine: 'local', available: false, message: `Invalid local server URL: ${endpoint}` }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS)
  try {
    let response: Response
    try {
      response = await fetchImpl(`${root}/v1/models`, { signal: controller.signal, credentials: 'omit' })
    } catch (error) {
      const message = controller.signal.aborted
        ? `No answer from ${root} within ${STATUS_TIMEOUT_MS / 1000} s`
        : `Cannot reach ${root}: ${errorMessage(error)}`
      return { engine: 'local', available: false, message }
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return { engine: 'local', available: false, message: `${root}/v1/models returned HTTP ${response.status}` }
    }
    let json: unknown
    try {
      json = await response.json()
    } catch {
      return { engine: 'local', available: false, message: `${root}/v1/models did not return JSON` }
    }
    const data = field(json, 'data')
    const models = (Array.isArray(data) ? data : [])
      .map((entry) => field(entry, 'id'))
      .filter((id): id is string => typeof id === 'string')
    return { engine: 'local', available: true, models, modelReady: models.some((id) => sameModel(id, model)) }
  } finally {
    clearTimeout(timer)
  }
}
