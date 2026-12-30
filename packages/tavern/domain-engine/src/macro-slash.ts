/**
 * Safe SillyTavern Macro expansion, scoped `{{if}}` evaluator, Mini-EJS subset
 * evaluator (no dynamic code execution / `eval`), and STscript pipe command runner.
 *
 * Macro definitions live in {@link ./macro-registry.ts}; this module owns the
 * template scanning, scope resolution, and expansion order.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/macro-slash
 */

import { indexOfTagClose as findTagClose } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { getByPath } from './mvu-engine.ts'
import { escapeRegExpLiteral } from './regex-engine.ts'
import {
  evaluateVariableExpression,
  getMacro,
  parseVariableExpression,
  rollDiceExpr,
  stringifyMacroValue,
  type MacroRuntime,
} from './macro-registry.ts'
import type { MvuCommand } from './types.ts'

export { rollDiceExpr, stringifyMacroValue, compareMacroValues } from './macro-registry.ts'
export type { DiceRollResult, MacroHandler, MacroRuntime, VariableExpression } from './macro-registry.ts'
export {
  evaluateVariableExpression,
  getMacro,
  hasMacro,
  listMacroNames,
  parseVariableExpression,
  registerMacro,
} from './macro-registry.ts'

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

/** One `{{if}}` block and the blocks nested directly inside it. */
/** One `{{if}}` block and the blocks nested directly inside it. */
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
 * Find the next occurrence of an anchored tag pattern at or after `from`.
 *
 * `RegExp.exec` with `^` only matches the start of the string it is given, so
 * each candidate `{{` position is tested individually. An escaped opener
 * (`\{{`) is literal text and never starts a block, the same rule the flat macro
 * scanner follows; without it a prompt could not show a conditional example
 * without the example resolving.
 * @param text - Text to search.
 * @param pattern - Anchored tag pattern.
 * @param from - Index to start searching from.
 * @returns The hit, or `null` when no occurrence follows.
 */
