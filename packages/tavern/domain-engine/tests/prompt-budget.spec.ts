/**
 * Author's Note interval logic and deterministic token-budget selection across
 * World Info, memories, and trimmed chat history.
 */
import { describe, expect, it } from 'vitest'
import {
  applyHistoryTokenBudget,
  applyMemoriesBudget,
  applyWorldInfoBudget,
  buildBudgetSummary,
  computeAvailableInputTokens,
  DEFAULT_CONTEXT_BUDGET,
  estimateBudgetTokens,
  shouldInjectAuthorsNote,
} from '../src/prompt-budget.ts'
import type {
  TavernAuthorsNote,
  TavernContextBudget,
  TavernMemoryEntry,
  TavernWorldInfoEntry,
} from '../src/types.ts'

/** Build one complete Author's Note with deterministic defaults. */
function note(overrides: Partial<TavernAuthorsNote> = {}): TavernAuthorsNote {
  return {
    content: 'Keep the tone gentle.',
    enabled: true,
    depth: 4,
    role: 'system',
    interval: 1,
    position: 'in_chat',
    updatedAt: 1000,
    ...overrides,
  }
}

/** Build one complete World Info entry with deterministic defaults. */
function wi(overrides: Partial<TavernWorldInfoEntry> = {}): TavernWorldInfoEntry {
  return {
    id: 'wi',
    comment: 'comment',
    keys: [],
    secondaryKeys: [],
    content: 'aaaaaaaa',
    enabled: true,
    constant: false,
    selective: false,
    selectiveLogic: 0,
    order: 100,
    depth: 4,
    position: 'before_char',
    role: 'system',
    probability: 100,
    ...overrides,
  }
}

/** Build one complete memory entry with deterministic defaults. */
function mem(overrides: Partial<TavernMemoryEntry> = {}): TavernMemoryEntry {
  return {
    id: 'mem',
    sessionId: 's1',
    kind: 'note',
    title: 'title',
    content: 'aaaaaaaa',
    pinned: false,
    createdAt: 10,
    updatedAt: 100,
    ...overrides,
  }
}

/** Build one complete context budget with deterministic defaults. */
function budget(overrides: Partial<TavernContextBudget> = {}): TavernContextBudget {
  return { ...DEFAULT_CONTEXT_BUDGET, maxContextTokens: 4096, ...overrides }
}

describe('estimateBudgetTokens', () => {
  it('returns 0 for empty text and at least 1 for any non-empty text', () => {
    expect(estimateBudgetTokens('')).toBe(0)
    expect(estimateBudgetTokens('a')).toBe(1)
    expect(estimateBudgetTokens('你')).toBe(1)
    expect(estimateBudgetTokens(' ')).toBe(1)
  })

  it('estimates English text at ~0.25 tokens per char', () => {
    expect(estimateBudgetTokens('hello world')).toBe(3)
    expect(estimateBudgetTokens('a'.repeat(100))).toBe(25)
  })

  it('estimates CJK and fullwidth text at ~0.65 tokens per char', () => {
    expect(estimateBudgetTokens('你好世界')).toBe(3)
    expect(estimateBudgetTokens('你'.repeat(10))).toBe(7)
    expect(estimateBudgetTokens('ＡＢＣ')).toBe(2)
  })

  it('estimates mixed text by counting CJK and Latin code units separately', () => {
    expect(estimateBudgetTokens('你好abc')).toBe(3)
    expect(estimateBudgetTokens('你好世界abcd')).toBe(4)
  })
})

describe('DEFAULT_CONTEXT_BUDGET', () => {
  it('disables trimming by default with greeting-preserving strategy', () => {
    expect(DEFAULT_CONTEXT_BUDGET).toEqual({
      maxContextTokens: 0,
      reserveResponseTokens: 1024,
      worldInfoBudgetRatio: 0.25,
      memoryBudgetRatio: 0.15,
      trimStrategy: 'keep_greeting_and_tail',
    })
  })
})

describe('shouldInjectAuthorsNote', () => {
  it('does not inject when absent, disabled, or blank', () => {
    expect(shouldInjectAuthorsNote(undefined, 0)).toBe(false)
    expect(shouldInjectAuthorsNote(note({ enabled: false }), 0)).toBe(false)
    expect(shouldInjectAuthorsNote(note({ content: '   \n\t ' }), 3)).toBe(false)
  })

  it('injects every turn when interval is 1 or lower', () => {
    const every = note({ interval: 1 })
    expect(shouldInjectAuthorsNote(every, 0)).toBe(true)
    expect(shouldInjectAuthorsNote(every, 1)).toBe(true)
    expect(shouldInjectAuthorsNote(note({ interval: 0 }), 7)).toBe(true)
  })

  it('injects on turn 0 and every interval-th visible turn', () => {
    const everyThird = note({ interval: 3 })
    expect(shouldInjectAuthorsNote(everyThird, 0)).toBe(true)
    expect(shouldInjectAuthorsNote(everyThird, 1)).toBe(false)
    expect(shouldInjectAuthorsNote(everyThird, 2)).toBe(false)
    expect(shouldInjectAuthorsNote(everyThird, 3)).toBe(true)
    expect(shouldInjectAuthorsNote(everyThird, 6)).toBe(true)
    expect(shouldInjectAuthorsNote(everyThird, 7)).toBe(false)
  })
})

