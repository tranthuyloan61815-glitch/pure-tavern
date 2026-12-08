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

/** Options supplied during dynamic macro & Mini-EJS expansion. */
export interface MacroExpansionContext {
  readonly charName?: string | undefined
  readonly userName?: string | undefined
  readonly persona?: string | undefined
  readonly scenario?: string | undefined
  readonly personality?: string | undefined
  readonly description?: string | undefined
  readonly vars?: Record<string, unknown> | undefined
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
 * Expand SillyTavern `{{...}}` dynamic macros and safe Mini-EJS blocks.
 * @param text - Source prompt or command string.
 * @param ctx - Character metadata, MVU variables, and pipe state.
 * @returns Interpolated text.
 */
export function expandDynamicMacros(text: string, ctx: MacroExpansionContext = {}): string {
  if (!text) return ''
  const vars = ctx.vars ?? {}
  const now = ctx.now ?? new Date()
  let out = evaluateMiniEjs(text, vars)

  out = out.replace(/\{\{char\}\}/giu, ctx.charName ?? 'Character')
  out = out.replace(/\{\{user\}\}/giu, ctx.userName ?? 'User')
  out = out.replace(/\{\{persona\}\}/giu, ctx.persona ?? '')
  out = out.replace(/\{\{scenario\}\}/giu, ctx.scenario ?? '')
  out = out.replace(/\{\{personality\}\}/giu, ctx.personality ?? '')
  out = out.replace(/\{\{description\}\}/giu, ctx.description ?? '')
  out = out.replace(/\{\{(?:random|pick)::([^}]+)\}\}/giu, (_, list: string) => {
    const items = list.split(',').map(s => s.trim()).filter(Boolean)
    return items.length > 0 ? (items[Math.floor(Math.random() * items.length)] ?? '') : ''
  })
  out = out.replace(/\{\{roll::([^}]+)\}\}/giu, (_, expr: string) => {
    try { return String(rollDiceExpr(expr).total) } catch { return expr }
  })
  out = out.replace(/\{\{getvar::([^}]+)\}\}/giu, (_, path: string) => {
    const v = getByPath(vars, path)
    return stringifyMacroValue(v)
  })
  out = out.replace(/\{\{pipe\}\}/giu, ctx.pipe ?? '')
  out = out.replace(/\{\{date\}\}/giu, now.toISOString().slice(0, 10))
  out = out.replace(/\{\{time\}\}/giu, now.toTimeString().slice(0, 5))
  return out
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
