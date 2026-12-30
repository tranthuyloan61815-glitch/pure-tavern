/**
 * Focused tests for the extracted pure session-state resolvers and their
 * backwards-compatible re-exports from `prompt-assembler.ts`.
 */
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { collectVisibleStoryFloors } from '../src/background-helpers.ts'
import { buildSlicedTranscript, ensureSingleLeadingSystem } from '../src/prompt-helpers.ts'
import * as assembler from '../src/prompt-assembler.ts'
import * as sessionState from '../src/session-state.ts'
import type { TavernWorldInfoEntry } from '../src/types.ts'

/** Build an event with the shared envelope; surface metadata is added explicitly when required. */
function ev(seq: number, type: string, data: unknown): SessionEvent {
  return { seq: SessionSeq(seq), type, time: seq, data } as SessionEvent
}

/** Build a message-producing surface event with `surfaceOp`. */
function surfaceEv(
  seq: number,
  type: 'assistant/message' | 'tavern/greeting',
  data: unknown,
  surfaceOp: 'append' | { op: 'replace'; startSeq: SessionSeq; endSeq: SessionSeq } = 'append',
): SessionEvent {
  return { seq: SessionSeq(seq), type, time: seq, data, surfaceOp } as SessionEvent
}

/** A minimal assistant message payload. */
const assistantMsg = (text: string) => createAssistantMessage({
  content: [{ type: 'text', text }],
  source: { provider: 'm', model: 'm' },
})

/** A World Info `[initvar]` entry carrying JSON variable defaults. */
function initVarEntry(id: string, content: string): TavernWorldInfoEntry {
  return {
    id,
    comment: '[initvar]',
    keys: [],
    secondaryKeys: [],
    content,
    enabled: true,
    constant: false,
    selective: false,
    selectiveLogic: 0 as const,
    order: 100,
    depth: 4,
    position: 'before_char' as const,
    role: 'system' as const,
    probability: 100,
  }
}

describe('正文与提示词的当前楼层', () => {
  it('用户编辑后章节摘要仍能读到修改后的正文', () => {
    const session = Session.create(SessionId('edited-user-floor'))
    const user = session.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: '原文' }],
    }), { surfaceOp: 'append' })
    session.append('tavern/message-edited', {
      targetSeq: user.seq, editor: 'user',
      message: createUserMessage({
        source: { kind: 'tavern-edit', editor: 'user', baseKind: 'user' }, content: [{ type: 'text', text: '修改后' }],
      }),
    })
    expect(collectVisibleStoryFloors(session)).toEqual([{ seq: user.seq, text: '修改后' }])
  })

  it.each(['swipe', 'continue'] as const)('%s 使用当前候选的最新编辑，排除后续楼层', (kind) => {
    const targetSeq = SessionSeq(0)
    const edited = assistantMsg('编辑后的候选')
    const events = [
      surfaceEv(0, 'assistant/message', { turn: 1, step: 1, message: assistantMsg('原稿'), stream: [] }),
      ev(1, 'tavern/swipe-added', { targetSeq, swipeIndex: 1, message: assistantMsg('重写'), activate: true, turn: 1, step: 1 }),
      ev(2, 'tavern/message-edited', { targetSeq, swipeIndex: 1, editor: 'user', message: edited }),
      surfaceEv(3, 'assistant/message', { turn: 2, step: 1, message: assistantMsg('未来楼层'), stream: [] }),
    ]
    if (kind === 'swipe') {
      const result = buildSlicedTranscript(events, { kind, targetSeq, swipeIndex: 2, guidance: '精简' })
      expect(result.regenerationNote).toContain('编辑后的候选')
      expect(result.messages).toEqual([])
    } else {
      const result = buildSlicedTranscript(events, { kind, targetSeq, swipeIndex: 1 })
      expect(result.continueTarget).toEqual(edited)
      expect(result.messages).toEqual([edited])
    }
  })

  it('过滤空白系统消息，开头至多保留一条有效指令', () => {
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '正文' }] })
    const empty = createSystemMessage('  ')
    const prompt = createSystemMessage('有效指令')
    const merged = ensureSingleLeadingSystem([empty, prompt, user])
    expect(merged.map(message => message.role)).toEqual(['system', 'user'])
    expect(merged[0]?.content).toEqual(prompt.content)
    expect(ensureSingleLeadingSystem([empty, user])).toEqual([user])
    expect(ensureSingleLeadingSystem([empty, empty])).toEqual([])
  })
})