describe('applyWorldInfoBudget', () => {
  it('keeps all entries when budget is disabled', () => {
    const a = wi({ id: 'a' })
    const b = wi({ id: 'b', content: '你好世界' })
    const result = applyWorldInfoBudget([a, b], 0)
    expect(result.kept).toEqual([a, b])
    expect(result.droppedIds).toEqual([])
    expect(result.usedTokens).toBe(5)
    expect(applyWorldInfoBudget([a, b], -1).kept).toEqual([a, b])
  })

  it('prioritizes constant entries and higher order, preserving original order of kept', () => {
    const a = wi({ id: 'a', content: 'aaaaaaaa', order: 1 })
    const b = wi({ id: 'b', content: 'bbbbbbbb', order: 50 })
    const c = wi({ id: 'c', content: 'cccccccc', constant: true, order: 0 })
    const d = wi({ id: 'd', content: '你好世界', order: 10 })
    const result = applyWorldInfoBudget([a, b, c, d], 4)
    expect(result.kept.map(entry => entry.id)).toEqual(['b', 'c'])
    expect(result.droppedIds).toEqual(['d', 'a'])
    expect(result.usedTokens).toBe(4)
  })

  it('uses original index for ties and strict budget accounting', () => {
    const a = wi({ id: 'a', content: 'aaaaaaaa', order: 10 })
    const b = wi({ id: 'b', content: 'bbbbbbbb', order: 10 })
    const c = wi({ id: 'c', content: 'cccccccc', order: 10 })
    const result = applyWorldInfoBudget([a, b, c], 2)
    expect(result.kept.map(entry => entry.id)).toEqual(['a'])
    expect(result.droppedIds).toEqual(['b', 'c'])
    expect(result.usedTokens).toBe(2)
  })
})

describe('applyMemoriesBudget', () => {
  it('keeps all memories when budget is disabled', () => {
    const a = mem({ id: 'a' })
    const b = mem({ id: 'b', content: '你好世界' })
    const result = applyMemoriesBudget([a, b], 0)
    expect(result.kept).toEqual([a, b])
    expect(result.droppedIds).toEqual([])
    expect(result.usedTokens).toBe(5)
  })

  it('prioritizes pinned, then summaries by floorEnd, then notes by updatedAt', () => {
    const oldNote = mem({ id: 'n-old', kind: 'note', updatedAt: 50 })
    const newNote = mem({ id: 'n-new', kind: 'note', updatedAt: 200 })
    const oldSummary = mem({ id: 's-old', kind: 'summary', floorEnd: 40, updatedAt: 500 })
    const newSummary = mem({ id: 's-new', kind: 'summary', floorEnd: 90, updatedAt: 10 })
    const pinned = mem({ id: 'p', content: '你好世界', kind: 'pinned', pinned: true, updatedAt: 1 })
    const result = applyMemoriesBudget([oldNote, oldSummary, pinned, newSummary, newNote], 6)
    expect(result.kept.map(m => m.id)).toEqual(['p', 's-new'])
    expect(result.droppedIds).toEqual(['s-old', 'n-new', 'n-old'])
    expect(result.usedTokens).toBe(5)
  })

  it('falls back to updatedAt for summaries without floorEnd', () => {
    const early = mem({ id: 'early', kind: 'summary', updatedAt: 20 })
    const late = mem({ id: 'late', kind: 'summary', updatedAt: 80 })
    const result = applyMemoriesBudget([early, late], 2)
    expect(result.kept.map(m => m.id)).toEqual(['late'])
    expect(result.droppedIds).toEqual(['early'])
  })
})

