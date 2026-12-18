// Pure scheduling and scroll-alignment math for the translation panel's
// follow mode. The DOM-facing controller lives in
// components/translatePanel/followTranslator.ts.

import {
  TRANSLATE_MAX_SEGMENT_CHARS,
  TRANSLATE_PRIORITY_ORDER,
  type TranslateEngine,
  type TranslatePriority
} from '@shared/types/translate'

/** Inclusive range of block indices in document order. */
export interface IndexRange {
  first: number
  last: number
}

/** Fraction of the viewport height, from the top, where the reader is assumed to be reading. */
export const READING_LINE_RATIO = 0.3

/** Lower rank means more urgent; mirrors the main-process queue order. */
export const priorityRank = (priority: TranslatePriority): number =>
  TRANSLATE_PRIORITY_ORDER.indexOf(priority)

/**
 * Identity of one translation: identical text with the same engine and
 * languages is translated once and shared by every block that shows it.
 */
export const translationKey = (
  text: string,
  engine: TranslateEngine,
  source: string,
  target: string
): string => `${engine}\u0001${source}\u0001${target}\u0001${text}`

/** Longest prefix main accepts as one segment. */
export const clampSegment = (text: string): string =>
  text.length > TRANSLATE_MAX_SEGMENT_CHARS ? text.slice(0, TRANSLATE_MAX_SEGMENT_CHARS) : text

export interface FollowPlanInput {
  /** Number of translatable blocks in the document. */
  blockCount: number
  /** Blocks intersecting the editor viewport, or null when none is on screen. */
  visible: IndexRange | null
  /** Visible blocks plus about one viewport of buffer above and below; contains `visible`. */
  near: IndexRange | null
  /** Block under the reading line; inside `visible` when set. */
  reading: number | null
  /**
   * Whether block `index` still needs a request at `priority`: it has text,
   * is not translated or failed, and is not already in flight at that
   * priority or a more urgent one.
   */
  needs: (index: number, priority: TranslatePriority) => boolean
  /** Rest-of-document prefetching is allowed right now. */
  background: boolean
  /** Most blocks returned in `background`. */
  backgroundLimit: number
}

/** Block indices to request, per priority, each list most urgent first. */
export interface FollowPlan {
  reading: number[]
  visible: number[]
  prefetch: number[]
  background: number[]
}

const byDistanceFrom = (anchor: number) => (a: number, b: number): number => {
  const da = Math.abs(a - anchor)
  const db = Math.abs(b - anchor)
  // On ties the block below wins: readers move down more often than up.
  return da - db || b - a
}

const rangeIndices = (range: IndexRange, blockCount: number): number[] => {
  const indices: number[] = []
  const last = Math.min(range.last, blockCount - 1)
  for (let index = Math.max(0, range.first); index <= last; index++) indices.push(index)
  return indices
}

/**
 * Decides which blocks to request next. Reading and visible blocks are
 * returned individually (the caller streams them); prefetch covers the
 * buffer around the viewport; background walks outward from the reading
 * position through the rest of the document, nearest first.
 */
export const planFollowTranslation = (input: FollowPlanInput): FollowPlan => {
  const { blockCount, visible, near, reading, needs } = input
  const plan: FollowPlan = { reading: [], visible: [], prefetch: [], background: [] }
  if (blockCount === 0) return plan
  const anchor = reading ?? visible?.first ?? near?.first ?? 0
  const order = byDistanceFrom(anchor)

  if (reading !== null && reading < blockCount && needs(reading, 'reading')) plan.reading.push(reading)
  if (visible) {
    plan.visible = rangeIndices(visible, blockCount)
      .filter((index) => index !== reading && needs(index, 'visible'))
      .sort(order)
  }
  if (near) {
    plan.prefetch = rangeIndices(near, blockCount)
      .filter((index) => (!visible || index < visible.first || index > visible.last) && index !== reading)
      .filter((index) => needs(index, 'prefetch'))
      .sort(order)
  }
  if (input.background && input.backgroundLimit > 0) {
    const skipFirst = near?.first ?? anchor
    const skipLast = near?.last ?? anchor
    let below = skipLast + 1
    let above = skipFirst - 1
    while (plan.background.length < input.backgroundLimit && (below < blockCount || above >= 0)) {
      if (below < blockCount) {
        if (needs(below, 'background')) plan.background.push(below)
        below++
      }
      if (above >= 0 && plan.background.length < input.backgroundLimit) {
        if (needs(above, 'background')) plan.background.push(above)
        above--
      }
    }
  }
  return plan
}

