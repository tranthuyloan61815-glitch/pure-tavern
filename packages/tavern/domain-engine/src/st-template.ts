/**
 * Browser-safe display-layer evaluator for SillyTavern conditional templates.
 *
 * Evaluates `{{#when}}`, `{{#if}}`, and `{{#unless}}` blocks plus `{{getvar::…}}`,
 * `{{getglobalvar::…}}`, `{{char}}`, and `{{user}}` macros without `eval`,
 * `new Function`, or Node imports. Conditions are parsed into a small expression
 * grammar, and variable paths only read own properties with prototype-polluting
 * segments rejected.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/st-template
 */

import { indexOfTagClose } from '@deepseek-ai/dsh-tavern-asset-library/types'
import type { TavernVarMap } from './types.ts'

/** Maximum conditional nesting depth accepted by the balanced scanner. */
const MAX_BLOCK_DEPTH = 16
/** Maximum recursion depth when splitting logical/comparison expressions. */
const MAX_EXPR_DEPTH = 32
/** Maximum character length of a single condition expression. */
const MAX_EXPR_LENGTH = 4096
/** Maximum number of dot-separated segments in a variable path. */
const MAX_PATH_SEGMENTS = 32
/** Maximum length of a variable path. */
const MAX_PATH_LENGTH = 1024
/** Maximum number of comparison operands parsed from an array literal. */
const MAX_ARRAY_ITEMS = 64

/** Path segments that must never be traversed during variable lookup. */
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

/** State visible to conditional expressions and display macros. */
export interface TavernTemplateContext {
  readonly vars?: TavernVarMap | Readonly<Record<string, unknown>> | undefined
  readonly charName?: string | undefined
  readonly userName?: string | undefined
}

type BlockKind = 'when' | 'if' | 'unless'

interface BlockNode {
  readonly kind: BlockKind
  readonly expr: string
  readonly then: readonly Segment[]
  readonly elseParts: readonly Segment[] | undefined
}

type Segment = string | BlockNode

interface BlockFrame {
  readonly kind: BlockKind
  readonly expr: string
  readonly start: number
  readonly then: Segment[]
  elseParts: Segment[] | null
  inElse: boolean
}

/** Match an opening `{{#when::…}}`, `{{#when …}}`, `{{#if …}}`, or `{{#unless …}}` tag. */
const BLOCK_OPEN = /^#\s*(when|if|unless)(?:::(?=\S)|\s+)([\s\S]*)$/iu
/** Match a closing `{{/when}}`, `{{/if}}`, or `{{/unless}}` tag. */
const BLOCK_CLOSE = /^\/\s*(when|if|unless)\s*$/iu
/** Match either `{{:else}}` or `{{else}}`. */
const ELSE_TAG = /^(?::else|else)\s*$/iu
/** Match a direct dot-path variable shorthand in a condition. */
const VAR_SHORTHAND = /^(?:\$[A-Za-z_][\w$]*|\.[A-Za-z_][\w$]*)(?:\.[A-Za-z_][\w$]*)*$/u
/** Match a finite numeric literal without backtracking-prone quantifiers. */
const FINITE_NUMBER = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/u
/** Match a unary `not::` / `not ` prefix. */
const NOT_PREFIX = /^not(?:::(?=\S)|\s+)/iu

/**
 * Comparison operators in scan order: longest tokens and word operators first,
 * so `gte` wins over `gt`, `<=` over `<`, and `==` over `=` inside `is not`.
 */
const COMPARISON_OPERATORS: readonly { readonly token: string; readonly word: boolean }[] = [
  { token: 'is not', word: true },
  { token: 'not in', word: true },
  { token: 'gte', word: true },
  { token: 'lte', word: true },
  { token: 'neq', word: true },
  { token: '>=', word: false },
  { token: '<=', word: false },
  { token: '==', word: false },
  { token: '!=', word: false },
  { token: 'gt', word: true },
  { token: 'lt', word: true },
  { token: 'eq', word: true },
  { token: 'in', word: true },
  { token: 'is', word: true },
  { token: '>', word: false },
  { token: '<', word: false },
]

