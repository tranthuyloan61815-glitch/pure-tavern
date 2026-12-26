/**
 * Rejection and error-code paths of the pure-tavern session commands.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { installSessionReadTestServices } from './test-remote.ts'

/** Mock adapter catalog shared by the immediate and deferred adapters. */
function mockModels(provider: string): Promise<readonly LlmModelInfo[]> {
  return Promise.resolve([{ provider, id: 'mock-rp', name: 'Mock RP' }])
}

/** Generator that stays open until the test releases it, keeping the Agent busy. */
class DeferredMockAdapter extends LlmAdapter {
  private readonly gate: Promise<true>
  private readonly release: () => void
  private readonly started: Promise<true>
  private readonly markStarted: () => void

  constructor() {
    super()
    const pending = Promise.withResolvers<true>()
    this.gate = pending.promise
    this.release = () => { pending.resolve(true) }
    const entry = Promise.withResolvers<true>()
    this.started = entry.promise
    this.markStarted = () => { entry.resolve(true) }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return mockModels(provider)
  }

  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.markStarted()
    await this.gate
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Released reply.' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Released reply.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  whenStarted(): Promise<true> {
    return this.started
  }

  finish(): void {
    this.release()
  }
}

/** Immediate generator for fixtures that never need to hold a turn open. */
class InlineMockAdapter extends LlmAdapter {
  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return mockModels(provider)
  }

  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Mock reply.' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Mock reply.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('SessionController pure-tavern command error paths', () => {
  let root: string
  let ctx: Context
  let agents: ApiSessionAgentController
  let commands: SessionCommandController
  let adapterHandle: { replace(providers: string[]): void }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-tavern-errors-'))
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
      saveSelection: async () => {},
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

    adapterHandle = ctx.llm.registerAdapter(['mock'], new InlineMockAdapter())

    agents = new ApiSessionAgentController(ctx)
    agents.initialize()
    commands = new SessionCommandController(ctx, agents, join(root, 'work'))
    await commands.initialize()
  })

  afterEach(async () => {
    await ctx?.fiber.dispose()
    if (root !== undefined) await rm(root, { recursive: true, force: true })
  })

  /** Create a session with one greeting floor, optionally routing to a specific model. */
  async function createBoundSession(
    selection?: { provider: string; model: string },
  ): Promise<{ sessionId: SessionId; greetingSeq: number }> {
    const created = await commands.create({ cwd: join(root, 'work') })
    if (selection !== undefined) {
      await commands.selectModel({ sessionId: created.sessionId, ...selection })
    }
    const bound = await commands.bindCard({
      sessionId: created.sessionId,
      cardId: 'card-aria',
      cardName: 'Aria',
      greetings: ['Welcome, traveler.'],
    })
    return { sessionId: created.sessionId, greetingSeq: bound.greetingSeq! }
  }

  /** Import a transcript with two swipes on one assistant floor, flushed for truncate. */
  async function createImportedSession(): Promise<{ sessionId: SessionId; eventCount: number; floorSeq: number }> {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-bard',
      cardName: 'Bard',
      greetings: ['Song begins.'],
      messages: [
        { role: 'assistant', text: 'Song begins.' },
        { role: 'user', text: 'Sing again.' },
        { role: 'assistant', text: 'Ballad v1', swipes: ['Ballad v1', 'Ballad v2'], swipeIndex: 0 },
      ],
    })
    const session = ctx.sessions.get(imported.sessionId)!
    await ctx.sessions.flush(session)
    const floor = session.snapshotEvents().find(event => event.type === 'assistant/message')!
    return { sessionId: imported.sessionId, eventCount: session.snapshotEvents().length, floorSeq: floor.seq }
  }

  it('returns session/agent-busy for tavern commands while a generation turn is in flight', async () => {
    const deferred = new DeferredMockAdapter()
    adapterHandle.replace(['mock-deferred'])
    ctx.llm.registerAdapter(['mock'], deferred)
    const { sessionId, greetingSeq } = await createBoundSession({ provider: 'mock', model: 'mock-rp' })
    const agent = ctx.agents.get(sessionId)!

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Run.' }],
      source: { kind: 'user' },
    }))

    try {
      await deferred.whenStarted()
      await expect(commands.regenerateSwipe({ sessionId, targetSeq: greetingSeq }))
        .rejects.toMatchObject({ code: 'session/agent-busy' })
      await expect(commands.continueMessage({ sessionId, targetSeq: greetingSeq }))
        .rejects.toMatchObject({ code: 'session/agent-busy' })
      await expect(commands.truncateToFloor({ sessionId, retainedCount: 0 }))
        .rejects.toMatchObject({ code: 'session/agent-busy' })
    } finally {
      deferred.finish()
      await agent.whenIdle()
    }
  })

  it('returns gateway/bad-request for negative and float targetSeq on selectSwipe, editMessage, and regenerateSwipe', async () => {
    const { sessionId, greetingSeq } = await createBoundSession()

    for (const targetSeq of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const expected = { code: 'gateway/bad-request', message: 'targetSeq must be a non-negative safe integer' }
      await expect(commands.selectSwipe({ sessionId, targetSeq, swipeIndex: 0 }))
        .rejects.toMatchObject(expected)
      await expect(commands.editMessage({ sessionId, targetSeq, text: 'Edited.' }))
        .rejects.toMatchObject(expected)
      await expect(commands.regenerateSwipe({ sessionId, targetSeq }))
        .rejects.toMatchObject(expected)
      await expect(commands.continueMessage({ sessionId, targetSeq }))
        .rejects.toMatchObject(expected)
    }

    expect(ctx.sessions.get(sessionId)!.surface.nodes).toEqual([greetingSeq])
  })

  it('returns session/tavern-target-not-found for targetSeq absent from the active surface', async () => {
    const { sessionId, greetingSeq } = await createBoundSession()
    const missing = 4242

    await expect(commands.selectSwipe({ sessionId, targetSeq: missing, swipeIndex: 0 }))
      .rejects.toMatchObject({ code: 'session/tavern-target-not-found' })
    await expect(commands.editMessage({ sessionId, targetSeq: missing, text: 'Edited.' }))
      .rejects.toMatchObject({ code: 'session/tavern-target-not-found' })
    await expect(commands.regenerateSwipe({ sessionId, targetSeq: missing }))
      .rejects.toMatchObject({ code: 'session/tavern-target-not-found' })
    await expect(commands.continueMessage({ sessionId, targetSeq: missing }))
      .rejects.toMatchObject({ code: 'session/tavern-target-not-found' })

    expect(ctx.sessions.get(sessionId)!.surface.nodes).toEqual([greetingSeq])
  })

  it('rejects out-of-range retainedCount on truncateToFloor', async () => {
    const { sessionId, eventCount } = await createImportedSession()

    for (const retainedCount of [-1, 1.5, eventCount + 1]) {
      await expect(commands.truncateToFloor({ sessionId, retainedCount }))
        .rejects.toSatisfy((error: unknown) => {
          const failure = remoteErrorOf(error)
          return failure?.code === 'gateway/bad-request'
        })
    }

    // None of the rejections touched the durable log or changed the truncation generation.
    const ok = await commands.truncateToFloor({ sessionId, retainedCount: eventCount, expectedGeneration: 0 })
    expect(ok.generation).toBe(1)
  })

  it('rejects out-of-range atSeq and invalid swipeIndex on forkAtSwipe', async () => {
    const { sessionId, eventCount, floorSeq } = await createImportedSession()

    for (const atSeq of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(commands.forkAtSwipe({ sessionId, atSeq }))
        .rejects.toMatchObject({ code: 'gateway/bad-request', message: 'atSeq must be a non-negative safe integer' })
    }

    await expect(commands.forkAtSwipe({ sessionId, atSeq: eventCount + 1 }))
      .rejects.toMatchObject({ code: 'session/fork-unavailable' })

    for (const swipeIndex of [-1, 1.5, Number.NaN, 99]) {
      await expect(commands.forkAtSwipe({
        sessionId,
        atSeq: floorSeq,
        swipeSelection: { targetSeq: floorSeq, swipeIndex },
      })).rejects.toMatchObject({ code: 'session/tavern-target-not-found' })
    }

    await expect(commands.forkAtSwipe({
      sessionId,
      atSeq: floorSeq - 1,
      swipeSelection: { targetSeq: floorSeq, swipeIndex: 0 },
    })).rejects.toMatchObject({ code: 'gateway/bad-request', message: /cannot exceed fork boundary/ })
  })

  it('rejects importClassicChat with empty messages and no greetings', async () => {
    await expect(commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      messages: [],
    })).rejects.toMatchObject({
      code: 'gateway/bad-request',
      message: 'importClassicChat requires at least one greeting or message',
    })

    await expect(commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'json',
      greetings: [],
      messages: [],
    })).rejects.toMatchObject({ code: 'gateway/bad-request' })
  })
})