/**
 * Groups segments into batched requests of at most `maxCount` segments and
 * roughly `maxChars` characters; a single oversized segment gets its own batch.
 */
export const batchSegments = <T>(
  items: readonly T[],
  lengthOf: (item: T) => number,
  maxCount: number,
  maxChars: number
): T[][] => {
  const batches: T[][] = []
  let current: T[] = []
  let chars = 0
  for (const item of items) {
    const length = lengthOf(item)
    if (current.length > 0 && (current.length >= maxCount || chars + length > maxChars)) {
      batches.push(current)
      current = []
      chars = 0
    }
    current.push(item)
    chars += length
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/**
 * Where the reading line sits, as a fraction of the viewport height. It is
 * `READING_LINE_RATIO` in the middle of a document and slides to the top or
 * bottom edge within the first or last part of a viewport of scrolling, so
 * the first and last blocks can still become the reading block and the panel
 * lines up with the editor at both ends.
 */
export const readingLineRatio = (
  scrollTop: number,
  viewportHeight: number,
  scrollHeight: number
): number => {
  if (viewportHeight <= 0) return READING_LINE_RATIO
  const fromTop = scrollTop / viewportHeight
  const fromBottom = (scrollHeight - viewportHeight - scrollTop) / viewportHeight
  if (fromTop < READING_LINE_RATIO) return Math.max(0, fromTop)
  if (fromBottom < 1 - READING_LINE_RATIO) return Math.min(1, 1 - Math.max(0, fromBottom))
  return READING_LINE_RATIO
}

/** Last index whose top is at or above `line`, or -1. `tops` must be ascending. */
export const lastIndexAtOrAbove = (tops: readonly number[], line: number): number => {
  let low = 0
  let high = tops.length - 1
  let found = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (tops[middle] <= line) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return found
}

/** Vertical extent of a block in its scroll container's content coordinates, in CSS pixels. */
export interface BlockExtent {
  top: number
  bottom: number
}

/**
 * Block the reader is on: the one crossing `line`, else the nearest one
 * below it, else the last one above. Returns a position in `extents`
 * (ascending by top) or -1 when empty.
 */
export const findReadingPosition = (extents: readonly BlockExtent[], line: number): number => {
  if (extents.length === 0) return -1
  const position = lastIndexAtOrAbove(extents.map((extent) => extent.top), line)
  if (position >= 0 && extents[position].bottom > line) return position
  return position + 1 < extents.length ? position + 1 : Math.max(0, position)
}

export interface ScrollAlignment {
  /** Ascending tops of the blocks shown in the panel, in editor content pixels. */
  sourceTops: readonly number[]
  /** Bottom of the last of those blocks, in editor content pixels. */
  sourceEnd: number
  /** Editor reading line in editor content pixels. */
  sourceLine: number
  /** Tops of the matching panel items, same length and order as `sourceTops`. */
  targetTops: readonly number[]
  /** Bottom of the last panel item, in panel content pixels. */
  targetEnd: number
  /** Distance of the panel's reading line below the panel viewport top, in pixels. */
  targetLine: number
}

/**
 * Panel scrollTop that puts the panel at the same relative position inside
 * the matching item as the editor's reading line is inside its block. Gaps
 * between blocks are interpolated; outside the covered range the offset maps
 * one to one. Returns null when there is nothing to align.
 */
export const alignedScrollTop = (alignment: ScrollAlignment): number | null => {
  const { sourceTops, sourceEnd, sourceLine, targetTops, targetEnd, targetLine } = alignment
  const count = sourceTops.length
  if (count === 0 || targetTops.length !== count) return null
  let position: number
  if (sourceLine < sourceTops[0]) {
    position = targetTops[0] - (sourceTops[0] - sourceLine)
  } else if (sourceLine >= sourceEnd) {
    position = targetEnd + (sourceLine - sourceEnd)
  } else {
    const index = Math.max(0, lastIndexAtOrAbove(sourceTops, sourceLine))
    const sourceNext = index + 1 < count ? sourceTops[index + 1] : sourceEnd
    const targetNext = index + 1 < count ? targetTops[index + 1] : targetEnd
    const span = sourceNext - sourceTops[index]
    const fraction = span > 0 ? Math.min(1, Math.max(0, (sourceLine - sourceTops[index]) / span)) : 0
    position = targetTops[index] + fraction * (targetNext - targetTops[index])
  }
  return Math.max(0, position - targetLine)
}
