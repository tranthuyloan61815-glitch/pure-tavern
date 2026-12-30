/**
 * Session-log resolvers in the prompt assembler: the settings, posture,
 * candidate, background-status, and floor lookups that decide what a turn sees.
 * Each reads the newest matching event, so each is pinned against a log holding
 * older and newer events of the same kind.
 */
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { foldSurface, SessionSeq, tavernMessageProjections, type SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import {
  computeMacroVarOpsCommit,
  computeNextMvuCommit,
  deriveSessionMvuProjection,
  findActiveCardBinding,
  findLatestAssistantFloor,
  getCachedSessionFold,
  resolveFoldedFloorMessage,
  resolveLatestBackgroundStatus,
  resolveSessionCandidates,
  resolveSessionGuides,
  resolveSessionPosture,
  resolveSessionSettings,
  resolveSessionUserName,
} from '../src/prompt-assembler.ts'

/**
 * Build a session event with the envelope every event carries.
 * @param seq - Event sequence number.
 * @param type - Event type.
 * @param data - Event payload.
 * @returns A complete event.
 */
function ev(seq: number, type: string, data: unknown): SessionEvent {
  return { seq: SessionSeq(seq), type, time: seq, data } as SessionEvent
}

/** A minimal assistant message payload. */
const assistantMsg = (text: string) => createAssistantMessage({
  content: [{ type: 'text', text }],
  source: { provider: 'm', model: 'm' },
})

describe('提示词组装快照', () => {
  it('同一快照复用扫描结果，等长重写中间设置且尾事件不变时重新读取', () => {
    const log = [
      ev(0, 'tavern/settings-updated', { injectGuides: false, updatedAt: 1 }),
      ev(1, 'tavern/settings-updated', { promptMode: 'minimal', updatedAt: 2 }),
      ev(2, 'tavern/settings-updated', { autoCandidates: false, updatedAt: 3 }),
    ]
    const session = { snapshotEvents: () => Object.freeze([...log]) }
    const first = getCachedSessionFold(session)
    expect(first.assemblyState.settings.promptMode).toBe('minimal')
    expect(getCachedSessionFold(session).assemblyState).toBe(first.assemblyState)
    log[1] = ev(1, 'tavern/settings-updated', { promptMode: 'full', updatedAt: 4 })
    const next = getCachedSessionFold(session)
    expect(next.assemblyState.settings).toMatchObject({ promptMode: 'full', injectGuides: false, autoCandidates: false })
    expect(next.eventBySeq.get(SessionSeq(1))).toBe(log[1])
    expect(first.assemblyState.settings.promptMode).toBe('minimal')
  })
})

describe('findActiveCardBinding', () => {
  it('returns the newest binding and undefined for a log with none', () => {
    const older = ev(1, 'tavern/card-bound', { cardId: 'old', cardName: 'Old', greetings: [], initialGreetingIndex: 0 })
    const newer = ev(2, 'tavern/card-bound', { cardId: 'new', cardName: 'New', greetings: [], initialGreetingIndex: 0 })
    expect(findActiveCardBinding([older, newer])?.data.cardId).toBe('new')
    expect(findActiveCardBinding([older])?.data.cardId).toBe('old')
    expect(findActiveCardBinding([])).toBeUndefined()
    expect(findActiveCardBinding([ev(1, 'user/message', {})])).toBeUndefined()
  })
})

describe('resolveSessionUserName', () => {
  it('prefers the newest player update over an older card binding', () => {
    const events = [
      ev(1, 'tavern/card-bound', { cardId: 'c', cardName: 'C', greetings: [], initialGreetingIndex: 0, userName: '绑卡名' }),
      ev(2, 'tavern/player-updated', { userName: '更新名', updatedAt: 2 }),
    ]
    expect(resolveSessionUserName(events)).toBe('更新名')
  })

  it('takes the newest event that carries a non-blank name', () => {
    // The scan runs newest-first and returns the first hit, so a newer card
    // binding wins over an older player update.
    const bindingNewer = [
      ev(1, 'tavern/player-updated', { userName: '更新名', updatedAt: 1 }),
      ev(2, 'tavern/card-bound', { cardId: 'c', cardName: 'C', greetings: [], initialGreetingIndex: 0, userName: '绑卡名' }),
    ]
    expect(resolveSessionUserName(bindingNewer)).toBe('绑卡名')

    const updateNewer = [
      ev(1, 'tavern/card-bound', { cardId: 'c', cardName: 'C', greetings: [], initialGreetingIndex: 0, userName: '绑卡名' }),
      ev(2, 'tavern/player-updated', { userName: '更新名', updatedAt: 2 }),
    ]
    expect(resolveSessionUserName(updateNewer)).toBe('更新名')
  })

  it('skips a blank name and falls back when nothing carries one', () => {
    const blank = [ev(1, 'tavern/player-updated', { userName: '   ', updatedAt: 1 })]
    expect(resolveSessionUserName(blank)).toBe('Traveler')
    expect(resolveSessionUserName([], 'Custom')).toBe('Custom')

    const blankBinding = [ev(1, 'tavern/card-bound', {
      cardId: 'c', cardName: 'C', greetings: [], initialGreetingIndex: 0, userName: '  ',
    })]
    expect(resolveSessionUserName(blankBinding)).toBe('Traveler')

    const nonString = [ev(1, 'tavern/card-bound', {
      cardId: 'c', cardName: 'C', greetings: [], initialGreetingIndex: 0, userName: 7,
    })]
    expect(resolveSessionUserName(nonString)).toBe('Traveler')
  })
})

describe('resolveSessionGuides', () => {
  it('returns the newest list, filtered when only enabled guides are wanted', () => {
    const guides = [
      { id: 'a', text: '启用', enabled: true, createdAt: 1 },
      { id: 'b', text: '禁用', enabled: false, createdAt: 2 },
      { id: 'c', text: '   ', enabled: true, createdAt: 3 },
    ]
    const events = [ev(1, 'tavern/guide-updated', { guides: [], updatedAt: 1 }), ev(2, 'tavern/guide-updated', { guides, updatedAt: 2 })]
    expect(resolveSessionGuides(events).map(g => g.id)).toEqual(['a'])
    expect(resolveSessionGuides(events, false).map(g => g.id)).toEqual(['a', 'b', 'c'])
  })

  it('returns an empty list for a log with no guide event', () => {
    expect(resolveSessionGuides([])).toEqual([])
    expect(resolveSessionGuides([ev(1, 'user/message', {})])).toEqual([])
  })
})

describe('resolveSessionSettings', () => {
  it('defaults every field when the log carries no settings event', () => {
    expect(resolveSessionSettings([])).toEqual({
      autoCandidates: true,
      mvuInjectMode: 'summary',
      promptMode: 'full',
      injectWorldInfo: true,
      injectPreset: true,
      injectPosture: true,
      injectGuides: true,
    })
  })

  it('reads every field from a settings event', () => {
    const events = [ev(1, 'tavern/settings-updated', {
      autoCandidates: false,
      mvuInjectMode: 'display-only',
      promptMode: 'minimal',
      injectWorldInfo: false,
      injectPreset: false,
      injectPosture: false,
      injectGuides: false,
      backgroundModel: { provider: 'p', model: 'm' },
    })]
    expect(resolveSessionSettings(events)).toEqual({
      autoCandidates: false,
      mvuInjectMode: 'display-only',
      promptMode: 'minimal',
      injectWorldInfo: false,
      injectPreset: false,
      injectPosture: false,
      injectGuides: false,
      backgroundModel: { provider: 'p', model: 'm' },
    })
  })

  it('lets a later event override an earlier one field by field', () => {
    const events = [
      ev(1, 'tavern/settings-updated', { promptMode: 'high-freedom', injectGuides: false }),
      ev(2, 'tavern/settings-updated', { promptMode: 'full' }),
    ]
    const settings = resolveSessionSettings(events)
    expect(settings.promptMode).toBe('full')
    // The earlier event's other field survives.
    expect(settings.injectGuides).toBe(false)
  })

  it('ignores a field whose value is outside its union', () => {
    const events = [ev(1, 'tavern/settings-updated', {
      mvuInjectMode: 'other',
      promptMode: 'other',
      autoCandidates: 'yes',
      injectWorldInfo: 1,
    })]
    const settings = resolveSessionSettings(events)
    expect(settings.mvuInjectMode).toBe('summary')
    expect(settings.promptMode).toBe('full')
    expect(settings.autoCandidates).toBe(true)
    expect(settings.injectWorldInfo).toBe(true)
  })

  it('records a background model of null and omits an absent one', () => {
    expect(resolveSessionSettings([ev(1, 'tavern/settings-updated', { backgroundModel: null })]).backgroundModel)
      .toBeNull()
    expect(resolveSessionSettings([ev(1, 'tavern/settings-updated', {})]).backgroundModel).toBeUndefined()
  })

  it('skips an event that is not a settings update', () => {
    expect(resolveSessionSettings([ev(1, 'user/message', { promptMode: 'minimal' })]).promptMode).toBe('full')
  })
})

describe('resolveSessionPosture', () => {
  it('returns the newest posture snapshot and null for a log with none', () => {
    const older = ev(1, 'tavern/posture-updated', { targetSeq: 1, summary: '旧', characters: [], updatedAt: 1 })
    const newer = ev(2, 'tavern/posture-updated', { targetSeq: 2, summary: '新', characters: [], updatedAt: 2 })
    expect(resolveSessionPosture([older, newer])?.summary).toBe('新')
    expect(resolveSessionPosture([])).toBeNull()
    expect(resolveSessionPosture([ev(1, 'user/message', {})])).toBeNull()
  })
})

describe('resolveSessionCandidates', () => {
  it('returns the newest candidate list with its target and guidance', () => {
    const events = [
      ev(1, 'tavern/candidates-ready', { targetSeq: 1, candidates: [{ id: 'a', kind: 'action', text: '旧' }], updatedAt: 1 }),
      ev(2, 'tavern/candidates-ready', {
        targetSeq: 2,
        candidates: [{ id: 'b', kind: 'scene', text: '新' }],
        guidance: '更冒险',
        updatedAt: 2,
      }),
    ]
    const resolved = resolveSessionCandidates(events)
    expect(resolved.targetSeq).toBe(2)
    expect(resolved.candidates.map(c => c.text)).toEqual(['新'])
    expect(resolved.guidance).toBe('更冒险')
  })

  it('omits an absent guidance and returns an empty list for no event', () => {
    const events = [ev(1, 'tavern/candidates-ready', { targetSeq: 1, candidates: [], updatedAt: 1 })]
    expect(resolveSessionCandidates(events).guidance).toBeUndefined()
    expect(resolveSessionCandidates([])).toEqual({ candidates: [] })
  })

  it('skips an event that is not a candidate list', () => {
    const events = [
      ev(1, 'user/message', {}),
      ev(2, 'tavern/candidates-ready', { targetSeq: 2, candidates: [{ id: 'a', kind: 'action', text: '命中' }], updatedAt: 2 }),
    ]
    expect(resolveSessionCandidates(events).candidates.map(c => c.text)).toEqual(['命中'])
  })

  it('reads through a hole in a sparse event list', () => {
    const events: SessionEvent[] = []
    events[2] = ev(3, 'tavern/candidates-ready', {
      targetSeq: 3, candidates: [{ id: 'a', kind: 'action', text: '稀疏命中' }], updatedAt: 3,
    })
    expect(resolveSessionCandidates(events).candidates.map(c => c.text)).toEqual(['稀疏命中'])
  })
})

describe('resolveLatestBackgroundStatus', () => {
  it('takes the newest status per task and stops once both are known', () => {
    const events = [
      ev(1, 'tavern/background-status', { targetSeq: 1, task: 'candidates', status: 'running', updatedAt: 1 }),
      ev(2, 'tavern/background-status', { targetSeq: 2, task: 'settlement', status: 'running', updatedAt: 2 }),
      ev(3, 'tavern/background-status', { targetSeq: 3, task: 'candidates', status: 'done', updatedAt: 3 }),
      ev(4, 'tavern/background-status', { targetSeq: 4, task: 'settlement', status: 'done', updatedAt: 4 }),
    ]
    const resolved = resolveLatestBackgroundStatus(events)
    expect(resolved.candidates?.status).toBe('done')
    expect(resolved.candidates?.targetSeq).toBe(3)
    expect(resolved.settlement?.status).toBe('done')
    expect(resolved.settlement?.targetSeq).toBe(4)
  })

  it('omits a task that never reported and ignores other event types', () => {
    const events = [
      ev(1, 'user/message', {}),
      ev(2, 'tavern/background-status', { targetSeq: 2, task: 'candidates', status: 'failed', updatedAt: 2 }),
    ]
    const resolved = resolveLatestBackgroundStatus(events)
    expect(resolved.candidates?.status).toBe('failed')
    expect(resolved.settlement).toBeUndefined()
    expect(resolveLatestBackgroundStatus([])).toEqual({})
  })
})

describe('findLatestAssistantFloor', () => {
  it('prefers the newest floor event of any accepted kind', () => {
    const greeting = {
      seq: SessionSeq(1), type: 'tavern/greeting', time: 1, surfaceOp: 'append',
      data: { cardId: 'c', cardName: 'C', greetingIndex: 2, greetingTotal: 3, message: assistantMsg('开场') },
    } as SessionEvent
    expect(findLatestAssistantFloor([greeting])).toEqual({
      targetSeq: SessionSeq(1), swipeIndex: 2, text: '开场',
    })

    const swipe = ev(2, 'tavern/swipe-added', { targetSeq: 1, swipeIndex: 1, message: assistantMsg('分支'), activate: true })
    expect(findLatestAssistantFloor([greeting, swipe])).toEqual({
      targetSeq: SessionSeq(1), swipeIndex: 1, text: '分支',
    })

    const edited = ev(3, 'tavern/message-edited', {
      targetSeq: 1, swipeIndex: 2, message: assistantMsg('修订'),
    })
    expect(findLatestAssistantFloor([greeting, edited])?.text).toBe('修订')

    const appended = {
      seq: SessionSeq(4), type: 'assistant/message', time: 4, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: assistantMsg('正文'), stream: [] },
    } as SessionEvent
    expect(findLatestAssistantFloor([greeting, appended])?.text).toBe('正文')
  })

  it('defaults an edited floor without a swipe index to zero', () => {
    const edited = ev(1, 'tavern/message-edited', { targetSeq: 1, message: assistantMsg('修订') })
    expect(findLatestAssistantFloor([edited])?.swipeIndex).toBe(0)
  })

  it('ignores a user edit, an unappended assistant, and returns null for none', () => {
    const userEdit = ev(1, 'tavern/message-edited', {
      targetSeq: 1, message: { id: 'm', role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } },
    })
    expect(findLatestAssistantFloor([userEdit])).toBeNull()

    // An assistant message that is not an append is not a floor; the scan reads
    // its surfaceOp, so the event carries one the fold does not accept as a floor.
    const unappended = ev(1, 'assistant/message', { turn: 1, step: 1, message: assistantMsg('x'), stream: [] })
    expect(findLatestAssistantFloor([unappended])).toBeNull()

    expect(findLatestAssistantFloor([])).toBeNull()
    expect(findLatestAssistantFloor([ev(1, 'user/message', {})])).toBeNull()
  })
})