describe('scanSessionAssemblyState', () => {
  it('returns every default on an empty event log', () => {
    expect(sessionState.scanSessionAssemblyState([])).toEqual({
      settings: {
        autoCandidates: true,
        mvuInjectMode: 'summary',
        promptMode: 'full',
        injectWorldInfo: true,
        injectPreset: true,
        injectPosture: true,
        injectGuides: true,
      },
      prevTimed: undefined,
      completedAssistantTurns: 0,
      latestGuides: [],
      posture: null,
    })
  })

  it('accumulates settings overrides field by field in one pass', () => {
    const events = [
      ev(1, 'tavern/settings-updated', {
        autoCandidates: false,
        mvuInjectMode: 'display-only',
        promptMode: 'minimal',
        injectWorldInfo: false,
        injectPreset: false,
        injectPosture: false,
        injectGuides: false,
        injectWritingSkills: false,
        backgroundModel: { provider: 'p1', model: 'm1' },
        updatedAt: 1,
      }),
      ev(2, 'tavern/settings-updated', {
        promptMode: 'high-freedom',
        injectGuides: true,
        backgroundModel: null,
        updatedAt: 2,
      }),
      ev(3, 'tavern/settings-updated', {
        promptMode: 'invalid',
        autoCandidates: 'yes',
        injectWritingSkills: true,
        updatedAt: 3,
      }),
    ]
    expect(sessionState.scanSessionAssemblyState(events).settings).toEqual({
      autoCandidates: false,
      mvuInjectMode: 'display-only',
      promptMode: 'high-freedom',
      injectWorldInfo: false,
      injectPreset: false,
      injectPosture: false,
      injectGuides: true,
      injectWritingSkills: true,
      backgroundModel: null,
    })
  })

  it('keeps the latest world-timed-state, guides and posture', () => {
    const olderGuides = [{ id: 'a', text: '旧', enabled: true, createdAt: 1 }]
    const newerGuides = [
      { id: 'b', text: '新', enabled: true, createdAt: 2 },
      { id: 'c', text: '禁用', enabled: false, createdAt: 3 },
    ]
    const events = [
      ev(1, 'tavern/world-timed-state', { turn: 1, entries: { a: { stickyUntilTurn: 2, cooldownUntilTurn: 0 } }, updatedAt: 1 }),
      surfaceEv(2, 'assistant/message', { turn: 1, step: 1, message: assistantMsg('一'), stream: [] }),
      ev(3, 'tavern/guide-updated', { guides: olderGuides, updatedAt: 3 }),
      ev(4, 'tavern/posture-updated', { targetSeq: 2, summary: '旧姿势', characters: [], updatedAt: 4 }),
      surfaceEv(5, 'assistant/message', { turn: 2, step: 1, message: assistantMsg('二'), stream: [] }),
      surfaceEv(6, 'assistant/message', {
        turn: 2, step: 1, message: assistantMsg('替换'), stream: [],
      }, { op: 'replace', startSeq: SessionSeq(5), endSeq: SessionSeq(5) }),
      surfaceEv(7, 'tavern/greeting', { cardId: 'c', cardName: 'C', greetingIndex: 0, greetingTotal: 1, message: assistantMsg('开场') }),
      ev(8, 'tavern/world-timed-state', { turn: 3, entries: { b: { stickyUntilTurn: 5, cooldownUntilTurn: 4 } }, updatedAt: 8 }),
      ev(9, 'tavern/guide-updated', { guides: newerGuides, updatedAt: 9 }),
      ev(10, 'tavern/posture-updated', { targetSeq: 7, summary: '新姿势', characters: [{ name: 'A', posture: '坐着' }], updatedAt: 10 }),
    ]
    const scanned = sessionState.scanSessionAssemblyState(events)
    expect(scanned.prevTimed).toEqual({ turn: 3, entries: { b: { stickyUntilTurn: 5, cooldownUntilTurn: 4 } } })
    expect(scanned.completedAssistantTurns).toBe(2)
    expect(scanned.latestGuides).toEqual(newerGuides)
    expect(scanned.posture?.summary).toBe('新姿势')
  })

  it('ignores non-append assistant events when counting completed turns', () => {
    const events = [
      surfaceEv(1, 'assistant/message', { turn: 1, step: 1, message: assistantMsg('一'), stream: [] }),
      ev(2, 'assistant/message', { turn: 1, step: 1, message: assistantMsg('无标记'), stream: [] }),
      surfaceEv(3, 'assistant/message', {
        turn: 1, step: 1, message: assistantMsg('替换'), stream: [],
      }, { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(1) }),
      ev(4, 'tavern/swipe-added', { targetSeq: 1, swipeIndex: 1, message: assistantMsg('分支'), activate: true, turn: 1, step: 1 }),
      surfaceEv(5, 'tavern/greeting', { cardId: 'c', cardName: 'C', greetingIndex: 0, greetingTotal: 1, message: assistantMsg('开场') }),
    ]
    expect(sessionState.scanSessionAssemblyState(events).completedAssistantTurns).toBe(1)
  })
})

