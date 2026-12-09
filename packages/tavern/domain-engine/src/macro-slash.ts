/**
 * Safe SillyTavern Macro expansion, Dice Roller, Mini-EJS subset evaluator
 * (no dynamic code execution / `eval`), and STscript pipe command runner.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/macro-slash
 */

import { DEFAULT_TAVERN_CONFIG } from './config.ts'
import { getByPath } from './mvu-engine.ts'
import type { MvuCommand } from './types.ts'

/** Outcome of rolling a dice expression (`XdY+/-Z`). */
export interface DiceRollResult {
  readonly expr: string
  readonly rolls: readonly number[]
  readonly mod: number
  readonly total: number
  readonly crit: 'critical_success' | 'critical_fail' | 'normal'
}

/**
 * Evaluate standard tabletop RPG dice syntax (`1d20+3`, `2d6-1`, `d100`).
 * @param rawExpr - Dice formula string.
 * @param config - Tunable dice bounds; omitted values keep the defaults.
 * @returns Individual die results, modifier, total sum, and critical marker.
 */
export function rollDiceExpr(
  rawExpr: string,
  config: { diceLimit: number; diceSidesLimit: number } = DEFAULT_TAVERN_CONFIG,
): DiceRollResult {
  const m = /^(\d*)d(\d+)([+-]\d+)?$/iu.exec(rawExpr.trim() || '1d20')
  if (m === null) throw new Error(`Invalid dice expression: ${rawExpr}`)
  const count = Math.min(config.diceLimit, Math.max(1, Number(m[1] || '1')))
  const sides = Math.min(config.diceSidesLimit, Math.max(2, Number(m[2])))
  const mod = Number(m[3] || '0')
  const rolls: number[] = []
  for (let i = 0; i < count; i++) {
    rolls.push(Math.floor(Math.random() * sides) + 1)
  }
  const sum = rolls.reduce((a, b) => a + b, 0) + mod
  const crit: DiceRollResult['crit'] = count === 1 && sides === 20
    ? (rolls[0] === 20 ? 'critical_success' : rolls[0] === 1 ? 'critical_fail' : 'normal')
    : 'normal'
  return { expr: `${count}d${sides}${mod === 0 ? '' : (mod > 0 ? `+${mod}` : String(mod))}`, rolls, mod, total: sum, crit }
}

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