/**
 * Parse template text into a tree of conditional blocks and literal segments.
 *
 * Openers and closers are paired by helper name on a bounded stack, so mixed
 * nesting (`{{#when}}` around `{{#if}}`) resolves in one linear pass. An
 * unclosed block leaves its opener and remaining text literal instead of
 * dropping or looping over unbalanced markup.
 * @param text - Raw template text.
 * @returns Ordered segments evaluated by {@link renderSegments}.
 */
function parseSegments(text: string): readonly Segment[] {
  const roots: Segment[] = []
  const stack: BlockFrame[] = []
  const target = (): Segment[] => {
    const top = stack.at(-1)
    if (top === undefined) return roots
    return top.inElse && top.elseParts !== null ? top.elseParts : top.then
  }
  const pushText = (fragment: string): void => {
    if (fragment !== '') target().push(fragment)
  }

  let cursor = 0
  while (cursor < text.length) {
    const at = text.indexOf('{{', cursor)
    if (at < 0) break
    const tagEnd = indexOfTagClose(text, at + 2)
    if (tagEnd < 0) break
    const inner = text.slice(at + 2, tagEnd).trim()
    const tagEndExclusive = tagEnd + 2

    const open = BLOCK_OPEN.exec(inner)
    if (open !== null) {
      const kind = open[1]?.toLowerCase()
      if ((kind === 'when' || kind === 'if' || kind === 'unless') && stack.length < MAX_BLOCK_DEPTH) {
        pushText(text.slice(cursor, at))
        stack.push({
          kind,
          expr: (open[2] ?? '').trim(),
          start: at,
          then: [],
          elseParts: null,
          inElse: false,
        })
        cursor = tagEndExclusive
      } else if (stack.length >= MAX_BLOCK_DEPTH) {
        pushText(text.slice(cursor, tagEndExclusive))
        cursor = tagEndExclusive
      }
      continue
    }

    if (ELSE_TAG.test(inner)) {
      const top = stack.at(-1)
      if (top !== undefined && top.elseParts === null) {
        pushText(text.slice(cursor, at))
        top.elseParts = []
        top.inElse = true
        cursor = tagEndExclusive
        continue
      }
      pushText(text.slice(cursor, tagEndExclusive))
      cursor = tagEndExclusive
      continue
    }

    const close = BLOCK_CLOSE.exec(inner)
    if (close !== null) {
      const top = stack.at(-1)
      if (top !== undefined && top.kind === close[1]?.toLowerCase()) {
        pushText(text.slice(cursor, at))
        stack.pop()
        target().push({
          kind: top.kind,
          expr: top.expr,
          then: top.then,
          elseParts: top.elseParts ?? undefined,
        })
      } else {
        pushText(text.slice(cursor, tagEndExclusive))
      }
      cursor = tagEndExclusive
      continue
    }

    pushText(text.slice(cursor, tagEndExclusive))
    cursor = tagEndExclusive
  }

  if (stack.length > 0) {
    const first = stack[0]
    if (first !== undefined) {
      roots.push(text.slice(first.start))
      return roots
    }
  }
  pushText(text.slice(cursor))
  return roots
}

/** Render a segment tree, expanding display macros only in the chosen branches. */
function renderSegments(
  segments: readonly Segment[],
  ctx: TavernTemplateContext | undefined,
  depth: number,
): string {
  let out = ''
  for (const segment of segments) {
    if (typeof segment === 'string') {
      out += expandMacros(segment, ctx)
      continue
    }
    if (depth >= MAX_BLOCK_DEPTH) continue
    const truth = evaluateCondition(segment.expr, ctx, 0)
    const selected = (segment.kind === 'unless' ? !truth : truth) ? segment.then : segment.elseParts
    if (selected !== undefined) out += renderSegments(selected, ctx, depth + 1).trim()
  }
  return out
}

/** Convert any resolved value to display text. */
function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

/** Split a dot-path into safe own-property segments, or `undefined` if unsafe. */
function parseSafePath(rawPath: string): readonly string[] | undefined {
  const trimmed = rawPath.trim()
  if (trimmed === '' || trimmed.length > MAX_PATH_LENGTH) return undefined
  let body = trimmed
  if (body.startsWith('$')) body = body.slice(1)
  if (body.startsWith('.')) body = body.slice(1)
  const parts = body.split('.')
  if (parts.length === 0 || parts.length > MAX_PATH_SEGMENTS) return undefined
  for (const part of parts) {
    if (part === '' || FORBIDDEN_PATH_SEGMENTS.has(part.toLowerCase())) return undefined
  }
  return parts
}

