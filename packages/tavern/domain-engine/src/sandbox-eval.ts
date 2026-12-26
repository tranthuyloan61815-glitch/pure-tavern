/**
 * Read-only live sandbox evaluator for SillyTavern prompt macros, display
 * templates, slash commands, regex scripts, and HTML sanitization.
 *
 * Every evaluation works on a cloned variable map and reports mutations as
 * virtual `varOps`/`nextVars` without touching the caller's state or storage.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/sandbox-eval
 */

import { expandDynamicMacros, executeSlashCommand } from './macro-slash.ts'
import { applyMvuCommands, toTavernVarMap } from './mvu-engine.ts'
import { applyTavernRegex, escapeRegExpLiteral, hasCatastrophicBacktracking } from './regex-engine.ts'
import { sanitizeTavernHtml } from './sanitizer.ts'
import { renderTavernDisplayTemplate } from './st-template.ts'
import type { MvuCommand, TavernRegexRule, TavernVarMap } from './types.ts'

/** Evaluation stage represented in the live sandbox. */
export type TavernSandboxEvalMode = 'prompt-macro' | 'display-template' | 'slash-dry-run'

/** Trace of one regex rule's sandboxed execution. */
export interface TavernSandboxRegexTrace {
  readonly id: string
  readonly scriptName: string
  readonly matched: boolean
  readonly skippedRedos: boolean
  readonly durationMs: number
}

/** Input for one read-only sandbox evaluation. */
export interface TavernSandboxEvalInput {
  readonly template: string
  readonly mode: TavernSandboxEvalMode
  readonly charName?: string | undefined
  readonly userName?: string | undefined
  readonly vars?: Record<string, unknown> | undefined
  readonly rules?: readonly TavernRegexRule[] | undefined
  readonly placement?: number | undefined
  readonly depth?: number | undefined
  readonly sanitizeHtml?: boolean | undefined
}

/** Result of one read-only sandbox evaluation. */
export interface TavernSandboxEvalResult {
  readonly mode: TavernSandboxEvalMode
  readonly expandedText: string
  readonly finalText: string
  readonly sanitizedHtml?: string | undefined
  readonly varOps: readonly MvuCommand[]
  readonly nextVars?: TavernVarMap | undefined
  readonly slashOutput?: string | undefined
  readonly regexTrace: readonly TavernSandboxRegexTrace[]
  readonly durationMs: number
}

/** Upper bound on template length accepted by the sandbox. */
const MAX_TEMPLATE_LENGTH = 200_000

function nowMs(): number {
  return performance.now()
}

function elapsedMs(start: number): number {
  return Math.max(0, Math.round((nowMs() - start) * 100) / 100)
}

/** Interpolate `{{char}}`/`{{user}}` in a find pattern before the ReDoS scan. */
function interpolatedFindPattern(rule: TavernRegexRule, charName: string, userName: string): string {
  if (rule.substituteRegex !== 1 && rule.substituteRegex !== 2) return rule.findRegex
  const esc = rule.substituteRegex === 2 ? escapeRegExpLiteral : (s: string): string => s
  return rule.findRegex.replaceAll('{{char}}', esc(charName)).replaceAll('{{user}}', esc(userName))
}

/**
 * Replay raw mutation commands on a virtual variable map so each command sees
 * the state produced by the previous one. Only effective commands are recorded.
 */
function materializeVarOps(
  base: TavernVarMap,
  rawOps: readonly MvuCommand[],
): { readonly varOps: MvuCommand[]; readonly nextVars?: TavernVarMap | undefined } {
  let virtual = base
  const varOps: MvuCommand[] = []
  for (const op of rawOps) {
    const applied = applyMvuCommands(virtual, [op])
    if (applied.changes.length === 0) continue
    varOps.push(op)
    virtual = applied.nextState
  }
  return varOps.length > 0 ? { varOps, nextVars: virtual } : { varOps }
}

