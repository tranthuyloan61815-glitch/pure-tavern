import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  createAssistantMessage,
  createSystemMessage,
  createTavernGreetingMessage,
  createUserMessage,
  freezeMessage,
} from '@deepseek-ai/dsh-llm'
import SessionStore, {
  KNOWN_SESSION_EVENT_TYPES,
  Session,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  buildSwipeForkSeed,
  foldSurface,
  tavernMessageEditedProjection,
  tavernMessageProjections,
  tavernSwipeAddedProjection,
  tavernSwipeSelectedProjection,
  type SessionMessageProjectionContext,
} from '@deepseek-ai/dsh-session'
import { currentSessionMessageProjections } from '@deepseek-ai/dsh-session-format-catalog/message-projections'

describe('Pure Tavern core session events and projections', () => {
  it('registers all tavern first-class events in KNOWN_SESSION_EVENT_TYPES', () => {
    for (const type of [
      'tavern/card-bound',
      'tavern/greeting',
      'tavern/swipe-added',
      'tavern/swipe-selected',
      'tavern/message-edited',
      'tavern/state-committed',
    ]) {
      expect(KNOWN_SESSION_EVENT_TYPES.has(type)).toBe(true)
    }
    expect(currentSessionMessageProjections).toEqual(expect.arrayContaining([...tavernMessageProjections]))
  })

  it('appends tavern/floor-speaker with exact fields and registers it in KNOWN_SESSION_EVENT_TYPES', () => {
    expect(KNOWN_SESSION_EVENT_TYPES.has('tavern/floor-speaker')).toBe(true)

    const session = Session.create(SessionId('tavern-floor-speaker'))
    const assistantEvent = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'A foaming mug.' }],
        source: { provider: 'mock', model: 'mock-rp' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const floorSpeaker = session.append('tavern/floor-speaker', {
      targetSeq: assistantEvent.seq,
      swipeIndex: 0,
      cardId: 'card-a',
      cardName: 'Alice',
    })

    expect(floorSpeaker.type).toBe('tavern/floor-speaker')
    expect(floorSpeaker.data).toEqual({
      targetSeq: assistantEvent.seq,
      swipeIndex: 0,
      cardId: 'card-a',
      cardName: 'Alice',
    })
    expect(session.snapshotEvents().at(-1)).toEqual(floorSpeaker)
  })

  it('preserves post-boundary floor-speaker and MVU commit for targetSeq <= boundary in buildSwipeForkSeed', () => {
    const session = Session.create(SessionId('tavern-fork-carry'))
    session.append('turn/start', { turn: 1 })
    const floor1 = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'Bob speaks.' }],
        source: { provider: 'mock', model: 'mock-rp' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('tavern/floor-speaker', {
      targetSeq: floor1.seq,
      swipeIndex: 0,
      cardId: 'card-bob',
      cardName: 'Bob',
    })
    session.append('tavern/state-committed', {
      targetSeq: floor1.seq,
      swipeIndex: 0,
      variables: { trust: 42 },
      summary: 'trust=42',
    })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const floor2 = session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'Later floor.' }],
        source: { provider: 'mock', model: 'mock-rp' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('tavern/floor-speaker', {
      targetSeq: floor2.seq,
      swipeIndex: 0,
      cardId: 'card-alice',
      cardName: 'Alice',
    })

    const seed = buildSwipeForkSeed(session.snapshotEvents(), floor1.seq)
    const speakers = seed.filter(ev => ev.type === 'tavern/floor-speaker')
    const commits = seed.filter(ev => ev.type === 'tavern/state-committed')
    expect(speakers).toHaveLength(1)
    expect(speakers[0]?.data).toMatchObject({ targetSeq: floor1.seq, cardId: 'card-bob', cardName: 'Bob' })
    expect(commits).toHaveLength(1)
    expect(commits[0]?.data).toMatchObject({ targetSeq: floor1.seq, variables: { trust: 42 } })
  })

  it.each([false, true])('分叉只继承各楼层目标候选的编辑、发言人、变量和姿态，显式指定：%s', (explicit) => {
    const session = Session.create(SessionId('tavern-fork-swipe'))
    const reply = (text: string) => createAssistantMessage({
      content: [{ type: 'text', text }], source: { provider: 'mock', model: 'mock' },
    })
    const floor = (turn: number) => session.append('assistant/message', {
      turn, step: 1, message: reply('原文'), stream: [],
    }, { surfaceOp: 'append' }).seq
    const first = floor(1)
    session.append('tavern/swipe-added', {
      targetSeq: first, swipeIndex: 1, activate: true, turn: 1, step: 1, message: reply('候选一'),
    })
    session.append('tavern/swipe-added', {
      targetSeq: first, swipeIndex: 2, activate: false, turn: 1, step: 1, message: reply('候选二'),
    })
    const boundary = floor(2)
    const selected = explicit ? 1 : 0
    const overlay = (targetSeq: SessionSeq, swipeIndex: number, text: string) => {
      session.append('tavern/swipe-selected', { targetSeq, swipeIndex, message: reply(text) })
      session.append('tavern/message-edited', { targetSeq, swipeIndex, editor: 'user', message: reply(text) })
      session.append('tavern/floor-speaker', { targetSeq, swipeIndex, cardId: text, cardName: text })
      session.append('tavern/state-committed', { targetSeq, swipeIndex, variables: { text } })
      session.append('tavern/posture-updated', { targetSeq, summary: text, characters: [], updatedAt: 1 })
    }
    overlay(first, 1, '第一层')
    overlay(boundary, selected, '第二层')
    overlay(first, 0, '忽略旧分支')
    overlay(boundary, 1 - selected, '忽略新分支')
    overlay(floor(3), 0, '忽略后续楼层')
    const selection = explicit ? { targetSeq: boundary, swipeIndex: selected, message: reply('指定候选') } : undefined
    const seed = buildSwipeForkSeed(session.snapshotEvents(), boundary, selection)
    const expected = ['第一层', '第二层']
    expect(seed.filter(e => e.type === 'tavern/floor-speaker').map(e => e.data.cardName)).toEqual(expected)
    expect(seed.filter(e => e.type === 'tavern/state-committed').map(e => e.data.variables)).toEqual(expected.map(text => ({ text })))
    expect(seed.filter(e => e.type === 'tavern/posture-updated').map(e => e.data.summary)).toEqual(expected)
    expect(seed.filter(e => e.type === 'tavern/message-edited')).toHaveLength(2)
    const folded = foldSurface(seed, [...tavernMessageProjections])
    expect(folded.nodes).toEqual([first, boundary])
    expect(folded.nodes.map(seq => folded.projectedMessages.get(seq)?.content)).toEqual(expected.map(text => [{ type: 'text', text }]))
    expect(seed.every((event, index) => event.seq === index)).toBe(true)
  })

  it('supports greeting surface nodes, swipe additions/switching, and in-place edits without external projection registration', () => {
    const session = Session.create(SessionId('tavern-core-1'))
    session.append('tavern/card-bound', {
      cardId: 'card-aria',
      cardName: 'Aria',
      cardRevisionId: 'rev-1',
      greetings: ['Welcome to the tavern, traveler.', 'Wait—you again?!'],
      initialGreetingIndex: 0,
      presetId: 'preset-roleplay',
      worldInfoIds: ['wi-tavern'],
    })

    const greetingMsg = createTavernGreetingMessage({
      cardId: 'card-aria',
      cardName: 'Aria',
      greetingIndex: 0,
      greetingTotal: 2,
      content: [{ type: 'text', text: 'Welcome to the tavern, traveler.' }],
    })
    const greetingEvent = session.append('tavern/greeting', {
      cardId: 'card-aria',
      cardName: 'Aria',
      greetingIndex: 0,
      greetingTotal: 2,
      message: greetingMsg,
    }, { surfaceOp: 'append' })

    // 未发送任何用户消息即可直接投影出开场白助手消息
    expect(session.surface.nodes).toEqual([greetingEvent.seq])
    expect(session.deriveMessages()).toEqual([greetingMsg])

    // 切换开场白到第 2 条
    const altGreetingMsg = createTavernGreetingMessage({
      cardId: 'card-aria',
      cardName: 'Aria',
      greetingIndex: 1,
      greetingTotal: 2,
      content: [{ type: 'text', text: 'Wait—you again?!' }],
    })
    session.append('tavern/swipe-selected', {
      targetSeq: greetingEvent.seq,
      swipeIndex: 1,
      message: altGreetingMsg,
    })
    expect(session.deriveMessages()).toEqual([altGreetingMsg])

    // 用户输入并生成助手主回复 + 第二条 Swipe + 原地编辑
    const userEvent = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Pour me an ale.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const assistantV1 = createAssistantMessage({
      content: [{ type: 'text', text: 'She slides a foaming mug across the oak.' }],
      source: { provider: 'mock', model: 'mock-rp' },
    })
    const assistantEvent = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: assistantV1,
      stream: [],
    }, { surfaceOp: 'append' })

    const assistantV2 = createAssistantMessage({
      content: [{ type: 'text', text: 'She eyes your coin purse first.' }],
      source: { provider: 'mock', model: 'mock-rp' },
    })
    session.append('tavern/swipe-added', {
      targetSeq: assistantEvent.seq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: true,
      message: assistantV2,
    })
    expect(session.deriveMessages().map(m => m.content)).toEqual([
      altGreetingMsg.content,
      [{ type: 'text', text: 'Pour me an ale.' }],
      assistantV2.content,
    ])

    // 切回 swipe 0，然后对用户消息执行原地编辑（不破坏 seq 与表面顺序）
    session.append('tavern/swipe-selected', {
      targetSeq: assistantEvent.seq,
      swipeIndex: 0,
      message: assistantV1,
    })
    const editedUser = createUserMessage({
      content: [{ type: 'text', text: 'Two ales, please.' }],
      source: { kind: 'tavern-edit', editor: 'user', baseKind: 'user' },
    })
    session.append('tavern/message-edited', {
      targetSeq: userEvent.seq,
      editor: 'user',
      message: editedUser,
    })

    // 也支持用 tavern/message-edited 编辑带有 tavrn-edit 来源的系统消息
    const sys = session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('Initial system.'),
    }, { surfaceOp: 'append' })
    const editedSys = freezeMessage({
      id: sys.data.message.id,
      role: 'system',
      content: [{ type: 'text', text: 'Edited system.' }],
      source: { kind: 'tavern-edit', editor: 'system', baseKind: 'system-prompt' },
    })
    session.append('tavern/message-edited', {
      targetSeq: sys.seq,
      editor: 'system',
      message: editedSys,
    })

    session.append('tavern/state-committed', {
      targetSeq: assistantEvent.seq,
      turn: 1,
      swipeIndex: 0,
      variables: { gold: 10, trust: 2 },
      summary: 'Initialized tavern ledger',
    })

    const derived = session.deriveMessages()
    expect(derived.map(m => m.content)).toEqual([
      altGreetingMsg.content,
      editedUser.content,
      assistantV1.content,
      editedSys.content,
    ])

    // 离线 foldSurface 与 fromRestore 在未显式传递插件投影列表时也能正确重放
    const offline = foldSurface(session.snapshotEvents())
    expect(offline.nodes).toEqual([greetingEvent.seq, userEvent.seq, assistantEvent.seq, sys.seq])
    expect(offline.projectedMessages.get(assistantEvent.seq)).toEqual(assistantV1)
    expect(offline.projectedMessages.get(userEvent.seq)).toEqual(editedUser)
  })

  it('forks at an explicit swipe selection via SessionStore.forkAt without mutating parent history', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const parent = ctx.sessions.create(SessionId('tavern-parent'))

    const greeting = createTavernGreetingMessage({
      cardId: 'card-1',
      cardName: 'Bard',
      greetingIndex: 0,
      greetingTotal: 1,
      content: [{ type: 'text', text: 'Song begins.' }],
    })
    parent.append('tavern/greeting', {
      cardId: 'card-1',
      cardName: 'Bard',
      greetingIndex: 0,
      greetingTotal: 1,
      message: greeting,
    }, { surfaceOp: 'append' })

    const swipe0 = createAssistantMessage({
      content: [{ type: 'text', text: 'Branch A reply' }],
      source: { provider: 'mock', model: 'mock' },
    })
    const swipe1 = createAssistantMessage({
      content: [{ type: 'text', text: 'Branch B reply' }],
      source: { provider: 'mock', model: 'mock' },
    })
    const floor = parent.append('assistant/message', {
      turn: 1,
      step: 1,
      message: swipe0,
      stream: [],
    }, { surfaceOp: 'append' })
    parent.append('tavern/swipe-added', {
      targetSeq: floor.seq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: false,
      message: swipe1,
    })

    // 父会话仍激活 Branch A
    expect(parent.deriveMessages().map(m => m.content)).toEqual([
      greeting.content,
      swipe0.content,
    ])

    // 从该楼层以 Branch B 开新子会话
    const child = ctx.sessions.forkAt(parent, {
      boundary: floor.seq,
      childSessionId: SessionId('tavern-child-branch-b'),
      swipeSelection: {
        targetSeq: floor.seq,
        swipeIndex: 1,
        message: swipe1,
      },
    })

    expect(child.inheritedEventCount).toBe(SessionLogOffset(floor.seq + 1))
    expect(child.deriveMessages().map(m => m.content)).toEqual([
      greeting.content,
      swipe1.content,
    ])
    // 父会话未被子分支修改
    expect(parent.deriveMessages().map(m => m.content)).toEqual([
      greeting.content,
      swipe0.content,
    ])

    await ctx.fiber.dispose()
  })

  it('rejects a swipe or edit whose durable decision does not fit the history', () => {
    const session = Session.create(SessionId('tavern-rejections'))
    const userEvent = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Pour me an ale.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const assistantEvent = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'A foaming mug.' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const assistant = createAssistantMessage({
      content: [{ type: 'text', text: 'Another take.' }],
      source: { provider: 'mock', model: 'mock' },
    })
    const user = createUserMessage({
      content: [{ type: 'text', text: 'Two ales.' }],
      source: { kind: 'tavern-edit', editor: 'user', baseKind: 'user' },
    })

    const events = session.snapshotEvents()
    const context = (nodes: readonly SessionSeq[]): SessionMessageProjectionContext => ({
      nodes,
      events,
      baseSeq: SessionLogOffset(events[0]!.seq),
      messages: new Map(),
    })

    // A swipe index must be a non-negative safe integer.
    expect(() => tavernSwipeAddedProjection.project({
      seq: SessionSeq(99),
      type: 'tavern/swipe-added',
      time: 0,
      data: {
        targetSeq: assistantEvent.seq,
        swipeIndex: -1,
        turn: 1,
        step: 1,
        activate: true,
        message: assistant,
      },
    }, context([userEvent.seq, assistantEvent.seq]))).toThrow(/swipeIndex must be a non-negative integer/)

    // A target that is not on the surface cannot be projected.
    expect(() => tavernSwipeSelectedProjection.project({
      seq: SessionSeq(99),
      type: 'tavern/swipe-selected',
      time: 0,
      data: { targetSeq: SessionSeq(4242), swipeIndex: 0, message: assistant },
    }, context([userEvent.seq, assistantEvent.seq]))).toThrow(/is not active on the session surface/)

    // Only assistant and greeting floors carry swipes.
    expect(() => tavernSwipeAddedProjection.project({
      seq: SessionSeq(99),
      type: 'tavern/swipe-added',
      time: 0,
      data: {
        targetSeq: userEvent.seq,
        swipeIndex: 1,
        turn: 1,
        step: 1,
        activate: true,
        message: assistant,
      },
    }, context([userEvent.seq, assistantEvent.seq]))).toThrow(/does not support assistant swipes/)

    // An edit cannot change a floor into a different role.
    expect(() => tavernMessageEditedProjection.project({
      seq: SessionSeq(99),
      type: 'tavern/message-edited',
      time: 0,
      data: { targetSeq: userEvent.seq, editor: 'user', message: assistant },
    }, context([userEvent.seq, assistantEvent.seq]))).toThrow(/mismatches target role/)

    // An edit swipe index is validated the same way.
    expect(() => tavernMessageEditedProjection.project({
      seq: SessionSeq(99),
      type: 'tavern/message-edited',
      time: 0,
      data: { targetSeq: userEvent.seq, swipeIndex: 1.5, editor: 'user', message: user },
    }, context([userEvent.seq, assistantEvent.seq]))).toThrow(/swipeIndex must be a non-negative integer/)

    // A negative integer reaches the range check past the integer check.
    expect(() => tavernMessageEditedProjection.project({
      seq: SessionSeq(99),
      type: 'tavern/message-edited',
      time: 0,
      data: { targetSeq: userEvent.seq, swipeIndex: -1, editor: 'user', message: user },
    }, context([userEvent.seq, assistantEvent.seq]))).toThrow(/swipeIndex must be a non-negative integer/)

    // A projected message needs a non-empty id, a role, a source kind, and array content.
    for (const broken of [
      { ...assistant, id: '' },
      { ...assistant, role: '' },
      { ...assistant, source: {} },
      { ...assistant, content: 'not an array' },
    ]) {
      expect(() => tavernMessageEditedProjection.project({
        seq: SessionSeq(99),
        type: 'tavern/message-edited',
        time: 0,
        data: { targetSeq: assistantEvent.seq, editor: 'assistant', message: broken as never },
      }, context([userEvent.seq, assistantEvent.seq]))).toThrow(/projected message requires/)
    }
  })

  it('rejects a tavern/greeting that cites source events', () => {
    const session = Session.create(SessionId('tavern-greeting-sources'))
    expect(() => session.append('tavern/greeting', {
      cardId: 'card-1',
      cardName: 'Bard',
      greetingIndex: 0,
      greetingTotal: 1,
      message: createTavernGreetingMessage({
        cardId: 'card-1',
        cardName: 'Bard',
        greetingIndex: 0,
        greetingTotal: 1,
        content: [{ type: 'text', text: 'Song begins.' }],
      }),
    }, { surfaceOp: 'append', sourceEventSeqs: [SessionSeq(0)] } as never)).toThrow(/embeds its content directly/)
  })

  it('projects a swipe whose target event is outside the window slice', () => {
    const session = Session.create(SessionId('tavern-window-edge'))
    const floor = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'A foaming mug.' }],
        source: { provider: 'mock', model: 'mock-rp' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const message = createAssistantMessage({
      content: [{ type: 'text', text: 'Another take.' }],
      source: { provider: 'mock', model: 'mock-rp' },
    })
    // The surface names the target, but the window slice starts after it, so
    // no event is readable for it and the role check has nothing to compare.
    const context: SessionMessageProjectionContext = {
      nodes: [floor.seq],
      events: [],
      baseSeq: SessionLogOffset(floor.seq + 1),
      messages: new Map(),
    }
    const projected = tavernSwipeSelectedProjection.project({
      seq: SessionSeq(99),
      type: 'tavern/swipe-selected',
      time: 0,
      data: { targetSeq: floor.seq, swipeIndex: 0, message },
    }, context)
    expect(projected.get(floor.seq)).toEqual(message)
  })

  it('rejects a projected message that is not an object', () => {
    const session = Session.create(SessionId('tavern-non-object'))
    const floor = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'A foaming mug.' }],
        source: { provider: 'mock', model: 'mock-rp' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    const events = session.snapshotEvents()
    const context: SessionMessageProjectionContext = {
      nodes: [floor.seq],
      events,
      baseSeq: SessionLogOffset(events[0]!.seq),
      messages: new Map(),
    }

    // A projection reads a durable event's payload, so a null or an array
    // payload is what a malformed row would carry.
    for (const broken of [null, ['not', 'an', 'object']]) {
      expect(() => tavernSwipeSelectedProjection.project({
        seq: SessionSeq(99),
        type: 'tavern/swipe-selected',
        time: 0,
        data: { targetSeq: floor.seq, swipeIndex: 0, message: broken as never },
      }, context)).toThrow(/projected message must be an object/)
    }
  })

  it('rejects a swipe whose message is not an assistant role', () => {
    const session = Session.create(SessionId('tavern-swipe-role'))
    const floor = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'A foaming mug.' }],
        source: { provider: 'mock', model: 'mock-rp' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    const events = session.snapshotEvents()
    const context: SessionMessageProjectionContext = {
      nodes: [floor.seq],
      events,
      baseSeq: SessionLogOffset(events[0]!.seq),
      messages: new Map(),
    }
    const user = createUserMessage({
      content: [{ type: 'text', text: 'Two ales.' }],
      source: { kind: 'tavern-edit', editor: 'user', baseKind: 'user' },
    })

    expect(() => tavernSwipeAddedProjection.project({
      seq: SessionSeq(99),
      type: 'tavern/swipe-added',
      time: 0,
      // The durable event type names an assistant message; the role guard is
      // what rejects a row that carries another role.
      data: { targetSeq: floor.seq, swipeIndex: 1, turn: 1, step: 1, activate: true, message: user as never },
    }, context)).toThrow(/expected assistant role message, got "user"/)
  })

  it('rejects an edit whose target type carries no role', () => {
    const session = Session.create(SessionId('tavern-uneditable'))
    // A tool result joins the surface but names no projected message role, so
    // it is not an editable floor.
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
    const context: SessionMessageProjectionContext = {
      nodes: [tool.seq],
      events,
      baseSeq: SessionLogOffset(events[0]!.seq),
      messages: new Map(),
    }
    const message = createAssistantMessage({
      content: [{ type: 'text', text: 'A foaming mug.' }],
      source: { provider: 'mock', model: 'mock-rp' },
    })

    expect(() => tavernMessageEditedProjection.project({
      seq: SessionSeq(99),
      type: 'tavern/message-edited',
      time: 0,
      data: { targetSeq: tool.seq, editor: 'assistant', message },
    }, context)).toThrow(/is not editable/)
  })

  it('projects an edit whose target event is outside the window slice', () => {
    const session = Session.create(SessionId('tavern-edit-window-edge'))
    const floor = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'A foaming mug.' }],
        source: { provider: 'mock', model: 'mock-rp' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    // The edited message keeps the floor's identity and takes a tavern-edit source.
    const message = freezeMessage({
      id: floor.data.message.id,
      role: 'assistant',
      content: [{ type: 'text', text: 'An edited reply.' }],
      source: { kind: 'tavern-edit', editor: 'assistant', baseKind: 'assistant' },
    })
    // No window event names the target, so no role is expected and the edit
    // projects the message it carries.
    const context: SessionMessageProjectionContext = {
      nodes: [floor.seq],
      events: [],
      baseSeq: SessionLogOffset(floor.seq + 1),
      messages: new Map(),
    }
    const projected = tavernMessageEditedProjection.project({
      seq: SessionSeq(99),
      type: 'tavern/message-edited',
      time: 0,
      data: { targetSeq: floor.seq, editor: 'assistant', message },
    }, context)
    expect(projected.get(floor.seq)).toEqual(message)
  })
})
