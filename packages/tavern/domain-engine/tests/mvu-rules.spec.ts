/**
 * MVU constraint enforcement, threshold milestones, and timeline/revert helpers.
 */
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import {
  buildRevertCommitPayload,
  enforceMvuConstraints,
  evaluateMvuThresholdRules,
  extractMvuTimeline,
  type TavernMvuConstraint,
  type TavernMvuThresholdRule,
} from '../src/mvu-rules.ts'
import type { MvuDiffEntry, TavernVarMap } from '../src/types.ts'

/**
 * Build a session event carrying the common envelope.
 * @param seq - Event sequence number.
 * @param type - Event type.
 * @param data - Event payload.
 * @returns A complete event.
 */
function ev(seq: number, type: string, data: unknown): SessionEvent {
  return { seq: SessionSeq(seq), type, time: seq, data } as SessionEvent
}

/** Build a visible user story floor event. */
function userFloor(seq: number): SessionEvent {
  return ev(seq, 'user/message', {
    content: [{ type: 'text', text: 'hello' }],
    source: { kind: 'user' },
  })
}

/** Build a visible assistant story floor event. */
function assistantFloor(seq: number): SessionEvent {
  return ev(seq, 'assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'reply' }],
      source: { provider: 'm', model: 'm' },
    }),
  })
}

/** Build a visible tavern greeting event. */
function greetingFloor(seq: number): SessionEvent {
  return ev(seq, 'tavern/greeting', {
    cardId: 'c1',
    cardName: 'Card',
    greetingIndex: 0,
    greetingTotal: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'greeting' }],
      source: { provider: 'm', model: 'm' },
    }),
  })
}

/** Build a state-committed event. */
function commit(seq: number, targetSeq: number, variables: TavernVarMap, extras: {
  readonly summary?: string
  readonly swipeIndex?: number
  readonly changes?: readonly MvuDiffEntry[]
} = {}): SessionEvent {
  return ev(seq, 'tavern/state-committed', {
    targetSeq: SessionSeq(targetSeq),
    variables,
    summary: extras.summary ?? '',
    ...(extras.swipeIndex !== undefined ? { swipeIndex: extras.swipeIndex } : {}),
    ...(extras.changes !== undefined ? { changes: extras.changes } : {}),
  })
}

describe('enforceMvuConstraints - numeric bounds', () => {
  it('clamps a value below min and records a clamped violation', () => {
    const previous: TavernVarMap = { stats: { hp: 10 } }
    const candidate: TavernVarMap = { stats: { hp: -5 } }
    const constraints: readonly TavernMvuConstraint[] = [{ path: '$.stats.hp', min: 0, max: 100 }]
    const result = enforceMvuConstraints({ previousState: previous, candidateState: candidate, constraints })
    expect(result.state).toEqual({ stats: { hp: 0 } })
    expect(result.violations).toEqual([{
      path: '$.stats.hp', action: 'clamped', attempted: -5, resolved: 0,
    }])
  })

  it('clamps a value above max and respects non-dollar-prefixed paths', () => {
    const result = enforceMvuConstraints({
      previousState: { gold: 10 },
      candidateState: { gold: 999 },
      constraints: [{ path: 'gold', max: 50 }],
    })
    expect(result.state).toEqual({ gold: 50 })
    expect(result.violations).toEqual([{
      path: 'gold', action: 'clamped', attempted: 999, resolved: 50,
    }])
  })

  it('ignores non-finite numbers, non-numeric values, and unspecified bounds', () => {
    const candidate: TavernVarMap = { a: Number.NaN, b: 'text', c: 7 }
    const constraints: readonly TavernMvuConstraint[] = [
      { path: 'a', min: 0 },
      { path: 'b', min: 0 },
      { path: 'c' },
    ]
    const result = enforceMvuConstraints({ previousState: {}, candidateState: candidate, constraints })
    expect(result.violations).toEqual([])
    expect(result.state).toEqual({ a: null, b: 'text', c: 7 })
  })
})