describe('deriveSessionMvuProjection', () => {
  it('returns the initvar defaults for a log with no commit', () => {
    const entry = {
      id: 'e', comment: '[initvar]', keys: [], secondaryKeys: [], content: '{"a":1}',
      enabled: true, constant: false, selective: false, selectiveLogic: 0 as const,
      order: 100, depth: 4, position: 'before_char' as const, role: 'system' as const, probability: 100,
    }
    const projection = deriveSessionMvuProjection([], [entry])
    expect(projection.variables).toEqual({ a: 1 })
    expect(projection.targetSeq).toBeUndefined()
  })

  it('applies commits in order and keeps the newest diff and summary', () => {
    const events = [
      ev(1, 'tavern/state-committed', { targetSeq: 1, variables: { a: 1 }, summary: '一', changes: [] }),
      ev(2, 'tavern/state-committed', {
        targetSeq: 2, variables: { a: 2 }, summary: '二', changes: [{ kind: 'set', path: 'a', before: 1, after: 2 }],
      }),
    ]
    const projection = deriveSessionMvuProjection(events, [])
    expect(projection.variables).toEqual({ a: 2 })
    expect(projection.summary).toBe('二')
    expect(projection.lastDiff).toHaveLength(1)
    expect(projection.targetSeq).toBe(2)
  })

  it('stops before the exclusive sequence when one is given', () => {
    const events = [
      ev(1, 'tavern/state-committed', { targetSeq: 1, variables: { a: 1 }, summary: '一', changes: [] }),
      ev(2, 'tavern/state-committed', { targetSeq: 2, variables: { a: 2 }, summary: '二', changes: [] }),
    ]
    expect(deriveSessionMvuProjection(events, [], { stopAtSeqExclusive: 2 }).variables).toEqual({ a: 1 })
  })

  it('skips a commit whose swipe is not the active one', () => {
    const events = [
      {
        seq: SessionSeq(1), type: 'assistant/message', time: 1, surfaceOp: 'append',
        data: { turn: 1, step: 1, message: assistantMsg('x'), stream: [] },
      } as SessionEvent,
      ev(2, 'tavern/swipe-selected', { targetSeq: 1, swipeIndex: 1, updatedAt: 2 }),
      ev(3, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 0, variables: { a: 1 }, summary: '', changes: [] }),
      ev(4, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 1, variables: { a: 2 }, summary: '', changes: [] }),
    ]
    expect(deriveSessionMvuProjection(events, []).variables).toEqual({ a: 2 })
  })

  it('keeps a commit whose swipe matches the active one and one with no swipe', () => {
    const events = [
      {
        seq: SessionSeq(1), type: 'assistant/message', time: 1, surfaceOp: 'append',
        data: { turn: 1, step: 1, message: assistantMsg('x'), stream: [] },
      } as SessionEvent,
      ev(2, 'tavern/swipe-added', { targetSeq: 1, swipeIndex: 2, message: assistantMsg('y'), activate: true }),
      ev(3, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 2, variables: { a: 2 }, summary: '', changes: [] }),
      ev(4, 'tavern/state-committed', { targetSeq: 9, variables: { b: 1 }, summary: '', changes: [] }),
    ]
    const projection = deriveSessionMvuProjection(events, [])
    // The last commit has no swipe index, so it applies regardless.
    expect(projection.variables).toEqual({ b: 1 })
  })

  it('honours an explicit swipe map over the log', () => {
    const events = [
      {
        seq: SessionSeq(1), type: 'assistant/message', time: 1, surfaceOp: 'append',
        data: { turn: 1, step: 1, message: assistantMsg('x'), stream: [] },
      } as SessionEvent,
      ev(2, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 0, variables: { a: 1 }, summary: '', changes: [] }),
    ]
    const map = new Map([[1, 3]])
    // The explicit map says the active swipe is 3, so the commit for 0 is skipped.
    expect(deriveSessionMvuProjection(events, [], { targetSwipeMap: map }).variables).toEqual({})
  })

  it('records a greeting swipe index as the active one', () => {
    const events = [
      ev(1, 'tavern/greeting', { cardId: 'c', cardName: 'C', greetingIndex: 1, greetingTotal: 2, message: assistantMsg('x') }),
      ev(2, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 1, variables: { a: 1 }, summary: '', changes: [] }),
      ev(3, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 0, variables: { a: 9 }, summary: '', changes: [] }),
    ]
    expect(deriveSessionMvuProjection(events, []).variables).toEqual({ a: 1 })
  })

  it('keeps a commit for a target with no recorded active swipe', () => {
    // A target that never projected a swipe has no active entry, so a commit
    // carrying a swipe index is kept rather than dropped.
    const events = [
      ev(1, 'tavern/state-committed', { targetSeq: 7, swipeIndex: 2, variables: { a: 1 }, summary: '', changes: [] }),
    ]
    expect(deriveSessionMvuProjection(events, []).variables).toEqual({ a: 1 })
  })

  it('resolves an event that carries no derivable message to undefined', () => {
    // The fold requires a contiguous log starting at 0, so a hand-built event
    // list cannot drive it; a real session supplies the envelope.
    const events = [
      { seq: SessionSeq(0), type: 'tavern/settings-updated', time: 0, data: { promptMode: 'full' } } as SessionEvent,
    ]
    const folded = foldSurface(events, [...tavernMessageProjections])
    expect(resolveFoldedFloorMessage(events, folded, SessionSeq(0))).toBeUndefined()
    expect(resolveFoldedFloorMessage(events, folded, SessionSeq(99))).toBeUndefined()
  })

  it('returns the message the fold already projected', () => {
    const events = [
      {
        seq: SessionSeq(0), type: 'tavern/greeting', time: 0, surfaceOp: 'append',
        data: { cardId: 'c', cardName: 'C', greetingIndex: 0, greetingTotal: 1, message: assistantMsg('投影正文') },
      } as SessionEvent,
    ]
    const folded = foldSurface(events, [...tavernMessageProjections])
    const resolved = resolveFoldedFloorMessage(events, folded, SessionSeq(0))
    expect(resolved?.content.map(c => c.type === 'text' ? c.text : '').join('')).toBe('投影正文')
  })

  it('reads a sparse event list through its holes', () => {
    // A sparse array yields `undefined` at its holes, which the candidate scan
    // skips on its way to the newest list.
    const events: SessionEvent[] = []
    events[1] = ev(2, 'tavern/candidates-ready', {
      targetSeq: 2, candidates: [{ id: 'a', kind: 'action', text: '稀疏命中' }], updatedAt: 2,
    })
    expect(resolveSessionCandidates(events).candidates.map(c => c.text)).toEqual(['稀疏命中'])
  })

  it('defaults a commit with no changes or summary', () => {
    const events = [ev(1, 'tavern/state-committed', { targetSeq: 1, variables: { a: 1 } })]
    const projection = deriveSessionMvuProjection(events, [])
    expect(projection.lastDiff).toEqual([])
    expect(projection.summary).toBe('')
  })
})

