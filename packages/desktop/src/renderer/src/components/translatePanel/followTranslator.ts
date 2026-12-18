import { ref, shallowReactive, shallowRef } from 'vue'
import type { TranslatePriority, TranslateResult, TranslateStreamChunk } from '@shared/types/translate'
import {
  cancelTranslation,
  createTranslateRequestId,
  rememberTranslation,
  requestTranslation,
  translationMemory,
  type TranslateFailure,
  type TranslateSettings
} from '@/store/translate'
import type { RenderedTranslateView, SourceTranslateView } from '@/util/translateEditorViews'
import {
  READING_LINE_RATIO,
  alignedScrollTop,
  batchSegments,
  clampSegment,
  findReadingPosition,
  planFollowTranslation,
  priorityRank,
  readingLineRatio,
  translationKey,
  type BlockExtent,
  type IndexRange
} from '@/util/translatePlan'
import type { TranslatableBlockKind } from '@/util/visibleBlocks'
import {
  createRenderedAdapter,
  createSourceAdapter,
  type FollowAdapterEvents,
  type FollowBlock,
  type FollowMeasurement,
  type FollowViewAdapter
} from './followAdapters'

/** One block shown in the panel. */
export interface FollowItem {
  id: string
  /** Position in the document's block list at the time the panel was laid out. */
  index: number
  kind: TranslatableBlockKind
  level: number
  /** Source text as sent to the engine. */
  text: string
  /** `translationKey` under the current settings. */
  key: string
}

export interface FollowTranslatorHooks {
  settings(): TranslateSettings
  /** Rest-of-document prefetching is enabled and not paused by the user. */
  backgroundEnabled(): boolean
  progress(done: number, total: number): void
}

// Scroll quiet time before measuring and scheduling, so flings enqueue nothing.
const SETTLE_DELAY_MS = 150
// Edit quiet time before blocks are collected again.
const CONTENT_DELAY_MS = 300
// Segments and characters per batched prefetch/background request.
const BATCH_SEGMENTS = 8
const BATCH_CHARS = 4000
// After the user scrolls the panel by hand, content growth does not pull it back for this long.
const MANUAL_PANEL_SCROLL_GRACE_MS = 1500

interface FollowRequest {
  id: string
  priority: TranslatePriority
  /** Distinct translation keys, in segment order. */
  keys: string[]
}

interface FollowRanges {
  visible: IndexRange | null
  near: IndexRange | null
  reading: number | null
}

const NO_RANGES: FollowRanges = { visible: null, near: null, reading: null }

const isStreamingPriority = (priority: TranslatePriority): boolean =>
  priority === 'reading' || priority === 'visible'

const sameItems = (a: readonly FollowItem[], b: readonly FollowItem[]): boolean =>
  a.length === b.length &&
  a.every((item, i) => item.id === b[i].id && item.key === b[i].key && item.index === b[i].index)

/**
 * Follow mode: translates what the reader is looking at and keeps the panel
 * aligned with the editor.
 *
 * Scroll events only request an animation frame. Each frame aligns the panel
 * from cached block offsets (one scrollTop read, one write) and postpones the
 * "settle" step; once scrolling has been quiet for SETTLE_DELAY_MS, settle
 * re-measures the blocks near the viewport, refreshes the panel items and
 * plans requests by priority. Requests no longer wanted are cancelled at every
 * plan, and translations are remembered per text, engine and languages so the
 * same text is never requested twice.
 */
export class FollowTranslator {
  /** Blocks near the editor viewport, in document order; the panel renders exactly these. */
  readonly items = shallowRef<FollowItem[]>([])
  readonly readingId = ref<string | null>(null)
  /** Partial translations by key while an engine streams. */
  readonly streaming = shallowReactive(new Map<string, string>())
  /** Keys whose last request failed; not retried until `retry()` or a settings change. */
  readonly failed = shallowReactive(new Map<string, TranslateFailure['code']>())
  /** Last failure to report; engine-level failures also stop scheduling. */
  readonly error = ref<TranslateFailure | null>(null)
  /** Viewport box of the hovered item's source block, for the editor outline. */
  readonly hoverRect = shallowRef<DOMRect | null>(null)

