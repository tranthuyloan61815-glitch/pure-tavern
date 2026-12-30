/** 用独立的 JSONL 后端检查楼层回溯中断后的磁盘内容。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { SessionRewriteUncertainError, SessionTruncationConflictError } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import { titleProjectionDefinition } from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'

function reply(text: string) {
  return createAssistantMessage({ source: { provider: 'mock', model: 'mock' }, content: [{ type: 'text', text }] })
}

function storyLog() {
  const session = Session.create(SessionId('tavern-rewrite-window'))
  function appendTurn(turn: number, text: string, answer: string) {
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    return session.append([
      ['turn/start', { turn }],
      ['user/message', user, { surfaceOp: 'append' }],
      ['step/start', { turn, step: 1 }],
      ['assistant/message', { turn, step: 1, message: reply(answer), stream: [] }, { surfaceOp: 'append' }],
      ['step/end', { turn, step: 1 }],
      ['turn/end', { turn, reason: { kind: 'completed' } }],
    ])
  }
  const prefix = appendTurn(1, '敲门', '门开了')
  const floor = prefix.find(event => event.type === 'assistant/message')
  if (!floor) throw new Error('第一轮缺少要保留的楼层')
  // 标题不随楼层回填，四条保留记录都需要重新编号。
  const title = session.append('session/title', { title: '旧标题', messageSeqs: [], source: { kind: 'user' } })
  const targetSeq = floor.seq
  const overlays = session.append([
    ['tavern/message-edited', { targetSeq, swipeIndex: 0, editor: 'user', message: reply('门开了一条缝') }],
    ['tavern/swipe-added', { targetSeq, swipeIndex: 1, message: reply('请进'), turn: 1, step: 1, activate: true }],
    ['tavern/floor-speaker', { targetSeq, swipeIndex: 1, cardId: 'keeper', cardName: '店主' }],
    ['tavern/state-committed', { targetSeq, swipeIndex: 1, variables: { door: '开' } }],
  ])
  const original = [...prefix, title, ...overlays, ...appendTurn(2, '进屋', '请坐')]
  const rewritten = [...prefix, ...overlays.map((event, i) => ({ ...event, seq: SessionSeq(prefix.length + i) }))]
  const request = { sessionId: session.id, retainedCount: prefix.length, expectedGeneration: 0 }
  return { session, original, prefix, rewritten, request }
}

async function readLog(ctx: Context, id: SessionId) {
  await using reader = await ctx.sessionPersistence.open(id, 'read')
  return { generation: reader.generation, events: (await reader.read()).events }
}

describe('酒馆楼层回溯原子替换日志后缀', () => {
  let root: string
  let ctx: Context
  let commands: SessionCommandController
  let story: ReturnType<typeof storyLog>

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-tavern-rewrite-'))
    ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.sessionProjections.register(titleProjectionDefinition)
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, 'kv') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    commands = new SessionCommandController(ctx, new ApiSessionAgentController(ctx), root)
    await commands.initialize()

    story = storyLog()
    await using writer = await ctx.sessionPersistence.create(story.session.header)
    await writer.append(story.original)
    await writer.flush()
    await ctx.sessionProjectionCache.write(story.session)
    expect(checkpoint()).toEqual({ asOfSeq: story.original.length - 1, values: { title: '旧标题' } })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  function checkpoint() {
    return ctx.sessionProjectionCache.cachedSnapshot(story.session.header, ['title'])
  }

  async function withColdBackend<T>(run: (cold: Context) => Promise<T>) {
    const cold = new Context()
    try {
      await cold.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
      return await run(cold)
    } finally {
      await cold.fiber.dispose()
    }
  }

  function coldRead() {
    return withColdBackend(cold => readLog(cold, story.session.id))
  }

  async function monitorWriter() {
    const writer = await ctx.sessionPersistence.open(story.session.id, 'write')
    if (!writer.rewriteFrom) throw new Error('JSONL 写句柄缺少原子替换操作')
    const commit = writer.rewriteFrom.bind(writer)
    const rewrite = vi.spyOn(writer, 'rewriteFrom')
    const truncate = vi.spyOn(writer, 'truncateTo')
    const append = vi.spyOn(writer, 'append')
    const flush = vi.spyOn(writer, 'flush')
    vi.spyOn(ctx.sessionPersistence, 'open').mockResolvedValueOnce(writer)
    function expectOneWrite() {
      expect(rewrite).toHaveBeenCalledExactlyOnceWith(
        story.prefix.length, story.rewritten.slice(story.prefix.length), { expectedGeneration: 0 },
      )
      expect(truncate).not.toHaveBeenCalled()
      expect(append).not.toHaveBeenCalled()
      expect(flush).not.toHaveBeenCalled()
    }
    return { commit, rewrite, expectOneWrite }
  }

  async function checkCommittedLog() {
    expect(checkpoint()).toBeUndefined()
    const { sessionId } = story.request
    const expected = { generation: 1, events: story.rewritten }
    expect(await readLog(ctx, sessionId)).toEqual(expected)
    expect(await coldRead()).toEqual(expected)
    await expect(commands.truncateToFloor(story.request)).rejects.toMatchObject({
      code: 'session/truncation-conflict', details: { sessionId, expectedGeneration: 0, actualGeneration: 1 },
    })
    expect(await coldRead()).toEqual(expected)
  }

  it('提交前失败保留完整原日志、代次和检查点', async () => {
    const before = checkpoint()
    const { rewrite, expectOneWrite } = await monitorWriter()
    rewrite.mockRejectedValueOnce(new Error('替换前失败'))
    const rollback = commands.truncateToFloor(story.request)
    await expect(rollback).rejects.toMatchObject({ code: 'gateway/internal' })
    await expect(rollback).rejects.toThrow(/替换前失败/)
    expectOneWrite()
    expect(checkpoint()).toEqual(before)
    expect(await readLog(ctx, story.session.id)).toEqual({ generation: 0, events: story.original })
    expect(await coldRead()).toEqual({ generation: 0, events: story.original })
  })

  it('替换后未能确认持久化时提示核对，磁盘上没有仅含前缀的中间状态', async () => {
    const { commit, rewrite, expectOneWrite } = await monitorWriter()
    rewrite.mockImplementationOnce(async (...args) => {
      const result = await commit(...args)
      throw new SessionRewriteUncertainError(story.session.id, result.generation, new Error('模拟目录同步失败'))
    })
    const rollback = commands.truncateToFloor(story.request)
    await expect(rollback).rejects.toMatchObject({
      code: 'session/rewrite-uncertain',
      details: { sessionId: story.session.id, targetGeneration: 1 },
    })
    await expect(rollback).rejects.toThrow(/reopen and verify/i)
    expectOneWrite()
    await checkCommittedLog()
  })

  it('一次原子替换提交前缀与四条保留记录，重开后仍拒绝旧代次', async () => {
    const { expectOneWrite } = await monitorWriter()
    await expect(commands.truncateToFloor(story.request)).resolves.toEqual({
      generation: 1, retainedCount: story.rewritten.length,
    })
    expectOneWrite()
    await checkCommittedLog()
    await withColdBackend(async (cold) => {
      await using writer = await cold.sessionPersistence.open(story.session.id, 'write')
      if (!writer.rewriteFrom) throw new Error('JSONL 写句柄缺少原子替换操作')
      expect(writer.generation).toBe(1)
      await expect(writer.rewriteFrom(story.prefix.length, [], { expectedGeneration: 0 }))
        .rejects.toBeInstanceOf(SessionTruncationConflictError)
    })
    expect(await coldRead()).toEqual({ generation: 1, events: story.rewritten })
  })
})
