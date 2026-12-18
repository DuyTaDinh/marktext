// Editor-specific halves of follow mode: how to list translatable blocks and
// where they sit on screen, for the WYSIWYG (Muya) and source (CodeMirror)
// views. followTranslator.ts owns scheduling and only talks to this interface.

import { animatedScrollTo } from '@/util'
import { splitMarkdownParagraphs, type SourceParagraph } from '@/util/markdownParagraphs'
import type { RenderedTranslateView, SourceTranslateView } from '@/util/translateEditorViews'
import type { BlockExtent } from '@/util/translatePlan'
import {
  collectTranslatableBlocks,
  type BlockTextCache,
  type TranslatableBlockKind
} from '@/util/visibleBlocks'

export interface FollowBlock {
  /** Stable while the same element (WYSIWYG) or start line (source) shows the block. */
  id: string
  kind: TranslatableBlockKind
  level: number
  text: string
}

export interface NearBlock extends BlockExtent {
  /** Position in the array the last `collect()` returned. */
  index: number
}

export interface FollowMeasurement {
  /** Blocks within about one viewport of the visible area, ascending by index. */
  near: NearBlock[]
  scrollTop: number
  viewportHeight: number
  scrollHeight: number
}

export interface FollowAdapterEvents {
  /** The document changed; blocks must be collected again. Fires once per mutation batch. */
  contentChanged(): void
  /** Blocks entered or left the near-viewport band without a scroll event of their own. */
  nearChanged(): void
  /** Raw scroll event of the editor; must stay cheap. */
  scrolled(): void
}

export interface FollowViewAdapter {
  readonly container: HTMLElement
  /** Whether `blockRect` can locate blocks for the hover outline. */
  readonly supportsHover: boolean
  /** Lists translatable blocks in document order; indices in later calls refer to this list. */
  collect(): FollowBlock[]
  /** Reads the geometry of blocks near the viewport. Layout reads only. */
  measure(): FollowMeasurement
  /** Viewport box of block `index`, clipped to the editor, or null when hidden or unsupported. */
  blockRect(index: number): DOMRect | null
  /** Smoothly scrolls so block `index` starts `offset` pixels below the editor's top edge. */
  scrollToBlock(index: number, offset: number): void
  dispose(): void
}

const SCROLL_TO_BLOCK_MS = 200

const clippedRect = (box: DOMRect, frame: DOMRect): DOMRect | null => {
  const top = Math.max(box.top, frame.top)
  const bottom = Math.min(box.bottom, frame.bottom)
  if (bottom <= top || box.width === 0) return null
  return new DOMRect(box.left, top, box.width, bottom - top)
}

export const createRenderedAdapter = (
  view: RenderedTranslateView,
  events: FollowAdapterEvents
): FollowViewAdapter => {
  const { container } = view
  const textCache: BlockTextCache = new WeakMap()
  const ids = new WeakMap<Element, string>()
  let idSequence = 0
  let elements: HTMLElement[] = []
  let indexByElement = new Map<Element, number>()
  const near = new Set<Element>()

  const intersection = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) near.add(entry.target)
        else near.delete(entry.target)
      }
      events.nearChanged()
    },
    // One viewport above and below the editor counts as near.
    { root: container, rootMargin: '100% 0px 100% 0px' }
  )
  const mutation = new MutationObserver((records) => {
    // Forget cached text for every element a mutation landed in; the walk
    // stops at the container, so it is bounded by the DOM depth.
    for (const record of records) {
      let node: Node | null = record.target
      while (node && node !== container) {
        textCache.delete(node as Element)
        node = node.parentNode
      }
    }
    events.contentChanged()
  })
  mutation.observe(container, { childList: true, subtree: true, characterData: true })
  container.addEventListener('scroll', events.scrolled, { passive: true })

  const idOf = (element: Element): string => {
    let id = ids.get(element)
    if (!id) {
      id = `b${++idSequence}`
      ids.set(element, id)
    }
    return id
  }

  return {
    container,
    supportsHover: true,
    collect() {
      const root = container.querySelector('.mu-container')
      const blocks = root ? collectTranslatableBlocks(root, textCache) : []
      const next = new Map<Element, number>()
      blocks.forEach((block, index) => next.set(block.element, index))
      for (const element of elements) {
        if (!next.has(element)) {
          intersection.unobserve(element)
          near.delete(element)
        }
      }
      for (const block of blocks) {
        if (!indexByElement.has(block.element)) intersection.observe(block.element)
      }
      elements = blocks.map((block) => block.element)
      indexByElement = next
      return blocks.map((block) => ({
        id: idOf(block.element),
        kind: block.kind,
        level: block.level,
        text: block.text
      }))
    },
    measure() {
      const frame = container.getBoundingClientRect()
      const scrollTop = container.scrollTop
      const blocks: NearBlock[] = []
      for (const element of near) {
        const index = indexByElement.get(element)
        if (index === undefined) continue
        const box = element.getBoundingClientRect()
        // Collapsed under a folded heading.
        if (box.height === 0) continue
        blocks.push({
          index,
          top: box.top - frame.top + scrollTop,
          bottom: box.bottom - frame.top + scrollTop
        })
      }
      blocks.sort((a, b) => a.index - b.index)
      return {
        near: blocks,
        scrollTop,
        viewportHeight: container.clientHeight,
        scrollHeight: container.scrollHeight
      }
    },
    blockRect(index) {
      const element = elements[index]
      if (!element?.isConnected) return null
      return clippedRect(element.getBoundingClientRect(), container.getBoundingClientRect())
    },
    scrollToBlock(index, offset) {
      const element = elements[index]
      if (!element?.isConnected) return
      const top = element.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
      animatedScrollTo(container, Math.max(0, top - offset), SCROLL_TO_BLOCK_MS)
    },
    dispose() {
      intersection.disconnect()
      mutation.disconnect()
      container.removeEventListener('scroll', events.scrolled)
      near.clear()
    }
  }
}

