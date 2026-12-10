/**
 * SillyTavern-compatible macro registry.
 *
 * Every macro Pure Tavern evaluates is one {@link MacroHandler} entry here, so
 * adding a macro is writing a handler rather than extending a substitution chain.
 * Names match case-insensitively, as SillyTavern does.
 *
 * This module owns the primitives the handlers need — dice evaluation, value
 * stringification, and comparison — so `macro-slash.ts` can import the registry
 * without a cycle.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/macro-registry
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

/** Coerce a resolved value to the text a macro emits. */
export function stringifyMacroValue(val: unknown): string {
  if (val === undefined || val === null) return ''
  if (typeof val === 'string') return val
  if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') return String(val)
  return JSON.stringify(val)
}

/** Parse a value the way ST's numeric comparison macros do. */
function asNumber(value: unknown): number {
  if (typeof value === 'number') return value
  return Number(String(value).trim())
}

/** Whether a variable read counts as "not present" for ST's `==` comparison. */
function isAbsent(value: unknown): boolean {
  return value === undefined || value === null || value === ''
}

/**
 * Compare two values the way ST's variable comparison macros do.
 *
 * `==` and `!=` compare as strings and treat an absent variable, `null`, and the
 * empty string as the same value. The ordering operators compare numerically.
 * @param operator - One of `==`, `!=`, `>`, `>=`, `<`, `<=`.
 * @param left - Left operand, already resolved.
 * @param right - Right operand, already resolved.
 * @returns Whether the comparison holds.
 */
export function compareMacroValues(operator: string, left: unknown, right: unknown): boolean {
  switch (operator) {
    case '==':
      return isAbsent(left) && isAbsent(right) ? true : stringifyMacroValue(left) === stringifyMacroValue(right)
    case '!=':
      return isAbsent(left) && isAbsent(right) ? false : stringifyMacroValue(left) !== stringifyMacroValue(right)
    case '>':
      return asNumber(left) > asNumber(right)
    case '>=':
      return asNumber(left) >= asNumber(right)
    case '<':
      return asNumber(left) < asNumber(right)
    case '<=':
      return asNumber(left) <= asNumber(right)
    default:
      return false
  }
}

/** Read-only view of the state a macro may read while expanding. */
export interface MacroRuntime {
  /** Session-scoped MVU variable tree. */
  readonly vars: Readonly<Record<string, unknown>>
  /** Cross-session variable tree. */
  readonly globalVars: Readonly<Record<string, unknown>>
  /** Active character name. */
  readonly charName: string
  /** Active player name. */
  readonly userName: string
  /** Player persona text. */
  readonly persona: string
  /** Scenario text. */
  readonly scenario: string
  /** Character personality text. */
  readonly personality: string
  /** Character description text. */
  readonly description: string
  /** Value piped in from a previous slash command. */
  readonly pipe: string
  /** Clock used by the date and time macros. */
  readonly now: Date
  /** Variable mutations this run produced, for the caller to commit. */
  readonly varOps: MvuCommand[]
  /** Expand a fragment with the same runtime, for delayed argument resolution. */
  resolve(fragment: string): string
}

/** One registered macro. */
export interface MacroHandler {
  /** Canonical lowercase name. */
  readonly name: string
  /** Whether the macro takes at least one argument. */
  readonly minArgs: number
  /** Whether `{{name}}body{{/name}}` scopes the body as the last argument. */
  readonly scoped?: boolean
  /** Whether arguments arrive unresolved so the handler chooses which to expand. */
  readonly delayArgs?: boolean
  /**
   * Expand one call.
   * @param args - Positional arguments, already resolved unless `delayArgs` is set.
   * @param runtime - State the macro may read and mutate.
   * @param rawArgs - Unresolved argument text; present when `delayArgs` is set.
   * @returns The macro's output.
   */
  execute(args: readonly string[], runtime: MacroRuntime, rawArgs?: readonly string[]): string
}

/** Registry of every macro Pure Tavern evaluates, keyed by lowercase name. */
const HANDLERS = new Map<string, MacroHandler>()