/** Read a dot-path from `ctx.vars`, rejecting prototype-polluting segments. */
function lookupPath(vars: Readonly<Record<string, unknown>> | undefined, rawPath: string): unknown {
  const parts = parseSafePath(rawPath)
  if (parts === undefined || vars === undefined) return undefined
  // MVU also stores literal dotted keys (`stats.hp`), so an exact own-property
  // lookup precedes segmented traversal.
  if (Object.hasOwn(vars, parts.join('.'))) return vars[parts.join('.')]
  let cur: unknown = vars
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

/** Expand `{{getvar::…}}`, `{{getglobalvar::…}}`, `{{char}}`, and `{{user}}`. */
function expandMacros(text: string, ctx: TavernTemplateContext | undefined): string {
  if (!text.includes('{{')) return text
  return text.replace(/\{\{\s*(?:getvar|getglobalvar)::[^{}]*?\s*\}\}|\{\{\s*(?:char|user)\s*\}\}/giu, (raw) => {
    const inner = raw.slice(2, -2).trim()
    const varMatch = /^(?:getvar|getglobalvar)::([\s\S]*)$/iu.exec(inner)
    if (varMatch !== null) return stringifyValue(lookupPath(ctx?.vars, (varMatch[1] ?? '').trim()))
    if (/^char$/iu.test(inner)) return ctx?.charName ?? raw
    if (/^user$/iu.test(inner)) return ctx?.userName ?? raw
    return raw
  })
}

/** Whether a resolved operand counts as true under SillyTavern display rules. */
function isTruthy(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    return normalized !== '' && normalized !== 'false' && normalized !== '0' && normalized !== 'off'
      && normalized !== 'null' && normalized !== 'undefined'
  }
  if (Array.isArray(value)) return value.length > 0
  return true
}

/** Parse a finite numeric operand, or `undefined` when not numeric. */
function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!FINITE_NUMBER.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Parse a macro-free condition operand: literal, array literal, or variable path. */
function parseOperand(
  raw: string,
  ctx: TavernTemplateContext | undefined,
  allowBareLiteral: boolean,
): unknown {
  const text = raw.trim()
  if (text === '') return undefined
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner === '') return []
    const items = inner.split(',')
    if (items.length > MAX_ARRAY_ITEMS) return undefined
    return items.map(part => parseOperand(part, ctx, true))
  }
  if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
    return text.slice(1, -1).trim()
  }
  const lower = text.toLowerCase()
  if (lower === 'true') return true
  if (lower === 'false') return false
  if (lower === 'null' || lower === 'undefined') return undefined
  const numeric = finiteNumber(text)
  if (numeric !== undefined) return numeric
  const value = lookupPath(ctx?.vars, text)
  if (value !== undefined) return value
  if (allowBareLiteral && !VAR_SHORTHAND.test(text)) return text
  return undefined
}

/** Compare operands for equality, preferring finite numbers when both parse as numeric. */
function equalsOperands(left: unknown, right: unknown): boolean {
  const leftNumber = finiteNumber(left)
  const rightNumber = finiteNumber(right)
  if (leftNumber !== undefined && rightNumber !== undefined) return leftNumber === rightNumber
  if (typeof left === 'boolean' && typeof right === 'boolean') return left === right
  if (left === undefined || right === undefined) return left === right
  return stringifyValue(left).trim() === stringifyValue(right).trim()
}

/** Compare finite numeric operands with `compare`. */
function compareNumbers(
  left: unknown,
  right: unknown,
  compare: (a: number, b: number) => boolean,
): boolean {
  const a = finiteNumber(left)
  const b = finiteNumber(right)
  return a !== undefined && b !== undefined && compare(a, b)
}

/** Membership for `in` / `not in`: array inclusion or substring of a string. */
function containsOperand(left: unknown, right: unknown): boolean {
  const needle = stringifyValue(left).trim()
  if (needle === '') return false
  if (Array.isArray(right)) {
    return right.some(item => stringifyValue(item).trim() === needle)
  }
  if (right === undefined || right === null) return false
  return stringifyValue(right).trim().includes(needle)
}