describe('deriveSessionMvuProjection', () => {
  it('merges global WI [initvar] with greeting-embedded <initvar> overrides', () => {
    const events = [
      surfaceEv(1, 'tavern/greeting', {
        cardId: 'c',
        cardName: 'C',
        greetingIndex: 0,
        greetingTotal: 1,
        message: assistantMsg('开场 <initvar>{"hp":9,"extra":true}</initvar>'),
      }),
    ]
    const entries = [initVarEntry('g1', '[initvar]\n{"hp":10,"gold":5}'), initVarEntry('g2', '[initvar]\n{"mp":3}')]
    const projection = sessionState.deriveSessionMvuProjection(events, entries)
    expect(projection.variables).toEqual({ hp: 9, gold: 5, mp: 3, extra: true })
    expect(projection.lastDiff).toEqual([])
    expect(projection.summary).toBe('')
    expect(projection.targetSeq).toBeUndefined()
    expect(projection.swipeIndex).toBeUndefined()
  })

  it('编辑未激活的开场白不会污染当前开场白变量', () => {
    const events = [
      surfaceEv(0, 'tavern/greeting', {
        cardId: 'c', cardName: 'C', greetingIndex: 1, greetingTotal: 2, message: assistantMsg('<initvar>{"hp":10}</initvar>'),
      }),
      ev(1, 'tavern/message-edited', {
        targetSeq: 0, swipeIndex: 0, editor: 'user', message: assistantMsg('<initvar>{"hp":1}</initvar>'),
      }),
    ]
    expect(sessionState.deriveSessionMvuProjection(events, []).variables).toEqual({ hp: 10 })
  })

  it('uses the active greeting swipe when reading greeting <initvar>', () => {
    const events = [
      surfaceEv(1, 'tavern/greeting', {
        cardId: 'c', cardName: 'C', greetingIndex: 0, greetingTotal: 1, message: assistantMsg('A <initvar>{"who":"first"}</initvar>'),
      }),
      ev(2, 'tavern/swipe-selected', {
        targetSeq: 1, swipeIndex: 1, message: assistantMsg('B <initvar>{"who":"second"}</initvar>'),
      }),
      ev(3, 'tavern/message-edited', {
        targetSeq: 1, swipeIndex: 1, editor: 'user', message: assistantMsg('B2 <initvar>{"who":"edited"}</initvar>'),
      }),
    ]
    expect(sessionState.deriveSessionMvuProjection(events, []).variables).toEqual({ who: 'edited' })
  })

  it('ignores commits from inactive swipes and picks the newest active-branch commit', () => {
    const diff = [{ kind: 'set' as const, path: 'gold', before: 1, after: 2 }]
    const events = [
      surfaceEv(1, 'assistant/message', { turn: 1, step: 1, message: assistantMsg('first'), stream: [] }),
      ev(2, 'tavern/swipe-added', { targetSeq: 1, swipeIndex: 1, message: assistantMsg('inactive'), activate: false, turn: 1, step: 1 }),
      ev(3, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 1, variables: { gold: 99 }, summary: 'inactive', changes: [] }),
      ev(4, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 0, variables: { gold: 1 }, summary: 'base', changes: [] }),
      ev(5, 'tavern/swipe-selected', { targetSeq: 1, swipeIndex: 1, message: assistantMsg('activated') }),
      ev(6, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 1, variables: { gold: 2 }, summary: 'active', changes: diff }),
    ]
    const projection = sessionState.deriveSessionMvuProjection(events, [])
    expect(projection.variables).toEqual({ gold: 2 })
    expect(projection.summary).toBe('active')
    expect(projection.lastDiff).toEqual(diff)
    expect(projection.targetSeq).toBe(1)
    expect(projection.swipeIndex).toBe(1)
  })

  it('honours stopAtSeqExclusive and an explicit targetSwipeMap', () => {
    const events = [
      ev(1, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 0, variables: { hp: 10 }, summary: '一', changes: [] }),
      ev(2, 'tavern/state-committed', { targetSeq: 1, swipeIndex: 1, variables: { hp: 20 }, summary: '二', changes: [] }),
      ev(3, 'tavern/state-committed', { targetSeq: 2, swipeIndex: 1, variables: { hp: 30 }, summary: '三', changes: [] }),
    ]
    expect(sessionState.deriveSessionMvuProjection(events, [], { stopAtSeqExclusive: 3 }).variables).toEqual({ hp: 20 })
    expect(
      sessionState.deriveSessionMvuProjection(events, [], { stopAtSeqExclusive: 3, targetSwipeMap: new Map([[1, 0]]) }).variables,
    ).toEqual({ hp: 10 })
    expect(sessionState.deriveSessionMvuProjection(events, [], { stopAtSeqExclusive: 1 }).variables).toEqual({})
  })
})