  private adapter: FollowViewAdapter | null = null
  private blocks: FollowBlock[] = []
  private keys: string[] = []
  private segmentByKey = new Map<string, string>()
  private documentKeys = new Set<string>()
  private settings: TranslateSettings
  private blocksDirty = true
  private measurement: FollowMeasurement | null = null
  private ranges: FollowRanges = NO_RANGES
  /** Editor extents of `items`, same order, in editor content pixels. */
  private extents: BlockExtent[] = []
  private extentTops: number[] = []
  private readonly inflight = new Map<string, FollowRequest>()
  /** Most urgent in-flight request per key. */
  private readonly pendingByKey = new Map<string, { requestId: string; priority: TranslatePriority }>()
  private engineDown = false
  private windowFocused = document.hasFocus()
  private settleTimer: ReturnType<typeof setTimeout> | undefined
  private settleDue = 0
  private planTimer: ReturnType<typeof setTimeout> | undefined
  private frameId = 0
  // Why the pending frame was requested: an editor scroll also postpones the
  // settle step; a forced sync ignores the user's recent manual panel scroll.
  private frameFromEditor = false
  private frameForcesSync = false
  private hoverIndex: number | null = null
  private panelScroll: HTMLElement | null = null
  private panelList: HTMLElement | null = null
  private panelObserver: ResizeObserver | null = null
  private panelTops: number[] = []
  private panelEnd = 0
  private panelHeight = 0
  private panelDirty = true
  private lastManualPanelScroll = 0
  private disposed = false

  private readonly adapterEvents: FollowAdapterEvents = {
    contentChanged: () => {
      this.blocksDirty = true
      this.scheduleSettle(CONTENT_DELAY_MS)
    },
    nearChanged: () => this.scheduleSettle(SETTLE_DELAY_MS),
    scrolled: () => this.requestFrame(true, true)
  }

  constructor(private readonly hooks: FollowTranslatorHooks) {
    this.settings = hooks.settings()
    window.addEventListener('focus', this.handleWindowFocus)
    window.addEventListener('blur', this.handleWindowBlur)
  }

  /** Follows the source view when present, else the WYSIWYG view; null views detach. */
  attachEditor(rendered: RenderedTranslateView | null, source: SourceTranslateView | null): void {
    this.adapter?.dispose()
    this.cancelAll()
    this.adapter = source
      ? createSourceAdapter(source, this.adapterEvents)
      : rendered
        ? createRenderedAdapter(rendered, this.adapterEvents)
        : null
    this.blocks = []
    this.blocksDirty = true
    this.measurement = null
    this.ranges = NO_RANGES
    this.extents = []
    this.extentTops = []
    this.items.value = []
    this.setHover(null)
    this.scheduleSettle(0)
  }

  /** `scroll` is the panel's scrolling element and must be the offsetParent of `list`'s children. */
  attachPanel(scroll: HTMLElement, list: HTMLElement): void {
    this.detachPanel()
    this.panelScroll = scroll
    this.panelList = list
    this.panelObserver = new ResizeObserver(() => {
      this.panelDirty = true
      this.requestFrame(false, false)
    })
    this.panelObserver.observe(scroll)
    this.panelObserver.observe(list)
    scroll.addEventListener('wheel', this.markManualPanelScroll, { passive: true })
    scroll.addEventListener('pointerdown', this.markManualPanelScroll, { passive: true })
    scroll.addEventListener('keydown', this.markManualPanelScroll)
  }

  /** Engine or languages changed: drop work for the old settings and re-plan. */
  settingsChanged(): void {
    this.cancelAll()
    this.streaming.clear()
    this.failed.clear()
    this.engineDown = false
    this.error.value = null
    this.rekey()
    this.items.value = this.items.value.map((item) => ({ ...item, key: this.keys[item.index] ?? '' }))
    this.schedulePlan()
  }

  /** Prefetch preference or pause state changed. */
  backgroundChanged(): void {
    this.schedulePlan()
  }

  retry(): void {
    this.failed.clear()
    this.engineDown = false
    this.error.value = null
    this.schedulePlan()
  }

  /** Whether scheduling stopped because the engine could not be reached. */
  get isEngineDown(): boolean {
    return this.engineDown
  }

