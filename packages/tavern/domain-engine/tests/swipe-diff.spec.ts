import { describe, expect, it } from 'vitest'
import {
  computeLineDiff,
  summarizeDiffStats,
  type TavernDiffSegmentKind,
  type TavernSwipeDiffResult,
} from '../src/swipe-diff.ts'

function joinKinds(diff: TavernSwipeDiffResult, kinds: readonly TavernDiffSegmentKind[]): string {
  return diff.segments.filter(segment => kinds.includes(segment.kind)).map(segment => segment.text).join('')
}

function expectLossless(beforeText: string, afterText: string): TavernSwipeDiffResult {
  const diff = computeLineDiff(beforeText, afterText)
  expect(joinKinds(diff, ['equal', 'removed'])).toBe(beforeText)
  expect(joinKinds(diff, ['equal', 'added'])).toBe(afterText)
  expect(diff.addedChars).toBe(joinKinds(diff, ['added']).length)
  expect(diff.removedChars).toBe(joinKinds(diff, ['removed']).length)
  expect(diff.unchangedChars).toBe(joinKinds(diff, ['equal']).length)
  expect(diff.similarity).toBeGreaterThanOrEqual(0)
  expect(diff.similarity).toBeLessThanOrEqual(1)
  for (let index = 1; index < diff.segments.length; index += 1) {
    expect(diff.segments[index]!.kind).not.toBe(diff.segments[index - 1]!.kind)
  }
  return diff
}