// First paragraph whose last line is at or below `line`; paragraphs are ascending.
const firstEndingAtOrAfter = (paragraphs: readonly SourceParagraph[], line: number): number => {
  let low = 0
  let high = paragraphs.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (paragraphs[middle].endLine < line) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * Source mode works from line numbers: CodeMirror renders every line
 * (`viewportMargin: Infinity`), so its height map gives exact block
 * positions without observing elements. No hover outline in this mode.
 */
export const createSourceAdapter = (
  view: SourceTranslateView,
  events: FollowAdapterEvents
): FollowViewAdapter => {
  const { editor, container } = view
  let paragraphs: SourceParagraph[] = []
  const contentChanged = (): void => events.contentChanged()
  editor.on('changes', contentChanged)
  container.addEventListener('scroll', events.scrolled, { passive: true })

  // CodeMirror clamps line numbers; one past the last line yields the document bottom.
  const lineTop = (line: number): number => editor.heightAtLine(line, 'window')
  const lineBottom = (line: number): number => editor.heightAtLine(line + 1, 'window')

  return {
    container,
    supportsHover: false,
    collect() {
      paragraphs = splitMarkdownParagraphs(editor.getValue())
      return paragraphs.map((paragraph) => ({
        id: `l${paragraph.startLine}`,
        kind: paragraph.kind,
        level: paragraph.level,
        text: paragraph.text
      }))
    },
    measure() {
      const frame = container.getBoundingClientRect()
      const scrollTop = container.scrollTop
      const viewportHeight = container.clientHeight
      const firstNear = editor.lineAtHeight(frame.top - viewportHeight, 'window')
      const lastNear = editor.lineAtHeight(frame.bottom + viewportHeight, 'window')
      const blocks: NearBlock[] = []
      for (let index = firstEndingAtOrAfter(paragraphs, firstNear); index < paragraphs.length; index++) {
        const paragraph = paragraphs[index]
        if (paragraph.startLine > lastNear) break
        blocks.push({
          index,
          top: lineTop(paragraph.startLine) - frame.top + scrollTop,
          bottom: lineBottom(paragraph.endLine) - frame.top + scrollTop
        })
      }
      return { near: blocks, scrollTop, viewportHeight, scrollHeight: container.scrollHeight }
    },
    blockRect() {
      return null
    },
    scrollToBlock(index, offset) {
      const paragraph = paragraphs[index]
      if (!paragraph) return
      const top = lineTop(paragraph.startLine) - container.getBoundingClientRect().top + container.scrollTop
      animatedScrollTo(container, Math.max(0, top - offset), SCROLL_TO_BLOCK_MS)
    },
    dispose() {
      editor.off('changes', contentChanged)
      container.removeEventListener('scroll', events.scrolled)
    }
  }
}
