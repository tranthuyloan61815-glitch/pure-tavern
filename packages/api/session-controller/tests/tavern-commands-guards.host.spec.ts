/**
 * The pure-tavern command guards and failure mappings, driven directly so each
 * refusal path runs against the exact ctx and agent shape it reads.
 */
import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError, type SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import {
  executeForkAtSwipe,
  executeImportClassicChat,
  executeSelectSwipe,
  executeTruncateToFloor,
} from '../src/tavern-commands.ts'

const sessionId = SessionId('tavern-guard')

/** An agent stand-in whose maintenance callback runs inline. */
function agentStub(options: { status?: string; session?: unknown } = {}) {
  return {
    status: options.status ?? 'idle',
    session: options.session,
    runMaintenance: <T>(run: () => T): T => run(),
    followup: () => undefined,
  }
}

/** An agents stand-in answering `resolveAgent` with the given result. */
function agentsStub(resolved: unknown): never {
  return { resolveAgent: () => Promise.resolve(resolved) } as never
}

/** A session stand-in whose surface names a seq its snapshot does not hold. */
function sessionStub(surfaceSeq: number, events: readonly SessionEvent[] = []) {
  return {
    id: sessionId,
    surface: { nodes: [SessionSeq(surfaceSeq)] },
    snapshotEvents: () => events,
    append: () => ({ seq: SessionSeq(surfaceSeq + 1) }),
  }
}

/** One plain user event a fork source can carry. */
function userEvent(seq: number): SessionEvent<'user/message'> {
  return {
    seq: SessionSeq(seq),
    type: 'user/message',
    time: 0,
    data: createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }),
    surfaceOp: 'append',
  }
}

describe('command guards', () => {
  it('refuses a command whose agent cannot be resolved', async () => {
    const refusal = new RemoteError('session/not-found', 'no such session', { sessionId })
    await expect(executeSelectSwipe(agentsStub({ error: refusal }), {
      sessionId, targetSeq: 0, swipeIndex: 0,
    })).rejects.toThrow(/no such session/)
  })

  it('refuses a command while the agent holds a generation turn', async () => {
    const agent = agentStub({ status: 'running', session: sessionStub(0) })
    await expect(executeSelectSwipe(agentsStub({ agent }), {
      sessionId, targetSeq: 0, swipeIndex: 0,
    })).rejects.toThrow(/has an active generation turn/)
  })

  it('refuses a floor whose surface node has no event in the snapshot', async () => {
    const agent = agentStub({ session: sessionStub(3) })
    await expect(executeSelectSwipe(agentsStub({ agent }), {
      sessionId, targetSeq: 3, swipeIndex: 0,
    })).rejects.toThrow(/event seq 3 not found in session/)
  })
})

