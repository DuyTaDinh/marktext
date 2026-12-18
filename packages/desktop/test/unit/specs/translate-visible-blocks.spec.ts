import { afterEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  const w = globalThis as unknown as {
    window?: { path?: { sep: string; join?: (...parts: string[]) => string }; DIRNAME?: string }
  }
  w.window ??= {}
  w.window.path ??= { sep: '/', join: (...parts: string[]) => parts.join('/') }
  w.window.DIRNAME = '/docs'
})

import { Muya } from '@muyajs/core'
import {
  classifyMuyaBlock,
  collectTranslatableBlocks,
  extractDisplayText,
  type TranslatableBlock
} from '@/util/visibleBlocks'

const hosts: HTMLElement[] = []

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove()
})

const render = (markdown: string, options: Record<string, unknown> = {}): Muya => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const muya = new Muya(host, { markdown, ...options } as ConstructorParameters<typeof Muya>[1])
  muya.init()
  hosts.push(muya.domNode)
  return muya
}

const collect = (muya: Muya): TranslatableBlock[] => {
  const container = muya.domNode.querySelector('.mu-container')
  if (!container) throw new Error('Muya rendered no .mu-container')
  return collectTranslatableBlocks(container)
}

const summary = (blocks: TranslatableBlock[]) =>
  blocks.map(({ kind, level, text }) => ({ kind, level, text }))

const element = (html: string): HTMLElement => {
  const wrapper = document.createElement('div')
  wrapper.innerHTML = html
  return wrapper.firstElementChild as HTMLElement
}

describe('collectTranslatableBlocks on real Muya output', () => {
  it('strips hidden inline markers and keeps inline code text', () => {
    const muya = render('Some **bold**, _em_, ~~gone~~ and `a * b` with [a link](https://example.com "t").')
    expect(summary(collect(muya))).toEqual([
      { kind: 'paragraph', level: 0, text: 'Some bold, em, gone and a * b with a link.' }
    ])
  })

  it('classifies headings, list items, quotes and table rows', () => {
    const muya = render(
      [
        '# Title',
        '',
        '## Section *two*',
        '',
        '- first item',
        '  - nested item',
        '- [ ] task item',
        '',
        '> quoted words',
        '',
        '| Name | Value |',
        '| --- | --- |',
        '| alpha | beta |'
      ].join('\n')
    )
    expect(summary(collect(muya))).toEqual([
      { kind: 'heading', level: 1, text: 'Title' },
      { kind: 'heading', level: 2, text: 'Section two' },
      { kind: 'listItem', level: 1, text: 'first item' },
      { kind: 'listItem', level: 2, text: 'nested item' },
      { kind: 'listItem', level: 1, text: 'task item' },
      { kind: 'quote', level: 0, text: 'quoted words' },
      { kind: 'tableRow', level: 0, text: 'Name | Value' },
      { kind: 'tableRow', level: 0, text: 'alpha | beta' }
    ])
  })

  it('skips code, math, html, front matter, rules and image-only paragraphs', () => {
    const muya = render(
      [
        '---',
        'title: Front matter',
        '---',
        '',
        'Before.',
        '',
        '```js',
        'const words = "not prose"',
        '```',
        '',
        '$$',
        'x^2',
        '$$',
        '',
        '<div>raw html block</div>',
        '',
        '***',
        '',
        '![only an image](pic.png)',
        '',
        'After.'
      ].join('\n')
    )
    expect(collect(muya).map((block) => block.text)).toEqual(['Before.', 'After.'])
  })

  it('skips reference definitions and walks footnotes and alerts', () => {
    const muya = render(
      [
        'See [the docs][docs] and a note[^1].',
        '',
        '[docs]: https://example.com/docs',
        '',
        '> [!NOTE]',
        '> Alert body text.',
        '',
        '[^1]: Footnote text.'
      ].join('\n'),
      { footnote: true, githubAlerts: true }
    )
    expect(summary(collect(muya))).toEqual([
      { kind: 'paragraph', level: 0, text: 'See the docs and a note1.' },
      { kind: 'quote', level: 0, text: 'Alert body text.' },
      { kind: 'paragraph', level: 0, text: 'Footnote text.' }
    ])
  })

  it('returns the same text in read-only mode', () => {
    const markdown = 'A **strong** word, an &amp; sign and `code`.'
    const muya = render(markdown)
    const editable = collect(muya).map((block) => block.text)
    muya.setReadOnly(true)
    expect(collect(muya).map((block) => block.text)).toEqual(editable)
    expect(editable).toEqual(['A strong word, an & sign and code.'])
  })

  it('reuses cached text for unchanged elements', () => {
    const muya = render('First paragraph.\n\nSecond paragraph.')
    const container = muya.domNode.querySelector('.mu-container')
    if (!container) throw new Error('Muya rendered no .mu-container')
    const cache = new WeakMap<Element, string>()
    const first = collectTranslatableBlocks(container, cache)
    cache.set(first[0].element, 'cached value')
    expect(collectTranslatableBlocks(container, cache)[0].text).toBe('cached value')
  })
})

