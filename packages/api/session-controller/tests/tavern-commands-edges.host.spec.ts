/**
 * The pure-tavern command edge paths: the swipe candidate resolver's own
 * branches, the idle-agent and target guards, the bind options, the edit
 * role paths, the truncate error mapping, the fork boundaries, and the
 * import branches.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  createAssistantMessage,
  createSystemMessage,
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { resolveSwipeCandidateMessage } from '../src/tavern-commands.ts'
import { installSessionReadTestServices } from './test-remote.ts'

class InlineMockAdapter extends LlmAdapter {
  private readonly replies: string[]
  constructor(replies: string[]) {
    super()
    this.replies = [...replies]
  }
  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    const text = this.replies.shift() ?? 'Default mock reply'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('resolveSwipeCandidateMessage', () => {
  const seq = (value: number): ReturnType<typeof SessionSeq> => SessionSeq(value)

  /** One greeting floor with the given card binding. */
  function greetingEvent(targetSeq: number, cardId = 'card-1'): SessionEvent<'tavern/greeting'> {
    return {
      seq: seq(targetSeq),
      type: 'tavern/greeting',
      time: 0,
      data: {
        cardId,
        cardName: 'Bard',
        greetingIndex: 0,
        greetingTotal: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Song begins.' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
      surfaceOp: 'append',
    }
  }

  /** One card binding that names the given greetings. */
  function boundEvent(boundSeq: number, greetings: readonly string[], cardId = 'card-1'): SessionEvent<'tavern/card-bound'> {
    return {
      seq: seq(boundSeq),
      type: 'tavern/card-bound',
      time: 0,
      data: { cardId, cardName: 'Bard', greetings: [...greetings], initialGreetingIndex: 0 },
    }
  }

  /** One assistant floor carrying the given text. */
  function assistantEvent(floorSeq: number, text: string): SessionEvent<'assistant/message'> {
    return {
      seq: seq(floorSeq),
      type: 'assistant/message',
      time: 0,
      data: {
        turn: 1,
        step: 1,
        message: createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'mock', model: 'mock' } }),
        stream: [],
      },
      surfaceOp: 'append',
    }
  }

  /** One swipe a later event adds to a floor. */
  function swipeAddedEvent(eventSeq: number, target: number, swipeIndex: number, text: string): SessionEvent<'tavern/swipe-added'> {
    return {
      seq: seq(eventSeq),
      type: 'tavern/swipe-added',
      time: 0,
      data: {
        targetSeq: seq(target),
        swipeIndex,
        turn: 1,
        step: 1,
        activate: true,
        message: createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'mock', model: 'mock' } }),
      },
    }
  }

  /** One edit a later event applies to a floor. */
  function editedEvent(
    eventSeq: number,
    target: number,
    message: SessionEvent<'tavern/message-edited'>['data']['message'],
    swipeIndex?: number,
  ): SessionEvent<'tavern/message-edited'> {
    return {
      seq: seq(eventSeq),
      type: 'tavern/message-edited',
      time: 0,
      data: {
        targetSeq: seq(target),
        ...(swipeIndex === undefined ? {} : { swipeIndex }),
        editor: message.role === 'user' ? 'user' : 'assistant',
        message,
      },
    }
  }

  it('refuses a swipe index that is not a non-negative safe integer', () => {
    const events = [greetingEvent(1)]
    expect(resolveSwipeCandidateMessage(events, seq(1), -1)).toBeUndefined()
    expect(resolveSwipeCandidateMessage(events, seq(1), 1.5)).toBeUndefined()
    expect(resolveSwipeCandidateMessage(events, seq(1), Number.NaN)).toBeUndefined()
  })

  it('refuses a target the event list does not hold', () => {
    expect(resolveSwipeCandidateMessage([greetingEvent(1)], seq(9), 0)).toBeUndefined()
  })

  it('refuses a target that is neither a greeting nor an assistant floor', () => {
    const user: SessionEvent<'user/message'> = {
      seq: seq(1),
      type: 'user/message',
      time: 0,
      data: createUserMessage({ content: [{ type: 'text', text: 'Hi.' }], source: { kind: 'user' } }),
      surfaceOp: 'append',
    }
    expect(resolveSwipeCandidateMessage([user], seq(1), 0)).toBeUndefined()
  })

  it('rebuilds a greeting candidate from the latest binding of the same card', () => {
    const events = [boundEvent(0, ['first', 'second']), greetingEvent(1)]
    const candidate = resolveSwipeCandidateMessage(events, seq(1), 1)
    expect(candidate?.content).toEqual([{ type: 'text', text: 'second' }])
  })

  it('ignores a binding that names another card', () => {
    const events = [boundEvent(0, ['first', 'second'], 'other-card'), greetingEvent(1)]
    // No binding matches this card, so only the recorded index answers.
    expect(resolveSwipeCandidateMessage(events, seq(1), 0)?.content).toEqual([{ type: 'text', text: 'Song begins.' }])
    expect(resolveSwipeCandidateMessage(events, seq(1), 1)).toBeUndefined()
  })

  it('ignores a binding that came after the greeting floor', () => {
    const events = [greetingEvent(1), boundEvent(2, ['first', 'second'])]
    expect(resolveSwipeCandidateMessage(events, seq(1), 1)).toBeUndefined()
  })

  it('falls back to the recorded greeting when the binding runs out of greetings', () => {
    const events = [boundEvent(0, ['only']), greetingEvent(1)]
    expect(resolveSwipeCandidateMessage(events, seq(1), 0)?.content).toEqual([{ type: 'text', text: 'only' }])
    // Index 1 is past the binding, and the recorded index is 0, so nothing answers.
    expect(resolveSwipeCandidateMessage(events, seq(1), 1)).toBeUndefined()
  })

  it('answers an assistant floor only at swipe zero', () => {
    const floor = assistantEvent(1, 'Reply.')
    expect(resolveSwipeCandidateMessage([floor], seq(1), 0)?.content).toEqual([{ type: 'text', text: 'Reply.' }])
    expect(resolveSwipeCandidateMessage([floor], seq(1), 1)).toBeUndefined()
  })

  it('adopts a swipe added after the floor and the latest edit over it', () => {
    const floor = assistantEvent(1, 'v0')
    const added = swipeAddedEvent(2, 1, 1, 'v1')
    expect(resolveSwipeCandidateMessage([floor, added], seq(1), 1)?.content).toEqual([{ type: 'text', text: 'v1' }])

    // 未指定候选的编辑属于写入时激活的候选，不能覆盖分叉时指定的其他候选。
    const edited = editedEvent(3, 1, createAssistantMessage({
      content: [{ type: 'text', text: 'edited' }],
      source: { provider: 'mock', model: 'mock' },
    }))
    expect(resolveSwipeCandidateMessage([floor, added, edited], seq(1), 1)?.content)
      .toEqual([{ type: 'text', text: 'edited' }])
    expect(resolveSwipeCandidateMessage([floor, added, edited], seq(1), 0)?.content).toEqual(floor.data.message.content)
  })

  it('ignores an edit that names another swipe index or another role', () => {
    const floor = assistantEvent(1, 'v0')
    const otherSwipe = editedEvent(2, 1, createAssistantMessage({
      content: [{ type: 'text', text: 'other swipe' }],
      source: { provider: 'mock', model: 'mock' },
    }), 1)
    const otherRole = editedEvent(3, 1, createUserMessage({
      content: [{ type: 'text', text: 'a user row' }],
      source: { kind: 'user' },
    }))
    // Neither edit covers swipe 0, so the recorded message answers.
    expect(resolveSwipeCandidateMessage([floor, otherSwipe, otherRole], seq(1), 0)?.content)
      .toEqual([{ type: 'text', text: 'v0' }])
  })
})