describe('findLatestAssistantFloor', () => {
  it('tracks the active swipe through greeting, append and swipe selection', () => {
    const events = [
      surfaceEv(1, 'tavern/greeting', {
        cardId: 'c', cardName: 'C', greetingIndex: 2, greetingTotal: 3, message: assistantMsg('开场'),
      }),
      surfaceEv(2, 'assistant/message', { turn: 1, step: 1, message: assistantMsg('正文'), stream: [] }),
      ev(3, 'tavern/swipe-selected', { targetSeq: 2, swipeIndex: 1, message: assistantMsg('切换分支') }),
    ]
    expect(sessionState.findLatestAssistantFloor(events)).toEqual({
      targetSeq: SessionSeq(2), swipeIndex: 1, text: '切换分支',
    })
  })

  it('ignores an inactive swipe-added event and keeps the active floor anchor', () => {
    const events = [
      surfaceEv(1, 'assistant/message', { turn: 1, step: 1, message: assistantMsg('原始'), stream: [] }),
      ev(2, 'tavern/swipe-added', { targetSeq: 1, swipeIndex: 1, message: assistantMsg('未激活分支'), activate: false, turn: 1, step: 1 }),
    ]
    expect(sessionState.findLatestAssistantFloor(events)).toEqual({
      targetSeq: SessionSeq(1), swipeIndex: 0, text: '原始',
    })
  })

  it('ignores an edit targeting an inactive swipe while leaving the active text intact', () => {
    const events = [
      surfaceEv(1, 'assistant/message', { turn: 1, step: 1, message: assistantMsg('原始'), stream: [] }),
      ev(2, 'tavern/swipe-added', { targetSeq: 1, swipeIndex: 1, message: assistantMsg('未激活分支'), activate: false, turn: 1, step: 1 }),
      ev(3, 'tavern/message-edited', { targetSeq: 1, swipeIndex: 1, editor: 'user', message: assistantMsg('编辑未激活分支') }),
      ev(4, 'tavern/swipe-selected', { targetSeq: 1, swipeIndex: 0, message: assistantMsg('原始') }),
    ]
    expect(sessionState.findLatestAssistantFloor(events)).toEqual({
      targetSeq: SessionSeq(1), swipeIndex: 0, text: '原始',
    })
  })

  it('returns the active-branch edit text when the edit matches the active swipe', () => {
    const events = [
      surfaceEv(1, 'tavern/greeting', {
        cardId: 'c', cardName: 'C', greetingIndex: 0, greetingTotal: 1, message: assistantMsg('开场'),
      }),
      ev(2, 'tavern/swipe-added', { targetSeq: 1, swipeIndex: 1, message: assistantMsg('分支'), activate: true, turn: 1, step: 1 }),
      ev(3, 'tavern/message-edited', { targetSeq: 1, swipeIndex: 1, editor: 'user', message: assistantMsg('分支修订') }),
    ]
    expect(sessionState.findLatestAssistantFloor(events)).toEqual({
      targetSeq: SessionSeq(1), swipeIndex: 1, text: '分支修订',
    })
  })

  it('returns null when no assistant floor is present', () => {
    expect(sessionState.findLatestAssistantFloor([])).toBeNull()
    expect(sessionState.findLatestAssistantFloor([
      { ...ev(1, 'user/message', {}), surfaceOp: 'append' } as SessionEvent,
      ev(2, 'tavern/swipe-added', {
        targetSeq: 1, swipeIndex: 1, message: assistantMsg('inactive'), activate: false, turn: 1, step: 1,
      }),
    ])).toBeNull()
  })
})

