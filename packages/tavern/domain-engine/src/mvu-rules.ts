/**
 * MVU variable constraints, threshold milestones, and state timeline helpers.
 *
 * Constraints guard committed variable trees after MVU command application;
 * threshold rules turn variable values into milestone notifications; timeline
 * utilities associate commits with visible story floors and reconstruct past
 * snapshots for revert.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/mvu-rules
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { getByPath, isSafeMvuPath, toTavernVarMap } from './mvu-engine.ts'
import type {
  MvuDiffEntry,
  TavernJsonPrimitive,
  TavernMvuConstraint,
  TavernMvuThresholdRule,
  TavernMvuTimelineEntry,
  TavernVarMap,
} from './types.ts'

export type { TavernMvuConstraint, TavernMvuThresholdRule, TavernMvuTimelineEntry }

/** One candidate-state modification applied by {@link enforceMvuConstraints}. */
export interface TavernMvuConstraintViolation {
  readonly path: string
  readonly action: 'clamped' | 'reverted_enum' | 'reverted_readonly'
  readonly attempted: unknown
  readonly resolved: unknown
}

/** One milestone satisfied by {@link evaluateMvuThresholdRules}. */
export interface TavernMvuTriggeredRule {
  readonly id: string
  readonly label: string
  readonly path: string
  readonly currentValue: unknown
  readonly unlockNote?: string | undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneVarMap(input: TavernVarMap): TavernVarMap {
  return toTavernVarMap(input)
}

/** Strip an optional `$.` root prefix so `getByPath` and `setSafePath` agree. */
function normalizeMvuPath(rawPath: string): string {
  return rawPath.trim().replace(/^\$\./u, '')
}

function setSafePath(obj: Record<string, unknown>, rawPath: string, value: unknown): boolean {
  const normalized = normalizeMvuPath(rawPath)
  if (!isSafeMvuPath(normalized)) return false
  const parts = normalized.split('.').filter(Boolean)
  if (parts.length === 0 || parts.some(p => p === '__proto__' || p === 'constructor' || p === 'prototype')) return false
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]
    if (key === undefined) return false
    const existing = Object.hasOwn(cur, key) ? cur[key] : undefined
    if (!isPlainRecord(existing)) {
      cur[key] = {}
    }
    cur = cur[key] as Record<string, unknown>
  }
  const last = parts.at(-1)
  if (last === undefined) return false
  if (value === undefined) {
    if (Object.hasOwn(cur, last)) {
      return Reflect.deleteProperty(cur, last)
    }
    return true
  }
  cur[last] = value
  return true
}

/**
 * Enforce declared bounds, enum values, and read-only locks on a candidate state.
 * @param opts - Previous state, candidate state, and constraints to apply.
 * @returns A cloned state with violations repaired and the list of repairs.
 */
export function enforceMvuConstraints(opts: {
  readonly previousState: TavernVarMap
  readonly candidateState: TavernVarMap
  readonly constraints: readonly TavernMvuConstraint[]
}): {
  readonly state: TavernVarMap
  readonly violations: readonly TavernMvuConstraintViolation[]
} {
  const state: Record<string, unknown> = cloneVarMap(opts.candidateState)
  const violations: TavernMvuConstraintViolation[] = []

  for (const constraint of opts.constraints) {
    const normalizedPath = normalizeMvuPath(constraint.path)
    if (!isSafeMvuPath(normalizedPath)) continue
    const current = getByPath(state, normalizedPath)
    const previous = getByPath(opts.previousState, normalizedPath)

    if (constraint.readOnly === true && current !== previous) {
      if (setSafePath(state, constraint.path, previous)) {
        violations.push({
          path: constraint.path,
          action: 'reverted_readonly',
          attempted: current,
          resolved: previous,
        })
        continue
      }
    }

    if (typeof current === 'number' && Number.isFinite(current)) {
      const min = constraint.min
      const max = constraint.max
      const resolved = min !== undefined && Number.isFinite(min) && current < min
        ? min
        : max !== undefined && Number.isFinite(max) && current > max
          ? max
          : undefined
      if (resolved !== undefined && setSafePath(state, constraint.path, resolved)) {
        violations.push({
          path: constraint.path,
          action: 'clamped',
          attempted: current,
          resolved,
        })
        continue
      }
    }

    const allowed = constraint.allowedValues
    if (allowed !== undefined && allowed.length > 0 && current !== undefined) {
      const isValid = allowed.some(v => v === current)
      if (!isValid) {
        const isPreviousAllowed = previous !== undefined && allowed.some(v => v === previous)
        const fallback = isPreviousAllowed ? previous : (allowed[0] as TavernJsonPrimitive)
        if (setSafePath(state, constraint.path, fallback)) {
          violations.push({
            path: constraint.path,
            action: 'reverted_enum',
            attempted: current,
            resolved: fallback,
          })
        }
      }
    }
  }

  return { state: state as TavernVarMap, violations }
}

