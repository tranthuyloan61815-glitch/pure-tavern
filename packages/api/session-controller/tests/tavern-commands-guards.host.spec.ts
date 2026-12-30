/**
 * The pure-tavern command guards and failure mappings, driven directly so each
 * refusal path runs against the exact ctx and agent shape it reads.
 */
import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  SessionPersistenceNotFoundError, SessionRewriteUncertainError, SessionTruncationConflictError, type SessionHandle,
} from '@deepseek-ai/dsh-session-persistence'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { ApiSessionAgentController } from '../src/agent.ts'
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
  return Object.assign(new ApiSessionAgentController({} as never), { resolveAgent: () => Promise.resolve(resolved) }) as never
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
  function persistenceWith(rewriteFrom: SessionHandle['rewriteFrom']) {
    const events = [userEvent(0)]
    const read: SessionHandle['read'] = async (offset = 0, length = events.length, options) => {
      options?.signal?.throwIfAborted()
      return { eventState: 'detached', events: structuredClone(events.slice(offset, offset + length)) }
    }
    const writer = {
      read: vi.fn(read), rewriteFrom, truncateTo: vi.fn(), append: vi.fn(), flush: vi.fn(), close: vi.fn(async () => {}),
    }
    return { writer, open: async () => writer }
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

  it('仅支持 truncateTo 的后端在读取和写入前拒绝回溯，仍然释放写句柄', async () => {
    const persistence = persistenceWith(undefined)
    const rollback = executeTruncateToFloor(truncateCtx({ persistence }), agentsStub({}), request)
    await expect(rollback).rejects.toMatchObject({ code: 'gateway/internal' })
    await expect(rollback).rejects.toThrow(/rewriteFrom/)
    expect(persistence.writer.read).not.toHaveBeenCalled()
    expect(persistence.writer.truncateTo).not.toHaveBeenCalled()
    expect(persistence.writer.append).not.toHaveBeenCalled()
    expect(persistence.writer.flush).not.toHaveBeenCalled()
    expect(persistence.writer.close).toHaveBeenCalledOnce()
  })

  it('仅调用一次原子替换，传递预期代次和取消信号，直接采用存储返回的长度', async () => {
    const { signal } = new AbortController()
    const committed = { generation: 4, retainedCount: 1 }
    const rewriteFrom = vi.fn(async () => committed)
    const persistence = persistenceWith(rewriteFrom)
    const result = await executeTruncateToFloor(truncateCtx({ persistence }), agentsStub({}), {
      ...request, expectedGeneration: 3,
    }, signal)
    expect(result).toEqual(committed)
    expect(rewriteFrom).toHaveBeenCalledExactlyOnceWith(1, [], { expectedGeneration: 3, signal })
    expect(persistence.writer.truncateTo).not.toHaveBeenCalled()
    expect(persistence.writer.append).not.toHaveBeenCalled()
    expect(persistence.writer.flush).not.toHaveBeenCalled()
  })

  it('代次冲突保留冲突详情和旧投影', async () => {
    const cache = { invalidate: vi.fn() }
    const persistence = persistenceWith(async () => { throw new SessionTruncationConflictError(sessionId, 2, 3) })
    await expect(executeTruncateToFloor(truncateCtx({ persistence, cache }), agentsStub({}), { ...request, expectedGeneration: 2 }))
      .rejects.toMatchObject({
        code: 'session/truncation-conflict', details: { sessionId, expectedGeneration: 2, actualGeneration: 3 },
      })
    expect(cache.invalidate).not.toHaveBeenCalled()
  })

  it('替换后无法确认持久化时清除旧投影并提示重新打开核对，不重试也不自动激活', async () => {
    const failure = new SessionRewriteUncertainError(sessionId, 3, new Error('目录同步失败'))
    const rewriteFrom = vi.fn(async () => { throw failure })
    const persistence = persistenceWith(rewriteFrom)
    const cache = { invalidate: vi.fn() }
    const agents = new ApiSessionAgentController(truncateCtx({}))
    const resolveAgent = vi.spyOn(agents, 'resolveAgent')
    await expect(executeTruncateToFloor(truncateCtx({ persistence, cache }), agents, {
      ...request, reactivate: true,
    })).rejects.toMatchObject({
      code: 'session/rewrite-uncertain',
      message: failure.message,
      details: { sessionId, targetGeneration: 3 },
      cause: failure,
    })
    expect(rewriteFrom).toHaveBeenCalledOnce()
    expect(persistence.writer.close).toHaveBeenCalledOnce()
    expect(cache.invalidate).toHaveBeenCalledExactlyOnceWith(sessionId)
    expect(resolveAgent).not.toHaveBeenCalled()
  })

  it.each(['清除缓存', '关闭句柄'])('替换未确认且%s失败时仍提示核对，并在释放写锁前清除旧投影', async (stage) => {
    const uncertain = new SessionRewriteUncertainError(sessionId, 4, new Error('目录同步失败'))
    const rewriteFrom = vi.fn(async () => { throw uncertain })
    const persistence = persistenceWith(rewriteFrom)
    const cache = { invalidate: vi.fn(async () => {}) }
    const cleanup = stage === '清除缓存' ? cache.invalidate : persistence.writer.close
    cleanup.mockRejectedValueOnce(new Error('清理失败'))
    await expect(executeTruncateToFloor(truncateCtx({ persistence, cache }), agentsStub({}), request))
      .rejects.toMatchObject({
        code: 'session/rewrite-uncertain',
        message: uncertain.message,
        details: { sessionId, targetGeneration: 4 },
        cause: uncertain,
      })
    expect(rewriteFrom).toHaveBeenCalledOnce()
    expect(cache.invalidate).toHaveBeenCalledExactlyOnceWith(sessionId)
    expect(cache.invalidate).toHaveBeenCalledBefore(persistence.writer.close)
    expect(persistence.writer.close).toHaveBeenCalledOnce()
  })

  it('已提交但关闭失败时保留提交代次提示，不重复回溯', async () => {
    const rewriteFrom = vi.fn(async () => ({ generation: 5, retainedCount: 0 }))
    const persistence = persistenceWith(rewriteFrom)
    persistence.writer.close.mockRejectedValueOnce(new Error('关闭失败'))
    const rollback = executeTruncateToFloor(truncateCtx({ persistence }), agentsStub({}), { sessionId, retainedCount: 0 })
    await expect(rollback).rejects.toMatchObject({ code: 'gateway/internal' })
    await expect(rollback).rejects.toThrow(/已提交.*第 5 代.*核对/)
    expect(persistence.writer.read).not.toHaveBeenCalled()
    expect(rewriteFrom).toHaveBeenCalledExactlyOnceWith(0, [], {})
  })

  it('提交前取消不失效旧投影，保留取消原因并关闭句柄', async () => {
    const controller = new AbortController()
    const cause = new Error('取消回溯')
    const cache = { invalidate: vi.fn() }
    const persistence = persistenceWith(async () => {
      controller.abort(cause)
      throw cause
    })
    await expect(executeTruncateToFloor(truncateCtx({ persistence, cache }), agentsStub({}), request, controller.signal))
      .rejects.toBe(cause)
    expect(cache.invalidate).not.toHaveBeenCalled()
    expect(persistence.writer.close).toHaveBeenCalledOnce()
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
    const agents = new ApiSessionAgentController(truncateCtx({}))
    const resolveAgent = vi.spyOn(agents, 'resolveAgent')
    const result = await executeTruncateToFloor(
      truncateCtx({ persistence: persistenceWith(() => Promise.resolve({ generation: 1, retainedCount: 1 })) }),
      agents,
      request,
    )
    expect(result).toEqual({ generation: 1, retainedCount: 1 })
    expect(resolveAgent).not.toHaveBeenCalled()
  })

  it('重开失败仍报告已经提交的代次', async () => {
    const refusal = new RemoteError('session/not-found', 'gone after truncate', { sessionId })
    const agents = agentsStub({ error: refusal })
    const rollback = executeTruncateToFloor(
      truncateCtx({ persistence: persistenceWith(() => Promise.resolve({ generation: 1, retainedCount: 1 })) }),
      agents,
      { sessionId, retainedCount: 1, reactivate: true },
    )
    await expect(rollback).rejects.toMatchObject({ code: 'gateway/internal', cause: refusal })
    await expect(rollback).rejects.toThrow(/已提交至第 1 代.*重新激活失败/)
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
