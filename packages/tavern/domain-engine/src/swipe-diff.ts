/**
 * Pure sentence- and line-level diff for Tavern swipe comparison.
 *
 * Browser-safe: no Node built-ins or external dependencies, so the same module
 * can be imported by the client UI as well as the domain engine.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/swipe-diff
 */

import type {
  TavernDiffSegment,
  TavernDiffSegmentKind,
  TavernSwipeDiffResult,
} from './types.ts'

export type { TavernDiffSegment, TavernDiffSegmentKind, TavernSwipeDiffResult }

interface MutableSegment {
  kind: TavernDiffSegmentKind
  text: string
}

interface DiffOp {
  readonly kind: TavernDiffSegmentKind
  readonly token: string
}

/** Hard cap on LCS DP cells; larger inputs use the linear prefix/suffix fallback. */
const MAX_LCS_CELLS = 250_000

/** Lookbehind split keeps newline and sentence terminators attached to the preceding token. */
const SENTENCE_BOUNDARY = /(?<=[。！？.!?\n])/u

/**
 * Split text into newline-terminated lines and sentence units.
 *
 * Every character of `text` appears in exactly one returned token, so joining
 * the tokens reproduces the input verbatim.
 *
 * @param text Text to tokenize.
 * @returns Ordered tokens whose concatenation equals `text`.
 */
function tokenize(text: string): readonly string[] {
  if (text.length === 0) return []
  return text.split(SENTENCE_BOUNDARY).filter(part => part.length > 0)
}

/**
 * Run bounded LCS dynamic programming over sentence/line tokens.
 *
 * @param tokensA Tokens from the before text.
 * @param tokensB Tokens from the after text.
 * @returns Ordered diff operations.
 */
function lcsOps(tokensA: readonly string[], tokensB: readonly string[]): readonly DiffOp[] {
  const n = tokensA.length
  const m = tokensB.length
  const stride = m + 1
  const dp = new Uint32Array((n + 1) * stride)

  for (let i = 1; i <= n; i += 1) {
    const tokenA = tokensA[i - 1]
    const row = i * stride
    const prev = (i - 1) * stride
    for (let j = 1; j <= m; j += 1) {
      dp[row + j] = tokenA === tokensB[j - 1]
        ? (dp[prev + j - 1] ?? 0) + 1
        : Math.max(dp[prev + j] ?? 0, dp[row + j - 1] ?? 0)
    }
  }

  const ops: DiffOp[] = []
  let i = n
  let j = m
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && tokensA[i - 1] === tokensB[j - 1]) {
      ops.push({ kind: 'equal', token: tokensA[i - 1] ?? '' })
      i -= 1
      j -= 1
    } else if (j > 0 && (i === 0 || (dp[i * stride + j - 1] ?? 0) >= (dp[(i - 1) * stride + j] ?? 0))) {
      ops.push({ kind: 'added', token: tokensB[j - 1] ?? '' })
      j -= 1
    } else {
      ops.push({ kind: 'removed', token: tokensA[i - 1] ?? '' })
      i -= 1
    }
  }
  ops.reverse()
  return ops
}

/**
 * Linear-time fallback for inputs beyond the LCS cell cap.
 *
 * @param tokensA Tokens from the before text.
 * @param tokensB Tokens from the after text.
 * @returns Ordered diff operations covering the common prefix and suffix as equal.
 */
function prefixSuffixOps(tokensA: readonly string[], tokensB: readonly string[]): readonly DiffOp[] {
  const n = tokensA.length
  const m = tokensB.length
  let prefix = 0
  while (prefix < n && prefix < m && tokensA[prefix] === tokensB[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < n - prefix
    && suffix < m - prefix
    && tokensA[n - 1 - suffix] === tokensB[m - 1 - suffix]
  ) {
    suffix += 1
  }

  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i += 1) ops.push({ kind: 'equal', token: tokensA[i] ?? '' })
  for (let i = prefix; i < n - suffix; i += 1) ops.push({ kind: 'removed', token: tokensA[i] ?? '' })
  for (let j = prefix; j < m - suffix; j += 1) ops.push({ kind: 'added', token: tokensB[j] ?? '' })
  for (let i = n - suffix; i < n; i += 1) ops.push({ kind: 'equal', token: tokensA[i] ?? '' })
  return ops
}

/**
 * Merge adjacent same-kind operations and compute character statistics.
 *
 * @param beforeText Original text, used for the similarity denominator.
 * @param afterText Revised text, used for the similarity denominator.
 * @param ops Ordered diff operations.
 * @returns Merged segments and rounded statistics.
 */
function buildResult(
  beforeText: string,
  afterText: string,
  ops: readonly DiffOp[],
): TavernSwipeDiffResult {
  const segments: MutableSegment[] = []
  for (const op of ops) {
    if (op.token.length === 0) continue
    const last = segments[segments.length - 1]
    if (last !== undefined && last.kind === op.kind) {
      last.text += op.token
    } else {
      segments.push({ kind: op.kind, text: op.token })
    }
  }

  let addedChars = 0
  let removedChars = 0
  let unchangedChars = 0
  for (const segment of segments) {
    if (segment.kind === 'equal') unchangedChars += segment.text.length
    else if (segment.kind === 'added') addedChars += segment.text.length
    else removedChars += segment.text.length
  }

  const total = beforeText.length + afterText.length
  const similarity = total === 0 ? 1 : Math.round((20000 * unchangedChars) / total) / 10000
  return { segments, addedChars, removedChars, unchangedChars, similarity }
}

/**
 * Compare two swipe texts at line and sentence granularity.
 *
 * Tokenization preserves every character, so `equal + removed` always
 * reconstructs `beforeText` and `equal + added` always reconstructs `afterText`.
 * Inputs whose token counts exceed 250,000 DP cells use a common-prefix plus
 * common-suffix fallback that stays linear.
 *
 * @param beforeText Text of the earlier swipe.
 * @param afterText Text of the later swipe.
 * @returns Merged diff segments and character-level similarity in `[0, 1]`.
 */
export function computeLineDiff(beforeText: string, afterText: string): TavernSwipeDiffResult {
  const tokensA = tokenize(beforeText)
  const tokensB = tokenize(afterText)
  const ops = tokensA.length * tokensB.length > MAX_LCS_CELLS
    ? prefixSuffixOps(tokensA, tokensB)
    : lcsOps(tokensA, tokensB)
  return buildResult(beforeText, afterText, ops)
}

/**
 * Format a diff result as concise human-readable statistics.
 *
 * @param diff Result produced by `computeLineDiff`.
 * @returns Summary such as `"+42 / -18 (78%)"`.
 */
export function summarizeDiffStats(diff: TavernSwipeDiffResult): string {
  const percent = Math.round(diff.similarity * 100)
  return `+${diff.addedChars} / -${diff.removedChars} (${percent}%)`
}
