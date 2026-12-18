import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type CodeMirror from 'codemirror'
import type { TranslateRequest, TranslateResult } from '@shared/types/translate'

interface PendingCall {
  request: TranslateRequest
  resolve: (result: TranslateResult) => void
}

// `@/store/translate` reaches the preload bridge; stand in for it before the
// hoisted imports run, as other store specs do.
const ipc = vi.hoisted(() => {
  const state = {
    pending: new Map<string, PendingCall>(),
    cancelled: [] as string[],
    streamListener: null as ((event: unknown, chunk: unknown) => void) | null
  }
  const invoke = (channel: string, arg: unknown): Promise<unknown> => {
    if (channel === 'mt::translate::text') {
      const request = arg as TranslateRequest
      return new Promise((resolve) => state.pending.set(request.requestId, { request, resolve }))
    }
    if (channel === 'mt::translate::cancel') {
      const requestId = arg as string
      state.cancelled.push(requestId)
      state.pending.get(requestId)?.resolve({ ok: false, requestId, error: 'cancelled', message: '' })
      state.pending.delete(requestId)
    }
    return Promise.resolve(undefined)
  }
  const w = globalThis as unknown as { window: Record<string, unknown> }
  w.window ??= {} as Record<string, unknown>
  w.window.path ??= { sep: '/', dirname: (p: string) => p, join: (...parts: string[]) => parts.join('/') }
  w.window.electron = {
    clipboard: { writeText: () => {} },
    ipcRenderer: {
      send: () => {},
      on: (channel: string, listener: (event: unknown, chunk: unknown) => void) => {
        if (channel === 'mt::translate::stream') state.streamListener = listener
        return () => {}
      },
      invoke
    }
  }
  return state
})

vi.mock('@/services/notification', () => ({
  default: { notify: vi.fn(), name: 'notify' }
}))

import { createPinia, setActivePinia } from 'pinia'
import { translationMemory, useTranslateStore, type TranslateSettings } from '@/store/translate'
import { FollowTranslator } from '@/components/translatePanel/followTranslator'

const LINE_HEIGHT = 20
const VIEWPORT = 200

class NoopResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

/** CodeMirror stand-in with fixed-height lines inside a 200px tall scroller. */
const createSourceView = (markdown: string) => {
  const lineCount = markdown.split('\n').length
  const container = document.createElement('div')
  Object.defineProperty(container, 'clientHeight', { value: VIEWPORT })
  Object.defineProperty(container, 'scrollHeight', { value: lineCount * LINE_HEIGHT })
  container.getBoundingClientRect = () => new DOMRect(0, 0, 400, VIEWPORT)
  const editor = {
    getValue: () => markdown,
    lineCount: () => lineCount,
    on: () => {},
    off: () => {},
    lineAtHeight: (y: number) =>
      Math.max(0, Math.min(lineCount - 1, Math.floor((y + container.scrollTop) / LINE_HEIGHT))),
    heightAtLine: (line: number) => Math.min(line, lineCount) * LINE_HEIGHT - container.scrollTop
  }
  return { editor: editor as unknown as CodeMirror.Editor, container }
}

// 40 one-line paragraphs separated by blank lines: paragraph n is on line 2n.
const MARKDOWN = Array.from({ length: 40 }, (_, n) => `Paragraph number ${n}.`).join('\n\n')

const settle = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const calls = (): TranslateRequest[] => [...ipc.pending.values()].map((call) => call.request)

const answer = (request: TranslateRequest): void => {
  ipc.pending.get(request.requestId)?.resolve({
    ok: true,
    requestId: request.requestId,
    segments: request.segments.map((segment) => `vi:${segment}`),
    fromCache: request.segments.map(() => false)
  })
  ipc.pending.delete(request.requestId)
}

