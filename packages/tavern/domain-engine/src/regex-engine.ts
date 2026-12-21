/**
 * SillyTavern Regex Scripts engine supporting the SillyTavern placements plus Pure
 * Tavern's own prompt-stage placement, markdownOnly/promptOnly, edit triggers,
 * depth filters, and macro interpolation inside find patterns.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/regex-engine
 */

import {
  TAVERN_PROMPT_PLACEMENT,
  TAVERN_REGEX_PLACEMENT,
  TAVERN_SILLYTAVERN_PLACEMENTS,
  type TavernRegexRule,
} from './types.ts'

/** Regex substitution context parameters. */
export interface ApplyRegexOptions {
  readonly text: string
  readonly placement: number
  readonly rules: readonly TavernRegexRule[]
  readonly charName?: string | undefined
  readonly userName?: string | undefined
  readonly isEdit?: boolean | undefined
  readonly depth?: number | undefined
  readonly markdownOnly?: boolean | undefined
  readonly promptOnly?: boolean | undefined
}

/** Escape regex metacharacters so plain text values can interpolate safely into `new RegExp`. */
export function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

const MAX_REGEX_CACHE_SIZE = 256
const parsedRegexCache = new Map<string, { readonly source: string; readonly flags: string } | null>()
const backtrackingCache = new Map<string, boolean>()