/** Apply one comparison operator to resolved operands. */
function applyBinaryOperator(op: string, left: unknown, right: unknown): boolean {
  switch (op) {
    case 'is':
    case '==':
    case 'eq':
      return equalsOperands(left, right)
    case 'is not':
    case '!=':
    case 'neq':
      return !equalsOperands(left, right)
    case 'gt':
    case '>':
      return compareNumbers(left, right, (a, b) => a > b)
    case 'gte':
    case '>=':
      return compareNumbers(left, right, (a, b) => a >= b)
    case 'lt':
    case '<':
      return compareNumbers(left, right, (a, b) => a < b)
    case 'lte':
    case '<=':
      return compareNumbers(left, right, (a, b) => a <= b)
    case 'in':
      return containsOperand(left, right)
    case 'not in':
      return !containsOperand(left, right)
    default:
      return false
  }
}

/** Whether a character may start/end an identifier around a word operator. */
function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/u.test(ch)
}

/** One top-level operator occurrence located in a condition. */
interface OperatorHit {
  readonly at: number
  readonly end: number
  readonly token: string
  readonly word: boolean
}

/** Compare two operator hits from left to right, preferring longer tokens at a position. */
function compareHits(a: OperatorHit, b: OperatorHit): number {
  if (a.at !== b.at) return a.at - b.at
  return (b.end - b.at) - (a.end - a.at)
}

/** Find the leftmost top-level occurrence of one of `operators` outside quotes/brackets. */
function findTopLevelMatch(
  expr: string,
  operators: readonly { readonly token: string; readonly word: boolean }[],
): OperatorHit | null {
  const lower = expr.toLowerCase()
  let best: OperatorHit | null = null
  let quote: string | null = null
  let bracketDepth = 0
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '[') {
      bracketDepth += 1
      continue
    }
    if (ch === ']' && bracketDepth > 0) {
      bracketDepth -= 1
      continue
    }
    if (bracketDepth > 0) continue
    for (const op of operators) {
      const token = op.word ? op.token.toLowerCase() : op.token
      if (!lower.startsWith(token, i)) continue
      const end = i + token.length
      if (op.word && (isWordChar(expr[i - 1]) || isWordChar(expr[end]))) continue
      const hit: OperatorHit = { at: i, end, token: op.token, word: op.word }
      if (best === null || compareHits(hit, best) < 0) best = hit
    }
    if (best !== null && i + 1 >= best.at) break
  }
  return best
}

/** Split `a::op::b` or `not::expr` double-colon segments outside quotes/brackets. */
function splitTopLevelDoubleColons(expr: string): string[] {
  const parts: string[] = []
  let start = 0
  let quote: string | null = null
  let bracketDepth = 0
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '[') { bracketDepth += 1; continue }
    if (ch === ']' && bracketDepth > 0) { bracketDepth -= 1; continue }
    if (bracketDepth === 0 && ch === ':' && expr[i + 1] === ':') {
      parts.push(expr.slice(start, i).trim())
      start = i + 2
      i += 1
    }
  }
  parts.push(expr.slice(start).trim())
  return parts
}