/** One `{{if}}` block found by {@link findIfBlocks}. */
interface IfBlock {
  /** Index of the opening `{{` of `{{if …}}`. */
  readonly start: number
  /** Index just past the closing `}}` of `{{/if}}`. */
  readonly end: number
  /** Raw condition text between `{{if` and the closing braces of the opening tag. */
  readonly condition: string
  /** Raw then-branch text between the opening tag and `{{else}}` (or the closing tag). */
  readonly thenBranch: string
  /** Raw else-branch text, or `undefined` when the block has no `{{else}}`. */
  readonly elseBranch: string | undefined
  /** Whether the opening tag carried the `#` preserve-whitespace flag. */
  readonly preserveWhitespace: boolean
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
 * each candidate `{{` position is tested individually.
 * @param text - Text to search.
 * @param pattern - Anchored tag pattern.
 * @param from - Index to start searching from.
 * @returns The hit, or `null` when no occurrence follows.
 */
function findTag(text: string, pattern: RegExp, from: number): TagHit | null {
  let at = text.indexOf('{{', from)
  while (at >= 0) {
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
 * Find the index of the `}}` that closes a macro opened at `from`.
 *
 * A condition may nest macros — `{{if {{getvar::x}}}}` — so a plain
 * `indexOf('}}')` would stop at the inner macro's closing braces.
 * @param text - Text being scanned.
 * @param from - Index just past the opening tag's name.
 * @returns Index of the matching `}}`, or `-1` when the tag never closes.
 */
function findTagClose(text: string, from: number): number {
  let depth = 1
  let cursor = from
  for (;;) {
    const nextOpen = text.indexOf('{{', cursor)
    const nextClose = text.indexOf('}}', cursor)
    if (nextClose < 0) return -1
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth += 1
      cursor = nextOpen + 2
      continue
    }
    depth -= 1
    if (depth === 0) return nextClose
    cursor = nextClose + 2
  }
}

function findInnermostIfBlocks(text: string): readonly IfBlock[] {
  const blocks: IfBlock[] = []
  let searchFrom = 0
  for (;;) {
    const open = findTag(text, IF_OPEN, searchFrom)
    if (open === null) return blocks
    const start = open.at
    const afterName = open.end
    const tagEnd = findTagClose(text, afterName)
    if (tagEnd < 0) return blocks
    const condition = text.slice(afterName, tagEnd).trim()
    const bodyStart = tagEnd + 2
    const preserveWhitespace = /^\{\{\s*#/u.test(text.slice(start, start + 4))

    // Walk forward tracking depth so an inner {{if}} pairs with its own {{/if}}.
    let depth = 1
    let cursor = bodyStart
    let closeStart = -1
    let closeEnd = -1
    let elseStart = -1
    let elseEnd = -1
    let hasNested = false
    for (;;) {
      const nextOpen = findTag(text, IF_OPEN, cursor)
      const nextClose = findTag(text, IF_CLOSE, cursor)
      const nextElse = findTag(text, ELSE_TAG, cursor)
      const openAt = nextOpen?.at ?? -1
      const closeAt = nextClose?.at ?? -1
      const elseAt = nextElse?.at ?? -1

      // The earliest tag wins; `{{else}}` only counts at the block's own depth.
      const earliest = Math.min(
        openAt < 0 ? Infinity : openAt,
        closeAt < 0 ? Infinity : closeAt,
        elseAt < 0 ? Infinity : elseAt,
      )
      if (earliest === Infinity) break
      if (earliest === closeAt) {
        depth -= 1
        if (depth === 0) {
          closeStart = closeAt
          closeEnd = nextClose?.end ?? closeAt
          break
        }
        cursor = nextClose?.end ?? closeAt
        continue
      }
      if (earliest === openAt) {
        hasNested = true
        const nestedTagEnd = findTagClose(text, nextOpen?.end ?? openAt)
        if (nestedTagEnd < 0) break
        depth += 1
        cursor = nestedTagEnd + 2
        continue
      }
      if (depth === 1 && elseStart < 0) {
        elseStart = elseAt
        elseEnd = nextElse?.end ?? elseAt
      }
      cursor = nextElse?.end ?? elseAt
    }

    if (closeStart < 0) return blocks
    if (hasNested) {
      // Not innermost; continue scanning after the opening tag to find the inner one.
      searchFrom = bodyStart
      continue
    }
    const thenBranch = text.slice(bodyStart, elseStart >= 0 ? elseStart : closeStart)
    const elseBranch = elseStart >= 0 ? text.slice(elseEnd, closeStart) : undefined
    blocks.push({
      start,
      end: closeEnd,
      condition,
      thenBranch,
      elseBranch,
      preserveWhitespace,
    })
    searchFrom = closeEnd
  }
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
      baseIndent = /^[ \t]*/u.exec(line)?.[0].length ?? 0
      break
    }
  }
  if (baseIndent === 0) return body.trim()
  const dedented = lines.map((line) => {
    const lineIndent = /^[ \t]*/u.exec(line)?.[0].length ?? 0
    return lineIndent >= baseIndent ? line.slice(baseIndent) : line.trimStart()
  })
  return dedented.join('\n').trim()
}

/**
 * Evaluate `{{if cond}}…{{else}}…{{/if}}` blocks under SillyTavern semantics.
 *
 * The condition is resolved first and only the chosen branch is expanded, so a
 * macro in the unselected branch — `{{roll}}`, `{{random}}` — never runs. An
 * unbalanced block is left as written rather than silently dropped.
 * @param text - Template text possibly containing conditional blocks.
 * @param resolve - Expands a fragment with the caller's macro context.
 * @param readVar - Reads a variable by shorthand path, or `undefined` when absent.
 * @returns Text with every resolvable block replaced.
 */
export function evaluateScopedIf(
  text: string,
  resolve: (fragment: string) => string,
  readVar: (path: string, scope: 'local' | 'global') => unknown,
  readNamed: (name: string) => string | undefined,
): string {
  if (!text.includes('{{') || !/\{\{\s*#?\s*if\b/iu.test(text)) return text
  let out = text
  // Resolve from the inside out; each pass clears at least one block.
  for (let pass = 0; pass < 64; pass++) {
    const blocks = findInnermostIfBlocks(out)
    if (blocks.length === 0) return out
    let next = ''
    let cursor = 0
    for (const block of blocks) {
      next += out.slice(cursor, block.start)
      next += evaluateOneIfBlock(block, resolve, readVar, readNamed)
      cursor = block.end
    }
    next += out.slice(cursor)
    out = next
  }
  return out
}

/** Resolve one block's condition, pick a branch, and expand only that branch. */
function evaluateOneIfBlock(
  block: IfBlock,
  resolve: (fragment: string) => string,
  readVar: (path: string, scope: 'local' | 'global') => unknown,
  readNamed: (name: string) => string | undefined,
): string {
  let inverted = false
  let condition = block.condition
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
    value = stringifyMacroValue(readVar(shorthand[2] ?? '', shorthand[1] === '$' ? 'global' : 'local'))
  } else {
    // A bare zero-argument macro name resolves to its value, as ST does for
    // `{{if description}}`. An unregistered name stays literal.
    const named = /^\s*([A-Za-z][\w-]*)\s*$/u.exec(condition)
    const resolvedName = named !== null ? readNamed(named[1] ?? '') : undefined
    value = resolvedName ?? condition
  }

  let falsy = isTavernFalsy(value)
  if (inverted) falsy = !falsy
  const chosen = falsy ? block.elseBranch : block.thenBranch
  if (chosen === undefined) return ''
  const resolved = resolve(chosen)
  return block.preserveWhitespace ? resolved : trimScopedContent(resolved)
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
}

function stringifyMacroValue(val: unknown): string {
  if (val === undefined || val === null) return ''
  if (typeof val === 'string') return val
  if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') return String(val)
  return JSON.stringify(val)
}

function resolveVarExpr(expr: string, vars: Record<string, unknown>): unknown {
  const clean = expr.trim()
  const getvarMatch = /^getvar\(\s*['"]([^'"]+)['"]\s*\)$/u.exec(clean)
  if (getvarMatch !== null) return getByPath(vars, getvarMatch[1] ?? '')
  return getByPath(vars, clean)
}

function evalCondition(cond: string, vars: Record<string, unknown>): boolean {
  const eq = /^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/u.exec(cond.trim())
  if (eq === null) {
    const val = resolveVarExpr(cond, vars)
    return Boolean(val)
  }
  const left = resolveVarExpr(eq[1] ?? '', vars)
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

  // Scoped conditionals resolve first so only the chosen branch reaches the
  // substitution passes below; a macro in the unselected branch never runs.
  const expandFlat = (fragment: string): string => {
    let out = fragment
    out = out.replace(/\{\{char\}\}/giu, ctx.charName ?? 'Character')
    out = out.replace(/\{\{user\}\}/giu, ctx.userName ?? 'User')
    out = out.replace(/\{\{persona\}\}/giu, ctx.persona ?? '')
    out = out.replace(/\{\{scenario\}\}/giu, ctx.scenario ?? '')
    out = out.replace(/\{\{personality\}\}/giu, ctx.personality ?? '')
    out = out.replace(/\{\{description\}\}/giu, ctx.description ?? '')
    // Variable shorthands read a local (`.name`) or global (`$name`) variable, as
    // SillyTavern's `{{.myVar}}` / `{{$myGlobal}}` do.
    out = out.replace(/\{\{\s*\.([A-Za-z][\w-]*)\s*\}\}/gu, (_, path: string) => stringifyMacroValue(getByPath(vars, path)))
    out = out.replace(/\{\{\s*\$([A-Za-z][\w-]*)\s*\}\}/gu, (_, path: string) => stringifyMacroValue(getByPath(globalVars, path)))
    // `{{random}}` and `{{pick}}` accept either separator: `::` between items or a
    // comma list in one argument, as SillyTavern's list macros do.
    out = out.replace(/\{\{(?:random|pick)::([^}]+)\}\}/giu, (_, list: string) => {
      const items = (list.includes('::') ? list.split('::') : list.split(','))
        .map(s => s.trim())
        .filter(Boolean)
      return items.length > 0 ? (items[Math.floor(Math.random() * items.length)] ?? '') : ''
    })
    out = out.replace(/\{\{roll::([^}]+)\}\}/giu, (_, expr: string) => {
      try { return String(rollDiceExpr(expr).total) } catch { return expr }
    })
    out = out.replace(/\{\{getvar::([^}]+)\}\}/giu, (_, path: string) => {
      const v = getByPath(vars, path)
      return stringifyMacroValue(v)
    })
    out = out.replace(/\{\{getglobalvar::([^}]+)\}\}/giu, (_, path: string) => {
      const v = getByPath(globalVars, path)
      return stringifyMacroValue(v)
    })
    out = out.replace(/\{\{pipe\}\}/giu, ctx.pipe ?? '')
    out = out.replace(/\{\{date\}\}/giu, now.toISOString().slice(0, 10))
    out = out.replace(/\{\{time\}\}/giu, now.toTimeString().slice(0, 5))
    return out
  }