describe('estimateTavernTokens', () => {
  it('weights CJK characters and Latin text differently', () => {
    expect(sessionState.estimateTavernTokens('你好世界')).toBe(3)
    expect(sessionState.estimateTavernTokens('hello world')).toBe(4)
    expect(sessionState.estimateTavernTokens('你好hello')).toBe(3)
    expect(sessionState.estimateTavernTokens('')).toBe(0)
  })

  it('counts CJK ranges including kana, hangul, fullwidth and extension A', () => {
    expect(sessionState.estimateTavernTokens('あ')).toBe(1)
    expect(sessionState.estimateTavernTokens('한')).toBe(1)
    expect(sessionState.estimateTavernTokens('Ａ')).toBe(1)
    expect(sessionState.estimateTavernTokens('㐀')).toBe(1)
  })

  it('falls back to ~3 characters per token for a numeric char count', () => {
    expect(sessionState.estimateTavernTokens(0)).toBe(0)
    expect(sessionState.estimateTavernTokens(3)).toBe(1)
    expect(sessionState.estimateTavernTokens(4)).toBe(2)
    expect(sessionState.estimateTavernTokens(10)).toBe(4)
  })
})

describe('prompt-assembler backwards-compatible re-exports', () => {
  it('re-exports every session-state runtime helper by identity', () => {
    for (const name of [
      'computeMacroVarOpsCommit',
      'computeNextMvuCommit',
      'deriveSessionMvuProjection',
      'estimateTavernTokens',
      'extractMessageText',
      'findActiveCardBinding',
      'findLatestAssistantFloor',
      'getCachedSessionFold',
      'indexEventsBySeq',
      'isVisibleUserFloorSource',
      'resolveFoldedFloorMessage',
      'resolveLatestBackgroundStatus',
      'resolveScenarioForSession',
      'resolveSessionCandidates',
      'resolveSessionGuides',
      'resolveSessionPosture',
      'resolveSessionSettings',
      'resolveSessionTavernAssets',
      'resolveSessionUserName',
      'resolveWorldTimedState',
      'scanSessionAssemblyState',
    ] as const) {
      expect(assembler[name]).toBe(sessionState[name])
    }
  })
})

describe('getCachedSessionFold', () => {
  /** Build a mutable session-like object exposing `snapshotEvents()` and `append()`. */
  function mutableSession(initial: readonly SessionEvent[] = []) {
    const log: SessionEvent[] = [...initial]
    return {
      log,
      snapshotEvents: () => Object.freeze([...log]),
      append: (event: SessionEvent) => { log.push(event) },
      replace: (events: readonly SessionEvent[]) => { log.splice(0, log.length, ...events) },
    }
  }

  it('reuses the same folded and eventBySeq references on repeated calls', () => {
    const subject = mutableSession([
      surfaceEv(0, 'tavern/greeting', {
        cardId: 'c', cardName: 'C', greetingIndex: 0, greetingTotal: 1, message: assistantMsg('开场'),
      }),
    ])
    const first = sessionState.getCachedSessionFold(subject)
    const second = sessionState.getCachedSessionFold(subject)
    expect(second).toBe(first)
    expect(second.folded).toBe(first.folded)
    expect(second.eventBySeq).toBe(first.eventBySeq)
    expect(second.folded.nodes).toEqual([SessionSeq(0)])
  })

  it('invalidates when an event is appended or the log is replaced/truncated', () => {
    const subject = mutableSession([
      surfaceEv(0, 'tavern/greeting', {
        cardId: 'c', cardName: 'C', greetingIndex: 0, greetingTotal: 1, message: assistantMsg('开场'),
      }),
    ])
    const first = sessionState.getCachedSessionFold(subject)
    subject.append(ev(1, 'tavern/settings-updated', { updatedAt: 2 }))
    const appended = sessionState.getCachedSessionFold(subject)
    expect(appended).not.toBe(first)
    expect(appended.length).toBe(2)
    expect(appended.eventBySeq.has(SessionSeq(1))).toBe(true)
    subject.replace([surfaceEv(0, 'assistant/message', {
      turn: 1, step: 1, message: assistantMsg('替换'), stream: [],
    })])
    const replaced = sessionState.getCachedSessionFold(subject)
    expect(replaced).not.toBe(appended)
    expect(replaced.eventBySeq.has(SessionSeq(1))).toBe(false)
  })
})
