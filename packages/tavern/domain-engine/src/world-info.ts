/**
 * Full SillyTavern World Info / Lorebook evaluation engine with:
 * - Constant & selective key matching (`AND_ANY`, `NOT_ALL`, `NOT_ANY`, `AND_ALL`)
 * - Case-sensitive and whole-word matching flags
 * - Bounded multi-pass recursive activation (`preventRecursion` / `excludeRecursion`)
 * - Timed effects (`sticky`, `cooldown`, `delay`)
 * - Placement grouping (`before_char`, `after_char`, `before_an`, `after_an`, `at_depth`)
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/world-info
 */

import { DEFAULT_TAVERN_CONFIG, type ResolvedConfig } from './config.ts'
import { escapeRegExpLiteral, hasCatastrophicBacktracking } from './regex-engine.ts'
import type {
  TavernWorldInfoEntry,
  TavernWorldTimedEntryState,
  TavernWorldTimedState,
  WorldInfoEvaluationResult,
} from './types.ts'

/** Inputs passed to World Info evaluation. */
export interface EvaluateWorldInfoOptions {
  readonly entries: readonly TavernWorldInfoEntry[]
  readonly messages: readonly string[]
  readonly scanDepth?: number | undefined
  readonly recursive?: boolean | undefined
  readonly maxRecursionSteps?: number | undefined
  readonly charName?: string | undefined
  readonly userName?: string | undefined
  readonly timedState?: TavernWorldTimedState | undefined
  /**
   * Turn index the windows are measured against.
   *
   * A turn with tool calls assembles the prompt once per step, so counting
   * evaluations burned a sticky or cooldown window per step instead of per turn.
   * The caller passes the number of completed assistant floors; omitting it keeps
   * the previous count-one-per-evaluation behaviour.
   */
  readonly turn?: number | undefined
  readonly randomFn?: (() => number) | undefined
  readonly config?: ResolvedConfig | undefined
}

