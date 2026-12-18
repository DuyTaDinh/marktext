// Turns the live Muya DOM into translatable text units for the translation
// panel's follow mode.
//
// Muya keeps every Markdown source character in the DOM so selection offsets
// stay valid; syntax markers sit in spans it hides with CSS. Which class a
// marker carries depends on the caret: `mu-hide` normally, `mu-gray` while the
// caret is inside the token, and read-only mode always uses `mu-hide`. Both are
// skipped here, so the text of a block does not change when the caret moves
// through it and the translation cache keeps hitting.

export type TranslatableBlockKind = 'heading' | 'paragraph' | 'listItem' | 'quote' | 'tableRow'

export interface TranslatableBlock {
  /** Element whose box represents the unit on screen (observed for visibility). */
  element: HTMLElement
  kind: TranslatableBlockKind
  /** Heading level 1-6 for headings, list nesting depth from 1 for list items, otherwise 0. */
  level: number
  /** Marker-free display text with whitespace collapsed; never empty. */
  text: string
}

/**
 * How a top-level or nested Muya block element is handled.
 * `list`, `quote` and `container` are walked for nested units; `skip` covers
 * code, math, diagrams, HTML blocks, front matter and thematic breaks.
 */
export type MuyaBlockClass = 'heading' | 'paragraph' | 'list' | 'quote' | 'container' | 'table' | 'skip'

// Elements whose whole subtree is Markdown syntax or non-text rendering.
const SYNTAX_CLASSES = [
  'mu-remove',
  'mu-output-remove',
  'mu-hide',
  'mu-gray',
  'mu-math-marker',
  'mu-math-render',
  'mu-emoji-marker',
  'mu-inline-image',
  'mu-image-source',
  'mu-html-tag',
  'mu-icon',
  'mu-task-list-checkbox'
]

const ELEMENT_NODE = 1
const TEXT_NODE = 3

export const classifyMuyaBlock = (element: Element): MuyaBlockClass => {
  const { classList } = element
  if (classList.contains('mu-atx-heading') || classList.contains('mu-setext-heading')) {
    return 'heading'
  }
  if (classList.contains('mu-paragraph')) return 'paragraph'
  if (
    classList.contains('mu-bullet-list') ||
    classList.contains('mu-order-list') ||
    classList.contains('mu-task-list')
  ) {
    return 'list'
  }
  if (classList.contains('mu-block-quote')) return 'quote'
  if (classList.contains('mu-footnote')) return 'container'
  if (classList.contains('mu-table')) return 'table'
  return 'skip'
}

const appendDisplayText = (node: Node, out: string[]): void => {
  if (node.nodeType === TEXT_NODE) {
    out.push((node as Text).data)
    return
  }
  if (node.nodeType !== ELEMENT_NODE) return
  const element = node as HTMLElement
  const { classList } = element
  // Rendered glyphs keep their Markdown source (`&amp;`, `:smile:`) in hidden
  // children and expose the displayed character through a data attribute.
  if (classList.contains('mu-rendered-character')) {
    out.push(element.dataset.character ?? '')
    return
  }
  if (classList.contains('mu-emoji-marked-text') && element.dataset.emoji) {
    out.push(element.dataset.emoji)
    return
  }
  // Inline math: translate around the TeX source, never the KaTeX output.
  if (classList.contains('mu-math')) {
    out.push(element.querySelector('.mu-math-text')?.textContent ?? '')
    return
  }
  if (element.tagName === 'BR') {
    out.push(' ')
    return
  }
  if (SYNTAX_CLASSES.some((name) => classList.contains(name))) {
    // A hidden `<br>` tag still separates words on screen.
    if (classList.contains('mu-html-tag')) out.push(' ')
    return
  }
  for (const child of Array.from(element.childNodes)) appendDisplayText(child, out)
}

export const normalizeBlockText = (text: string): string =>
  text.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim()

/** Text as the reader sees it, without hidden Markdown markers; inline code is kept verbatim. */
export const extractDisplayText = (content: Element): string => {
  const out: string[] = []
  appendDisplayText(content, out)
  return normalizeBlockText(out.join(''))
}

// Units made only of digits, punctuation, symbols or emoji have nothing to translate.
export const hasTranslatableText = (text: string): boolean => /\p{L}/u.test(text)

const directContent = (element: Element): Element | null => {
  for (const child of Array.from(element.children)) {
    if (child.classList.contains('mu-content')) return child
  }
  return null
}

/**
 * Optional memo for per-element text. The caller owns invalidation: drop an
 * element's entry whenever a mutation lands inside it.
 */
export type BlockTextCache = WeakMap<Element, string>

interface CollectContext {
  listDepth: number
  quote: boolean
  cache?: BlockTextCache
  out: TranslatableBlock[]
}

const cachedText = (element: Element, ctx: CollectContext, read: () => string): string => {
  const cached = ctx.cache?.get(element)
  if (cached !== undefined) return cached
  const text = read()
  ctx.cache?.set(element, text)
  return text
}

const pushUnit = (
  ctx: CollectContext,
  element: Element,
  kind: TranslatableBlockKind,
  level: number,
  text: string
): void => {
  if (!hasTranslatableText(text)) return
  ctx.out.push({ element: element as HTMLElement, kind, level, text })
}

const collectTable = (table: Element, ctx: CollectContext): void => {
  for (const row of Array.from(table.querySelectorAll('.mu-table-row'))) {
    const text = cachedText(row, ctx, () =>
      Array.from(row.querySelectorAll('.mu-table-cell-content'))
        .map((cell) => extractDisplayText(cell))
        .join(' | ')
    )
    pushUnit(ctx, row, 'tableRow', 0, text)
  }
}

const collectChildren = (parent: Element, ctx: CollectContext): void => {
  for (const child of Array.from(parent.children)) {
    switch (classifyMuyaBlock(child)) {
      case 'heading': {
        const content = directContent(child)
        const level = Number(child.tagName.slice(1)) || 1
        if (content) pushUnit(ctx, child, 'heading', level, cachedText(child, ctx, () => extractDisplayText(content)))
        break
      }
      case 'paragraph': {
        const content = directContent(child)
        // Link reference definitions render as paragraphs but show no prose.
        if (!content || content.querySelector('.mu-reference-marker')) break
        const kind = ctx.listDepth > 0 ? 'listItem' : ctx.quote ? 'quote' : 'paragraph'
        pushUnit(ctx, child, kind, ctx.listDepth, cachedText(child, ctx, () => extractDisplayText(content)))
        break
      }
      case 'list':
        for (const item of Array.from(child.children)) {
          collectChildren(item, { ...ctx, listDepth: ctx.listDepth + 1 })
        }
        break
      case 'quote':
        collectChildren(child, { ...ctx, quote: true })
        break
      case 'container':
        collectChildren(child, ctx)
        break
      case 'table':
        collectTable(child, ctx)
        break
      case 'skip':
        break
    }
  }
}

/**
 * Lists the translatable units under Muya's `.mu-container` in document order.
 * Units with no letters (image-only paragraphs, bare numbers) are left out.
 */
export const collectTranslatableBlocks = (
  container: Element,
  cache?: BlockTextCache
): TranslatableBlock[] => {
  const out: TranslatableBlock[] = []
  collectChildren(container, { listDepth: 0, quote: false, cache, out })
  return out
}