describe('truncateToFloor failure mapping', () => {
  /** A ctx stand-in answering the services the command reads. */
  function truncateCtx(options: { persistence?: unknown; liveAgent?: unknown; cache?: unknown }): never {
    return {
      get: (name: string) => {
        if (name === 'sessionPersistence') return options.persistence
        if (name === 'sessionProjectionCache') return options.cache
        return undefined
      },
      agents: { get: () => options.liveAgent },
    } as never
  }

  /** 模拟只含一条用户消息的日志，保留该消息时待读取的后缀为空。 */
  function persistenceWith(truncateTo: SessionHandle['truncateTo']) {
    const events = [userEvent(0)]
    const read: SessionHandle['read'] = async (offset = 0, length = events.length, options) => {
      options?.signal?.throwIfAborted()
      return { eventState: 'detached', events: structuredClone(events.slice(offset, offset + length)) }
    }
    return {
      open: () => Promise.resolve({ read, truncateTo, close: () => Promise.resolve() }),
    }
  }

  const request = { sessionId, retainedCount: 1 } as const

  it('refuses when session persistence is not mounted', async () => {
    await expect(executeTruncateToFloor(truncateCtx({}), agentsStub({}), request))
      .rejects.toThrow(/session persistence is not mounted/)
  })

  it('refuses while the live agent holds a generation turn', async () => {
    const liveAgent = { status: 'running', whenIdle: () => Promise.resolve() }
    await expect(executeTruncateToFloor(truncateCtx({ persistence: persistenceWith(undefined), liveAgent }), agentsStub({}), request))
      .rejects.toThrow(/while a turn is running/)
  })

  it('refuses a backend that has no atomic truncateTo', async () => {
    await expect(executeTruncateToFloor(truncateCtx({ persistence: persistenceWith(undefined) }), agentsStub({}), request))
      .rejects.toThrow(/does not support atomic truncateTo/)
  })

  it('maps a missing durable row to a not-found refusal', async () => {
    const persistence = persistenceWith(() => Promise.reject(new SessionPersistenceNotFoundError(sessionId)))
    await expect(executeTruncateToFloor(truncateCtx({ persistence }), agentsStub({}), request))
      .rejects.toThrow(/not found/)
  })

  it('maps a range refusal to a bad-request refusal', async () => {
    const persistence = persistenceWith(() => Promise.reject(new RangeError('retainedCount beyond the log')))
    await expect(executeTruncateToFloor(truncateCtx({ persistence }), agentsStub({}), request))
      .rejects.toThrow(/retainedCount beyond the log/)
  })

  it('maps an unexpected failure to an internal refusal', async () => {
    const persistence = persistenceWith(() => Promise.reject(new Error('disk offline')))
    await expect(executeTruncateToFloor(truncateCtx({ persistence }), agentsStub({}), request))
      .rejects.toThrow(/failed to truncate session "tavern-guard": Error: disk offline/)
  })

  it('re-resolves no agent when none was live and no reactivation was asked', async () => {
    const resolved: unknown[] = []
    const agents = { resolveAgent: (id: SessionId) => { resolved.push(id); return Promise.resolve({ agent: agentStub() }) } } as never
    const result = await executeTruncateToFloor(
      truncateCtx({ persistence: persistenceWith(() => Promise.resolve({ generation: 1, retainedCount: 1 })) }),
      agents,
      request,
    )
    expect(result).toEqual({ generation: 1, retainedCount: 1 })
    expect(resolved).toEqual([])
  })

  it('re-resolves an agent on reactivation and reports a failed re-resolve', async () => {
    const refusal = new RemoteError('session/not-found', 'gone after truncate', { sessionId })
    const agents = { resolveAgent: () => Promise.resolve({ error: refusal }) } as never
    await expect(executeTruncateToFloor(
      truncateCtx({ persistence: persistenceWith(() => Promise.resolve({ generation: 1, retainedCount: 1 })) }),
      agents,
      { sessionId, retainedCount: 1, reactivate: true },
    )).rejects.toThrow(/gone after truncate/)
  })

  it('invalidates the projection cache after a successful truncate', async () => {
    const invalidated: string[] = []
    await executeTruncateToFloor(
      truncateCtx({
        persistence: persistenceWith(() => Promise.resolve({ generation: 2, retainedCount: 1 })),
        cache: { invalidate: (id: string) => { invalidated.push(id); return Promise.resolve() } },
      }),
      agentsStub({}),
      request,
    )
    expect(invalidated).toEqual(['tavern-guard'])
  })
})