/**
 * Register one macro, replacing any earlier entry with the same name.
 * @param handler - The handler to register.
 */
export function registerMacro(handler: MacroHandler): void {
  HANDLERS.set(handler.name.toLowerCase(), handler)
}

/**
 * Look up a macro by name, case-insensitively.
 * @param name - Macro name as written in the template.
 * @returns The handler, or `undefined` when the macro is not registered.
 */
export function getMacro(name: string): MacroHandler | undefined {
  return HANDLERS.get(name.toLowerCase())
}

/** Whether a macro name is registered. */
export function hasMacro(name: string): boolean {
  return HANDLERS.has(name.toLowerCase())
}

/** Every registered macro name, sorted. */
export function listMacroNames(): readonly string[] {
  return [...HANDLERS.keys()].sort()
}

/** Register one zero-argument macro that reads a runtime field. */
function registerFieldMacro(name: string, read: (runtime: MacroRuntime) => string): void {
  registerMacro({ name, minArgs: 0, execute: (_args, runtime) => read(runtime) })
}

/** Register one macro that reads a variable by path. */
function registerVariableMacro(name: string, scope: 'local' | 'global'): void {
  registerMacro({
    name,
    minArgs: 1,
    execute: (args, runtime) =>
      stringifyMacroValue(getByPath(scope === 'global' ? runtime.globalVars : runtime.vars, (args[0] ?? '').trim())),
  })
}

/** Split a list-macro argument into items, honouring `::` and comma forms. */
export function splitListArgument(list: string): readonly string[] {
  return (list.includes('::') ? list.split('::') : list.split(','))
    .map(item => item.trim())
    .filter(Boolean)
}

/** Largest run of spaces or newlines one `{{space}}` / `{{newline}}` call emits. */
const MAX_REPEAT_COUNT = 4096

/**
 * Parse a positive integer argument, falling back to `fallback` and capped.
 *
 * The cap keeps one macro call from filling a prompt: `{{space::99999999}}` would
 * otherwise emit that many characters before any other text is reached.
 * @param raw - Raw argument text.
 * @param fallback - Count used when the argument is absent or not a positive number.
 * @returns A count between 1 and {@link MAX_REPEAT_COUNT}.
 */
function positiveCount(raw: string | undefined, fallback: number): number {
  const parsed = Number((raw ?? '').trim())
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  // Floor first, then clamp from below: `0.5` floors to 0, which the contract
  // excludes, so a fractional argument still yields one unit.
  return Math.max(1, Math.min(MAX_REPEAT_COUNT, Math.floor(parsed)))
}

/** One parsed variable-shorthand expression. */
export interface VariableExpression {
  /** `.` for a local variable, `$` for a global one. */
  readonly scope: 'local' | 'global'
  /** Variable name. */
  readonly name: string
  /** Operator, or `undefined` for a plain read. */
  readonly operator?: string
  /** Raw right-hand operand; empty for `++` and `--`. */
  readonly operand: string
}

/**
 * Parse a variable-shorthand expression such as `.name`, `$flag`, `.counter++`,
 * or `.score += 10`.
 *
 * Longer operators are matched before their prefixes so `||=` wins over `||` and
 * `??=` over `??`. A name must start with a letter and must not end with `-` or
 * `_`, as SillyTavern requires.
 * @param inner - Text between the braces, already trimmed.
 * @returns The expression, or `null` when the text is not a shorthand.
 */
/** Scope prefix, then the variable name. */
const VARIABLE_HEAD = /^([.$])\s*([A-Za-z][\w-]*[\w]|[A-Za-z])\s*/u
/** Comparison, logical, and assignment operators, longest first. */
// The set is SillyTavern's own, from the Operators block in MacroLexer.js:
// `++ -- ??= ?? ||= || -= == != >= > <= < += =`. `&&=` and a bare `|` are not
// in it, so including them here made `{{.a &&= 5}}` parse and then silently
// emit nothing; left out, it stays literal as it does upstream.
const VARIABLE_OPERATOR = /(\|\|=|&&=|\?\?=|\|\||\?\?|==|!=|>=|<=|\+\+|--|\+=|-=|\||=|>|<)/u
const SUPPORTED_VARIABLE_OPERATOR = /^(?:\|\|=|\?\?=|\|\||\?\?|==|!=|>=|<=|\+\+|--|\+=|-=|=|>|<)$/u
/** Everything a variable shorthand may carry after its operator. */
const VARIABLE_OPERAND = /([\s\S]*)$/u

