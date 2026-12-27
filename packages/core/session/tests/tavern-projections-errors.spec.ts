/**
 * Validation guards of the first-party pure-tavern message projections.
 */
import { describe, expect, it } from 'vitest'
import {
  createAssistantMessage,
  createSystemMessage,
  createTavernGreetingMessage,
  createUserMessage,
  type AssistantMessage,
  type Message,
} from '@deepseek-ai/dsh-llm'
import {
  deriveEventMessage,
  foldSurface,
  Session,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  tavernMessageEditedProjection,
  tavernSwipeAddedProjection,
  tavernSwipeSelectedProjection,
  type SessionEvent,
  type SessionEventType,
  type SessionMessageProjectionContext,
} from '@deepseek-ai/dsh-session'
import { findBuiltinTavernProjection } from '@deepseek-ai/dsh-session/tavern-projections'

const INVALID_SWIPE_INDICES = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]

/** Build a surface context from the complete event log of a detached Session. */
function contextOf(events: readonly SessionEvent[], nodes: readonly SessionSeq[]): SessionMessageProjectionContext {
  return {
    nodes,
    events,
    baseSeq: SessionLogOffset(events[0]!.seq),
    messages: new Map(),
  }
}

/** Build a projection event at a fixed candidate seq. */
function projectionEvent<T extends 'tavern/swipe-added' | 'tavern/swipe-selected' | 'tavern/message-edited'>(
  type: T,
  data: SessionEvent<T>['data'],
): SessionEvent<T> {
  return { seq: SessionSeq(999), type, time: 0, data } as SessionEvent<T>
}

/** Assistant message used as a valid swipe candidate. */
function assistant(text: string): AssistantMessage {
  return createAssistantMessage({
    content: [{ type: 'text', text }],
    source: { provider: 'mock', model: 'mock-rp' },
  })
}

/** User message used as a valid edit floor and as a malformed swipe candidate. */
function user(text: string): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