/**
 * Evaluate milestone threshold rules against a variable state.
 * @param opts - State, rules, and ids whose `once` milestone already triggered.
 * @returns Satisfied rules in declaration order.
 */
export function evaluateMvuThresholdRules(opts: {
  readonly state: TavernVarMap
  readonly rules: readonly TavernMvuThresholdRule[]
  readonly alreadyTriggeredIds?: ReadonlySet<string> | undefined
}): readonly TavernMvuTriggeredRule[] {
  const triggered: TavernMvuTriggeredRule[] = []
  for (const rule of opts.rules) {
    if (rule.once !== false && opts.alreadyTriggeredIds?.has(rule.id)) continue
    const normalizedPath = normalizeMvuPath(rule.path)
    if (!isSafeMvuPath(normalizedPath)) continue
    const currentValue = getByPath(opts.state, normalizedPath)
    let matched: boolean
    if (rule.op === '==' || rule.op === '!=') {
      matched = rule.op === '==' ? currentValue === rule.value : currentValue !== rule.value
    } else {
      const lhs = typeof currentValue === 'number' && Number.isFinite(currentValue) ? currentValue : undefined
      const rhs = typeof rule.value === 'number' && Number.isFinite(rule.value) ? rule.value : undefined
      if (lhs === undefined || rhs === undefined) continue
      matched = rule.op === '>='
        ? lhs >= rhs
        : rule.op === '<='
          ? lhs <= rhs
          : rule.op === '>'
            ? lhs > rhs
            : lhs < rhs
    }
    if (matched) {
      triggered.push({
        id: rule.id,
        label: rule.label,
        path: rule.path,
        currentValue,
        ...(rule.unlockNote !== undefined ? { unlockNote: rule.unlockNote } : {}),
      })
    }
  }
  return triggered
}

/** True when an event is a visible user or assistant story floor. */
function isStoryFloor(event: SessionEvent): boolean {
  if (event.type === 'assistant/message' || event.type === 'tavern/greeting') return true
  return event.type === 'user/message'
    && (event.data.source.kind === 'user' || event.data.source.kind === 'tavern-import')
}

/**
 * Align committed MVU snapshots with approximate visible story floor numbers.
 * @param events - Chronological session events.
 * @returns Timeline entries in event order.
 */
export function extractMvuTimeline(events: readonly SessionEvent[]): readonly TavernMvuTimelineEntry[] {
  const timeline: TavernMvuTimelineEntry[] = []
  let floorNo = 0
  for (const event of events) {
    if (isStoryFloor(event)) {
      floorNo++
      continue
    }
    if (event.type !== 'tavern/state-committed') continue
    const changes: MvuDiffEntry[] = (event.data.changes ?? []).map(c => ({
      kind: c.kind,
      path: c.path,
      ...(c.before !== undefined ? { before: c.before } : {}),
      ...(c.after !== undefined ? { after: c.after } : {}),
    }))
    timeline.push({
      seq: event.seq,
      targetSeq: event.data.targetSeq,
      floorNo,
      ...(event.data.swipeIndex !== undefined ? { swipeIndex: event.data.swipeIndex } : {}),
      summary: event.data.summary ?? '',
      changes,
      variables: toTavernVarMap(event.data.variables),
    })
  }
  return timeline
}

/**
 * Build the payload for reverting MVU state to an earlier commit snapshot.
 * @param events - Chronological session events.
 * @param targetCommitSeq - Sequence number of the commit event to restore.
 * @returns The revert payload, or null when no such commit exists.
 */
export function buildRevertCommitPayload(
  events: readonly SessionEvent[],
  targetCommitSeq: number,
): { readonly variables: TavernVarMap; readonly summary: string; readonly revertedFromSeq: number } | null {
  const commit = events.find(e => e.type === 'tavern/state-committed' && e.seq === targetCommitSeq)
  if (commit === undefined || commit.type !== 'tavern/state-committed') return null
  return {
    variables: toTavernVarMap(commit.data.variables),
    summary: `Reverted MVU state to snapshot #${targetCommitSeq}`,
    revertedFromSeq: targetCommitSeq,
  }
}