describe('forkAtSwipe source failures', () => {
  /** A ctx stand-in answering the services the fork reads. */
  function forkCtx(options: { observe: () => Promise<unknown>; created?: unknown[] }): never {
    return {
      sessionQuery: { observeSession: options.observe },
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
      agents: { create: (input: unknown) => { options.created?.push(input); return Promise.resolve() } },
    } as never
  }

  /** An agents stand-in whose composition names the given preset. */
  function forkAgents(agentPreset: string | undefined): never {
    return {
      composeAgent: () => Promise.resolve({ agentPreset, setup: undefined }),
      presetForObservation: () => ({}),
      trackHandle: () => undefined,
    } as never
  }

  /** A disposable observation over the given events and header. */
  function observation(events: readonly SessionEvent[], header: Record<string, unknown> = {}): unknown {
    return {
      source: 'live',
      header,
      inheritedEventCount: 0,
      events,
      cursor: events.at(-1)?.seq ?? -1,
      retain: () => observation(events, header),
      [Symbol.dispose]: () => undefined,
    }
  }

  it('maps an absent source session to a not-found refusal', async () => {
    const observe = () => Promise.reject(new SessionQueryError('absent', 'SESSION_QUERY_SESSION_NOT_FOUND'))
    await expect(executeForkAtSwipe(forkCtx({ observe }), forkAgents('preset'), () => Promise.resolve(undefined), { sessionId }))
      .rejects.toThrow(/session "tavern-guard" not found/)
  })

  it('maps an unavailable source to an internal refusal', async () => {
    const observe = () => Promise.reject(new Error('log unreadable'))
    await expect(executeForkAtSwipe(forkCtx({ observe }), forkAgents('preset'), () => Promise.resolve(undefined), { sessionId }))
      .rejects.toThrow(/fork source unavailable for "tavern-guard": Error: log unreadable/)
  })

  it('refuses a source whose log holds no events', async () => {
    const observe = () => Promise.resolve(observation([]))
    await expect(executeForkAtSwipe(forkCtx({ observe }), forkAgents('preset'), () => Promise.resolve(undefined), { sessionId }))
      .rejects.toThrow(/has no events to fork from/)
  })

  it('creates the child without a cwd, a preset, or a workspace attachment', async () => {
    const created: { meta: Record<string, unknown> }[] = []
    const observe = () => Promise.resolve(observation([userEvent(0)]))
    const result = await executeForkAtSwipe(
      forkCtx({ observe, created }),
      forkAgents(undefined),
      () => Promise.resolve(undefined),
      { sessionId },
    )
    expect(result.sessionId).toMatch(/^session-/)
    // A header without a cwd and a composition without a preset leave both keys absent.
    expect(created[0]!.meta).toEqual({ isSeeded: true })
  })

  it('creates the child with a cwd, a preset, and a workspace attachment', async () => {
    const created: { meta: Record<string, unknown> }[] = []
    const attached: string[] = []
    const observe = () => Promise.resolve(observation([userEvent(0)], { cwd: '/work/tavern' }))
    await executeForkAtSwipe(
      forkCtx({ observe, created }),
      forkAgents('scenario-creator'),
      () => Promise.resolve({ attachSession: (id: string) => { attached.push(id); return Promise.resolve() } } as never),
      { sessionId },
    )
    expect(created[0]!.meta).toEqual({ cwd: '/work/tavern', isSeeded: true, agentPreset: 'scenario-creator' })
    expect(attached).toHaveLength(1)
  })
})

describe('importClassicChat session reuse', () => {
  it('asks whether a session id may be reused before creating the session', async () => {
    const asked: string[] = []
    const session = Session.create(sessionId)
    const agents = {
      createSession: (input: { reusable: (id: SessionId) => boolean }) => {
        asked.push(String(input.reusable(sessionId)))
        return Promise.resolve({ agent: { id: sessionId, session, runMaintenance: <T>(run: () => T): T => run() } })
      },
    } as never
    const ctx = { workspaceRegistry: { archivedSessionIds: [sessionId] } } as never

    const result = await executeImportClassicChat(ctx, agents, '/tmp/tavern', {
      messages: [{ role: 'user', text: 'Hello.' }],
    })
    expect(result).toEqual({ sessionId: 'tavern-guard', importedCount: 1 })
    // The archived id is not reusable.
    expect(asked).toEqual(['false'])
  })
})