describe('computeLineDiff', () => {
  it('returns a single equal segment and similarity 1 for identical texts', () => {
    const text = '第一行。\n第二行。\n第三行。'
    const diff = expectLossless(text, text)
    expect(diff.segments).toEqual([{ kind: 'equal', text }])
    expect(diff.similarity).toBe(1)
    expect(diff.addedChars).toBe(0)
    expect(diff.removedChars).toBe(0)
    expect(diff.unchangedChars).toBe(text.length)
    expect(summarizeDiffStats(diff)).toBe('+0 / -0 (100%)')
  })

  it('treats two empty strings as fully similar with no segments', () => {
    const diff = expectLossless('', '')
    expect(diff.segments).toEqual([])
    expect(diff.similarity).toBe(1)
    expect(diff.addedChars).toBe(0)
    expect(diff.removedChars).toBe(0)
    expect(diff.unchangedChars).toBe(0)
  })

  it('marks every segment as added when going from empty to non-empty text', () => {
    const afterText = '月色沉沉，钟楼响起。\n他推开了门。'
    const diff = expectLossless('', afterText)
    expect(diff.segments).toEqual([{ kind: 'added', text: afterText }])
    expect(diff.similarity).toBe(0)
    expect(diff.addedChars).toBe(afterText.length)
    expect(diff.removedChars).toBe(0)
  })

  it('marks every segment as removed when going from non-empty to empty text', () => {
    const beforeText = '月色沉沉，钟楼响起。\n他推开了门。'
    const diff = expectLossless(beforeText, '')
    expect(diff.segments).toEqual([{ kind: 'removed', text: beforeText }])
    expect(diff.similarity).toBe(0)
    expect(diff.addedChars).toBe(0)
    expect(diff.removedChars).toBe(beforeText.length)
  })

  it('diffs multi-line insertions while preserving untouched lines', () => {
    const beforeText = 'A\nB\nC\n'
    const afterText = 'A\nB\nNEW\nC\n'
    const diff = expectLossless(beforeText, afterText)
    expect(diff.segments).toEqual([
      { kind: 'equal', text: 'A\nB\n' },
      { kind: 'added', text: 'NEW\n' },
      { kind: 'equal', text: 'C\n' },
    ])
    expect(diff.addedChars).toBe(4)
    expect(diff.removedChars).toBe(0)
  })

  it('diffs multi-line deletions while preserving untouched lines', () => {
    const beforeText = 'A\nB\nGONE\nC\n'
    const afterText = 'A\nB\nC\n'
    const diff = expectLossless(beforeText, afterText)
    expect(diff.segments).toEqual([
      { kind: 'equal', text: 'A\nB\n' },
      { kind: 'removed', text: 'GONE\n' },
      { kind: 'equal', text: 'C\n' },
    ])
    expect(diff.addedChars).toBe(0)
    expect(diff.removedChars).toBe(5)
  })

  it('diffs multi-line replacements as removed plus added between equal lines', () => {
    const beforeText = 'opening\nold middle\nending'
    const afterText = 'opening\nnew middle\nending'
    const diff = expectLossless(beforeText, afterText)
    expect(diff.segments).toEqual([
      { kind: 'equal', text: 'opening\n' },
      { kind: 'removed', text: 'old middle\n' },
      { kind: 'added', text: 'new middle\n' },
      { kind: 'equal', text: 'ending' },
    ])
    expect(diff.removedChars).toBe(11)
    expect(diff.addedChars).toBe(11)
  })

  it('diffs single-paragraph Chinese prose at sentence boundaries', () => {
    const beforeText = '雨落在青石板上。守钟人抬起头，望向钟楼。远处的街灯次第亮起。'
    const afterText = '雨落在青石板上。守钟人握紧铜铃，快步走向钟楼。远处的街灯次第亮起。'
    const diff = expectLossless(beforeText, afterText)
    expect(diff.segments).toEqual([
      { kind: 'equal', text: '雨落在青石板上。' },
      { kind: 'removed', text: '守钟人抬起头，望向钟楼。' },
      { kind: 'added', text: '守钟人握紧铜铃，快步走向钟楼。' },
      { kind: 'equal', text: '远处的街灯次第亮起。' },
    ])
    expect(diff.similarity).toBeGreaterThan(0.5)
    expect(diff.similarity).toBeLessThan(1)
  })

  it('splits Latin prose on punctuation including unterminated trailing text', () => {
    const beforeText = 'The door opened. A cold wind entered.'
    const afterText = 'The door opened! A cold wind entered. Stay here'
    const diff = expectLossless(beforeText, afterText)
    expect(diff.segments).toEqual([
      { kind: 'removed', text: 'The door opened.' },
      { kind: 'added', text: 'The door opened!' },
      { kind: 'equal', text: ' A cold wind entered.' },
      { kind: 'added', text: ' Stay here' },
    ])
  })

  it('rounds similarity to four decimals', () => {
    const diff = expectLossless('甲。乙。丙。丁。', '甲。乙。')
    expect(diff.similarity).toBe(0.6667)
    expect(summarizeDiffStats(diff)).toBe('+0 / -4 (67%)')
  })

  it('merges adjacent same-kind tokens into single segments', () => {
    const beforeText = '甲。乙。丙。丁。'
    const afterText = '甲。乙。丙。丁。戊。'
    const diff = expectLossless(beforeText, afterText)
    expect(diff.segments).toEqual([
      { kind: 'equal', text: beforeText },
      { kind: 'added', text: '戊。' },
    ])
  })

  it('reconstructs losslessly across mixed line, sentence, and whitespace edits', () => {
    const pairs: readonly (readonly [string, string])[] = [
      ['第一段。第二段。', '第一段。改写后的第二段。第三段！'],
      ['a\nb\nc\n', 'a\nx\ny\nc\n'],
      ['  leading spaces\n', '  leading spaces\r\n'],
      ['一句。', ''],
      ['', '一句。'],
      ['hello', 'hello'],
      ['第一行。\n第二行。', '第一行。'],
    ]
    for (const [beforeText, afterText] of pairs) {
      expectLossless(beforeText, afterText)
    }
  })

  it('uses the fast linear fallback above the 250,000 cell cap without losing text', () => {
    const lineCount = 700
    const makeLine = (index: number, changed: boolean): string =>
      `第${index}行：${changed ? '修订后的叙述内容' : '原始的叙述内容'}。\n`
    const beforeText = Array.from({ length: lineCount }, (_, index) => makeLine(index, false)).join('')
    const afterText = Array.from({ length: lineCount }, (_, index) =>
      makeLine(index, index >= 300 && index < 310)).join('')

    expect(lineCount * lineCount).toBeGreaterThan(250_000)
    const startedAt = performance.now()
    const diff = expectLossless(beforeText, afterText)
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeLessThan(50)
    expect(diff.segments.map(segment => segment.kind)).toEqual([
      'equal', 'removed', 'added', 'equal',
    ])
    expect(diff.segments[1]!.text).toBe(
      Array.from({ length: 10 }, (_, offset) => makeLine(300 + offset, false).trimEnd()).join('\n'),
    )
    expect(diff.segments[2]!.text).toBe(
      Array.from({ length: 9 }, (_, offset) => makeLine(300 + offset, true)).join('')
        + makeLine(309, true).trimEnd(),
    )
  })
})
