/**
 * Pure Author's Note interval logic and deterministic token-budget trimming for
 * long Pure Tavern sessions.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/prompt-budget
 */

import type {
  TavernAuthorsNote,
  TavernContextBudget,
  TavernMemoryEntry,
  TavernPromptBudgetSummary,
  TavernWorldInfoEntry,
} from './types.ts'

/**
 * Default context budget: disabled (`maxContextTokens: 0`) until configured,
 * with 1024 completion tokens reserved and greeting-preserving history trimming.
 */
export const DEFAULT_CONTEXT_BUDGET: TavernContextBudget = {
  maxContextTokens: 0,
  reserveResponseTokens: 1024,
  worldInfoBudgetRatio: 0.25,
  memoryBudgetRatio: 0.15,
  trimStrategy: 'keep_greeting_and_tail',
}

/**
 * Fast bilingual token estimate in the spirit of `estimateTavernTokens`.
 *
 * Code units at or above `0x2E80` (CJK ideographs, kana, hangul, fullwidth
 * forms) count 0.65 tokens each (~1.5 characters per token); all other code
 * units count 0.25 tokens each. No regex or intermediate allocation is performed.
 * @param text - Prompt text to estimate.
 * @returns Zero for empty text, otherwise the estimated token count rounded up.
 */
export function estimateBudgetTokens(text: string): number {
  if (text.length === 0) return 0
  let cjk = 0
  let latin = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x2E80) {
      cjk += 1
    } else {
      latin += 1
    }
  }
  return Math.ceil(cjk * 0.65 + latin * 0.25)
}

/**
 * Decide whether an Author's Note is injected on the current visible turn.
 *
 * Interval `1` injects every turn; larger intervals inject on turn `0` and
 * every `interval`-th visible turn thereafter.
 * @param note - Session Author's Note, if configured.
 * @param visibleTurnCount - Number of visible post-greeting turns.
 * @returns True when the note should be included in the outbound prompt.
 */
export function shouldInjectAuthorsNote(
  note: TavernAuthorsNote | undefined,
  visibleTurnCount: number,
): boolean {
  if (!note || !note.enabled || note.content.trim() === '') return false
  if (note.interval <= 1) return true
  return visibleTurnCount === 0 || visibleTurnCount % note.interval === 0
}

/** Result of a deterministic budget selection over a collection of prompt items. */
export interface TavernBudgetSelection<T> {
  readonly kept: readonly T[]
  readonly droppedIds: readonly string[]
  readonly usedTokens: number
}

/**
 * Trim selected World Info entries to a token ceiling.
 *
 * Entry cost is estimated from `content`. Constant entries rank first, then
 * descending `order`, then original index. Kept entries retain their original
 * relative order. `maxTokens <= 0` disables trimming.
 * @param entries - Candidate World Info entries.
 * @param maxTokens - Token ceiling for their combined content.
 * @returns Kept entries, dropped ids in selection order, and estimated used tokens.
 */
export function applyWorldInfoBudget(
  entries: readonly TavernWorldInfoEntry[],
  maxTokens: number,
): TavernBudgetSelection<TavernWorldInfoEntry> {
  const ranked = entries.map((entry, index) => ({
    entry,
    index,
    tokens: estimateBudgetTokens(entry.content),
  }))
  const total = ranked.reduce((sum, item) => sum + item.tokens, 0)
  if (maxTokens <= 0) {
    return { kept: entries, droppedIds: [], usedTokens: total }
  }

  ranked.sort((a, b) => {
    if (a.entry.constant !== b.entry.constant) return a.entry.constant ? -1 : 1
    if (a.entry.order !== b.entry.order) return b.entry.order - a.entry.order
    return a.index - b.index
  })

  let usedTokens = 0
  const keptIndices: number[] = []
  const droppedIds: string[] = []
  for (const item of ranked) {
    if (usedTokens + item.tokens <= maxTokens) {
      usedTokens += item.tokens
      keptIndices.push(item.index)
    } else {
      droppedIds.push(item.entry.id)
    }
  }
  keptIndices.sort((a, b) => a - b)
  const kept = keptIndices
    .map(index => entries[index])
    .filter((entry): entry is TavernWorldInfoEntry => entry !== undefined)
  return { kept, droppedIds, usedTokens }
}

/**
 * Trim session memories to a token ceiling.
 *
 * Memory cost is estimated from `content`. Pinned memories rank first, then
 * summaries by descending `floorEnd ?? updatedAt`, then notes by descending
 * `updatedAt`, with original index as a stable tie-breaker. Kept memories
 * retain their original relative order. `maxTokens <= 0` disables trimming.
 * @param memories - Candidate memory entries.
 * @param maxTokens - Token ceiling for their combined content.
 * @returns Kept memories, dropped ids in selection order, and estimated used tokens.
 */
export function applyMemoriesBudget(
  memories: readonly TavernMemoryEntry[],
  maxTokens: number,
): TavernBudgetSelection<TavernMemoryEntry> {
  const timestampOf = (memory: TavernMemoryEntry): number =>
    memory.kind === 'summary' ? (memory.floorEnd ?? memory.updatedAt) : memory.updatedAt
  const ranked = memories.map((memory, index) => ({
    memory,
    index,
    tokens: estimateBudgetTokens(memory.content),
  }))
  const total = ranked.reduce((sum, item) => sum + item.tokens, 0)
  if (maxTokens <= 0) {
    return { kept: memories, droppedIds: [], usedTokens: total }
  }

  ranked.sort((a, b) => {
    if (a.memory.pinned !== b.memory.pinned) return a.memory.pinned ? -1 : 1
    const aSummary = a.memory.kind === 'summary' ? 1 : 0
    const bSummary = b.memory.kind === 'summary' ? 1 : 0
    if (aSummary !== bSummary) return bSummary - aSummary
    return timestampOf(b.memory) - timestampOf(a.memory) || a.index - b.index
  })

  let usedTokens = 0
  const keptIndices: number[] = []
  const droppedIds: string[] = []
  for (const item of ranked) {
    if (usedTokens + item.tokens <= maxTokens) {
      usedTokens += item.tokens
      keptIndices.push(item.index)
    } else {
      droppedIds.push(item.memory.id)
    }
  }
  keptIndices.sort((a, b) => a - b)
  const kept = keptIndices
    .map(index => memories[index])
    .filter((memory): memory is TavernMemoryEntry => memory !== undefined)
  return { kept, droppedIds, usedTokens }
}