  // A bare macro name in a condition resolves to its context value, matching ST's
  // `{{if description}}`. An unknown name stays literal so a stray word in prose
  // does not silently become falsy.
  const readNamed = (name: string): string | undefined => {
    const key = name.toLowerCase()
    switch (key) {
      case 'char': return ctx.charName ?? 'Character'
      case 'user': return ctx.userName ?? 'User'
      case 'persona': return ctx.persona ?? ''
      case 'scenario': return ctx.scenario ?? ''
      case 'personality': return ctx.personality ?? ''
      case 'description': return ctx.description ?? ''
      default: return undefined
    }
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
      fragment => expandFlat(evaluateMiniEjs(fragment, vars)),
      readScopedVar,
      readNamed,
    )
    if (next === out) break
    out = next
  }
  return expandFlat(evaluateMiniEjs(out, vars))
}

/** Result of executing one STscript pipe slash command chain. */
export interface SlashCommandResult {
  readonly handled: boolean
  readonly output: string
  readonly pipe: string
  readonly systemNotice: string
  readonly varOps: readonly MvuCommand[]
  readonly triggers: readonly string[]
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
): SlashCommandResult {
  const raw = input.trim()
  if (!raw.startsWith('/')) {
    return { handled: false, output: raw, pipe: '', systemNotice: '', varOps: [], triggers: [] }
  }

  const parts = raw.split(/\s*\|\s*/u).filter(Boolean)
  const outputs: string[] = []
  const varOps: MvuCommand[] = []
  const triggers: string[] = []
  let systemNotice = ''
  let pipe = ''

  for (const part of parts) {
    const m = /^\/([a-zA-Z_-]+)(?:\s+([\s\S]*))?$/u.exec(part.trim())
    if (m === null) continue
    const cmd = (m[1] ?? '').toLowerCase()
    const arg = expandDynamicMacros((m[2] ?? '').trim(), { vars, pipe })

    if (cmd === 'roll' || cmd === 'dice') {
      const res = rollDiceExpr(arg || '1d20')
      const critTag = res.crit === 'critical_success' ? ' [CRITICAL]' : res.crit === 'critical_fail' ? ' [FUMBLE]' : ''
      pipe = String(res.total)
      outputs.push(`🎲 ${res.expr} = [${res.rolls.join(', ')}]${res.mod !== 0 ? (res.mod > 0 ? ` + ${res.mod}` : ` - ${Math.abs(res.mod)}`) : ''} -> **${res.total}**${critTag}`)
    } else if (cmd === 'setvar') {
      const kv = /^([^\s=]+)\s*=\s*([\s\S]+)$/u.exec(arg)
      if (kv !== null) {
        const key = kv[1] ?? ''
        const rawVal = (kv[2] ?? '').trim()
        const val = /^-?\d+(?:\.\d+)?$/u.test(rawVal) ? Number(rawVal) : rawVal
        varOps.push({ op: 'set', path: key, value: val })
        pipe = String(val)
        outputs.push(`${key} = ${String(val)}`)
      }
    } else if (cmd === 'addvar') {
      const kv = /^([^\s=]+)\s*=\s*(-?\d+(?:\.\d+)?)$/u.exec(arg)
      if (kv !== null) {
        const key = kv[1] ?? ''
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
    }
  }

  return {
    handled: outputs.length > 0 || varOps.length > 0 || triggers.length > 0 || pipe !== '',
    output: outputs.join('\n'),
    pipe,
    systemNotice,
    varOps,
    triggers,
  }
}
