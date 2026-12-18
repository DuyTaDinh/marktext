import { describe, expect, it } from 'vitest'
import { TRANSLATE_MAX_SEGMENT_CHARS, type TranslatePriority } from '@shared/types/translate'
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
  type FollowPlanInput
} from '@/util/translatePlan'

const always = (): boolean => true

const input = (overrides: Partial<FollowPlanInput>): FollowPlanInput => ({
  blockCount: 20,
  visible: { first: 8, last: 10 },
  near: { first: 5, last: 13 },
  reading: 9,
  needs: always,
  background: false,
  backgroundLimit: 4,
  ...overrides
})

describe('planFollowTranslation', () => {
  it('splits blocks into reading, visible and prefetch, nearest first', () => {
    const plan = planFollowTranslation(input({}))
    expect(plan.reading).toEqual([9])
    expect(plan.visible).toEqual([10, 8])
    expect(plan.prefetch).toEqual([11, 7, 12, 6, 13, 5])
    expect(plan.background).toEqual([])
  })

  it('walks the rest of the document outward from the buffer when background is allowed', () => {
    const plan = planFollowTranslation(input({ background: true, backgroundLimit: 5 }))
    expect(plan.background).toEqual([14, 4, 15, 3, 16])
  })

  it('leaves out blocks that are done or already in flight at that priority', () => {
    const done = new Set([9, 11, 14])
    const plan = planFollowTranslation(
      input({ background: true, needs: (index) => !done.has(index) })
    )
    expect(plan.reading).toEqual([])
    expect(plan.visible).toEqual([10, 8])
    expect(plan.prefetch).not.toContain(11)
    expect(plan.background).toEqual([4, 15, 3, 16])
  })

  it('passes the priority it is asking about to needs', () => {
    const asked = new Map<number, TranslatePriority>()
    planFollowTranslation(
      input({
        background: true,
        backgroundLimit: 1,
        needs: (index, priority) => {
          asked.set(index, priority)
          return true
        }
      })
    )
    expect(asked.get(9)).toBe('reading')
    expect(asked.get(8)).toBe('visible')
    expect(asked.get(5)).toBe('prefetch')
    expect(asked.get(14)).toBe('background')
  })

  it('handles an empty document and missing ranges', () => {
    expect(planFollowTranslation(input({ blockCount: 0 }))).toEqual({
      reading: [],
      visible: [],
      prefetch: [],
      background: []
    })
    const plan = planFollowTranslation(
      input({ visible: null, near: null, reading: null, background: true, backgroundLimit: 3 })
    )
    expect(plan.reading).toEqual([])
    expect(plan.background).toEqual([1, 2, 3])
  })
})

describe('batchSegments', () => {
  it('limits segments per batch and characters per batch', () => {
    const items = ['aaaa', 'bb', 'cccccc', 'd', 'e', 'f', 'g', 'h']
    expect(batchSegments(items, (item) => item.length, 3, 8)).toEqual([
      ['aaaa', 'bb'],
      ['cccccc', 'd', 'e'],
      ['f', 'g', 'h']
    ])
  })

  it('gives an oversized segment a batch of its own', () => {
    expect(batchSegments(['x'.repeat(20), 'y'], (item) => item.length, 5, 10)).toEqual([
      ['x'.repeat(20)],
      ['y']
    ])
  })
})

describe('keys and priorities', () => {
  it('separates translations by engine and languages', () => {
    expect(translationKey('Hello', 'local', 'auto', 'vi')).not.toBe(translationKey('Hello', 'google', 'auto', 'vi'))
    expect(translationKey('Hello', 'local', 'auto', 'vi')).not.toBe(translationKey('Hello', 'local', 'en', 'vi'))
    expect(translationKey('Hello', 'local', 'auto', 'vi')).toBe(translationKey('Hello', 'local', 'auto', 'vi'))
  })

  it('clamps segments to the main-process limit', () => {
    expect(clampSegment('x'.repeat(TRANSLATE_MAX_SEGMENT_CHARS + 5))).toHaveLength(TRANSLATE_MAX_SEGMENT_CHARS)
    expect(clampSegment('short')).toBe('short')
  })

  it('ranks selection above follow-mode priorities', () => {
    expect(priorityRank('selection')).toBeLessThan(priorityRank('reading'))
    expect(priorityRank('reading')).toBeLessThan(priorityRank('visible'))
    expect(priorityRank('prefetch')).toBeLessThan(priorityRank('background'))
  })
})

describe('readingLineRatio', () => {
  it('sits at the reading ratio in the middle of a document', () => {
    expect(readingLineRatio(2000, 800, 10000)).toBe(READING_LINE_RATIO)
  })

  it('slides to the top edge at the start and to the bottom edge at the end', () => {
    expect(readingLineRatio(0, 800, 10000)).toBe(0)
    expect(readingLineRatio(120, 800, 10000)).toBeCloseTo(0.15)
    expect(readingLineRatio(9200, 800, 10000)).toBe(1)
    expect(readingLineRatio(9200 - 400, 800, 10000)).toBeCloseTo(0.5)
  })
})

describe('findReadingPosition', () => {
  const extents = [
    { top: 0, bottom: 100 },
    { top: 120, bottom: 200 },
    { top: 260, bottom: 300 }
  ]

  it('picks the block crossing the line, else the next one below, else the last', () => {
    expect(findReadingPosition(extents, 150)).toBe(1)
    expect(findReadingPosition(extents, 230)).toBe(2)
    expect(findReadingPosition(extents, 900)).toBe(2)
    expect(findReadingPosition(extents, -10)).toBe(0)
    expect(findReadingPosition([], 10)).toBe(-1)
  })
})

describe('alignedScrollTop', () => {
  const base = {
    sourceTops: [100, 300, 500],
    sourceEnd: 700,
    targetTops: [0, 150, 400],
    targetEnd: 520,
    targetLine: 50
  }

  it('maps the relative position inside a block onto the matching panel item', () => {
    expect(alignedScrollTop({ ...base, sourceLine: 300 })).toBe(150 - 50)
    expect(alignedScrollTop({ ...base, sourceLine: 400 })).toBe(275 - 50)
    expect(alignedScrollTop({ ...base, sourceLine: 600 })).toBe(460 - 50)
  })

  it('maps one to one outside the covered blocks and never goes negative', () => {
    expect(alignedScrollTop({ ...base, sourceLine: 760 })).toBe(520 + 60 - 50)
    expect(alignedScrollTop({ ...base, sourceLine: 80 })).toBe(0)
  })

  it('returns null without items or when the panel is not laid out yet', () => {
    expect(alignedScrollTop({ ...base, sourceTops: [], targetTops: [], sourceLine: 10 })).toBeNull()
    expect(alignedScrollTop({ ...base, targetTops: [0, 150], sourceLine: 10 })).toBeNull()
  })
})
