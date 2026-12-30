/** 仅解析受支持的条件块和 Mini-EJS 表达式，不执行模板代码。 */

import { indexOfTagClose as findTagClose } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { getByPath } from './mvu-engine.ts'
import { stringifyMacroValue } from './macro-registry.ts'

/**
 * Whether a resolved condition string counts as false under SillyTavern's rule.
 *
 * The set matches `isFalseBoolean` in SillyTavern's `public/scripts/utils.js`
 * plus the empty string — `off`, `false`, and `0`, compared case-insensitively
 * after trimming. Plain JS `Boolean` would call `'0'` and `'false'` truthy.
 *
 * SillyTavern's own documentation also lists `no`, but neither its implementation
 * nor the `{{if}}` macro's JSDoc treats it as falsy; the code is authoritative,
 * so `no` is truthy here as it is there.
 * @param value - Condition text after macro and variable resolution.
 * @returns Whether the condition is falsy.
 */
export function isTavernFalsy(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  return normalized === '' || normalized === 'false' || normalized === '0' || normalized === 'off'
}

/** 一个条件块及直接嵌套的子块。 */
interface IfNode {
  /** Index of the opening `{{`. */
  readonly start: number
  /** Index just past the closing `}}` of `{{/if}}`. */
  readonly end: number
  /** Raw condition text between `{{if` and the opening tag's closing braces. */
  readonly condition: string
  /** Whether the opening tag carried the `#` preserve-whitespace flag. */
  readonly preserveWhitespace: boolean
  /** Text before `{{else}}`, split around the blocks nested in it. */
  readonly thenParts: readonly (string | IfNode)[]
  /** Text after `{{else}}`, or `undefined` when the block has no else branch. */
  readonly elseParts: readonly (string | IfNode)[] | undefined
}