  /** Call after Vue rendered a new `items` list. */
  itemsRendered(): void {
    this.panelDirty = true
    this.requestFrame(false, true)
  }

  scrollEditorTo(item: FollowItem): void {
    const measurement = this.measurement
    if (!this.adapter || !measurement) return
    this.adapter.scrollToBlock(item.index, READING_LINE_RATIO * measurement.viewportHeight)
  }

  setHover(item: FollowItem | null): void {
    this.hoverIndex = item && this.adapter?.supportsHover ? item.index : null
    this.hoverRect.value = this.hoverIndex === null ? null : (this.adapter?.blockRect(this.hoverIndex) ?? null)
  }

  dispose(): void {
    this.disposed = true
    this.cancelAll()
    this.adapter?.dispose()
    this.adapter = null
    this.detachPanel()
    clearTimeout(this.settleTimer)
    clearTimeout(this.planTimer)
    if (this.frameId) cancelAnimationFrame(this.frameId)
    window.removeEventListener('focus', this.handleWindowFocus)
    window.removeEventListener('blur', this.handleWindowBlur)
  }

  private detachPanel(): void {
    this.panelObserver?.disconnect()
    this.panelObserver = null
    const scroll = this.panelScroll
    if (scroll) {
      scroll.removeEventListener('wheel', this.markManualPanelScroll)
      scroll.removeEventListener('pointerdown', this.markManualPanelScroll)
      scroll.removeEventListener('keydown', this.markManualPanelScroll)
    }
    this.panelScroll = null
    this.panelList = null
  }

  private readonly markManualPanelScroll = (): void => {
    this.lastManualPanelScroll = performance.now()
  }

  private readonly handleWindowFocus = (): void => {
    this.windowFocused = true
    this.schedulePlan()
  }

  private readonly handleWindowBlur = (): void => {
    this.windowFocused = false
    this.schedulePlan()
  }