describe('SessionController pure-tavern command edges', () => {
  let root: string
  let ctx: Context
  let agents: ApiSessionAgentController
  let commands: SessionCommandController
  let agentErrors: unknown[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-tavern-edges-'))
    ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, 'kv') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: {
        includeHarnessIdentity: false,
        includeRuntimeContext: false,
        personaPrefix: '',
      },
    })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
    installSessionReadTestServices(ctx)

    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock-rp' }),
    } as never)
    ctx.provide('workspaceRegistry', {
      archivedSessionIds: [],
      list: () => [],
      get: () => undefined,
    } as never)
    ctx.provide('fileUploads', {} as never)
    ctx.provide('attachments', {} as never)
    ctx.provide('typert', {
      lookups: { configure: () => () => {} },
      contexts: { configureHost: () => () => {} },
    } as never)

    ctx.llm.registerAdapter(['mock'], new InlineMockAdapter([
      'A reply.',
      'Another reply.',
      'A third reply.',
    ]))

    agentErrors = []
    ctx.on('agent/error', ({ error }) => { agentErrors.push(error) })

    agents = new ApiSessionAgentController(ctx)
    agents.initialize()
    commands = new SessionCommandController(ctx, agents, join(root, 'work'))
    await commands.initialize()
  })

  afterEach(async () => {
    await ctx?.fiber.dispose()
    if (root !== undefined) await rm(root, { recursive: true, force: true })
  })

  it('records every optional bind field and clamps the greeting index', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const bound = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-full',
      cardName: 'Full',
      cardRevisionId: 'rev-9',
      greetings: ['first', 'second'],
      initialGreetingIndex: 99,
      presetId: 'preset-x',
      worldInfoIds: ['wi-1'],
      regexIds: ['rx-1'],
      characterBookName: 'Book',
      userName: '  Traveler  ',
    })
    const session = ctx.sessions.get(sid)!
    const cardBound = session.snapshotEvents().find(e => e.type === 'tavern/card-bound')!
    expect(cardBound.data).toMatchObject({
      cardId: 'card-full',
      cardName: 'Full',
      cardRevisionId: 'rev-9',
      greetings: ['first', 'second'],
      initialGreetingIndex: 1,
      presetId: 'preset-x',
      worldInfoIds: ['wi-1'],
      regexIds: ['rx-1'],
      characterBookName: 'Book',
      userName: 'Traveler',
    })
    expect(bound.greetingSeq).toBeDefined()
  })

  it('binds a card with no greetings and leaves the floor absent', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const bound = await commands.bindCard({
      sessionId: created.sessionId,
      cardId: 'card-empty',
      cardName: 'Empty',
      greetings: [],
    })
    expect(bound.greetingSeq).toBeUndefined()
    expect(ctx.sessions.get(created.sessionId)!.deriveMessages()).toEqual([])
  })

  it('binds a card that names no greeting list at all', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    // The greetings key is absent, so the command reads an empty list.
    const bound = await commands.bindCard({
      sessionId: created.sessionId,
      cardId: 'card-absent',
      cardName: 'Absent',
    })
    expect(bound.greetingSeq).toBeUndefined()
  })

  it('keeps the existing greeting when a rebind opts out', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const first = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-a',
      cardName: 'A',
      greetings: ['Original.'],
    })
    const second = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-b',
      cardName: 'B',
      greetings: ['Replacement.'],
      rebindGreeting: false,
    })
    // The floor stays the original one and its text is untouched.
    expect(second.greetingSeq).toBe(first.greetingSeq)
    expect(ctx.sessions.get(sid)!.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'Original.' }])
  })

  it('drops a blank user name from the bind record', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    await commands.bindCard({
      sessionId: created.sessionId,
      cardId: 'card-blank',
      cardName: 'Blank',
      greetings: ['Hi.'],
      userName: '   ',
    })
    const session = ctx.sessions.get(created.sessionId)!
    const cardBound = session.snapshotEvents().find(e => e.type === 'tavern/card-bound')!
    expect(cardBound.data).not.toHaveProperty('userName')
  })

  it('refuses a command while the agent holds a generation turn', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const agent = ctx.agents.get(sid)!
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Run.' }],
      source: { kind: 'user' },
    }))
    // The turn is accepted before the command reaches the idle check.
    await expect(commands.bindCard({
      sessionId: sid,
      cardId: 'card-busy',
      cardName: 'Busy',
      greetings: ['Hi.'],
    })).rejects.toThrow(/has an active generation turn/)
    await agent.whenIdle()
  })

  it('refuses a regenerate whose floor is not an assistant or greeting floor', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const userFloor = ctx.sessions.get(sid)!.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Pour me an ale.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    await expect(commands.regenerateSwipe({ sessionId: sid, targetSeq: userFloor.seq }))
      .rejects.toThrow(/does not support assistant swipe regeneration/)
  })

  it('regenerates a greeting floor past its recorded greeting count', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const bound = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-g',
      cardName: 'G',
      greetings: ['one', 'two'],
    })
    const result = await commands.regenerateSwipe({ sessionId: sid, targetSeq: bound.greetingSeq! })
    // Two greetings occupy indices 0 and 1, so the next candidate is 2.
    expect(result.swipeIndex).toBe(2)
    await ctx.agents.get(sid)!.whenIdle()
  })

  it('regenerates past a swipe a previous regeneration added', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const bound = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-twice',
      cardName: 'Twice',
      greetings: ['one'],
    })
    const first = await commands.regenerateSwipe({ sessionId: sid, targetSeq: bound.greetingSeq! })
    await ctx.agents.get(sid)!.whenIdle()
    // The first regeneration appended a candidate the second one must see.
    const second = await commands.regenerateSwipe({
      sessionId: sid,
      targetSeq: bound.greetingSeq!,
      guidance: '  slower pace  ',
    })
    expect(second.swipeIndex).toBeGreaterThan(first.swipeIndex)
    await ctx.agents.get(sid)!.whenIdle()
  })

  it('continues without a floor and refuses an in-place continue on a user floor', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const accepted = await commands.continueMessage({ sessionId: sid })
    expect(accepted).toEqual({ accepted: true })
    await ctx.agents.get(sid)!.whenIdle()

    // A trigger carries no floor, so the refusal is read against a floor the
    // test appends itself.
    const userFloor = ctx.sessions.get(sid)!.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Pour me an ale.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(commands.continueMessage({ sessionId: sid, targetSeq: userFloor.seq }))
      .rejects.toThrow(/cannot be continued in place/)
  })

  it('continues in place on a greeting floor with a swipe index', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const bound = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-c',
      cardName: 'C',
      greetings: ['one', 'two'],
    })
    const accepted = await commands.continueMessage({
      sessionId: sid,
      targetSeq: bound.greetingSeq!,
      swipeIndex: 1,
    })
    expect(accepted).toEqual({ accepted: true })
    await ctx.agents.get(sid)!.whenIdle()
  })

  it('continues in place on a greeting floor without a swipe index', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const bound = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-d',
      cardName: 'D',
      greetings: ['one'],
    })
    const accepted = await commands.continueMessage({ sessionId: sid, targetSeq: bound.greetingSeq! })
    expect(accepted).toEqual({ accepted: true })
    await ctx.agents.get(sid)!.whenIdle()
  })

  it('edits a system floor and preserves its non-text blocks', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const session = ctx.sessions.get(sid)!
    const sys = session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('Initial system.'),
    }, { surfaceOp: 'append' })

    await commands.editMessage({
      sessionId: sid,
      targetSeq: sys.seq,
      text: 'Edited system.',
      editor: 'system',
    })
    const edited = session.snapshotEvents().findLast(e => e.type === 'tavern/message-edited')!
    expect(edited.data).toMatchObject({ editor: 'system' })
    expect((edited.data as { message: { source: { baseKind: string } } }).message.source.baseKind).toBe('system-prompt')
  })

  it('edits a floor without preserving its non-text blocks', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const session = ctx.sessions.get(sid)!
    const user = session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'Look at this.' },
        {
          type: 'image',
          attachment: {
            attachmentId: 'att-1' as never,
            mediaType: 'image/png',
            bytes: 12,
            width: 4,
            height: 4,
          },
        },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    await commands.editMessage({
      sessionId: sid,
      targetSeq: user.seq,
      text: 'Replaced.',
      preserveAttachments: false,
    })
    const edited = session.snapshotEvents().findLast(e => e.type === 'tavern/message-edited')!
    const content = (edited.data as { message: { content: readonly { type: string }[] } }).message.content
    expect(content.map(block => block.type)).toEqual(['text'])
  })

  it('refuses an edit on a floor with no message projection', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const session = ctx.sessions.get(sid)!
    // An empty system node keeps its surface position without projecting a
    // message, so it has nothing to edit.
    const empty = session.append('system/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'sys-empty',
        role: 'system',
        content: [],
        source: { kind: 'system-prompt' },
      },
    } as never, { surfaceOp: 'append' })
    expect(session.surface.nodes).toContain(empty.seq)

    await expect(commands.editMessage({ sessionId: sid, targetSeq: empty.seq, text: 'nope' }))
      .rejects.toThrow(/has no editable message projection/)
  })

  it('refuses an edit on a tool or developer floor', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const session = ctx.sessions.get(sid)!
    const developer = session.append('developer/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'dev-1',
        role: 'developer',
        content: [{ type: 'text', text: 'be brief' }],
        source: { kind: 'system-prompt' },
      },
    } as never, { surfaceOp: 'append' })

    await expect(commands.editMessage({ sessionId: sid, targetSeq: developer.seq, text: 'nope' }))
      .rejects.toThrow(/developer messages cannot be edited/)
  })

  it('truncates a session whose persistence row is missing', async () => {
    // An id no persistence row answers for, so opening the writer fails.
    await expect(commands.truncateToFloor({
      sessionId: 'session-never-written' as never,
      retainedCount: 0,
    })).rejects.toThrow(/not found/)
  })

  it('truncates a session while its agent is idle and disposes it first', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-trunc-idle',
      cardName: 'Bard',
      greetings: ['Original song.'],
      messages: [
        { role: 'assistant', text: 'Original song.' },
        { role: 'user', text: 'Sing.' },
        { role: 'assistant', text: 'Ballad.' },
      ],
    })
    const session = ctx.sessions.get(imported.sessionId)!
    await ctx.sessions.flush(session)
    const userSeq = session.snapshotEvents().find(e => e.type === 'user/message')!.seq

    // The live agent is idle, so the command disposes it and re-resolves after.
    const result = await commands.truncateToFloor({
      sessionId: imported.sessionId,
      retainedCount: userSeq,
      expectedGeneration: 0,
    })
    expect(result.generation).toBe(1)
  })

  it('truncates with no expected generation and reactivates on request', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-trunc-free',
      cardName: 'Bard',
      greetings: ['Original song.'],
      messages: [
        { role: 'assistant', text: 'Original song.' },
        { role: 'user', text: 'Sing.' },
        { role: 'assistant', text: 'Ballad.' },
      ],
    })
    const session = ctx.sessions.get(imported.sessionId)!
    await ctx.sessions.flush(session)
    const userSeq = session.snapshotEvents().find(e => e.type === 'user/message')!.seq

    const result = await commands.truncateToFloor({
      sessionId: imported.sessionId,
      retainedCount: userSeq,
      reactivate: true,
    })
    expect(result.generation).toBe(1)
    expect(ctx.agents.get(imported.sessionId)).toBeDefined()
  })

  it('forks at the last event when no boundary is named', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-fork-last',
      cardName: 'Bard',
      greetings: ['Original song.'],
      messages: [
        { role: 'assistant', text: 'Original song.' },
        { role: 'user', text: 'Sing.' },
        { role: 'assistant', text: 'Ballad.' },
      ],
    })
    const forked = await commands.forkAtSwipe({ sessionId: imported.sessionId })
    const forkedSession = ctx.sessions.get(forked.sessionId)!
    // The whole source history carries over.
    expect(forkedSession.deriveMessages().map(m => m.content)).toEqual(
      ctx.sessions.get(imported.sessionId)!.deriveMessages().map(m => m.content),
    )
  })

  it('refuses a fork whose atSeq is not a safe integer', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-fork-bad',
      cardName: 'Bard',
      greetings: ['Original song.'],
      messages: [{ role: 'assistant', text: 'Original song.' }],
    })
    await expect(commands.forkAtSwipe({ sessionId: imported.sessionId, atSeq: 1.5 }))
      .rejects.toThrow(/atSeq must be a non-negative safe integer/)
  })

  it('refuses a fork whose source session does not exist', async () => {
    await expect(commands.forkAtSwipe({ sessionId: 'session-absent' as never }))
      .rejects.toThrow(/not found/)
  })

  it('imports a transcript whose first message is a system note', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'json',
      cardId: 'card-sys-first',
      cardName: 'Migrated',
      greetings: ['Opening line.'],
      messages: [
        { role: 'system', text: 'Keep tone gothic.' },
        { role: 'assistant', text: 'Opening line.' },
      ],
    })
    expect(imported.importedCount).toBe(2)
    const events = ctx.sessions.get(imported.sessionId)!.snapshotEvents()
    // The leading system note becomes the protected head before the greeting.
    expect(events.find(e => e.type === 'system/message')!.seq)
      .toBeLessThan(events.find(e => e.type === 'tavern/greeting')!.seq)
  })

  it('imports a transcript with no card and no greeting floor', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      messages: [
        { role: 'user', text: 'Hello.' },
        { role: 'assistant', text: 'Welcome.' },
      ],
    })
    expect(imported.importedCount).toBe(2)
    const events = ctx.sessions.get(imported.sessionId)!.snapshotEvents()
    expect(events.some(e => e.type === 'tavern/greeting')).toBe(false)
  })

  it('imports a transcript that names no greeting list', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-no-list',
      cardName: 'NoList',
      messages: [{ role: 'assistant', text: 'Opening.' }],
    })
    expect(imported.importedCount).toBe(1)
    const session = ctx.sessions.get(imported.sessionId)!
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'Opening.' }])
  })

  it('names an imported greeting after the message when the request names no card', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-anon',
      messages: [{ role: 'assistant', text: 'Opening.', name: 'Bard' }],
    })
    const session = ctx.sessions.get(imported.sessionId)!
    const greeting = session.snapshotEvents().find(e => e.type === 'tavern/greeting')!
    expect(greeting.data).toMatchObject({ cardId: 'card-anon', cardName: 'Bard' })
  })

  it('names an imported greeting after a fallback when neither names the card', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-anon',
      messages: [{ role: 'assistant', text: 'Opening.' }],
    })
    const session = ctx.sessions.get(imported.sessionId)!
    const greeting = session.snapshotEvents().find(e => e.type === 'tavern/greeting')!
    expect(greeting.data).toMatchObject({ cardId: 'card-anon', cardName: 'Character' })
  })

  it('imports a greeting that carries swipes and an out-of-range active index', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-swipe-greeting',
      cardName: 'Bard',
      greetings: ['one', 'two'],
      messages: [
        { role: 'assistant', text: 'one', swipes: ['one', 'two'], swipeIndex: 99 },
      ],
    })
    expect(imported.importedCount).toBe(1)
    // The active index clamps to the last greeting.
    expect(ctx.sessions.get(imported.sessionId)!.deriveMessages()[0]!.content)
      .toEqual([{ type: 'text', text: 'two' }])
  })

  it('imports an assistant floor whose swipes carry an out-of-range active index', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      messages: [
        { role: 'user', text: 'Sing.' },
        { role: 'assistant', text: 'v1', swipes: ['v1', 'v2', 'v3'], swipeIndex: 99 },
      ],
    })
    const session = ctx.sessions.get(imported.sessionId)!
    // The floor records swipe 0 and activates the clamped last candidate.
    expect(session.deriveMessages().at(-1)!.content).toEqual([{ type: 'text', text: 'v3' }])
  })

  it('imports a transcript into a named session id and a caller cwd', async () => {
    const imported = await commands.importClassicChat({
      sessionId: 'session-named' as never,
      cwd: join(root, 'elsewhere'),
      format: 'json',
      cardId: 'card-named',
      cardName: 'Named',
      cardRevisionId: 'rev-3',
      presetId: 'preset-y',
      worldInfoIds: ['wi-2'],
      regexIds: ['rx-2'],
      initialGreetingIndex: 1,
      greetings: ['first', 'second'],
      messages: [{ role: 'assistant', text: 'first' }],
    })
    expect(imported.sessionId).toBe('session-named')
    const session = ctx.sessions.get(imported.sessionId)!
    const cardBound = session.snapshotEvents().find(e => e.type === 'tavern/card-bound')!
    expect(cardBound.data).toMatchObject({
      cardRevisionId: 'rev-3',
      presetId: 'preset-y',
      worldInfoIds: ['wi-2'],
      regexIds: ['rx-2'],
    })
  })
})
