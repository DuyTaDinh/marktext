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
import { splitMarkdownParagraphs, stripInlineMarkdown } from '@/util/markdownParagraphs'
import { collectTranslatableBlocks } from '@/util/visibleBlocks'

const hosts: HTMLElement[] = []

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove()
})

describe('stripInlineMarkdown', () => {
  it.each([
    ['**bold** and __strong__', 'bold and strong'],
    ['*em* and _em_ but snake_case_name', 'em and em but snake_case_name'],
    ['***both*** and **nested _em_**', 'both and nested em'],
    ['~~strike~~ and ==mark==', 'strike and mark'],
    ['use `a * b` and ``code with ` tick``', 'use a * b and code with ` tick'],
    ['[label](https://example.com "title") and [ref][id]', 'label and ref'],
    ['before ![alt](pic.png) after', 'before after'],
    ['<https://example.com> or <me@example.com>', 'https://example.com or me@example.com'],
    ['<span class="x">inline</span> html<br>break', 'inline html break'],
    ['\\*not em\\* and &amp; &lt;tag&gt; &#x41;', '*not em* and & <tag> A'],
    ['math $x^2$ but $5 and $10', 'math x^2 but $5 and $10'],
    ['2 * 3 * 4 stays', '2 * 3 * 4 stays'],
    ['footnote[^1] reference', 'footnote1 reference'],
    ['hard  \nbreak and soft\nbreak', 'hard break and soft break']
  ])('%s', (input, expected) => {
    expect(stripInlineMarkdown(input)).toBe(expected)
  })
})

describe('splitMarkdownParagraphs', () => {
  it('reports kinds, levels and inclusive line ranges', () => {
    const markdown = [
      '# Title', //               0
      '', //                      1
      'First paragraph', //       2
      'continues here.', //       3
      '', //                      4
      'Setext heading', //        5
      '---', //                   6
      '', //                      7
      '- item one', //            8
      '  - nested *item*', //     9
      '- [x] done task', //       10
      '', //                      11
      '> quoted', //              12
      '> lines', //               13
      '', //                      14
      '| A | B |', //             15
      '|---|:-:|', //             16
      '| one | two |' //          17
    ].join('\n')
    expect(splitMarkdownParagraphs(markdown)).toEqual([
      { startLine: 0, endLine: 0, kind: 'heading', level: 1, text: 'Title' },
      { startLine: 2, endLine: 3, kind: 'paragraph', level: 0, text: 'First paragraph continues here.' },
      { startLine: 5, endLine: 6, kind: 'heading', level: 2, text: 'Setext heading' },
      { startLine: 8, endLine: 8, kind: 'listItem', level: 1, text: 'item one' },
      { startLine: 9, endLine: 9, kind: 'listItem', level: 2, text: 'nested item' },
      { startLine: 10, endLine: 10, kind: 'listItem', level: 1, text: 'done task' },
      { startLine: 12, endLine: 13, kind: 'quote', level: 0, text: 'quoted lines' },
      { startLine: 15, endLine: 15, kind: 'tableRow', level: 0, text: 'A | B' },
      { startLine: 17, endLine: 17, kind: 'tableRow', level: 0, text: 'one | two' }
    ])
  })

  it('skips front matter, code, math, html, rules, definitions and image-only paragraphs', () => {
    const markdown = [
      '---',
      'title: Front matter words',
      '---',
      'Kept one.',
      '',
      '```md',
      '# not a heading',
      '```',
      '',
      '    indented code words',
      '',
      '$$',
      'x = y',
      '$$',
      '',
      '<div>',
      'html words',
      '</div>',
      '',
      '***',
      '',
      '[ref]: https://example.com',
      '',
      '![image](a.png)',
      '',
      '> ```',
      '> quoted code',
      '> ```',
      '',
      'Kept two.'
    ].join('\n')
    expect(splitMarkdownParagraphs(markdown).map((paragraph) => paragraph.text)).toEqual([
      'Kept one.',
      'Kept two.'
    ])
  })

  it('treats indented text after a list item as its continuation', () => {
    const markdown = ['- item', '', '    more of the item', '', 'After.'].join('\n')
    expect(splitMarkdownParagraphs(markdown).map(({ kind, text }) => [kind, text])).toEqual([
      ['listItem', 'item'],
      ['listItem', 'more of the item'],
      ['paragraph', 'After.']
    ])
  })

  it('produces the same texts as the WYSIWYG view for common Markdown', () => {
    const markdown = [
      '# A *styled* title',
      '',
      'Plain text with **bold**, `code`, ~~strike~~ and a [link](https://example.com).',
      '',
      '- first',
      '- second with _emphasis_',
      '',
      '> A quoted line.',
      '',
      '| Name | Value |',
      '| --- | --- |',
      '| alpha | **beta** |',
      '',
      '```',
      'code is skipped',
      '```',
      '',
      'Escapes \\* and entities &amp; survive.'
    ].join('\n')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const muya = new Muya(host, { markdown } as ConstructorParameters<typeof Muya>[1])
    muya.init()
    hosts.push(muya.domNode)
    const container = muya.domNode.querySelector('.mu-container')
    if (!container) throw new Error('Muya rendered no .mu-container')
    const rendered = collectTranslatableBlocks(container)
    expect(splitMarkdownParagraphs(markdown).map((paragraph) => paragraph.text)).toEqual(
      rendered.map((block) => block.text)
    )
  })
})