describe('tavern projection validation guards', () => {
  /** Four surface floors: greeting, user, assistant, system. */
  function fixture(): {
    context: SessionMessageProjectionContext
    greetingSeq: SessionSeq
    userSeq: SessionSeq
    assistantSeq: SessionSeq
    systemSeq: SessionSeq
  } {
    const session = Session.create(SessionId('tavern-projection-guards'))
    const greeting = session.append('tavern/greeting', {
      cardId: 'card-aria',
      cardName: 'Aria',
      greetingIndex: 0,
      greetingTotal: 1,
      message: createTavernGreetingMessage({
        cardId: 'card-aria',
        cardName: 'Aria',
        greetingIndex: 0,
        greetingTotal: 1,
        content: [{ type: 'text', text: 'Welcome.' }],
      }),
    }, { surfaceOp: 'append' })
    const userFloor = session.append('user/message', user('Pour me an ale.'), { surfaceOp: 'append' })
    const assistantFloor = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: assistant('A foaming mug.'),
      stream: [],
    }, { surfaceOp: 'append' })
    const systemFloor = session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('System note.'),
    }, { surfaceOp: 'append' })
    const events = session.snapshotEvents()
    return {
      context: contextOf(events, [greeting.seq, userFloor.seq, assistantFloor.seq, systemFloor.seq]),
      greetingSeq: greeting.seq,
      userSeq: userFloor.seq,
      assistantSeq: assistantFloor.seq,
      systemSeq: systemFloor.seq,
    }
  }

  it('rejects negative, float, NaN, and non-safe-integer swipeIndex on every projection', () => {
    const { context, assistantSeq, userSeq } = fixture()
    const candidate = assistant('Another take.')
    const editedUser = createUserMessage({
      content: [{ type: 'text', text: 'Two ales.' }],
      source: { kind: 'tavern-edit', editor: 'user', baseKind: 'user' },
    })

    for (const swipeIndex of INVALID_SWIPE_INDICES) {
      expect(() => tavernSwipeAddedProjection.project(projectionEvent('tavern/swipe-added', {
        targetSeq: assistantSeq,
        swipeIndex,
        turn: 1,
        step: 1,
        activate: true,
        message: candidate,
      }), context)).toThrow(/swipeIndex must be a non-negative integer/)

      expect(() => tavernSwipeSelectedProjection.project(projectionEvent('tavern/swipe-selected', {
        targetSeq: assistantSeq,
        swipeIndex,
        message: candidate,
      }), context)).toThrow(/swipeIndex must be a non-negative integer/)

      expect(() => tavernMessageEditedProjection.project(projectionEvent('tavern/message-edited', {
        targetSeq: userSeq,
        swipeIndex,
        editor: 'user',
        message: editedUser,
      }), context)).toThrow(/swipeIndex must be a non-negative integer/)
    }
  })

  it('rejects a target seq that is not active on the session surface', () => {
    const { context, assistantSeq } = fixture()
    const missing = SessionSeq(4242)
    const candidate = assistant('Another take.')
    const editedAssistant = createAssistantMessage({
      content: [{ type: 'text', text: 'Edited.' }],
      source: { provider: 'mock', model: 'mock-rp' },
    })

    expect(() => tavernSwipeAddedProjection.project(projectionEvent('tavern/swipe-added', {
      targetSeq: missing,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: true,
      message: candidate,
    }), context)).toThrow(/is not active on the session surface/)

    expect(() => tavernSwipeSelectedProjection.project(projectionEvent('tavern/swipe-selected', {
      targetSeq: missing,
      swipeIndex: 1,
      message: candidate,
    }), context)).toThrow(/is not active on the session surface/)

    expect(() => tavernMessageEditedProjection.project(projectionEvent('tavern/message-edited', {
      targetSeq: missing,
      editor: 'assistant',
      message: editedAssistant,
    }), context)).toThrow(/is not active on the session surface/)

    // A shadowed target that is still in the log but absent from nodes is rejected too.
    const shadowed = { ...context, nodes: context.nodes.filter(seq => seq !== assistantSeq) }
    expect(() => tavernSwipeSelectedProjection.project(projectionEvent('tavern/swipe-selected', {
      targetSeq: assistantSeq,
      swipeIndex: 0,
      message: candidate,
    }), shadowed)).toThrow(/is not active on the session surface/)
  })

  it('rejects assistant swipes on user and system floors', () => {
    const { context, userSeq, systemSeq } = fixture()
    const candidate = assistant('Another take.')

    for (const [targetSeq, expectedType] of [[userSeq, 'user/message'], [systemSeq, 'system/message']] as const) {
      expect(() => tavernSwipeAddedProjection.project(projectionEvent('tavern/swipe-added', {
        targetSeq,
        swipeIndex: 1,
        turn: 1,
        step: 1,
        activate: true,
        message: candidate,
      }), context)).toThrow(new RegExp(`${expectedType}\\) does not support assistant swipes`))

      expect(() => tavernSwipeSelectedProjection.project(projectionEvent('tavern/swipe-selected', {
        targetSeq,
        swipeIndex: 1,
        message: candidate,
      }), context)).toThrow(new RegExp(`${expectedType}\\) does not support assistant swipes`))
    }
  })

  it('rejects malformed projected messages on added, selected, and edited projections', () => {
    const { context, assistantSeq, userSeq } = fixture()
    const candidate = assistant('Another take.')
    const brokenMessages: readonly Message[] = [
      { ...candidate, id: '' } as never,
      { ...candidate, role: '' } as never,
      { ...candidate, source: {} } as never,
      { id: candidate.id, role: 'assistant', content: [{ type: 'text', text: 'text' }] } as never,
      { ...candidate, content: 'not an array' } as never,
    ]

    for (const message of brokenMessages) {
      expect(() => tavernSwipeAddedProjection.project(projectionEvent('tavern/swipe-added', {
        targetSeq: assistantSeq,
        swipeIndex: 1,
        turn: 1,
        step: 1,
        activate: true,
        message: message as never,
      }), context)).toThrow(/projected message requires/)

      expect(() => tavernSwipeSelectedProjection.project(projectionEvent('tavern/swipe-selected', {
        targetSeq: assistantSeq,
        swipeIndex: 1,
        message: message as never,
      }), context)).toThrow(/projected message requires/)

      expect(() => tavernMessageEditedProjection.project(projectionEvent('tavern/message-edited', {
        targetSeq: userSeq,
        editor: 'user',
        message,
      }), context)).toThrow(/projected message requires/)
    }

    // Non-object payloads fail before any field inspection.
    for (const nonObject of [null, ['not', 'an', 'object'], 42, 'text']) {
      expect(() => tavernSwipeSelectedProjection.project(projectionEvent('tavern/swipe-selected', {
        targetSeq: assistantSeq,
        swipeIndex: 1,
        message: nonObject as never,
      }), context)).toThrow(/projected message must be an object/)
    }
  })

  it('rejects a projected swipe message whose role is not assistant', () => {
    const { context, assistantSeq } = fixture()
    expect(() => tavernSwipeAddedProjection.project(projectionEvent('tavern/swipe-added', {
      targetSeq: assistantSeq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: true,
      message: user('Wrong role.') as never,
    }), context)).toThrow(/expected assistant role message, got "user"/)

    expect(() => tavernSwipeSelectedProjection.project(projectionEvent('tavern/swipe-selected', {
      targetSeq: assistantSeq,
      swipeIndex: 1,
      message: createSystemMessage('Wrong role.') as never,
    }), context)).toThrow(/expected assistant role message, got "system"/)
  })

  it('rejects role mismatches on tavern/message-edited', () => {
    const { context, greetingSeq, userSeq, assistantSeq, systemSeq } = fixture()

    expect(() => tavernMessageEditedProjection.project(projectionEvent('tavern/message-edited', {
      targetSeq: userSeq,
      editor: 'assistant',
      message: assistant('Assistant cannot rewrite a user floor.'),
    }), context)).toThrow(/role "assistant" mismatches target role "user"/)

    expect(() => tavernMessageEditedProjection.project(projectionEvent('tavern/message-edited', {
      targetSeq: greetingSeq,
      editor: 'user',
      message: user('User cannot rewrite a greeting floor.'),
    }), context)).toThrow(/role "user" mismatches target role "assistant"/)

    expect(() => tavernMessageEditedProjection.project(projectionEvent('tavern/message-edited', {
      targetSeq: assistantSeq,
      editor: 'system',
      message: createSystemMessage('System cannot rewrite an assistant floor.'),
    }), context)).toThrow(/role "system" mismatches target role "assistant"/)

    expect(() => tavernMessageEditedProjection.project(projectionEvent('tavern/message-edited', {
      targetSeq: systemSeq,
      editor: 'assistant',
      message: assistant('Assistant cannot rewrite a system floor.'),
    }), context)).toThrow(/role "assistant" mismatches target role "system"/)
  })

  it('rejects edits on surface types without a projected role', () => {
    const session = Session.create(SessionId('tavern-projection-uneditable'))
    const tool = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        id: 'tool-1',
        role: 'tool',
        content: [{ type: 'text', text: 'rolled 17' }],
        source: { kind: 'tool', callId: 'call-1' },
        toolCallId: 'call-1',
      } as never,
    }, { surfaceOp: 'append' })
    const events = session.snapshotEvents()
    const context = contextOf(events, [tool.seq])

    expect(() => tavernMessageEditedProjection.project(projectionEvent('tavern/message-edited', {
      targetSeq: tool.seq,
      editor: 'assistant',
      message: assistant('Tool results are not editable.'),
    }), context)).toThrow(/is not editable/)
  })

  it('validates target, message, and swipeIndex when activate is false and returns an empty map', () => {
    const { context, assistantSeq, userSeq, systemSeq } = fixture()
    const candidate = assistant('Dormant candidate.')
    const event = (data: SessionEvent<'tavern/swipe-added'>['data']) =>
      tavernSwipeAddedProjection.project(projectionEvent('tavern/swipe-added', data), context)

    expect(event({
      targetSeq: assistantSeq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: false,
      message: candidate,
    }).size).toBe(0)

    expect(() => event({
      targetSeq: SessionSeq(4242),
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: false,
      message: candidate,
    })).toThrow(/is not active on the session surface/)

    expect(() => event({
      targetSeq: userSeq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: false,
      message: candidate,
    })).toThrow(/does not support assistant swipes/)

    expect(() => event({
      targetSeq: assistantSeq,
      swipeIndex: -1,
      turn: 1,
      step: 1,
      activate: false,
      message: candidate,
    })).toThrow(/swipeIndex must be a non-negative integer/)

    expect(() => event({
      targetSeq: assistantSeq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: false,
      message: { ...candidate, id: '' } as never,
    })).toThrow(/projected message requires a non-empty id/)

    expect(() => event({
      targetSeq: assistantSeq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: false,
      message: user('Wrong role.') as never,
    })).toThrow(/expected assistant role message, got "user"/)

    expect(() => event({
      targetSeq: systemSeq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: false,
      message: candidate,
    })).toThrow(/does not support assistant swipes/)
  })

  it('keeps the active swipe projected when an edit targets an inactive swipe', () => {
    const session = Session.create(SessionId('tavern-projection-inactive-edit'))
    const floor = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: assistant('Swipe zero.'),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('tavern/swipe-added', {
      targetSeq: floor.seq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: false,
      message: assistant('Swipe one.'),
    })
    session.append('tavern/message-edited', {
      targetSeq: floor.seq,
      swipeIndex: 1,
      editor: 'assistant',
      message: assistant('Edited swipe one.'),
    })
    const folded = foldSurface(session.snapshotEvents())
    expect(deriveEventMessage(floor, folded.projectedMessages)?.content)
      .toEqual([{ type: 'text', text: 'Swipe zero.' }])
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'Swipe zero.' }])
  })

  it('finds each builtin tavern projection and ignores non-tavern event types', () => {
    expect(findBuiltinTavernProjection('tavern/swipe-added')).toBe(tavernSwipeAddedProjection)
    expect(findBuiltinTavernProjection('tavern/swipe-selected')).toBe(tavernSwipeSelectedProjection)
    expect(findBuiltinTavernProjection('tavern/message-edited')).toBe(tavernMessageEditedProjection)

    for (const type of [
      'tavern/card-bound',
      'tavern/greeting',
      'tavern/state-committed',
      'user/message',
      'assistant/message',
      'system/message',
      'turn/start',
    ] satisfies readonly SessionEventType[]) {
      expect(findBuiltinTavernProjection(type)).toBeUndefined()
    }
  })
})