describe('applyHistoryTokenBudget', () => {
  const id = (item: string): string => item

  it('returns all items when budget is disabled or history is empty', () => {
    const items = ['你好世界', 'aaaaaaaa', 'cccccccc']
    expect(applyHistoryTokenBudget(items, id, 0, 'oldest_first')).toEqual({
      kept: items,
      trimmedCount: 0,
      usedTokens: 7,
    })
    expect(applyHistoryTokenBudget([], id, 10, 'keep_greeting_and_tail')).toEqual({
      kept: [],
      trimmedCount: 0,
      usedTokens: 0,
    })
  })

  it('oldest_first keeps the newest contiguous tail that fits', () => {
    const items = ['你好世界', 'aaaaaaaa', 'bbbbbbbb', 'cccccccc']
    const result = applyHistoryTokenBudget(items, id, 5, 'oldest_first')
    expect(result.kept).toEqual(['bbbbbbbb', 'cccccccc'])
    expect(result.trimmedCount).toBe(2)
    expect(result.usedTokens).toBe(4)
  })

  it('keep_greeting_and_tail reserves the greeting and fills the middle from the tail', () => {
    const items = ['你好世界', 'aaaaaaaa', 'bbbbbbbb', 'cccccccc']
    const result = applyHistoryTokenBudget(items, id, 7, 'keep_greeting_and_tail')
    expect(result.kept).toEqual(['你好世界', 'bbbbbbbb', 'cccccccc'])
    expect(result.trimmedCount).toBe(1)
    expect(result.usedTokens).toBe(7)
  })

  it('never drops the newest turn even when it alone exceeds the budget', () => {
    const huge = '你好世界你好世界你好世界'
    const items = ['aaaaaaaa', huge]
    for (const strategy of ['oldest_first', 'keep_greeting_and_tail'] as const) {
      const result = applyHistoryTokenBudget(items, id, 1, strategy)
      expect(result.kept).toEqual([huge])
      expect(result.trimmedCount).toBe(1)
      expect(result.usedTokens).toBe(8)
    }
  })

  it('skips the greeting when it does not fit alongside the newest turn', () => {
    const items = ['你好世界', 'aaaaaaaa', 'cccccccc']
    const result = applyHistoryTokenBudget(items, id, 4, 'keep_greeting_and_tail')
    expect(result.kept).toEqual(['aaaaaaaa', 'cccccccc'])
    expect(result.trimmedCount).toBe(1)
    expect(result.usedTokens).toBe(4)
  })

  it('keeps a contiguous tail without jumping over a large recent turn', () => {
    const items = ['aaaa', 'bbbbbbbbbbbbbbbbbbbb', 'cccc']
    const result = applyHistoryTokenBudget(items, id, 3, 'oldest_first')
    expect(result.kept).toEqual(['cccc'])
    expect(result.trimmedCount).toBe(2)
  })
})

describe('computeAvailableInputTokens', () => {
  it('returns 0 when budgeting is disabled', () => {
    expect(computeAvailableInputTokens(undefined)).toBe(0)
    expect(computeAvailableInputTokens(budget({ maxContextTokens: 0 }))).toBe(0)
  })

  it('subtracts the response reserve with a 256-token floor', () => {
    expect(computeAvailableInputTokens(budget({ maxContextTokens: 4096, reserveResponseTokens: 1024 })))
      .toBe(3072)
    expect(computeAvailableInputTokens(budget({ maxContextTokens: 1000, reserveResponseTokens: -50 })))
      .toBe(1000)
    expect(computeAvailableInputTokens(budget({ maxContextTokens: 512, reserveResponseTokens: 1024 })))
      .toBe(256)
  })
})

describe('buildBudgetSummary', () => {
  it('returns undefined when budgeting is off and nothing was trimmed or injected', () => {
    expect(buildBudgetSummary({
      budget: undefined,
      usedTokens: 100,
      trimmedFloorsCount: 0,
      droppedWorldInfoIds: [],
      droppedMemoryIds: [],
      authorsNoteInjected: false,
    })).toBeUndefined()
  })

  it('reports rounded utilization and diagnostic counts when budget is active', () => {
    const droppedWi = ['wi-1']
    const droppedMem = ['mem-1']
    expect(buildBudgetSummary({
      budget: budget({ maxContextTokens: 4096, reserveResponseTokens: 1024 }),
      usedTokens: 1000,
      trimmedFloorsCount: 2,
      droppedWorldInfoIds: droppedWi,
      droppedMemoryIds: droppedMem,
      authorsNoteInjected: true,
    })).toEqual({
      maxContextTokens: 4096,
      availableInputTokens: 3072,
      usedTokens: 1000,
      utilization: 0.3255,
      trimmedFloorsCount: 2,
      droppedWorldInfoIds: ['wi-1'],
      droppedMemoryIds: ['mem-1'],
      authorsNoteInjected: true,
    })
    droppedWi.push('wi-2')
    expect(buildBudgetSummary({
      budget: undefined,
      usedTokens: 10,
      trimmedFloorsCount: 0,
      droppedWorldInfoIds: droppedWi,
      droppedMemoryIds: [],
      authorsNoteInjected: false,
    })?.droppedWorldInfoIds).toEqual(['wi-1', 'wi-2'])
  })

  it('emits a summary with zero utilization when only an Author\'s Note was injected', () => {
    expect(buildBudgetSummary({
      budget: budget({ maxContextTokens: 0 }),
      usedTokens: 42,
      trimmedFloorsCount: 0,
      droppedWorldInfoIds: [],
      droppedMemoryIds: [],
      authorsNoteInjected: true,
    })).toEqual({
      maxContextTokens: 0,
      availableInputTokens: 0,
      usedTokens: 42,
      utilization: 0,
      trimmedFloorsCount: 0,
      droppedWorldInfoIds: [],
      droppedMemoryIds: [],
      authorsNoteInjected: true,
    })
  })
})