/**
 * Command log that mirrors each recorded operation into a cloned working map.
 *
 * Macro handlers read `runtime.vars` directly but report mutations through
 * `varOps`; keeping the clone in sync on push lets later macros (`addvar`,
 * `incvar`, `{{.hp}}`) observe earlier virtual changes without touching input.
 */
class VirtualVarOpLog extends Array<MvuCommand> {
  readonly working: TavernVarMap

  constructor(initial: TavernVarMap) {
    super()
    this.working = initial
  }

  override push(...items: MvuCommand[]): number {
    for (const op of items) {
      const next = applyMvuCommands(this.working, [op]).nextState
      for (const key of Object.keys(this.working)) {
        Reflect.deleteProperty(this.working, key)
      }
      Object.assign(this.working, next)
      super.push(op)
    }
    return this.length
  }
}

/**
 * Evaluate a sandbox template read-only and return virtual state changes.
 *
 * `input.vars` is cloned before evaluation, so neither macros nor slash commands
 * mutate the caller's object. Risky ReDoS rules are recorded with
 * `skippedRedos: true` and never executed.
 * @param input - Template, evaluation mode, variables, and optional rules.
 * @returns Expanded text, final regex output, optional sanitized HTML, and traces.
 */
export function evaluateTavernSandbox(input: TavernSandboxEvalInput): TavernSandboxEvalResult {
  const started = nowMs()
  const mode = input.mode
  const safeVars = toTavernVarMap(input.vars)
  const charName = input.charName ?? 'Character'
  const userName = input.userName ?? 'User'
  const template = input.template.length > MAX_TEMPLATE_LENGTH
    ? input.template.slice(0, MAX_TEMPLATE_LENGTH)
    : input.template
  const empty = (): TavernSandboxEvalResult => ({
    mode,
    expandedText: '',
    finalText: '',
    ...(input.sanitizeHtml !== false ? { sanitizedHtml: '' } : {}),
    varOps: [],
    regexTrace: [],
    durationMs: elapsedMs(started),
  })
  if (template.trim() === '') return empty()

  const varOpsLog = new VirtualVarOpLog(toTavernVarMap(safeVars))
  let expandedText = ''
  let slashOutput: string | undefined
  let allRawOps: readonly MvuCommand[] = varOpsLog

  if (mode === 'prompt-macro') {
    expandedText = expandDynamicMacros(template, {
      charName: input.charName,
      userName: input.userName,
      vars: varOpsLog.working,
      varOps: varOpsLog,
    })
  } else if (mode === 'display-template') {
    expandedText = renderTavernDisplayTemplate(template, {
      charName: input.charName,
      userName: input.userName,
      vars: safeVars,
    })
  } else {
    const res = executeSlashCommand(template, safeVars)
    expandedText = res.output
    slashOutput = res.output
    allRawOps = res.varOps
  }

  const placement = input.placement ?? 100
  const depth = input.depth ?? 0
  const regexTrace: TavernSandboxRegexTrace[] = []
  let finalText = expandedText
  for (const rule of input.rules ?? []) {
    const start = nowMs()
    const skippedRedos = hasCatastrophicBacktracking(interpolatedFindPattern(rule, charName, userName))
    const before = finalText
    finalText = skippedRedos
      ? before
      : applyTavernRegex({ text: before, placement, depth, rules: [rule], charName, userName })
    regexTrace.push({
      id: rule.id,
      scriptName: rule.scriptName,
      matched: !skippedRedos && finalText !== before,
      skippedRedos,
      durationMs: elapsedMs(start),
    })
  }

  const virtual = materializeVarOps(safeVars, allRawOps)
  return {
    mode,
    expandedText,
    finalText,
    ...(input.sanitizeHtml !== false ? { sanitizedHtml: sanitizeTavernHtml(finalText) } : {}),
    varOps: virtual.varOps,
    ...(virtual.nextVars !== undefined ? { nextVars: virtual.nextVars } : {}),
    ...(mode === 'slash-dry-run' && slashOutput !== undefined ? { slashOutput } : {}),
    regexTrace,
    durationMs: elapsedMs(started),
  }
}
