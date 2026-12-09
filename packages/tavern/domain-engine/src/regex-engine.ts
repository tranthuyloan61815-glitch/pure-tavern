/**
 * SillyTavern Regex Scripts engine supporting the SillyTavern placements plus Pure
 * Tavern's own prompt-stage placement, markdownOnly/promptOnly, edit triggers,
 * depth filters, and macro interpolation inside find patterns.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/regex-engine
 */

import { TAVERN_REGEX_PLACEMENT, type TavernRegexRule } from './types.ts'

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

function parseRegexString(raw: string): RegExp | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('/')) {
    const lastSlash = trimmed.lastIndexOf('/')
    if (lastSlash > 0) {
      const pattern = trimmed.slice(1, lastSlash)
      const flags = trimmed.slice(lastSlash + 1).replace(/[^dgimsuvy]/gu, '')
      try {
        return new RegExp(pattern, flags)
      } catch {
        return null
      }
    }
  }
  try {
    return new RegExp(trimmed, 'gu')
  } catch {
    return null
  }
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

/**
 * Reject a find pattern that can backtrack catastrophically.
 *
 * A card or library rule's pattern runs against every history message on every
 * prompt assembly, so an unbounded nested quantifier — the shape that produces
 * exponential backtracking — would stall the assemble step. SillyTavern accepts
 * such patterns, so this is a Pure Tavern bound on what it will execute, not a
 * compatibility claim.
 * @param pattern - Raw find pattern before compilation.
 * @returns Whether the pattern contains a nested unbounded quantifier.
 */
export function hasCatastrophicBacktracking(pattern: string): boolean {
  // A quantified group that itself contains an unbounded quantifier:
  // `(a+)+`, `(a*)*`, `(\w+|x)+`, `(?:x*)+`, `(a+){2,}`. The inner repetition lets
  // the engine split one input run many ways and the outer repetition tries each
  // split, so the outer bound must be an unbounded quantifier too.
  return /\((?:\?[:=!]|<[=!])?[^()]*[+*][^()]*\)(?:[+*]|\{\d+,\d*\})/u.test(pattern)
}

/**
 * Execute matching enabled SillyTavern regex scripts against text for a target placement.
 * @param opts - Placement, rules list, depth, and character/user names.
 * @returns Transformed text after sequential regex passes.
 */
export function applyTavernRegex(opts: ApplyRegexOptions): string {
  const charName = opts.charName ?? 'Character'
  const userName = opts.userName ?? 'User'
  const depth = opts.depth ?? 0
  let out = opts.text
  if (!out || opts.rules.length === 0) return out

  for (const rule of opts.rules) {
    if (rule.disabled) continue
    const placements = rule.placement.length > 0 ? rule.placement : [TAVERN_REGEX_PLACEMENT.AI_OUTPUT]
    if (!placements.includes(opts.placement)) continue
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