describe('extractDisplayText', () => {
  it('ignores markers revealed while the caret is inside a token', () => {
    const content = element(
      '<span class="mu-content mu-paragraph-content">' +
        '<span class="mu-gray mu-remove">**</span><strong class="mu-inline-rule">bold</strong>' +
        '<span class="mu-gray mu-remove">**</span> text' +
        '</span>'
    )
    expect(extractDisplayText(content)).toBe('bold text')
  })

  it('uses rendered characters, emoji glyphs and TeX source instead of their markup', () => {
    const content = element(
      '<span class="mu-content">' +
        'A <span class="mu-hide mu-html-escape mu-rendered-character" data-character="&amp;">' +
        '<span class="mu-html-escape-marker">&amp;amp;</span></span> B ' +
        '<span class="mu-hide mu-emoji-marker">:</span>' +
        '<span class="mu-hide mu-inline-rule mu-emoji-marked-text" data-emoji="😄">smile</span>' +
        '<span class="mu-hide mu-emoji-marker">:</span> ' +
        '<span class="mu-hide mu-math-marker">$</span>' +
        '<span class="mu-hide mu-math"><span class="mu-inline-rule mu-math-text">x^2</span>' +
        '<span class="mu-math-render">x2 rendered</span></span>' +
        '<span class="mu-hide mu-math-marker">$</span>' +
        '</span>'
    )
    expect(extractDisplayText(content)).toBe('A & B 😄 x^2')
  })

  it('keeps words apart around a hidden br tag and collapses whitespace', () => {
    const content = element(
      '<span class="mu-content">one<span class="mu-html-tag"><span class="mu-hide mu-output-remove">&lt;br&gt;</span><br></span>two\n\n  three</span>'
    )
    expect(extractDisplayText(content)).toBe('one two three')
  })
})

describe('classifyMuyaBlock', () => {
  it.each([
    ['<h3 class="mu-atx-heading"></h3>', 'heading'],
    ['<h1 class="mu-setext-heading"></h1>', 'heading'],
    ['<p class="mu-paragraph"></p>', 'paragraph'],
    ['<ul class="mu-bullet-list"></ul>', 'list'],
    ['<ol class="mu-order-list"></ol>', 'list'],
    ['<ul class="mu-task-list"></ul>', 'list'],
    ['<blockquote class="mu-block-quote mu-github-alert"></blockquote>', 'quote'],
    ['<figure class="mu-footnote"></figure>', 'container'],
    ['<figure class="mu-table"></figure>', 'table'],
    ['<pre class="mu-code-block mu-fenced-code"></pre>', 'skip'],
    ['<pre class="mu-frontmatter"></pre>', 'skip'],
    ['<figure class="mu-math-block"></figure>', 'skip'],
    ['<figure class="mu-diagram-block"></figure>', 'skip'],
    ['<figure class="mu-html-block"></figure>', 'skip'],
    ['<p class="mu-thematic-break"></p>', 'skip']
  ])('%s is %s', (html, expected) => {
    expect(classifyMuyaBlock(element(html))).toBe(expected)
  })
})