const LOGICAL_OR: readonly { readonly token: string; readonly word: boolean }[] = [{ token: 'or', word: true }]
const LOGICAL_AND: readonly { readonly token: string; readonly word: boolean }[] = [{ token: 'and', word: true }]
const PREFIX_BINARY_OPS = new Set(['is', 'is not', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not in'])

/** Parse a space-separated prefix comparison like `eq happy "happy"` or `neq mood "happy"`. */
function parsePrefixComparison(expr: string): { readonly op: string; readonly left: string; readonly right: string } | null {
  const m = /^(is\s+not|not\s+in|eq|neq|gte|lte|gt|lt|in|is)\s+([\s\S]+)$/iu.exec(expr)
  if (m === null) return null
  const op = (m[1] ?? '').toLowerCase().replace(/\s+/g, ' ')
  if (!PREFIX_BINARY_OPS.has(op)) return null
  const rest = (m[2] ?? '').trim()
  let idx = 0
  const firstCh = rest[0]
  if (firstCh === '"' || firstCh === "'") {
    const close = rest.indexOf(firstCh, 1)
    if (close < 0) return null
    idx = close + 1
  } else if (firstCh === '[') {
    const close = rest.indexOf(']', 1)
    if (close < 0) return null
    idx = close + 1
  } else {
    while (idx < rest.length && !/\s/u.test(rest[idx] ?? '')) idx += 1
  }
  const left = rest.slice(0, idx).trim()
  const right = rest.slice(idx).trim()
  if (left === '' || right === '') return null
  return { op, left, right }
}

/** Evaluate a condition expression without executing code. */
function evaluateCondition(
  expr: string,
  ctx: TavernTemplateContext | undefined,
  depth: number,
): boolean {
  const trimmed = expr.trim()
  if (depth > MAX_EXPR_DEPTH || trimmed === '' || trimmed.length > MAX_EXPR_LENGTH) return false

  // Double-colon `a::op::b` syntax (e.g. `{{#when::affection::gte::80}}` or `{{#when::not::flag}}`)
  const colonParts = splitTopLevelDoubleColons(trimmed)
  if (colonParts.length === 2 && (colonParts[0] ?? '').toLowerCase() === 'not') {
    return !evaluateCondition(colonParts[1] ?? '', ctx, depth + 1)
  }
  if (colonParts.length === 3) {
    const op = (colonParts[1] ?? '').toLowerCase().replace(/\s+/g, ' ')
    if (op === 'or') {
      return evaluateCondition(colonParts[0] ?? '', ctx, depth + 1)
        || evaluateCondition(colonParts[2] ?? '', ctx, depth + 1)
    }
    if (op === 'and') {
      return evaluateCondition(colonParts[0] ?? '', ctx, depth + 1)
        && evaluateCondition(colonParts[2] ?? '', ctx, depth + 1)
    }
    if (COMPARISON_OPERATORS.some(entry => entry.token === op)) {
      const leftRaw = expandMacros(colonParts[0] ?? '', ctx).trim()
      const rightRaw = expandMacros(colonParts[2] ?? '', ctx).trim()
      return applyBinaryOperator(op, parseOperand(leftRaw, ctx, true), parseOperand(rightRaw, ctx, true))
    }
  }

  // Lower-precedence logical `or`, then `and`, before comparisons.
  const orHit = findTopLevelMatch(trimmed, LOGICAL_OR)
  if (orHit !== null) {
    return evaluateCondition(trimmed.slice(0, orHit.at), ctx, depth + 1)
      || evaluateCondition(trimmed.slice(orHit.end), ctx, depth + 1)
  }
  const andHit = findTopLevelMatch(trimmed, LOGICAL_AND)
  if (andHit !== null) {
    return evaluateCondition(trimmed.slice(0, andHit.at), ctx, depth + 1)
      && evaluateCondition(trimmed.slice(andHit.end), ctx, depth + 1)
  }

  const expanded = expandMacros(trimmed, ctx).trim()
  const not = NOT_PREFIX.exec(expanded)
  if (not !== null) return !evaluateCondition(expanded.slice(not[0].length), ctx, depth + 1)

  const prefix = parsePrefixComparison(expanded)
  if (prefix !== null) {
    return applyBinaryOperator(
      prefix.op,
      parseOperand(prefix.left, ctx, true),
      parseOperand(prefix.right, ctx, true),
    )
  }

  const cmpHit = findTopLevelMatch(expanded, COMPARISON_OPERATORS)
  if (cmpHit !== null) {
    const left = expanded.slice(0, cmpHit.at).trim()
    const right = expanded.slice(cmpHit.end).trim()
    // Reject script injection attempts like `"x"; globalThis.pwned = true; "x"`.
    if (left.includes(';') || right.includes(';')) return false
    return applyBinaryOperator(
      cmpHit.token,
      parseOperand(left, ctx, true),
      parseOperand(right, ctx, true),
    )
  }
  return isTruthy(parseOperand(expanded, ctx, false))
}

/**
 * Render a display-layer SillyTavern conditional template.
 *
 * Nested blocks are parsed once with a balanced scanner capped at depth 16;
 * substituted values are never re-parsed as blocks. Markdown and surrounding
 * text outside block tags are emitted verbatim, including whitespace.
 * @param raw - Card or greeting text possibly containing conditional blocks.
 * @param ctx - Variable tree and optional character/user names.
 * @returns Rendered display text.
 */
export function renderTavernDisplayTemplate(raw: string, ctx?: TavernTemplateContext): string {
  if (!raw.includes('{{')) return raw
  return renderSegments(parseSegments(raw), ctx, 0)
}
