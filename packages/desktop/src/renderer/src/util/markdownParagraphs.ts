// Source-mode counterpart of `visibleBlocks.ts`: splits raw Markdown into the
// same kinds of translatable units, with the syntax stripped, so the panel can
// follow CodeMirror. This is a line-oriented approximation of CommonMark/GFM,
// not a parser; it aims to produce the same text Muya displays for common
// documents so both editing modes share cached translations.

import { hasTranslatableText, normalizeBlockText, type TranslatableBlockKind } from './visibleBlocks'

export interface SourceParagraph {
  /** 0-based line where the unit starts. */
  startLine: number
  /** 0-based last line of the unit, inclusive. */
  endLine: number
  kind: TranslatableBlockKind
  /** Heading level 1-6, list depth from 1, otherwise 0. */
  level: number
  /** Marker-free text with whitespace collapsed; never empty. */
  text: string
}

const HTML_BLOCK_TAGS =
  'address|article|aside|audio|blockquote|center|details|dialog|div|dl|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|iframe|main|nav|ol|p|pre|script|section|style|summary|table|textarea|ul|video'
const HTML_BLOCK_RE = new RegExp(`^ {0,3}(?:<!--|<\\/?(?:${HTML_BLOCK_TAGS})(?:[\\s/>]|$))`, 'i')
const FENCE_RE = /^\s*(`{3,}|~{3,})/
const MATH_FENCE_RE = /^\s*\$\$/
const ATX_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const LIST_RE = /^(\s*)(?:[-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/
const TASK_RE = /^\[[ xX]\][ \t]+/
const QUOTE_RE = /^ {0,3}>/
const QUOTE_PREFIX_RE = /^(?: {0,3}> ?)+/
const ALERT_RE = /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i
const REFERENCE_DEF_RE = /^ {0,3}\[(?!\^)[^\]]+\]:\s*\S/
const FOOTNOTE_DEF_RE = /^ {0,3}\[\^[^\]]+\]:[ \t]*(.*)$/
const INDENTED_CODE_RE = /^(?: {4}|\t)/
const TABLE_DELIMITER_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

const codePointText = (code: number): string =>
  String.fromCodePoint(code > 0 && code <= 0x10ffff ? code : 0xfffd)

const decodeEntity = (entity: string): string => {
  if (entity.startsWith('#x') || entity.startsWith('#X')) {
    return codePointText(Number.parseInt(entity.slice(2), 16))
  }
  if (entity.startsWith('#')) return codePointText(Number(entity.slice(1)))
  return HTML_ENTITIES[entity] ?? `&${entity};`
}

// Closing fence for `opening`, also when the fence sits inside a block quote.
const closingFence = (opening: string): RegExp =>
  new RegExp(`^\\s*(?:>\\s*)*${opening[0] === '`' ? '`' : '~'}{${opening.length},}\\s*$`)

/**
 * Removes inline Markdown syntax from one block's text: emphasis, strike,
 * highlight, links and images (images are dropped, links keep their label),
 * autolink brackets, HTML tags, escapes and entities. Inline code and inline
 * math keep their content without delimiters.
 */
export const stripInlineMarkdown = (text: string): string => {
  // Literal runs are parked behind private-use placeholders so the syntax
  // passes below cannot match inside them.
  const literals: string[] = []
  const hold = (value: string): string => {
    literals.push(value)
    return `\uE000${literals.length - 1}\uE001`
  }
  let s = text.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_match, _ticks: string, code: string) =>
    hold(/^ .* $/.test(code) ? code.slice(1, -1) : code)
  )
  s = s.replace(/\\\r?\n/g, '\n')
  s = s.replace(/\\([!-/:-@[-`{-~])/g, (_match, char: string) => hold(char))
  s = s.replace(/&(#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
    const decoded = decodeEntity(entity)
    return decoded === match ? match : hold(decoded)
  })
  s = s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, '')
    .replace(/\[\^([^\]]+)\]/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/<((?:https?|ftp|mailto):[^>\s]+|[^>\s@]+@[^>\s]+)>/gi, (_match, url: string) => hold(url))
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?[a-zA-Z][\w-]*(?:\s[^<>]*)?\/?>/g, '')
    .replace(/\$(?!\s)([^$\n]*?[^\s\\$])\$(?!\d)/g, (_match, tex: string) => hold(tex))
  // Two rounds unwrap one level of nesting such as `**bold _and em_**`.
  for (let round = 0; round < 2; round++) {
    s = s
      .replace(/(\*\*\*|___)(?=\S)([\s\S]*?\S)\1/g, '$2')
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
      .replace(/\*(?=[^\s*])([\s\S]*?[^\s*])\*/g, '$1')
      .replace(/(^|[^\p{L}\p{N}_])_(?=[^\s_])([\s\S]*?[^\s_])_(?![\p{L}\p{N}_])/gu, '$1$2')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
      .replace(/==(?=\S)([\s\S]*?\S)==/g, '$1')
  }
  s = s.replace(/ {2,}\n/g, '\n')
  s = s.replace(/\uE000(\d+)\uE001/g, (_match, index: string) => literals[Number(index)] ?? '')
  return normalizeBlockText(s)
}