function matchesKeyword(haystack: string, rawKey: string, entry: TavernWorldInfoEntry): boolean {
  const key = rawKey.trim()
  if (!key) return false
  if (key.startsWith('/') && key.lastIndexOf('/') > 0) {
    const last = key.lastIndexOf('/')
    // A card-authored keyword is user input that runs against every scanned
    // message, so it gets the same backtracking guard as regex rules.
    if (hasCatastrophicBacktracking(key.slice(1, last))) return false
    try {
      const re = new RegExp(key.slice(1, last), key.slice(last + 1))
      return re.test(haystack)
    } catch {
      // A card-authored keyword that is not a valid regex simply never matches;
      // the entry stays inactive rather than failing the whole evaluation.
      return false
    }
  }
  const source = entry.caseSensitive ? haystack : haystack.toLowerCase()
  const needle = entry.caseSensitive ? key : key.toLowerCase()
  if (!entry.matchWholeWords) return source.includes(needle)
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExpLiteral(needle)}(?![\\p{L}\\p{N}_])`, 'u')
  return re.test(source)
}

function entryMatchesCorpus(entry: TavernWorldInfoEntry, corpus: string): boolean {
  if (entry.keys.length === 0) return false
  const primaryMatch = entry.keys.some(k => matchesKeyword(corpus, k, entry))
  if (!primaryMatch) return false
  if (!entry.selective || entry.secondaryKeys.length === 0) return true

  const hits = entry.secondaryKeys.map(k => matchesKeyword(corpus, k, entry))
  switch (entry.selectiveLogic) {
    case 0: // AND_ANY: at least one secondary key present
      return hits.some(Boolean)
    case 1: // NOT_ALL: true unless every secondary key matches
      return !hits.every(Boolean)
    case 2: // NOT_ANY: true when no secondary key matches
      return !hits.some(Boolean)
    case 3: // AND_ALL: every secondary key must match
      return hits.every(Boolean)
    default:
      return true
  }
}

/**
 * Evaluate enabled World Info entries against recent chat history with recursive scanning.
 * @param opts - Candidate entries, recent texts, recursion settings, and previous timed state.
 * @returns Activated entry ids, slot buckets (`beforeChar`, `afterChar`, `beforeAn`, `afterAn`, `atDepth`),
 *   flattened `combinedText`, and updated `nextTimedState`.
 */
export function evaluateWorldInfo(opts: EvaluateWorldInfoOptions): WorldInfoEvaluationResult {
  const config = opts.config ?? DEFAULT_TAVERN_CONFIG
  const charName = opts.charName ?? 'Character'
  const userName = opts.userName ?? 'User'
  const globalScanDepth = opts.scanDepth ?? config.defaultScanDepth
  const maxRecursion = opts.recursive === false
    ? 0
    : Math.min(config.maxRecursionSteps, Math.max(0, opts.maxRecursionSteps ?? config.defaultRecursionSteps))
  const turn = opts.turn ?? (opts.timedState?.turn ?? 0) + 1
  const prevTimed = opts.timedState?.entries ?? {}
  const randomFn = opts.randomFn ?? Math.random

  const enabled = opts.entries.filter(e => e.enabled && e.content.trim() !== '')
  const activatedMap = new Map<string, TavernWorldInfoEntry>()
  // Drop windows that have already elapsed. Carrying them forward kept every
  // entry that ever fired in the timed state, and that state is written to the
  // session log each turn, so a long conversation grew without bound.
  const nextTimedEntries: Record<string, TavernWorldTimedEntryState> = {}
  for (const [id, timed] of Object.entries(prevTimed)) {
    if (timed.stickyUntilTurn >= turn || timed.cooldownUntilTurn >= turn) {
      nextTimedEntries[id] = timed
    }
  }

  const corpusFor = (depthLimit: number, extraTexts: readonly string[]): string => {
    const recent = depthLimit <= 0 ? [] : opts.messages.slice(-depthLimit)
    return [...recent, ...extraTexts].join('\n')
  }

  let newlyActivated: TavernWorldInfoEntry[] = []
  for (let pass = 0; pass <= maxRecursion; pass++) {
    const recursionTexts = pass === 0 ? [] : newlyActivated.filter(e => !e.preventRecursion).map(e => e.content)
    if (pass > 0 && recursionTexts.length === 0) break
    const stepNew: TavernWorldInfoEntry[] = []

    for (const entry of enabled) {
      if (activatedMap.has(entry.id)) continue
      if (pass > 0 && entry.excludeRecursion) continue

      const timed = prevTimed[entry.id]
      if (entry.delay && opts.messages.length < entry.delay) continue

      const isStickyActive = timed !== undefined && turn <= timed.stickyUntilTurn
      if (!isStickyActive && timed !== undefined && turn <= timed.cooldownUntilTurn) continue

      let matched = entry.constant || isStickyActive
      if (!matched) {
        const depthLimit = entry.scanDepth ?? globalScanDepth
        const corpus = corpusFor(pass === 0 ? depthLimit : 0, recursionTexts)
        matched = entryMatchesCorpus(entry, corpus)
      }
      if (!matched) continue

      const prob = entry.probability
      if (prob < 100 && randomFn() * 100 >= prob) continue

      activatedMap.set(entry.id, entry)
      stepNew.push(entry)

      if ((entry.sticky ?? 0) > 0 || (entry.cooldown ?? 0) > 0) {
        const stickyUntil = isStickyActive ? timed.stickyUntilTurn : turn + Math.max(0, (entry.sticky ?? 1) - 1)
        const cooldownUntil = stickyUntil + Math.max(0, entry.cooldown ?? 0)
        nextTimedEntries[entry.id] = {
          stickyUntilTurn: stickyUntil,
          cooldownUntilTurn: cooldownUntil,
        }
      }
    }

    if (stepNew.length === 0) break
    newlyActivated = stepNew
  }

  const ordered = [...activatedMap.values()].sort((a, b) => a.order - b.order)
  const formatContent = (entry: TavernWorldInfoEntry): string =>
    entry.content.replaceAll('{{char}}', charName).replaceAll('{{user}}', userName).trim()

  const beforeChar: string[] = []
  const afterChar: string[] = []
  const beforeAn: string[] = []
  const afterAn: string[] = []
  const atDepth: Array<{ depth: number; role: 'system' | 'user' | 'assistant'; order: number; content: string }> = []

  for (const entry of ordered) {
    const text = formatContent(entry)
    if (!text) continue
    if (entry.position === 'after_char' || entry.position === 1) afterChar.push(text)
    else if (entry.position === 'before_an' || entry.position === 2) beforeAn.push(text)
    else if (entry.position === 'after_an' || entry.position === 3) afterAn.push(text)
    else if (entry.position === 'at_depth' || entry.position === 4) {
      atDepth.push({ depth: entry.depth, role: entry.role, order: entry.order, content: text })
    } else {
      beforeChar.push(text)
    }
  }

  atDepth.sort((a, b) => b.depth - a.depth || a.order - b.order)
  const combinedText = [
    ...beforeChar,
    ...afterChar,
    ...beforeAn,
    ...afterAn,
    ...atDepth.map(d => d.content),
  ].join('\n\n')

  return {
    activatedIds: ordered.map(e => e.id),
    beforeChar,
    afterChar,
    beforeAn,
    afterAn,
    atDepth,
    combinedText,
    nextTimedState: { turn, entries: nextTimedEntries },
  }
}