export function parseVariableExpression(inner: string): VariableExpression | null {
  const head = VARIABLE_HEAD.exec(inner)
  if (head === null) return null
  const scope = head[1] === '$' ? 'global' : 'local'
  // Both capture groups are required by the head pattern.
  /* v8 ignore next -- the required name group always captures */
  const name = head[2] ?? ''
  const rest = inner.slice(head[0].length)
  if (rest === '') return { scope, name, operand: '' }
  const operatorMatch = VARIABLE_OPERATOR.exec(rest)
  if (operatorMatch === null || operatorMatch.index !== 0) return null
  // A shorthand carrying an operator SillyTavern does not define stays literal.
  if (!SUPPORTED_VARIABLE_OPERATOR.test(operatorMatch[0])) return null
  // The operand pattern's group spans the whole remainder, so it always captures.
  /* v8 ignore next -- the `[\s\S]*` group always captures */
  const operand = VARIABLE_OPERAND.exec(rest.slice(operatorMatch[0].length))?.[1] ?? ''
  return { scope, name, operator: operatorMatch[0], operand: operand.trim() }
}

/**
 * Evaluate one variable-shorthand expression.
 *
 * `||` and `??` resolve their fallback lazily, so `{{.name || {{roll::1d20}}}}`
 * does not roll when `name` is truthy. Mutations append to `runtime.varOps`
 * rather than editing the tree, so the caller commits them as session events.
 * @param expression - The parsed expression.
 * @param runtime - State to read and append mutations to.
 * @returns The macro's output text.
 */
export function evaluateVariableExpression(expression: VariableExpression, runtime: MacroRuntime): string {
  const source = expression.scope === 'global' ? runtime.globalVars : runtime.vars
  const current = getByPath(source, expression.name)
  const resolveOperand = (): string => runtime.resolve(expression.operand)

  // A mutation is an MVU command against the session's own variable tree. Pure
  // Tavern has no cross-session global store to commit into, so writing through
  // the `$` shorthand would silently land in the local tree and change what the
  // next read of `$name` returns. Reads and comparisons still work.
  const mutates = expression.operator === '=' || expression.operator === '++'
    || expression.operator === '--' || expression.operator === '+=' || expression.operator === '-='
    || expression.operator === '||=' || expression.operator === '??='
  if (mutates && expression.scope === 'global') return ''

  switch (expression.operator) {
    case undefined:
      return stringifyMacroValue(current)
    case '=':
      runtime.varOps.push({ op: 'set', path: expression.name, value: coerceOperand(resolveOperand()) })
      return ''
    case '++': {
      const next = toNumber(current) + 1
      runtime.varOps.push({ op: 'set', path: expression.name, value: next })
      return String(next)
    }
    case '--': {
      const next = toNumber(current) - 1
      runtime.varOps.push({ op: 'set', path: expression.name, value: next })
      return String(next)
    }
    case '+=': {
      const operand = resolveOperand()
      const numeric = Number(operand)
      const bothNumeric = Number.isFinite(numeric) && typeof current === 'number'
      const next = bothNumeric ? current + numeric : stringifyMacroValue(current) + operand
      runtime.varOps.push({ op: 'set', path: expression.name, value: next })
      return ''
    }
    case '-=': {
      const numeric = Number(resolveOperand())
      if (!Number.isFinite(numeric)) {
        // SillyTavern warns and leaves the variable unchanged for a non-numeric operand.
        return ''
      }
      runtime.varOps.push({ op: 'set', path: expression.name, value: toNumber(current) - numeric })
      return ''
    }
    case '||': {
      // Lazy: the fallback only resolves when the variable is falsy.
      if (isTavernFalsyValue(current)) return resolveOperand()
      return stringifyMacroValue(current)
    }
    case '??': {
      // Lazy: the fallback only resolves when the variable does not exist.
      if (current === undefined || current === null) return resolveOperand()
      return stringifyMacroValue(current)
    }
    case '||=': {
      if (isTavernFalsyValue(current)) {
        const operand = coerceOperand(resolveOperand())
        runtime.varOps.push({ op: 'set', path: expression.name, value: operand })
        return stringifyMacroValue(operand)
      }
      return stringifyMacroValue(current)
    }
    case '??=': {
      if (current === undefined || current === null) {
        const operand = coerceOperand(resolveOperand())
        runtime.varOps.push({ op: 'set', path: expression.name, value: operand })
        return stringifyMacroValue(operand)
      }
      return stringifyMacroValue(current)
    }
    case '==':
    case '!=':
    case '>':
    case '>=':
    case '<':
    case '<=':
      return compareMacroValues(expression.operator, current, coerceOperand(resolveOperand()))
        ? 'true'
        : 'false'
    default:
      return ''
  }
}