const splitTableRow = (line: string): string[] => {
  let row = line.trim()
  if (row.startsWith('|')) row = row.slice(1)
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1)
  return row.split(/(?<!\\)\|/).map((cell) => stripInlineMarkdown(cell.replace(/\\\|/g, '|')))
}

interface OpenUnit {
  startLine: number
  endLine: number
  kind: TranslatableBlockKind
  level: number
  lines: string[]
}

/**
 * Splits Markdown into translatable units in document order. Fenced and
 * indented code, math blocks, HTML blocks, front matter, thematic breaks,
 * reference definitions and image-only paragraphs produce no unit.
 */
export const splitMarkdownParagraphs = (markdown: string): SourceParagraph[] => {
  const lines = markdown.split(/\r\n|\r|\n/)
  const result: SourceParagraph[] = []
  let open: OpenUnit | null = null
  // Kind of the last unit, kept across blank lines so indented continuation
  // paragraphs of a list item are not mistaken for indented code.
  let lastKind: TranslatableBlockKind | null = null

  const flush = (): void => {
    if (!open) return
    const text = stripInlineMarkdown(open.lines.join('\n'))
    if (hasTranslatableText(text)) {
      result.push({ startLine: open.startLine, endLine: open.endLine, kind: open.kind, level: open.level, text })
    }
    lastKind = open.kind
    open = null
  }
  const start = (line: number, kind: TranslatableBlockKind, level: number, content: string): void => {
    flush()
    open = { startLine: line, endLine: line, kind, level, lines: [content] }
  }
  const pushSingle = (line: number, kind: TranslatableBlockKind, level: number, text: string): void => {
    flush()
    if (hasTranslatableText(text)) result.push({ startLine: line, endLine: line, kind, level, text })
    lastKind = kind
  }
  const skipUntil = (from: number, isEnd: (line: string) => boolean): number => {
    let i = from
    while (i < lines.length && !isEnd(lines[i])) i++
    return i
  }

  let i = 0
  if (/^(?:---|\+\+\+)\s*$/.test(lines[0] ?? '')) {
    const end = skipUntil(1, (line) => /^(?:---|\+\+\+|\.\.\.)\s*$/.test(line))
    i = end < lines.length ? end + 1 : 0
  }

  for (; i < lines.length; i++) {
    const raw = lines[i]
    if (raw.trim() === '') {
      flush()
      continue
    }
    const fence = FENCE_RE.exec(raw)
    if (fence) {
      flush()
      const close = closingFence(fence[1])
      i = skipUntil(i + 1, (line) => close.test(line))
      continue
    }
    if (MATH_FENCE_RE.test(raw)) {
      flush()
      if (!/\$\$.*\$\$/.test(raw.trim())) i = skipUntil(i + 1, (line) => line.includes('$$'))
      continue
    }
    if (!open && HTML_BLOCK_RE.test(raw)) {
      i = skipUntil(i + 1, (line) => line.trim() === '') - 1
      continue
    }
    const openUnit = open as OpenUnit | null
    if (openUnit?.kind === 'paragraph') {
      const setext = SETEXT_RE.exec(raw)
      if (setext) {
        openUnit.kind = 'heading'
        openUnit.level = setext[1][0] === '=' ? 1 : 2
        openUnit.endLine = i
        flush()
        continue
      }
    }
    if (HR_RE.test(raw)) {
      flush()
      continue
    }
    const atx = ATX_RE.exec(raw)
    if (atx) {
      pushSingle(i, 'heading', atx[1].length, stripInlineMarkdown(atx[2] ?? ''))
      continue
    }
    const nextLine = lines[i + 1] ?? ''
    if (raw.includes('|') && nextLine.includes('|') && TABLE_DELIMITER_RE.test(nextLine)) {
      flush()
      let row = i
      while (row < lines.length && lines[row].trim() !== '' && (row === i + 1 || lines[row].includes('|'))) {
        if (row !== i + 1) pushSingle(row, 'tableRow', 0, splitTableRow(lines[row]).join(' | '))
        row++
      }
      i = row - 1
      continue
    }
    if (QUOTE_RE.test(raw)) {
      const content = raw.replace(QUOTE_PREFIX_RE, '')
      if (content.trim() === '' || ALERT_RE.test(content.trim())) {
        flush()
        continue
      }
      const quotedFence = FENCE_RE.exec(content)
      if (quotedFence) {
        flush()
        const close = closingFence(quotedFence[1])
        i = skipUntil(i + 1, (line) => close.test(line))
        continue
      }
      const quotedHeading = ATX_RE.exec(content)
      const quotedItem = LIST_RE.exec(content)
      if (quotedHeading) {
        pushSingle(i, 'heading', quotedHeading[1].length, stripInlineMarkdown(quotedHeading[2] ?? ''))
      } else if (quotedItem) {
        start(i, 'listItem', 1, (quotedItem[2] ?? '').replace(TASK_RE, ''))
      } else if (openUnit && (openUnit.kind === 'quote' || openUnit.kind === 'listItem')) {
        openUnit.lines.push(content)
        openUnit.endLine = i
      } else {
        start(i, 'quote', 0, content)
      }
      continue
    }
    const item = LIST_RE.exec(raw)
    if (item && !(openUnit && openUnit.kind === 'paragraph' && /^\s*\d/.test(raw) && !/^\s*1[.)]/.test(raw))) {
      const indent = item[1].replace(/\t/g, '    ').length
      start(i, 'listItem', Math.floor(indent / 2) + 1, (item[2] ?? '').replace(TASK_RE, ''))
      continue
    }
    if (!openUnit && INDENTED_CODE_RE.test(raw)) {
      if (lastKind === 'listItem') {
        start(i, 'listItem', 1, raw.trim())
      } else {
        i = skipUntil(i + 1, (line) => line.trim() !== '' && !INDENTED_CODE_RE.test(line)) - 1
      }
      continue
    }
    if (!openUnit && REFERENCE_DEF_RE.test(raw)) {
      lastKind = null
      continue
    }
    const footnote = !openUnit ? FOOTNOTE_DEF_RE.exec(raw) : null
    if (footnote) {
      start(i, 'paragraph', 0, footnote[1])
      continue
    }
    if (openUnit) {
      openUnit.lines.push(raw)
      openUnit.endLine = i
    } else {
      start(i, 'paragraph', 0, raw)
    }
  }
  flush()
  return result
}