describe('enforceMvuConstraints - enum and read-only', () => {
  it('reverts an invalid enum to the previous value when that value is allowed', () => {
    const result = enforceMvuConstraints({
      previousState: { mood: 'calm' },
      candidateState: { mood: 'hostile' },
      constraints: [{ path: 'mood', allowedValues: ['calm', 'happy'] }],
    })
    expect(result.state).toEqual({ mood: 'calm' })
    expect(result.violations).toEqual([{
      path: 'mood', action: 'reverted_enum', attempted: 'hostile', resolved: 'calm',
    }])
  })

  it('reverts an invalid enum to allowedValues[0] when previous is not allowed', () => {
    const result = enforceMvuConstraints({
      previousState: { mood: 'bogus' },
      candidateState: { mood: 'worse' },
      constraints: [{ path: 'mood', allowedValues: ['calm', 'happy'] }],
    })
    expect(result.state).toEqual({ mood: 'calm' })
    expect(result.violations).toEqual([{
      path: 'mood', action: 'reverted_enum', attempted: 'worse', resolved: 'calm',
    }])
  })

  it('uses strict equality for allowedValues and accepts null as a primitive', () => {
    const result = enforceMvuConstraints({
      previousState: { target: null },
      candidateState: { target: '1' },
      constraints: [{ path: 'target', allowedValues: [1, null] }],
    })
    expect(result.state).toEqual({ target: null })
    expect(result.violations).toHaveLength(1)
  })

  it('restores a previous value when a read-only path changes', () => {
    const result = enforceMvuConstraints({
      previousState: { meta: { id: 'card-1' } },
      candidateState: { meta: { id: 'card-2' } },
      constraints: [{ path: '$.meta.id', readOnly: true }],
    })
    expect(result.state).toEqual({ meta: { id: 'card-1' } })
    expect(result.violations).toEqual([{
      path: '$.meta.id', action: 'reverted_readonly', attempted: 'card-2', resolved: 'card-1',
    }])
  })

  it('deletes a read-only path when it was previously undefined', () => {
    const result = enforceMvuConstraints({
      previousState: {},
      candidateState: { locked: 'added' },
      constraints: [{ path: 'locked', readOnly: true }],
    })
    expect(result.state).toEqual({})
    expect(result.violations).toEqual([{
      path: 'locked', action: 'reverted_readonly', attempted: 'added', resolved: undefined,
    }])
  })

  it('leaves an unchanged read-only path alone', () => {
    const result = enforceMvuConstraints({
      previousState: { id: 'fixed' },
      candidateState: { id: 'fixed' },
      constraints: [{ path: 'id', readOnly: true }],
    })
    expect(result.violations).toEqual([])
    expect(result.state).toEqual({ id: 'fixed' })
  })
})