function cacheSet<T>(cache: Map<string, T>, key: string, value: T): T {
  if (cache.size >= MAX_REGEX_CACHE_SIZE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
  return value
}

function parseRegexString(raw: string): RegExp | null {
  if (!raw) return null
  if (parsedRegexCache.has(raw)) {
    const spec = parsedRegexCache.get(raw)
    return spec ? new RegExp(spec.source, spec.flags) : null
  }
  const trimmed = raw.trim()
  let compiled: RegExp | null = null
  if (trimmed.startsWith('/')) {
    const lastSlash = trimmed.lastIndexOf('/')
    if (lastSlash > 0) {
      const pattern = trimmed.slice(1, lastSlash)
      const flags = trimmed.slice(lastSlash + 1).replace(/[^dgimsuvy]/gu, '')
      try {
        compiled = new RegExp(pattern, flags)
      } catch {
        // An unparsable find pattern means the rule cannot run; the caller skips
        // it rather than failing the whole pass.
        compiled = null
      }
    }
  }
  if (compiled === null && !(trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0)) {
    try {
      compiled = new RegExp(trimmed, 'gu')
    } catch {
      // Same as above: a bare pattern that does not compile disables its rule.
      compiled = null
    }
  }
  cacheSet(parsedRegexCache, raw, compiled ? { source: compiled.source, flags: compiled.flags } : null)
  return compiled
}

function interpolateFindPattern(
  findRegex: string,
  substituteMode: number | undefined,
  charName: string,
  userName: string,
): string {
  if (substituteMode !== 1 && substituteMode !== 2) return findRegex
  const esc = substituteMode === 2 ? escapeRegExpLiteral : (s: string): string => s
  return findRegex
    .replaceAll('{{char}}', esc(charName))
    .replaceAll('{{user}}', esc(userName))
}

/** Whether an unbounded quantifier starts at `pos`. */
function isUnboundedAt(pattern: string, pos: number): boolean {
  const ch = pattern[pos]
  if (ch === '+' || ch === '*') return true
  // `{n,}` is unbounded; `{n}` and `{n,m}` are not.
  return ch === '{' && /^\{\d+,\}/u.test(pattern.slice(pos))
}

/**
 * Whether `from`..`to` holds an unbounded quantifier outside a character class.
 *
 * A backslash escapes the next character and a class may hold `+`, `*`, or `{`
 * literally, so both are skipped.
 */
function containsUnboundedQuantifier(pattern: string, from: number, to: number): boolean {
  let inClass = false
  let i = from
  while (i < to) {
    const ch = pattern[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (inClass) {
      if (ch === ']') inClass = false
      i++
      continue
    }
    if (ch === '[') {
      inClass = true
      i++
      continue
    }
    if (isUnboundedAt(pattern, i)) return true
    i++
  }
  return false
}

/**
 * Reject a find pattern that can backtrack catastrophically.
 *
 * A card or library rule's pattern runs against every history message on every
 * prompt assembly, so an unbounded nested quantifier — the shape that produces
 * exponential backtracking — would stall the assemble step. SillyTavern accepts
 * such patterns, so this is a Pure Tavern bound on what it will execute, not a
 * compatibility claim.
 *
 * The scan pairs parentheses, so a group nested inside another is seen: the
 * earlier `[^()]*` form could not match `(?:(?:a+))+` and let it through.
 * @param pattern - Raw find pattern before compilation.
 * @returns Whether a group with an unbounded outer quantifier holds an unbounded one.
 */
export function hasCatastrophicBacktracking(pattern: string): boolean {
  const cached = backtrackingCache.get(pattern)
  if (cached !== undefined) return cached
  const stack: number[] = []
  const groups: { start: number; end: number; outerUnbounded: boolean }[] = []
  let inClass = false
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (inClass) {
      if (ch === ']') inClass = false
      i++
      continue
    }
    if (ch === '[') {
      inClass = true
      i++
      continue
    }
    if (ch === '(') {
      stack.push(i)
      i++
      continue
    }
    if (ch === ')') {
      const start = stack.pop()
      if (start !== undefined) {
        groups.push({ start, end: i, outerUnbounded: isUnboundedAt(pattern, i + 1) })
      }
      i++
      continue
    }
    i++
  }
  const result = groups.some(g => g.outerUnbounded && containsUnboundedQuantifier(pattern, g.start + 1, g.end))
  return cacheSet(backtrackingCache, pattern, result)
}

/**
 * Execute matching enabled SillyTavern regex scripts against text for a target placement.
 *
 * `TAVERN_PROMPT_PLACEMENT` names the prompt-assembly stage rather than one
 * SillyTavern target. A rule imported from a card carries SillyTavern numbers,
 * and requiring it to also carry the Pure Tavern value left every imported rule
 * inert during assembly — matching the stage means matching every SillyTavern
 * target plus the Pure Tavern one.
 * @param opts - Placement, rules list, depth, and character/user names.
 * @returns Transformed text after sequential regex passes.
 */
export function applyTavernRegex(opts: ApplyRegexOptions): string {
  const charName = opts.charName ?? 'Character'
  const userName = opts.userName ?? 'User'
  const depth = opts.depth ?? 0
  let out = opts.text
  if (!out || opts.rules.length === 0) return out
  const isPromptStage = opts.placement === TAVERN_PROMPT_PLACEMENT

  for (const rule of opts.rules) {
    if (rule.disabled) continue
    const placements = rule.placement.length > 0 ? rule.placement : [TAVERN_REGEX_PLACEMENT.AI_OUTPUT]
    const matches = isPromptStage
      ? placements.some(p => p === TAVERN_PROMPT_PLACEMENT || TAVERN_SILLYTAVERN_PLACEMENTS.includes(p))
      : placements.includes(opts.placement)
    if (!matches) continue
    if (opts.isEdit && !rule.runOnEdit) continue
    if (opts.markdownOnly && rule.promptOnly) continue
    if (opts.promptOnly && rule.markdownOnly) continue
    if (rule.minDepth !== undefined && rule.minDepth !== null && depth < rule.minDepth) continue
    if (rule.maxDepth !== undefined && rule.maxDepth !== null && depth > rule.maxDepth) continue

    const pattern = interpolateFindPattern(rule.findRegex, rule.substituteRegex, charName, userName)
    if (hasCatastrophicBacktracking(pattern)) continue
    const re = parseRegexString(pattern)
    if (re === null) continue

    out = out.replace(re, (fullMatch: string, ...rest: unknown[]) => {
      const allArgs: unknown[] = [fullMatch, ...rest]
      let trimmedMatch = fullMatch
      for (const trimStr of rule.trimStrings) {
        if (trimStr) trimmedMatch = trimmedMatch.replaceAll(trimStr, '')
      }
      return rule.replaceString
        .replaceAll('{{match}}', trimmedMatch)
        .replace(/\$(\d+)/gu, (_, idx: string) => {
          const captured = allArgs[Number(idx)]
          return typeof captured === 'string' || typeof captured === 'number' ? String(captured) : ''
        })
        .replaceAll('{{char}}', charName)
        .replaceAll('{{user}}', userName)
    })
  }
  return out
}