describe('computeMacroVarOpsCommit', () => {
  it('returns null for no commands and for commands that change nothing', () => {
    expect(computeMacroVarOpsCommit([], [], 0, [])).toBeNull()
    // A remove of an absent path is rejected, so no change is produced.
    expect(computeMacroVarOpsCommit([], [], 0, [{ op: 'remove', path: 'missing' }])).toBeNull()
  })

  it('reads the whole current state rather than truncating at the anchor floor', () => {
    const events = [
      ev(1, 'tavern/state-committed', { targetSeq: 1, variables: { gold: 8 }, summary: '', changes: [] }),
    ]
    const commit = computeMacroVarOpsCommit(events, [], 0, [{ op: 'set', path: 'counter', value: 1 }])
    expect(commit?.nextVariables).toEqual({ gold: 8, counter: 1 })
    expect(commit?.changes).toHaveLength(1)
    expect(commit?.swipeIndex).toBe(0)
  })

  it('summarizes a removal with a minus and reports the rejected commands', () => {
    const commit = computeMacroVarOpsCommit(
      [],
      [],
      0,
      [
        { op: 'set', path: 'a', value: 1 },
        { op: 'remove', path: 'b' },
      ],
    )
    // The removal finds nothing, so it is rejected and only the set summarizes.
    expect(commit?.summary).toBe('a=1')
    expect(commit?.rejected).toEqual([{ op: 'remove', path: 'b', reason: 'nothing to remove' }])
  })

  it('summarizes a removal that applies', () => {
    const events = [ev(1, 'tavern/state-committed', { targetSeq: 1, variables: { a: 1 }, summary: '', changes: [] })]
    expect(computeMacroVarOpsCommit(events, [], 0, [{ op: 'remove', path: 'a' }])?.summary).toBe('-a')
  })

  it('summarizes at most six changes', () => {
    const commands = Array.from({ length: 8 }, (_, i) => ({ op: 'set' as const, path: `p${String(i)}`, value: i }))
    const commit = computeMacroVarOpsCommit([], [], 0, commands)
    expect(commit?.summary.split(', ')).toHaveLength(6)
  })
})