function findTag(text: string, pattern: RegExp, from: number): TagHit | null {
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

/** Options supplied during dynamic macro & Mini-EJS expansion. */
export interface MacroExpansionContext {
  readonly charName?: string | undefined
  readonly userName?: string | undefined
  readonly persona?: string | undefined
  readonly scenario?: string | undefined
  readonly personality?: string | undefined
  readonly description?: string | undefined
  readonly vars?: Record<string, unknown> | undefined
  readonly globalVars?: Record<string, unknown> | undefined
  readonly pipe?: string | undefined
  readonly now?: Date | undefined
  /** Collects the variable mutations this expansion produces. */
  readonly varOps?: MvuCommand[] | undefined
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

/** One macro call located in a template. */
interface MacroCall {
  /** Index of the opening `{{`. */
  readonly start: number
  /** Index just past the closing `}}`. */
  readonly end: number
  /** Macro name as written. */
  readonly name: string
  /** Raw argument text, `::`-separated; empty for a zero-argument macro. */
  readonly rawArgs: string
  /** Scoped body, or `undefined` when the call is not scoped. */
  readonly body?: string
}

/** Match a macro name at the very start of a slice. */
const MACRO_NAME = /^(?:\/\/|[A-Za-z][\w-]*)/u
/** Match a variable-shorthand prefix at the very start of a slice. */
const SHORTHAND_PREFIX = /^[.$]/u

/**
 * Locate the next macro call at or after `from`.
 *
 * Unknown names are still returned so the caller can decide whether to keep them
 * literal. An opener that never closes is skipped rather than ending the scan:
 * one malformed `{{` in a card must not stop every well-formed macro after it
 * from expanding.
 * @param text - Template text.
 * @param from - Index to start scanning from.
 * @returns The call, or `null` when no further macro opener follows.
 */
function findMacroCall(text: string, from: number): MacroCall | null {
  let start = text.indexOf('{{', from)
  while (start >= 0) {
    // An escaped opener (`\{{`) is literal text, not a macro: the backslash keeps
    // the scanner from treating it as a call, and the post-processor strips it.
    if (start > 0 && text[start - 1] === '\\') {
      start = text.indexOf('{{', start + 1)
      continue
    }
    const inner = text.slice(start + 2)
    const nameMatch = MACRO_NAME.exec(inner)
    const isShorthand = SHORTHAND_PREFIX.test(inner)
    if (nameMatch !== null || isShorthand) {
      const afterName = nameMatch !== null ? start + 2 + nameMatch[0].length : start + 2
      const close = findTagClose(text, afterName)
      if (close >= 0) {
        return {
          start,
          end: close + 2,
          name: nameMatch !== null ? nameMatch[0] : '',
          rawArgs: text.slice(afterName, close).trim(),
        }
      }
      // Unbalanced from here; look for a later opener instead of giving up.
      start = text.indexOf('{{', start + 1)
      continue
    }
    start = text.indexOf('{{', start + 1)
  }
  return null
}

/**
 * Split a macro's raw argument text into positional arguments.
 *
 * `::` separates arguments; a single `:` is the legacy form SillyTavern still
 * accepts. Whitespace around each argument is dropped.
 * @param rawArgs - Text between the macro name and the closing braces.
 * @returns Positional arguments; empty for a zero-argument call.
 */
function splitMacroArgs(rawArgs: string): readonly string[] {
  if (rawArgs === '') return []
  const withoutSeparator = rawArgs.startsWith('::')
    ? rawArgs.slice(2)
    : rawArgs.startsWith(':')
      ? rawArgs.slice(1)
      : rawArgs
  return withoutSeparator.split('::').map(arg => arg.trim())
}

/**
 * Restore escaped braces after expansion.
 *
 * `\{\{` never matches the macro opener, so it survives the scanner as plain
 * text; the backslashes are removed only afterwards, as SillyTavern's
 * `core:unescape-braces` post-processor does. This is how a prompt teaches the
 * model macro syntax without the example resolving on every assembly.
 * @param text - Expanded text still carrying backslash-escaped braces.
 * @returns Text with each `\{` and `\}` reduced to the bare brace.
 */
export function unescapeBraces(text: string): string {
  return text.replace(/\\([{}])/gu, '$1')
}

/**
 * Expand SillyTavern `{{...}}` dynamic macros, scoped `{{if}}` blocks, and safe
 * Mini-EJS blocks.
 * @param text - Source prompt or command string.
 * @param ctx - Character metadata, MVU variables, global variables, and pipe state.
 * @returns Interpolated text.
 */
export function expandDynamicMacros(text: string, ctx: MacroExpansionContext = {}): string {
  if (!text) return ''
  const vars = ctx.vars ?? {}
  const globalVars = ctx.globalVars ?? {}
  const now = ctx.now ?? new Date()
  const varOps = ctx.varOps ?? []

  const runtime: MacroRuntime = {
    vars,
    globalVars,
    charName: ctx.charName ?? 'Character',
    userName: ctx.userName ?? 'User',
    persona: ctx.persona ?? '',
    scenario: ctx.scenario ?? '',
    personality: ctx.personality ?? '',
    description: ctx.description ?? '',
    pipe: ctx.pipe ?? '',
    now,
    varOps,
    resolve: fragment => expandFlat(fragment),
  }

  // One pass over a fragment, dispatching each call to its registered handler.
  // Arguments resolve innermost-first because a nested macro's braces close before
  // the outer tag's do.
  function expandFlat(fragment: string): string {
    let out = ''
    let cursor = 0
    for (;;) {
      const call = findMacroCall(fragment, cursor)
      if (call === null) return out + fragment.slice(cursor)

      // A variable shorthand carries its operator in the raw text, not as a name.
      if (call.name === '') {
        const expression = parseVariableExpression(fragment.slice(call.start + 2, call.end - 2).trim())
        if (expression === null) {
          out += fragment.slice(cursor, call.end)
          cursor = call.end
          continue
        }
        out += fragment.slice(cursor, call.start) + evaluateVariableExpression(expression, runtime)
        cursor = call.end
        continue
      }

      const handler = getMacro(call.name)
      if (handler === undefined) {
        // Unknown macro: keep the syntax, as SillyTavern's resolveMacro does.
        out += fragment.slice(cursor, call.end)
        cursor = call.end
        continue
      }

      // A scoped macro takes everything up to its closing tag as its last argument.
      let scopedBody: string | undefined
      let callEnd = call.end
      if (handler.scoped === true) {
        // SillyTavern closes a scoped comment with `{{///}}`, which the generic
        // `{{/name}}` pattern cannot express for a name made of slashes.
        // The comment macro is the only scoped handler registered, so the
        // generic form has no current caller.
        /* v8 ignore next -- no registered scoped macro uses the generic close */
        const closePattern = call.name === '//'
          ? /^\{\{\s*\/\/\/\s*\}\}/iu
          : new RegExp(`^\\{\\{\\s*\\/\\s*${escapeRegExpLiteral(call.name)}\\s*\\}\\}`, 'iu')
        const closeHit = findTag(fragment, closePattern, call.end)
        if (closeHit !== null) {
          scopedBody = fragment.slice(call.end, closeHit.at)
          callEnd = closeHit.end
        }
      }

      const rawArgs = splitMacroArgs(call.rawArgs)
      const withBody = scopedBody !== undefined ? [...rawArgs, scopedBody] : rawArgs
      const args = handler.delayArgs === true
        ? withBody
        : withBody.map(arg => expandFlat(arg))
      out += fragment.slice(cursor, call.start) + handler.execute(args, runtime, withBody)
      cursor = callEnd
    }
  }

  // A bare macro name in a condition resolves to its context value, matching ST's
  // `{{if description}}`. An unknown name stays literal so a stray word in prose
  // does not silently become falsy.
  const readNamed = (name: string): string | undefined => {
    const handler = getMacro(name)
    if (handler === undefined || handler.minArgs > 0) return undefined
    return handler.execute([], runtime)
  }

  const readScopedVar = (path: string, scope: 'local' | 'global'): unknown =>
    getByPath(scope === 'global' ? globalVars : vars, path)

  // The condition and the chosen branch both expand, so each call re-runs the
  // flat passes; scoping keeps the unselected branch out of them.
  let out = evaluateScopedIf(
    text,
    fragment => expandFlat(evaluateMiniEjs(fragment, vars)),
    readScopedVar,
    readNamed,
  )
  // A `{{#if}}` block may itself sit inside a branch; keep resolving until stable.
  for (let pass = 0; pass < 8 && /\{\{\s*#?\s*if\b/iu.test(out); pass++) {
    const next = evaluateScopedIf(
      out,
      // Every surviving if-pattern is escaped, unpaired, or a stray close, so the
      // tree builder reproduces it verbatim and this resolver has no node to
      // expand; a resolvable block never survives the first pass.
      /* v8 ignore next -- no surviving pattern yields a node to resolve */
      fragment => expandFlat(evaluateMiniEjs(fragment, vars)),
      readScopedVar,
      readNamed,
    )
    /* v8 ignore next -- no surviving pattern resolves to different text */
    if (next === out) break
    /* v8 ignore next -- the equality guard always breaks first */
    out = next
  }
  return unescapeBraces(expandFlat(evaluateMiniEjs(out, vars)))
}

/** Result of executing one STscript pipe slash command chain. */
export interface SlashCommandResult {
  readonly handled: boolean
  readonly output: string
  readonly pipe: string
  readonly systemNotice: string
  readonly varOps: readonly MvuCommand[]
  readonly triggers: readonly string[]
  readonly authorsNotePatch?: {
    readonly content?: string | undefined
    readonly enabled?: boolean | undefined
    readonly depth?: number | undefined
    readonly interval?: number | undefined
    readonly role?: 'system' | 'user' | 'assistant' | undefined
  } | undefined
  readonly groupAction?: {
    readonly kind: 'speak' | 'mute' | 'unmute'
    readonly target: string
  } | undefined
}

/**
 * Execute SillyTavern STscript slash commands chained with `|` and `{{pipe}}`.
 * @param input - Slash command line starting with `/`.
 * @param vars - Current MVU variables snapshot.
 * @returns Execution output, produced variable operations, and trigger directives.
 */
export function executeSlashCommand(
  input: string,
  vars: Record<string, unknown> = {},
  macroCtx?: Pick<MacroExpansionContext, 'charName' | 'userName'>,
): SlashCommandResult {
  const raw = input.trim()
  if (!raw.startsWith('/')) {
    return { handled: false, output: raw, pipe: '', systemNotice: '', varOps: [], triggers: [] }
  }

  const parts = raw.split(/\s*\|\s*/u).filter(Boolean)
  const outputs: string[] = []
  const varOps: MvuCommand[] = []
  const triggers: string[] = []
  let authorsNotePatch: {
    content?: string
    enabled?: boolean
    depth?: number
    interval?: number
    role?: 'system' | 'user' | 'assistant'
  } | undefined
  let groupAction: { readonly kind: 'speak' | 'mute' | 'unmute'; readonly target: string } | undefined
  let systemNotice = ''
  let pipe = ''

  for (const part of parts) {
    const m = /^\/([a-zA-Z_-]+)(?:\s+([\s\S]*))?$/u.exec(part.trim())
    if (m === null) continue
    // The command pattern requires the name group.
    /* v8 ignore next -- the required group always captures */
    const cmd = (m[1] ?? '').toLowerCase()
    // A bare command such as `/echo` leaves the argument group absent.
    const rawArg = (m[2] ?? '').trim()
    // `/an` stores a live prompt template that is expanded dynamically on every
    // turn (including Group Cast `{{char}}` rotation); only interpolate `{{pipe}}`
    // so `{{char}}`, `{{user}}`, and `{{getvar::...}}` are preserved verbatim.
    const arg = (cmd === 'an' || cmd === 'authorsnote' || cmd === 'note')
      ? rawArg.replace(/\{\{\s*pipe\s*\}\}/giu, () => pipe)
      : expandDynamicMacros(rawArg, {
        vars,
        pipe,
        ...(macroCtx?.charName !== undefined ? { charName: macroCtx.charName } : {}),
        ...(macroCtx?.userName !== undefined ? { userName: macroCtx.userName } : {}),
      })

    if (cmd === 'roll' || cmd === 'dice') {
      const res = rollDiceExpr(arg || '1d20')
      const critTag = res.crit === 'critical_success' ? ' [CRITICAL]' : res.crit === 'critical_fail' ? ' [FUMBLE]' : ''
      pipe = String(res.total)
      const modifier = res.mod === 0 ? '' : ` ${res.mod > 0 ? '+' : '-'} ${Math.abs(res.mod)}`
      outputs.push(`🎲 ${res.expr} = [${res.rolls.join(', ')}]${modifier} -> **${res.total}**${critTag}`)
    } else if (cmd === 'setvar') {
      const kv = /^([^\s=]+)\s*=\s*([\s\S]+)$/u.exec(arg)
      if (kv !== null) {
        // Both groups are required by the pattern.
        /* v8 ignore next -- the required group always captures */
        const key = kv[1] ?? ''
        /* v8 ignore next -- the required group always captures */
        const rawVal = (kv[2] ?? '').trim()
        const val = /^-?\d+(?:\.\d+)?$/u.test(rawVal) ? Number(rawVal) : rawVal
        varOps.push({ op: 'set', path: key, value: val })
        pipe = String(val)
        outputs.push(`${key} = ${String(val)}`)
      }
    } else if (cmd === 'addvar') {
      const kv = /^([^\s=]+)\s*=\s*(-?\d+(?:\.\d+)?)$/u.exec(arg)
      if (kv !== null) {
        /* v8 ignore next -- the required group always captures */
        const key = kv[1] ?? ''
        /* v8 ignore next -- the required group always captures */
        const numText = kv[2] ?? '0'
        varOps.push({ op: 'add', path: key, value: Number(numText) })
        pipe = numText
        outputs.push(`${key} += ${numText}`)
      }
    } else if (cmd === 'delvar') {
      if (arg) {
        varOps.push({ op: 'remove', path: arg })
        outputs.push(`Removed ${arg}`)
      }
    } else if (cmd === 'getvar') {
      const v = getByPath(vars, arg)
      pipe = stringifyMacroValue(v)
      outputs.push(`${arg} = ${v === undefined ? 'undefined' : JSON.stringify(v)}`)
    } else if (cmd === 'pass') {
      pipe = arg
    } else if (cmd === 'len') {
      pipe = String(arg.length)
      outputs.push(pipe)
    } else if (cmd === 'echo') {
      pipe = arg
      outputs.push(arg)
    } else if (cmd === 'sys') {
      systemNotice = arg
      pipe = arg
      outputs.push(`[System] ${systemNotice}`)
    } else if (cmd === 'trigger') {
      triggers.push(arg || 'next')
      outputs.push(`Trigger: ${arg || 'next'}`)
    } else if (cmd === 'an' || cmd === 'authorsnote' || cmd === 'note') {
      const lowered = arg.toLowerCase()
      const nextPatch = authorsNotePatch ?? {}
      if (lowered === 'off' || lowered === 'disable') {
        nextPatch.enabled = false
        authorsNotePatch = nextPatch
        outputs.push('Author\'s Note disabled')
      } else if (lowered === 'on' || lowered === 'enable') {
        nextPatch.enabled = true
        authorsNotePatch = nextPatch
        outputs.push('Author\'s Note enabled')
      } else if (lowered === 'clear') {
        nextPatch.content = ''
        nextPatch.enabled = false
        authorsNotePatch = nextPatch
        outputs.push('Author\'s Note cleared')
      } else if (/^depth\s*=\s*(\d+)$/iu.test(arg)) {
        const d = Number(/^depth\s*=\s*(\d+)$/iu.exec(arg)?.[1] ?? 4)
        nextPatch.depth = Math.max(0, Math.min(100, d))
        authorsNotePatch = nextPatch
        outputs.push(`Author's Note depth = ${String(nextPatch.depth)}`)
      } else if (/^interval\s*=\s*(\d+)$/iu.test(arg)) {
        const iv = Number(/^interval\s*=\s*(\d+)$/iu.exec(arg)?.[1] ?? 1)
        nextPatch.interval = Math.max(1, Math.min(50, iv))
        authorsNotePatch = nextPatch
        outputs.push(`Author's Note interval = ${String(nextPatch.interval)}`)
      } else if (/^role\s*=\s*(system|user|assistant)$/iu.test(arg)) {
        const r = (/^role\s*=\s*(system|user|assistant)$/iu.exec(arg)?.[1] ?? 'system').toLowerCase()
        if (r === 'system' || r === 'user' || r === 'assistant') {
          nextPatch.role = r
          authorsNotePatch = nextPatch
          outputs.push(`Author's Note role = ${r}`)
        }
      } else if (arg) {
        nextPatch.content = arg
        nextPatch.enabled = true
        authorsNotePatch = nextPatch
        pipe = arg
        outputs.push(`Author's Note updated (${String(arg.length)} chars)`)
      }
    } else if (cmd === 'speak' || cmd === 'mute' || cmd === 'unmute') {
      if (arg) {
        groupAction = { kind: cmd, target: arg }
        pipe = arg
        outputs.push(`Group ${cmd}: ${arg}`)
      }
    }
  }

  return {
    handled: outputs.length > 0
      || varOps.length > 0
      || triggers.length > 0
      || authorsNotePatch !== undefined
      || groupAction !== undefined
      || pipe !== '',
    output: outputs.join('\n'),
    pipe,
    systemNotice,
    varOps,
    triggers,
    ...(authorsNotePatch !== undefined ? { authorsNotePatch } : {}),
    ...(groupAction !== undefined ? { groupAction } : {}),
  }
}
