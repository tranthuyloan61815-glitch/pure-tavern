/**
 * 负责宏扫描、作用域解析、展开顺序和 STscript 管道命令；条件块与 Mini-EJS 由模板模块求值。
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
import { evaluateMiniEjs, evaluateScopedIf, findTag } from './macro-templates.ts'
import type { MvuCommand } from './types.ts'

export { evaluateMiniEjs, evaluateScopedIf, isTavernFalsy } from './macro-templates.ts'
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