/** Match an `{{if …}}` or `{{#if …}}` opening tag at the very start of a slice. */
const IF_OPEN = /^\{\{\s*#?\s*if\b/u
/** Match the closing `{{/if}}` tag at the very start of a slice. */
const IF_CLOSE = /^\{\{\s*\/\s*if\s*\}\}/u
/** Match the `{{else}}` marker at the very start of a slice. */
const ELSE_TAG = /^\{\{\s*else\s*\}\}/u

/** One tag occurrence located inside a text. */
interface TagHit {
  /** Index of the tag's first character. */
  readonly at: number
  /** Index just past the tag. */
  readonly end: number
}

/**
 * 依次匹配每个未转义的双花括号起点，条件块与普通作用域宏共用此规则。
 * @param text - 待搜索的模板。
 * @param pattern - 从字符串开头匹配的标签表达式。
 * @param from - 起始下标。
 * @returns 命中标签的起止位置；未找到时返回 null。
 */
export function findTag(text: string, pattern: RegExp, from: number): TagHit | null {
  let at = text.indexOf('{{', from)
  while (at >= 0) {
    if (at > 0 && text[at - 1] === '\\') {
      at = text.indexOf('{{', at + 1)
      continue
    }
    const match = pattern.exec(text.slice(at))
    if (match !== null) return { at, end: at + match[0].length }
    at = text.indexOf('{{', at + 1)
  }
  return null
}

/**
 * Find the innermost `{{if}}` blocks in `text`.
 *
 * Only blocks with no nested `{{if}}` inside are returned, so evaluating one and
 * re-scanning resolves nesting from the inside out. An unbalanced block — an
 * opening tag with no `{{/if}}` — is left untouched rather than guessed at.
 * @param text - Template text to scan.
 * @returns The innermost blocks, ordered by their position.
 */
/**
 * Build the `{{if}}` block tree in one forward scan.
 *
 * A stack pairs each opening tag with its own `{{/if}}`; `{{else}}` attaches to the
 * block currently open. Scanning once and evaluating bottom-up keeps nesting
 * linear, where re-scanning for the innermost block each pass made deep nesting
 * cubic. An unbalanced opening tag stays literal.
 * @param text - Template text to scan.
 * @returns The top-level nodes plus the text between them, in document order.
 */
function buildIfTree(text: string): readonly (string | IfNode)[] {
  const roots: (string | IfNode)[] = []
  const stack: { node: IfNode; thenParts: (string | IfNode)[]; elseParts: (string | IfNode)[] | null }[] = []
  const target = (): (string | IfNode)[] => stack.at(-1)?.elseParts ?? stack.at(-1)?.thenParts ?? roots
  const pushText = (fragment: string): void => {
    if (fragment !== '') target().push(fragment)
  }

  let cursor = 0
  for (;;) {
    const nextOpen = findTag(text, IF_OPEN, cursor)
    const nextClose = findTag(text, IF_CLOSE, cursor)
    const nextElse = findTag(text, ELSE_TAG, cursor)
    const openAt = nextOpen?.at ?? Infinity
    const closeAt = nextClose?.at ?? Infinity
    const elseAt = nextElse?.at ?? Infinity
    const earliest = Math.min(openAt, closeAt, elseAt)
    if (earliest === Infinity) break

    if (earliest === closeAt) {
      // `earliest` is a real index, so the hit that produced it exists.
      /* v8 ignore next -- the chosen hit always exists */
      const closeEnd = nextClose?.end ?? closeAt
      const open = stack.pop()
      if (open === undefined) {
        // A closing tag with no opener is literal text, not a block boundary.
        pushText(text.slice(cursor, closeEnd))
        cursor = closeEnd
        continue
      }
      // The block is already popped, so its own branches take the trailing text
      // rather than the parent's target.
      const tail = text.slice(cursor, closeAt)
      if (tail !== '') {
        (open.elseParts ?? open.thenParts).push(tail)
      }
      target().push({
        start: open.node.start,
        end: closeEnd,
        condition: open.node.condition,
        preserveWhitespace: open.node.preserveWhitespace,
        thenParts: open.thenParts,
        elseParts: open.elseParts ?? undefined,
      })
      cursor = closeEnd
      continue
    }

    if (earliest === openAt) {
      /* v8 ignore next -- the chosen hit always exists */
      const nameEnd = nextOpen?.end ?? openAt
      const tagEnd = findTagClose(text, nameEnd)
      if (tagEnd < 0) {
        // Unbalanced opener: the whole template stays literal rather than half-resolved.
        return [text]
      }
      pushText(text.slice(cursor, openAt))
      stack.push({
        node: {
          start: openAt,
          end: tagEnd + 2,
          condition: text.slice(nameEnd, tagEnd).trim(),
          preserveWhitespace: /^\{\{\s*#/u.test(text.slice(openAt, openAt + 4)),
          thenParts: [],
          elseParts: undefined,
        },
        thenParts: [],
        elseParts: null,
      })
      cursor = tagEnd + 2
      continue
    }

    /* v8 ignore next -- the chosen hit always exists */
    const elseEnd = nextElse?.end ?? elseAt
    const open = stack.at(-1)
    if (open === undefined || open.elseParts !== null) {
      // An `{{else}}` outside a block, or a second one, is literal text.
      pushText(text.slice(cursor, elseEnd))
      cursor = elseEnd
      continue
    }
    pushText(text.slice(cursor, elseAt))
    open.elseParts = []
    cursor = elseEnd
  }

  // A block still open never closed. Everything from the outermost unclosed
  // opener to the end stays literal, but blocks that already paired keep their
  // place: `roots` holds everything before it, so a trailing typo no longer
  // disables the working conditionals earlier in the same template.
  if (stack.length > 0) {
    /* v8 ignore next -- a non-empty stack always has a first frame */
    const unclosedFrom = stack[0]?.node.start ?? cursor
    const literal = text.slice(unclosedFrom)
    // The slice starts at the unclosed opener itself, so it is never empty.
    /* v8 ignore next -- the slice includes the opener that never closed */
    if (literal !== '') roots.push(literal)
    return roots
  }
  pushText(text.slice(cursor))
  return roots
}

/**
 * Trim a scoped body and dedent it, matching SillyTavern's `trimScopedContent`.
 *
 * Leading and trailing whitespace goes, and the indentation of the first
 * non-empty line is removed from every line. A line indented less than that
 * baseline loses all of its leading whitespace instead of keeping a negative
 * indent, so a mixed-indent block still reads as flush text.
 * @param body - Raw scoped content between the opening and closing tags.
 * @returns The trimmed and dedented body.
 */
function trimScopedContent(body: string): string {
  if (!body) return ''
  const lines = body.split('\n')
  let baseIndent = 0
  for (const line of lines) {
    if (line.trim() !== '') {
      // The pattern matches the empty string at worst, so the group always captures.
      /* v8 ignore next -- the indent pattern always matches */
      baseIndent = /^[ \t]*/u.exec(line)?.[0].length ?? 0
      break
    }
  }
  if (baseIndent === 0) return body.trim()
  const dedented = lines.map((line) => {
    /* v8 ignore next -- the indent pattern always matches */
    const lineIndent = /^[ \t]*/u.exec(line)?.[0].length ?? 0
    return lineIndent >= baseIndent ? line.slice(baseIndent) : line.trimStart()
  })
  return dedented.join('\n').trim()
}

/**
 * Evaluate `{{if cond}}…{{else}}…{{/if}}` blocks under SillyTavern semantics.
 *
 * The condition is resolved first and only the chosen branch is expanded, so a
 * macro in the unselected branch — `{{roll}}`, `{{random}}` — never runs. Nested
 * blocks resolve bottom-up from a single scan. An unbalanced block is left as
 * written rather than silently dropped.
 * @param text - Template text possibly containing conditional blocks.
 * @param resolve - Expands a fragment with the caller's macro context.
 * @param readVar - Reads a variable by shorthand path, or `undefined` when absent.
 * @param readNamed - Reads a zero-argument macro by name, or `undefined`.
 * @returns Text with every resolvable block replaced.
 */
export function evaluateScopedIf(
  text: string,
  resolve: (fragment: string) => string,
  readVar: (path: string, scope: 'local' | 'global') => unknown,
  readNamed: (name: string) => string | undefined,
): string {
  if (!text.includes('{{') || !/\{\{\s*#?\s*if\b/iu.test(text)) return text
  return evaluateIfParts(buildIfTree(text), resolve, readVar, readNamed)
}

/** Resolve a sequence of text and nested blocks, bottom-up. */
function evaluateIfParts(
  parts: readonly (string | IfNode)[],
  resolve: (fragment: string) => string,
  readVar: (path: string, scope: 'local' | 'global') => unknown,
  readNamed: (name: string) => string | undefined,
): string {
  let out = ''
  for (const part of parts) {
    out += typeof part === 'string' ? part : evaluateOneIfNode(part, resolve, readVar, readNamed)
  }
  return out
}

/** Resolve one node's condition, pick a branch, and expand only that branch. */
function evaluateOneIfNode(
  node: IfNode,
  resolve: (fragment: string) => string,
  readVar: (path: string, scope: 'local' | 'global') => unknown,
  readNamed: (name: string) => string | undefined,
): string {
  let inverted = false
  let condition = node.condition
  if (/^\s*!/u.test(condition)) {
    inverted = true
    condition = condition.replace(/^\s*!\s*/u, '')
  }
  // A nested macro in the condition resolves first, as ST's delayArgResolution does.
  condition = resolve(condition)

  // Variable shorthand: `.name` reads a local variable, `$name` a global one.
  const shorthand = /^\s*([.$])([A-Za-z][\w-]*)\s*$/u.exec(condition)
  let value: string
  if (shorthand !== null) {
    // Both shorthand groups are required by the pattern.
    /* v8 ignore next -- the required groups always capture */
    value = stringifyMacroValue(readVar(shorthand[2] ?? '', shorthand[1] === '$' ? 'global' : 'local'))
  } else {
    // A bare zero-argument macro name resolves to its value, as ST does for
    // `{{if description}}`. An unregistered name stays literal.
    const named = /^\s*([A-Za-z][\w-]*)\s*$/u.exec(condition)
    /* v8 ignore next -- the required group always captures */
    const resolvedName = named !== null ? readNamed(named[1] ?? '') : undefined
    value = resolvedName ?? condition
  }

  let falsy = isTavernFalsy(value)
  if (inverted) falsy = !falsy
  const chosen = falsy ? node.elseParts : node.thenParts
  if (chosen === undefined) return ''
  const resolved = evaluateIfParts(chosen, resolve, readVar, readNamed)
  return node.preserveWhitespace ? resolved : trimScopedContent(resolved)
}

function resolveVarExpr(expr: string, vars: Record<string, unknown>): unknown {
  const clean = expr.trim()
  const getvarMatch = /^getvar\(\s*['"]([^'"]+)['"]\s*\)$/u.exec(clean)
  if (getvarMatch !== null) {
    // The pattern requires the quoted path, so the group always captures.
    /* v8 ignore next -- the required group always captures */
    return getByPath(vars, getvarMatch[1] ?? '')
  }
  return getByPath(vars, clean)
}

function evalCondition(cond: string, vars: Record<string, unknown>): boolean {
  const eq = /^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/u.exec(cond.trim())
  if (eq === null) {
    const val = resolveVarExpr(cond, vars)
    return Boolean(val)
  }
  // Every comparison group is required by the pattern.
  /* v8 ignore next -- the required groups always capture */
  const left = resolveVarExpr(eq[1] ?? '', vars)
  /* v8 ignore next -- the required group always captures */
  const rightRaw = (eq[3] ?? '').trim()
  let right: unknown
  if ((rightRaw.startsWith("'") && rightRaw.endsWith("'")) || (rightRaw.startsWith('"') && rightRaw.endsWith('"'))) {
    right = rightRaw.slice(1, -1)
  } else if (rightRaw === 'true') right = true
  else if (rightRaw === 'false') right = false
  else if (rightRaw === 'null') right = null
  else if (/^-?\d+(?:\.\d+)?$/u.test(rightRaw)) right = Number(rightRaw)
  else right = resolveVarExpr(rightRaw, vars)

  switch (eq[2]) {
    case '===':
    case '==':
      return left === right
    case '!==':
    case '!=':
      return left !== right
    case '>':
      return Number(left) > Number(right)
    case '>=':
      return Number(left) >= Number(right)
    case '<':
      return Number(left) < Number(right)
    case '<=':
      return Number(left) <= Number(right)
    // The condition pattern captures exactly the eight operators the cases above
    // cover, so no other value reaches this arm.
    /* v8 ignore next -- the pattern's operator set matches the cases */
    default:
      return false
  }
}

/**
 * Evaluate a safe, eval-free Mini-EJS template subset (`<%= getvar('a.b') %>`,
 * `<% if (a.b >= 5) { %>...<% } %>`) commonly used inside prompt/card templates.
 *
 * @param text - Template text possibly containing `<% ... %>` tags.
 * @param vars - Current MVU variable tree.
 * @returns Rendered text with safe EJS expressions evaluated.
 */
export function evaluateMiniEjs(text: string, vars: Record<string, unknown> = {}): string {
  if (!text.includes('<%')) return text
  // Process simple balanced `if (...) { ... }` blocks from innermost or linear blocks cleanly.
  let out = text.replace(
    /<%\s*if\s*\(([^)]+)\)\s*\{\s*%>([\s\S]*?)(?:<%\s*\}\s*else\s*\{\s*%>([\s\S]*?))?<%\s*\}\s*%>/gu,
    (_, cond: string, thenBranch: string, elseBranch?: string) =>
      evalCondition(cond, vars) ? thenBranch : (elseBranch ?? ''),
  )
  out = out.replace(/<%[=-]\s*([\s\S]*?)\s*%>/gu, (_, expr: string) => {
    const val = resolveVarExpr(expr, vars)
    return stringifyMacroValue(val)
  })
  return out
}