describe('FollowTranslator in source mode', () => {
  let translator: FollowTranslator
  let background = false
  const settings: TranslateSettings = { engine: 'local', source: 'auto', target: 'vi' }

  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', NoopResizeObserver)
    translationMemory.clear()
    ipc.pending.clear()
    ipc.cancelled.length = 0
    background = false
    translator = new FollowTranslator({
      settings: () => settings,
      backgroundEnabled: () => background,
      progress: () => {}
    })
  })

  afterEach(() => {
    translator.dispose()
    vi.unstubAllGlobals()
  })

  it('streams the reading and visible blocks and batches the buffer', async() => {
    translator.attachEditor(null, createSourceView(MARKDOWN))
    await settle()
    const requests = calls()
    const reading = requests.filter((request) => request.priority === 'reading')
    const visible = requests.filter((request) => request.priority === 'visible')
    const prefetch = requests.filter((request) => request.priority === 'prefetch')
    // At scrollTop 0 the reading line sits at the top edge.
    expect(reading.map((request) => request.segments)).toEqual([['Paragraph number 0.']])
    expect(reading[0].stream).toBe(true)
    expect(visible.every((request) => request.stream && request.segments.length === 1)).toBe(true)
    expect(visible.map((request) => request.segments[0])).toContain('Paragraph number 4.')
    expect(prefetch.length).toBeGreaterThan(0)
    expect(prefetch.every((request) => !request.stream)).toBe(true)
    expect(requests.some((request) => request.priority === 'background')).toBe(false)
    expect(translator.items.value[0]).toMatchObject({ kind: 'paragraph', text: 'Paragraph number 0.' })
  })

  it('remembers results and never asks for the same text twice', async() => {
    translator.attachEditor(null, createSourceView(MARKDOWN))
    await settle()
    const first = calls()
    for (const request of first) answer(request)
    await settle()
    const asked = first.flatMap((request) => request.segments)
    expect(translationMemory.get(translator.items.value[0].key)).toBe('vi:Paragraph number 0.')
    translator.backgroundChanged()
    await settle()
    const repeated = calls().flatMap((request) => request.segments).filter((segment) => asked.includes(segment))
    expect(repeated).toEqual([])
  })

  it('cancels requests for blocks scrolled far away', async() => {
    const view = createSourceView(MARKDOWN)
    translator.attachEditor(null, view)
    await settle()
    const before = calls().map((request) => request.requestId)
    // Reading line at 1030 + 30% of 200 = 1090 px, inside paragraph 27 (line 54).
    view.container.scrollTop = 1030
    view.container.dispatchEvent(new Event('scroll'))
    await settle(250)
    expect(ipc.cancelled.sort()).toEqual([...before].sort())
    expect(calls().find((request) => request.priority === 'reading')?.segments).toEqual(['Paragraph number 27.'])
  })

  it('prefetches the rest of the document one batch at a time while focused', async() => {
    background = true
    window.dispatchEvent(new Event('focus'))
    translator.attachEditor(null, createSourceView(MARKDOWN))
    await settle()
    expect(calls().filter((request) => request.priority === 'background')).toHaveLength(1)
    window.dispatchEvent(new Event('blur'))
    await settle()
    expect(calls().filter((request) => request.priority === 'background')).toHaveLength(0)
  })

  it('stops scheduling when the engine is unavailable until retried', async() => {
    translator.attachEditor(null, createSourceView(MARKDOWN))
    await settle()
    const reading = calls().find((request) => request.priority === 'reading')
    if (!reading) throw new Error('no reading request was sent')
    ipc.pending.get(reading.requestId)?.resolve({
      ok: false,
      requestId: reading.requestId,
      error: 'engine-unavailable',
      message: 'connect ECONNREFUSED'
    })
    ipc.pending.delete(reading.requestId)
    await settle()
    expect(translator.error.value?.code).toBe('engine-unavailable')
    expect(translator.isEngineDown).toBe(true)
    expect(calls()).toEqual([])
    translator.retry()
    await settle()
    expect(translator.error.value).toBeNull()
    expect(calls().some((request) => request.priority === 'reading')).toBe(true)
  })
})

describe('selection translation', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    translationMemory.clear()
    ipc.pending.clear()
    ipc.cancelled.length = 0
  })

  it('streams, then keeps and remembers the final translation', async() => {
    const store = useTranslateStore()
    const done = store.translateSelection('  Hello world  ')
    const [request] = calls()
    expect(request).toMatchObject({ segments: ['Hello world'], priority: 'selection', stream: true, engine: 'local' })
    ipc.streamListener?.(null, { requestId: request.requestId, segmentIndex: 0, text: 'Xin' })
    expect(store.selection.streaming).toBe('Xin')
    answer(request)
    await done
    expect(store.selection.translation).toBe('vi:Hello world')
    expect(store.selection.pending).toBe(false)
    expect(store.isSelectionCurrent('Hello world')).toBe(true)
    await store.translateSelection('Hello world')
    expect(calls()).toEqual([])
  })

  it('cancels the previous request when the selection changes', async() => {
    const store = useTranslateStore()
    const first = store.translateSelection('First text')
    const [firstRequest] = calls()
    void store.translateSelection('Second text')
    await first
    expect(ipc.cancelled).toEqual([firstRequest.requestId])
    expect(store.selection.source).toBe('Second text')
    expect(store.selection.pending).toBe(true)
  })

  it('reports an unreachable engine and can retry once with Google', async() => {
    const store = useTranslateStore()
    const done = store.translateSelection('Offline text')
    const [request] = calls()
    ipc.pending.get(request.requestId)?.resolve({
      ok: false,
      requestId: request.requestId,
      error: 'engine-unavailable',
      message: 'connect ECONNREFUSED'
    })
    ipc.pending.delete(request.requestId)
    await done
    expect(store.selection.error).toMatchObject({ code: 'engine-unavailable', engine: 'local' })
    void store.translateSelection(store.selection.source, 'google')
    expect(calls()[0]).toMatchObject({ engine: 'google', segments: ['Offline text'] })
  })
})