/** Result of trimming an ordered chat history to a token ceiling. */
export interface TavernHistoryBudgetResult<T> {
  readonly kept: readonly T[]
  readonly trimmedCount: number
  readonly usedTokens: number
}

/**
 * Trim chronological history items to a token ceiling.
 *
 * The newest item is always kept, even when it alone exceeds `maxTokens`.
 * `'oldest_first'` fills from the tail backwards; `'keep_greeting_and_tail'`
 * reserves index `0` when it fits alongside the newest item and then fills
 * from the tail backwards through the middle items. `maxTokens <= 0` disables
 * trimming.
 * @param items - Chronological history items, oldest first.
 * @param getText - Extracts the prompt text of an item for token estimation.
 * @param maxTokens - Token ceiling for the retained history.
 * @param strategy - Deterministic trimming strategy.
 * @returns Retained items in chronological order, trimmed count, and used tokens.
 */
export function applyHistoryTokenBudget<T>(
  items: readonly T[],
  getText: (item: T) => string,
  maxTokens: number,
  strategy: TavernContextBudget['trimStrategy'],
): TavernHistoryBudgetResult<T> {
  const tokens = items.map(item => estimateBudgetTokens(getText(item)))
  const total = tokens.reduce((sum, item) => sum + item, 0)
  if (maxTokens <= 0 || items.length === 0) {
    return { kept: items, trimmedCount: 0, usedTokens: total }
  }

  const last = items.length - 1
  let usedTokens = tokens[last] ?? 0
  const keptIndices: number[] = [last]
  const keepGreeting = strategy === 'keep_greeting_and_tail'
    && items.length > 1
    && (tokens[0] ?? 0) + (tokens[last] ?? 0) <= maxTokens
  if (keepGreeting) {
    keptIndices.push(0)
    usedTokens += tokens[0] ?? 0
  }

  const stop = strategy === 'keep_greeting_and_tail' ? 1 : 0
  for (let i = last - 1; i >= stop; i--) {
    const itemTokens = tokens[i] ?? 0
    if (usedTokens + itemTokens <= maxTokens) {
      keptIndices.push(i)
      usedTokens += itemTokens
    } else {
      break
    }
  }

  keptIndices.sort((a, b) => a - b)
  const kept: T[] = []
  for (const index of keptIndices) {
    const item = items[index]
    if (item !== undefined) kept.push(item)
  }
  return { kept, trimmedCount: items.length - kept.length, usedTokens }
}

/**
 * Compute the input token allowance from a context budget.
 *
 * Returns `0` when budgeting is disabled, otherwise at least 256 tokens so a
 * small reserve cannot starve the prompt entirely.
 * @param budget - Session context budget, if configured.
 * @returns Available prompt input tokens.
 */
export function computeAvailableInputTokens(budget: TavernContextBudget | undefined): number {
  if (!budget || budget.maxContextTokens <= 0) return 0
  return Math.max(256, budget.maxContextTokens - Math.max(0, budget.reserveResponseTokens))
}

/** Parameters for assembling a budget utilization summary. */
export interface TavernBudgetSummaryParams {
  readonly budget: TavernContextBudget | undefined
  readonly usedTokens: number
  readonly trimmedFloorsCount: number
  readonly droppedWorldInfoIds: readonly string[]
  readonly droppedMemoryIds: readonly string[]
  readonly authorsNoteInjected: boolean
}

/**
 * Summarize budget usage and trimming telemetry for Prompt Inspector.
 *
 * Returns `undefined` when budgeting is off and nothing was trimmed or injected;
 * utilization is rounded to four decimals and clamped to `0` when no input
 * allowance exists.
 * @param params - Budget configuration and trimming counters from assembly.
 * @returns Summary when budgeting or trimming occurred, otherwise `undefined`.
 */
export function buildBudgetSummary(
  params: TavernBudgetSummaryParams,
): TavernPromptBudgetSummary | undefined {
  const {
    budget,
    usedTokens,
    trimmedFloorsCount,
    droppedWorldInfoIds,
    droppedMemoryIds,
    authorsNoteInjected,
  } = params
  const disabled = !budget || budget.maxContextTokens <= 0
  if (
    disabled
    && !authorsNoteInjected
    && trimmedFloorsCount === 0
    && droppedWorldInfoIds.length === 0
    && droppedMemoryIds.length === 0
  ) {
    return undefined
  }
  const availableInputTokens = computeAvailableInputTokens(budget)
  return {
    maxContextTokens: budget?.maxContextTokens ?? 0,
    availableInputTokens,
    usedTokens,
    utilization: availableInputTokens > 0 ? Number((usedTokens / availableInputTokens).toFixed(4)) : 0,
    trimmedFloorsCount,
    droppedWorldInfoIds: [...droppedWorldInfoIds],
    droppedMemoryIds: [...droppedMemoryIds],
    authorsNoteInjected,
  }
}
