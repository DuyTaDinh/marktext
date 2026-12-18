import type { TranslateErrorCode } from '@shared/types/translate'

/** `net.fetch` in production; tests inject a fake. */
export type TranslateFetch = (url: string, init: RequestInit) => Promise<Response>

/** A failure the renderer can act on; `code` becomes `TranslateResult.error`. */
export class TranslateError extends Error {
  readonly code: TranslateErrorCode

  constructor(code: TranslateErrorCode, message: string) {
    super(message)
    this.name = 'TranslateError'
    this.code = code
  }
}

export const cancelledError = (): TranslateError =>
  new TranslateError('cancelled', 'Translation cancelled')

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export const toTranslateError = (error: unknown): TranslateError =>
  error instanceof TranslateError ? error : new TranslateError('http', errorMessage(error))

/**
 * Abort signal for one engine call that fires when the caller cancels or a
 * time limit passes. `abortReason()` tells the two apart so a rejected fetch
 * or body read can be reported as `cancelled` or `timeout` instead of a
 * network failure. Call `dispose()` once the call settles.
 *
 * @param totalMs Limit for the whole call, body included.
 * @param firstByteMs Limit until `markFirstByte()`; omit for none.
 */
export const createDeadline = (outer: AbortSignal, totalMs: number, firstByteMs?: number) => {
  const controller = new AbortController()
  let timedOut = false
  const expire = (): void => {
    timedOut = true
    controller.abort()
  }
  const forwardAbort = (): void => controller.abort()
  if (outer.aborted) controller.abort()
  else outer.addEventListener('abort', forwardAbort, { once: true })
  const totalTimer = setTimeout(expire, totalMs)
  const firstByteTimer = firstByteMs === undefined ? undefined : setTimeout(expire, firstByteMs)

  return {
    signal: controller.signal,
    markFirstByte(): void {
      clearTimeout(firstByteTimer)
    },
    /** The error to report when the call failed because the signal fired; null otherwise. */
    abortReason(): TranslateError | null {
      if (outer.aborted) return cancelledError()
      if (timedOut) return new TranslateError('timeout', 'Translation engine did not answer in time')
      return null
    },
    dispose(): void {
      clearTimeout(totalTimer)
      clearTimeout(firstByteTimer)
      outer.removeEventListener('abort', forwardAbort)
    }
  }
}

/** Reads `obj[key]` from parsed JSON without trusting its shape. */
export const field = (obj: unknown, key: string | number): unknown =>
  obj !== null && typeof obj === 'object' ? (obj as Record<string | number, unknown>)[key] : undefined