  // Never pulls an already scheduled settle earlier: an edit's longer quiet
  // period survives intersection callbacks that arrive in the meantime.
  private scheduleSettle(delay: number): void {
    if (this.disposed) return
    const due = performance.now() + delay
    if (this.settleTimer !== undefined && this.settleDue > due) return
    clearTimeout(this.settleTimer)
    this.settleDue = due
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined
      this.settle()
    }, delay)
  }

  private schedulePlan(): void {
    if (this.disposed || this.planTimer !== undefined) return
    this.planTimer = setTimeout(() => {
      this.planTimer = undefined
      this.plan()
    }, 0)
  }

  private requestFrame(fromEditor: boolean, forceSync: boolean): void {
    if (this.disposed) return
    this.frameFromEditor ||= fromEditor
    this.frameForcesSync ||= forceSync
    if (!this.frameId) this.frameId = requestAnimationFrame(this.frame)
  }

  private readonly frame = (): void => {
    this.frameId = 0
    const fromEditor = this.frameFromEditor
    const forceSync = this.frameForcesSync
    this.frameFromEditor = false
    this.frameForcesSync = false
    this.syncPanel(forceSync)
    if (this.hoverIndex !== null && this.adapter) this.hoverRect.value = this.adapter.blockRect(this.hoverIndex)
    if (fromEditor) this.scheduleSettle(SETTLE_DELAY_MS)
  }

  private settle(): void {
    const adapter = this.adapter
    if (!adapter || this.disposed) return
    if (this.blocksDirty) {
      this.blocks = adapter.collect()
      this.blocksDirty = false
      this.rekey()
    }
    const measurement = adapter.measure()
    this.measurement = measurement
    this.ranges = this.rangesFor(measurement)
    this.layoutItems(measurement)
    this.plan()
  }

  private rekey(): void {
    this.settings = this.hooks.settings()
    const { engine, source, target } = this.settings
    this.segmentByKey = new Map()
    this.keys = this.blocks.map((block) => {
      const segment = clampSegment(block.text)
      const key = translationKey(segment, engine, source, target)
      this.segmentByKey.set(key, segment)
      return key
    })
    this.documentKeys = new Set(this.keys)
  }

  private rangesFor(measurement: FollowMeasurement): FollowRanges {
    const { near, scrollTop, viewportHeight, scrollHeight } = measurement
    if (near.length === 0) return NO_RANGES
    const viewportBottom = scrollTop + viewportHeight
    const onScreen = near.filter((block) => block.bottom > scrollTop && block.top < viewportBottom)
    const line = scrollTop + readingLineRatio(scrollTop, viewportHeight, scrollHeight) * viewportHeight
    const readingPosition = findReadingPosition(near, line)
    return {
      near: { first: near[0].index, last: near[near.length - 1].index },
      visible: onScreen.length ? { first: onScreen[0].index, last: onScreen[onScreen.length - 1].index } : null,
      reading: readingPosition >= 0 ? near[readingPosition].index : null
    }
  }

  private layoutItems(measurement: FollowMeasurement): void {
    const items = measurement.near.map((block): FollowItem => {
      const source = this.blocks[block.index]
      return {
        id: source.id,
        index: block.index,
        kind: source.kind,
        level: source.level,
        text: clampSegment(source.text),
        key: this.keys[block.index]
      }
    })
    this.extents = measurement.near
    this.extentTops = measurement.near.map((block) => block.top)
    if (!sameItems(items, this.items.value)) {
      this.items.value = items
      this.panelDirty = true
    }
    const reading = this.ranges.reading
    this.readingId.value = reading === null ? null : (this.blocks[reading]?.id ?? null)
  }

  private needs = (index: number, priority: TranslatePriority): boolean => {
    const key = this.keys[index]
    if (!key || translationMemory.has(key) || this.failed.has(key)) return false
    const pending = this.pendingByKey.get(key)
    if (!pending) return true
    // A block that scrolled into view while queued in a batch gets its own
    // streamed request; the batch keeps running for its other blocks.
    return isStreamingPriority(priority) && priorityRank(priority) < priorityRank(pending.priority)
  }

  private plan(): void {
    if (!this.adapter || this.disposed) return
    const backgroundAllowed = this.hooks.backgroundEnabled() && this.windowFocused && !this.engineDown
    this.cancelStale(backgroundAllowed)
    if (!this.engineDown) {
      const hasBackground = [...this.inflight.values()].some((request) => request.priority === 'background')
      const plan = planFollowTranslation({
        blockCount: this.blocks.length,
        ...this.ranges,
        needs: this.needs,
        background: backgroundAllowed && !hasBackground,
        backgroundLimit: BATCH_SEGMENTS
      })
      const claimed = new Set<string>()
      const claim = (indices: number[]): string[] => {
        const keys: string[] = []
        for (const index of indices) {
          const key = this.keys[index]
          if (claimed.has(key)) continue
          claimed.add(key)
          keys.push(key)
        }
        return keys
      }
      for (const key of claim(plan.reading)) this.send([key], 'reading')
      for (const key of claim(plan.visible)) this.send([key], 'visible')
      for (const batch of this.batches(claim(plan.prefetch))) this.send(batch, 'prefetch')
      for (const batch of this.batches(claim(plan.background))) this.send(batch, 'background')
    }
    this.reportProgress()
  }

  private batches(keys: string[]): string[][] {
    return batchSegments(keys, (key) => this.segmentByKey.get(key)?.length ?? 0, BATCH_SEGMENTS, BATCH_CHARS)
  }

  private reportProgress(): void {
    let done = 0
    for (const key of this.documentKeys) {
      if (translationMemory.has(key)) done++
    }
    this.hooks.progress(done, this.documentKeys.size)
  }

  private send(keys: string[], priority: TranslatePriority): void {
    const request: FollowRequest = { id: createTranslateRequestId(), priority, keys }
    const stream = isStreamingPriority(priority)
    this.inflight.set(request.id, request)
    for (const key of keys) this.pendingByKey.set(key, { requestId: request.id, priority })
    const segments = keys.map((key) => this.segmentByKey.get(key) ?? '')
    void requestTranslation(
      { requestId: request.id, segments, ...this.settings, priority, stream },
      stream ? (chunk) => this.handleChunk(request, chunk) : undefined
    ).then((result) => this.handleResult(request, result))
  }

  private handleChunk(request: FollowRequest, chunk: TranslateStreamChunk): void {
    if (!this.inflight.has(request.id)) return
    const key = request.keys[chunk.segmentIndex]
    if (key && !translationMemory.has(key)) this.streaming.set(key, chunk.text)
  }

  private handleResult(request: FollowRequest, result: TranslateResult): void {
    const active = this.inflight.delete(request.id)
    this.release(request)
    if (result.ok) {
      // Keys carry engine and languages, so a result that lost a cancel race is still valid.
      result.segments.forEach((text, i) => {
        const key = request.keys[i]
        if (!key) return
        rememberTranslation(key, text)
        this.streaming.delete(key)
      })
    } else {
      this.dropStreaming(request)
      if (active && result.error !== 'cancelled') {
        const failure: TranslateFailure = { code: result.error, message: result.message, engine: this.settings.engine }
        if (failure.code === 'engine-unavailable' || failure.code === 'model-missing') {
          this.engineDown = true
          this.cancelAll()
        } else {
          for (const key of request.keys) this.failed.set(key, failure.code)
        }
        this.error.value = failure
      }
    }
    if (!this.disposed) this.schedulePlan()
  }

  private cancelStale(backgroundAllowed: boolean): void {
    const nearKeys = new Set<string>()
    const near = this.ranges.near
    if (near) {
      for (let index = near.first; index <= near.last; index++) nearKeys.add(this.keys[index])
    }
    for (const request of [...this.inflight.values()]) {
      const finished = request.keys.every((key) => translationMemory.has(key))
      const wanted =
        request.priority === 'background'
          ? backgroundAllowed && request.keys.some((key) => this.documentKeys.has(key))
          : request.keys.some((key) => nearKeys.has(key))
      if (finished || !wanted) this.cancel(request)
    }
  }

  private cancel(request: FollowRequest): void {
    this.inflight.delete(request.id)
    this.release(request)
    this.dropStreaming(request)
    cancelTranslation(request.id)
  }

  private cancelAll(): void {
    for (const request of [...this.inflight.values()]) this.cancel(request)
  }

  private release(request: FollowRequest): void {
    for (const key of request.keys) {
      if (this.pendingByKey.get(key)?.requestId === request.id) this.pendingByKey.delete(key)
    }
  }

  private dropStreaming(request: FollowRequest): void {
    for (const key of request.keys) {
      if (!this.pendingByKey.has(key)) this.streaming.delete(key)
    }
  }

  private measurePanel(): void {
    const list = this.panelList
    const scroll = this.panelScroll
    if (!list || !scroll) return
    const children = list.children
    // Vue has not rendered the latest items yet; try again next frame.
    if (children.length !== this.items.value.length) return
    this.panelTops = Array.from(children, (child) => (child as HTMLElement).offsetTop)
    const last = children[children.length - 1] as HTMLElement | undefined
    this.panelEnd = last ? last.offsetTop + last.offsetHeight : 0
    this.panelHeight = scroll.clientHeight
    this.panelDirty = false
  }

  // Reads come before the single scrollTop write, so a frame never forces a
  // second layout.
  private syncPanel(force: boolean): void {
    const adapter = this.adapter
    const measurement = this.measurement
    const scroll = this.panelScroll
    if (!adapter || !measurement || !scroll || this.extents.length === 0) return
    if (!force && performance.now() - this.lastManualPanelScroll < MANUAL_PANEL_SCROLL_GRACE_MS) return
    const scrollTop = adapter.container.scrollTop
    if (this.panelDirty) this.measurePanel()
    if (this.panelDirty || this.panelTops.length !== this.extents.length) return
    const ratio = readingLineRatio(scrollTop, measurement.viewportHeight, measurement.scrollHeight)
    const line = scrollTop + ratio * measurement.viewportHeight
    const target = alignedScrollTop({
      sourceTops: this.extentTops,
      sourceEnd: this.extents[this.extents.length - 1].bottom,
      sourceLine: line,
      targetTops: this.panelTops,
      targetEnd: this.panelEnd,
      targetLine: ratio * this.panelHeight
    })
    const readingPosition = findReadingPosition(this.extents, line)
    const readingId = this.items.value[readingPosition]?.id ?? null
    if (readingId !== this.readingId.value) this.readingId.value = readingId
    if (target !== null && Math.abs(scroll.scrollTop - target) >= 1) scroll.scrollTop = target
  }
}