describe('computeNextMvuCommit', () => {
  it('returns null for no commands and for commands that change nothing', () => {
    expect(computeNextMvuCommit([], [], 1, 0, [])).toBeNull()
    expect(computeNextMvuCommit([], [], 1, 0, [{ op: 'remove', path: 'missing' }])).toBeNull()
  })

  it('truncates the projection at the floor sequence', () => {
    const events = [
      ev(1, 'tavern/state-committed', { targetSeq: 1, variables: { a: 1 }, summary: '', changes: [] }),
      ev(2, 'tavern/state-committed', { targetSeq: 2, variables: { a: 2 }, summary: '', changes: [] }),
    ]
    // The floor is seq 2, so the commit at seq 2 is excluded.
    const commit = computeNextMvuCommit(events, [], 2, 0, [{ op: 'set', path: 'b', value: 1 }])
    expect(commit?.nextVariables).toEqual({ a: 1, b: 1 })
  })

  it('records the swipe index the caller passes', () => {
    expect(computeNextMvuCommit([], [], 1, 3, [{ op: 'set', path: 'a', value: 1 }])?.swipeIndex).toBe(3)
  })

  it('summarizes a removal with a minus', () => {
    const events = [ev(1, 'tavern/state-committed', { targetSeq: 1, variables: { a: 1 }, summary: '', changes: [] })]
    expect(computeNextMvuCommit(events, [], 2, 0, [{ op: 'remove', path: 'a' }])?.summary).toBe('-a')
  })

  it('summarizes at most six changes', () => {
    const commands = Array.from({ length: 8 }, (_, i) => ({ op: 'set' as const, path: `p${String(i)}`, value: i }))
    expect(computeNextMvuCommit([], [], 1, 0, commands)?.summary.split(', ')).toHaveLength(6)
  })
})