/** Coerce operand text to a number when it reads as one, as ST's assignments do. */
function coerceOperand(text: string): string | number {
  const trimmed = text.trim()
  return /^-?\d+(?:\.\d+)?$/u.test(trimmed) ? Number(trimmed) : trimmed
}

/** Read a variable as a number, treating a missing or non-numeric value as zero. */
function toNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(String(value).trim())
  return Number.isFinite(parsed) ? parsed : 0
}

/** Whether a variable value counts as falsy for ST's `||` and `||=` operators. */
function isTavernFalsyValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  const text = stringifyMacroValue(value).trim().toLowerCase()
  return text === '' || text === 'false' || text === '0' || text === 'off'
}

registerFieldMacro('char', r => r.charName)
registerFieldMacro('user', r => r.userName)
registerFieldMacro('persona', r => r.persona)
registerFieldMacro('scenario', r => r.scenario)
registerFieldMacro('personality', r => r.personality)
registerFieldMacro('description', r => r.description)
registerFieldMacro('pipe', r => r.pipe)
/** Format a Date as `YYYY-MM-DD` in the local time zone. */
function localDate(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${String(now.getFullYear())}-${month}-${day}`
}

// Both use the local time zone: `toISOString()` would report a UTC date, which
// reads a day early for a player east of Greenwich late at night.
registerFieldMacro('date', r => localDate(r.now))
registerFieldMacro('time', r => r.now.toTimeString().slice(0, 5))
registerFieldMacro('noop', () => '')
registerVariableMacro('getvar', 'local')
registerVariableMacro('getglobalvar', 'global')

/**
 * Register one macro that mutates a local variable through an MVU command.
 *
 * SillyTavern's `setvar` family writes `ctx.variables.local` in place; here the
 * change becomes an MVU command so the caller commits it as a session event.
 * @param name - Macro name.
 * @param build - Produces the command, or `null` to leave the variable alone.
 * @param returns - Whether the macro emits the resulting value.
 */
function registerMutatingVariableMacro(
  name: string,
  build: (path: string, current: unknown, runtime: MacroRuntime, args: readonly string[]) =>
    | { readonly op?: 'set'; readonly value: unknown }
    | { readonly op: 'add' | 'remove'; readonly value?: unknown }
    | null,
  returns: boolean,
): void {
  registerMacro({
    name,
    minArgs: 1,
    execute: (args, runtime) => {
      const path = (args[0] ?? '').trim()
      if (path === '') return ''
      const current = getByPath(runtime.vars, path)
      const command = build(path, current, runtime, args)
      // Every registered builder returns a command; the null arm exists for a
      // future builder that declines.
      /* v8 ignore next -- no registered builder declines */
      if (command === null) return ''
      const op = 'op' in command ? command.op : 'set'
      runtime.varOps.push({
        op,
        path,
        ...(command.value !== undefined ? { value: command.value } : {}),
      })
      if (!returns) return ''
      // Only a returning builder can emit, and the sole returning remove-shaped
      // command carries none.
      /* v8 ignore next -- a returning builder never produces a remove command */
      return op === 'remove' ? '' : stringifyMacroValue(command.value)
    },
  })
}

registerMutatingVariableMacro('setvar', (_path, _current, _runtime, args) => ({
  value: coerceOperand(args[1] ?? ''),
}), false)

registerMutatingVariableMacro('addvar', (_path, current, _runtime, args) => {
  const operand = coerceOperand(args[1] ?? '')
  const numeric = typeof operand === 'number' && typeof current === 'number'
  return { value: numeric ? current + operand : stringifyMacroValue(current) + String(operand) }
}, false)

registerMutatingVariableMacro('incvar', (_path, current) => ({ value: toNumber(current) + 1 }), true)
registerMutatingVariableMacro('decvar', (_path, current) => ({ value: toNumber(current) - 1 }), true)
registerMutatingVariableMacro('deletevar', () => ({ op: 'remove' }), false)

registerMacro({
  name: 'hasvar',
  minArgs: 1,
  execute: (args, runtime) =>
    getByPath(runtime.vars, (args[0] ?? '').trim()) === undefined ? 'false' : 'true',
})

registerMacro({
  name: 'hasglobalvar',
  minArgs: 1,
  execute: (args, runtime) =>
    getByPath(runtime.globalVars, (args[0] ?? '').trim()) === undefined ? 'false' : 'true',
})

registerMacro({
  name: 'getvarkey',
  minArgs: 2,
  execute: (args, runtime) =>
    stringifyMacroValue(getByPath(runtime.vars, `${(args[0] ?? '').trim()}.${(args[1] ?? '').trim()}`)),
})

registerMacro({
  name: 'getglobalvarkey',
  minArgs: 2,
  execute: (args, runtime) =>
    stringifyMacroValue(getByPath(runtime.globalVars, `${(args[0] ?? '').trim()}.${(args[1] ?? '').trim()}`)),
})

registerMacro({
  name: 'setvarkey',
  minArgs: 3,
  execute: (args, runtime) => {
    const path = `${(args[0] ?? '').trim()}.${(args[1] ?? '').trim()}`
    if (path.startsWith('.')) return ''
    runtime.varOps.push({ op: 'set', path, value: coerceOperand(args[2] ?? '') })
    return ''
  },
})

registerMacro({
  name: 'space',
  minArgs: 0,
  execute: args => ' '.repeat(positiveCount(args[0], 1)),
})

registerMacro({
  name: 'newline',
  minArgs: 0,
  execute: args => '\n'.repeat(positiveCount(args[0], 1)),
})

registerMacro({
  name: 'roll',
  minArgs: 0,
  execute: (args) => {
    try {
      return String(rollDiceExpr(args[0] ?? '1d20').total)
    } catch {
      // SillyTavern emits the formula unchanged when it cannot parse it, so a
      // prompt sees what the card wrote rather than an error.
      // The throw only happens for an argument that is present, so the fallback
      // always has it.
      /* v8 ignore next -- an unparsable formula is always present */
      return args[0] ?? ''
    }
  },
})

registerMacro({
  name: 'random',
  minArgs: 1,
  execute: (args) => {
    /* v8 ignore next -- a macro's arguments are always an array */
    const items = splitListArgument(args[0] ?? '')
    // A non-empty list always indexes inside itself.
    /* v8 ignore next -- the index is bounded by a non-empty list */
    return items.length > 0 ? (items[Math.floor(Math.random() * items.length)] ?? '') : ''
  },
})

registerMacro({
  name: 'pick',
  minArgs: 1,
  execute: (args) => {
    /* v8 ignore next -- a macro's arguments are always an array */
    const items = splitListArgument(args[0] ?? '')
    /* v8 ignore next -- the index is bounded by a non-empty list */
    return items.length > 0 ? (items[Math.floor(Math.random() * items.length)] ?? '') : ''
  },
})

registerMacro({
  name: '//',
  minArgs: 0,
  scoped: true,
  // A comment consumes its arguments and emits nothing, so its body never expands.
  delayArgs: true,
  execute: () => '',
})