describe('enforceMvuConstraints - safety and immutability', () => {
  it('rejects prototype-pollution paths without touching Object.prototype', () => {
    const previous: TavernVarMap = { a: 1 }
    const candidate: TavernVarMap = { a: 5 }
    const constraints: readonly TavernMvuConstraint[] = [
      { path: '__proto__.polluted', readOnly: true, min: 0 },
      { path: 'constructor.prototype.polluted', allowedValues: ['safe'] },
      { path: 'a.prototype', max: 10 },
      { path: '$.__proto__.polluted', min: 0 },
    ]
    const result = enforceMvuConstraints({ previousState: previous, candidateState: candidate, constraints })
    expect(result.state).toEqual({ a: 5 })
    expect(result.violations).toEqual([])
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('deep-clones candidate state and leaves both inputs untouched', () => {
    const previous: TavernVarMap = { stats: { hp: 10 } }
    const candidate: TavernVarMap = { stats: { hp: -3, nested: { v: 1 } } }
    const result = enforceMvuConstraints({
      previousState: previous,
      candidateState: candidate,
      constraints: [{ path: 'stats.hp', min: 0 }],
    })
    expect(result.state).not.toBe(candidate)
    expect(result.state['stats']).not.toBe(candidate['stats'])
    expect(result.state).toEqual({ stats: { hp: 0, nested: { v: 1 } } })
    expect(candidate).toEqual({ stats: { hp: -3, nested: { v: 1 } } })
    expect(previous).toEqual({ stats: { hp: 10 } })
  })
})

describe('evaluateMvuThresholdRules', () => {
  const rules: readonly TavernMvuThresholdRule[] = [
    { id: 'r-ge', path: '$.stats.hp', op: '>=', value: 50, label: 'Half health', unlockNote: 'Heal up' },
    { id: 'r-le', path: 'stats.hp', op: '<=', value: 10, label: 'Critical' },
    { id: 'r-gt', path: 'gold', op: '>', value: 100, label: 'Rich' },
    { id: 'r-lt', path: 'gold', op: '<', value: 10, label: 'Broke' },
    { id: 'r-eq', path: 'mood', op: '==', value: 'calm', label: 'Calm' },
    { id: 'r-ne', path: 'mood', op: '!=', value: 'angry', label: 'Not angry' },
  ]

  it('evaluates all six operators against the state', () => {
    const triggered = evaluateMvuThresholdRules({
      state: { stats: { hp: 10 }, gold: 5, mood: 'calm' },
      rules,
    })
    expect(triggered.map(r => r.id)).toEqual(['r-le', 'r-lt', 'r-eq', 'r-ne'])
    expect(triggered.find(r => r.id === 'r-eq')).toEqual({
      id: 'r-eq', label: 'Calm', path: 'mood', currentValue: 'calm',
    })
  })

  it('matches numeric upper thresholds and carries unlockNote', () => {
    const triggered = evaluateMvuThresholdRules({
      state: { stats: { hp: 60 }, gold: 150, mood: 'angry' },
      rules,
    })
    expect(triggered.map(r => r.id)).toEqual(['r-ge', 'r-gt'])
    expect(triggered[0]?.unlockNote).toBe('Heal up')
  })

  it('skips numeric comparisons with non-finite or non-numeric operands', () => {
    const numericOnly = rules.filter(r => r.op === '>=' || r.op === '<=' || r.op === '>' || r.op === '<')
    expect(evaluateMvuThresholdRules({
      state: { stats: { hp: Number.NaN }, gold: '100' },
      rules: numericOnly,
    })).toEqual([])
  })

  it('deduplicates once rules by default and honors once: false', () => {
    const repeated: readonly TavernMvuThresholdRule[] = [
      { id: 'once-default', path: 'gold', op: '>=', value: 1, label: 'First gold' },
      { id: 'once-true', path: 'gold', op: '>=', value: 1, label: 'Explicit once', once: true },
      { id: 'every-time', path: 'gold', op: '>=', value: 1, label: 'Repeatable', once: false },
    ]
    const triggered = evaluateMvuThresholdRules({
      state: { gold: 5 },
      rules: repeated,
      alreadyTriggeredIds: new Set(['once-default', 'once-true', 'every-time']),
    })
    expect(triggered.map(r => r.id)).toEqual(['every-time'])
  })
})

describe('extractMvuTimeline', () => {
  it('aligns commits across greeting, user, assistant, and non-story events', () => {
    const events: readonly SessionEvent[] = [
      greetingFloor(1),
      commit(2, 1, { gold: 10 }, {
        summary: 'initial',
        changes: [{ kind: 'set', path: 'gold', after: 10 }],
      }),
      ev(3, 'user/message', { content: [], source: { kind: 'plugin' } }),
      userFloor(4),
      assistantFloor(5),
      commit(6, 5, { gold: 20 }, { summary: 'floor 3', swipeIndex: 1 }),
      ev(7, 'tavern/swipe-selected', { targetSeq: SessionSeq(5), swipeIndex: 1, message: {} }),
      userFloor(8),
      assistantFloor(9),
      commit(10, 9, { gold: 30 }, { summary: 'floor 5' }),
      commit(11, 9, { gold: 35 }, { summary: 'manual edit' }),
    ]
    const timeline = extractMvuTimeline(events)
    expect(timeline).toHaveLength(4)
    expect(timeline.map(t => t.floorNo)).toEqual([1, 3, 5, 5])
    expect(timeline.map(t => t.seq)).toEqual([2, 6, 10, 11])
    expect(timeline.map(t => t.targetSeq)).toEqual([1, 5, 9, 9])
    expect(timeline[0]?.summary).toBe('initial')
    expect(timeline[0]?.changes).toEqual([{ kind: 'set', path: 'gold', after: 10 }])
    expect(timeline[1]?.swipeIndex).toBe(1)
    expect(timeline[2]?.variables).toEqual({ gold: 30 })
    expect(timeline[3]?.swipeIndex).toBeUndefined()
    expect(timeline[3]?.variables).toEqual({ gold: 35 })
  })

  it('returns an empty timeline when no commits exist', () => {
    expect(extractMvuTimeline([greetingFloor(1), userFloor(2)])).toEqual([])
  })
})

describe('buildRevertCommitPayload', () => {
  it('clones the target commit variables and builds the revert summary', () => {
    const variables: TavernVarMap = { stats: { hp: 10, gold: 4 } }
    const events: readonly SessionEvent[] = [
      greetingFloor(1),
      commit(2, 1, variables, { summary: 'first' }),
      commit(5, 4, { stats: { hp: 3, gold: 0 } }, { summary: 'later' }),
    ]
    const payload = buildRevertCommitPayload(events, 2)
    expect(payload).toEqual({
      variables: { stats: { hp: 10, gold: 4 } },
      summary: 'Reverted MVU state to snapshot #2',
      revertedFromSeq: 2,
    })
    expect(payload?.variables).not.toBe(variables)
    expect(payload?.variables['stats']).not.toBe(variables['stats'])
  })

  it('returns null when the target commit sequence is missing', () => {
    const events: readonly SessionEvent[] = [commit(2, 1, { gold: 10 })]
    expect(buildRevertCommitPayload(events, 99)).toBeNull()
    expect(buildRevertCommitPayload([], 0)).toBeNull()
  })
})
