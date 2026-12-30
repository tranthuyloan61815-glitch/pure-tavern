import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { installSessionReadTestServices } from './test-remote.ts'

class StoryAdapter extends LlmAdapter {
  private readonly replies = ['重生成的回复', '后续回答', '回溯后继续']
  async *stream(): AsyncIterable<StreamChunk> {
    const text = this.replies.shift() ?? '下一章'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function textOf(session: Session) {
  return session.deriveMessages().map(message => message.content)
}

function blocks(text: string) {
  return [{ type: 'text' as const, text }]
}

describe('酒馆按楼层回溯并重开持久化会话', () => {
  let root: string
  let ctx: Context
  let agents: ApiSessionAgentController
  let commands: SessionCommandController

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-floor-rollback-'))
    ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, 'kv') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '' },
    })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
    installSessionReadTestServices(ctx)
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'mock', model: 'mock' }) } as never)
    ctx.provide('workspaceRegistry', { archivedSessionIds: [], list: () => [], get: () => undefined } as never)
    ctx.provide('fileUploads', {} as never)
    ctx.provide('attachments', {} as never)
    ctx.provide('typert', {
      lookups: { configure: () => () => {} }, contexts: { configureHost: () => () => {} },
    } as never)
    ctx.llm.registerAdapter(['mock'], new StoryAdapter())
    agents = new ApiSessionAgentController(ctx)
    agents.initialize()
    commands = new SessionCommandController(ctx, agents, join(root, 'work'))
    await commands.initialize()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })

  function live(sessionId: SessionId) {
    const session = ctx.sessions.get(sessionId)
    if (!session) throw new Error('未找到已打开的会话')
    return session
  }

  async function stored(sessionId: SessionId) {
    const reader = await ctx.sessionPersistence.open(sessionId, 'read')
    try {
      return (await reader.read()).events
    } finally {
      await reader.close()
    }
  }

  async function importStory() {
    const { sessionId } = await commands.importClassicChat({
      cwd: join(root, 'work'), format: 'jsonl', cardId: 'keeper', cardName: '店主', greetings: ['早安', '晚安'],
      messages: [
        { role: 'assistant', text: '早安', swipes: ['早安', '晚安'] },
        { role: 'user', text: '请开门' },
        { role: 'assistant', text: '门开了' },
      ],
    })
    const session = live(sessionId)
    const all = session.ownEvents()
    const greeting = all.find(event => event.type === 'tavern/greeting')
    const floor = all.find(event => event.type === 'assistant/message')
    const end = all.findLast(event => event.type === 'turn/end')
    if (!greeting || !floor || !end) throw new Error('导入缺少开场白、回复或轮次结尾')
    return { sessionId, session, greeting, floor, cut: end.seq + 1 }
  }

  async function send(sessionId: SessionId, text: string) {
    const agent = ctx.agents.get(sessionId)
    if (!agent) throw new Error('未找到活跃会话')
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: blocks(text) }))
    await agent.whenIdle()
  }

  it('参数无效、保留长度越界和代次冲突都保留原活跃代理', async () => {
    const { sessionId, session, cut } = await importStory()
    const original = ctx.agents.get(sessionId)
    const dispose = vi.spyOn(agents, 'disposeAgent')
    const request = { sessionId, retainedCount: cut }
    await expect(commands.truncateToFloor({ ...request, expectedGeneration: -1 }))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(commands.truncateToFloor({ sessionId, retainedCount: session.seq + 1 }))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(commands.truncateToFloor({ ...request, expectedGeneration: 1 })).rejects.toMatchObject({
      code: 'session/truncation-conflict', details: { sessionId, expectedGeneration: 1, actualGeneration: 0 },
    })
    expect(dispose).not.toHaveBeenCalled()
    expect(ctx.agents.get(sessionId)).toBe(original)
    expect(live(sessionId)).toBe(session)
  })

  it('提交前写句柄缺少重写能力时恢复原日志和活跃代理', async () => {
    const { sessionId, session, cut } = await importStory()
    const before = session.ownEvents()
    const open = ctx.sessionPersistence.open.bind(ctx.sessionPersistence)
    vi.spyOn(ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
      const writer = await open(...args)
      Object.defineProperty(writer, 'rewriteFrom', { value: undefined })
      return writer
    })
    await expect(commands.truncateToFloor({ sessionId, retainedCount: cut })).rejects.toThrow(/rewriteFrom/)
    expect(ctx.agents.get(sessionId)?.session).toBe(live(sessionId))
    expect(live(sessionId).ownEvents().slice(0, before.length)).toEqual(before)
    expect((await commands.truncateToFloor({ sessionId, retainedCount: cut, expectedGeneration: 0 })).generation).toBe(1)
  })

  it('写锁已被其他写入方占用时明确拒绝，释放后不需要重建控制器', async () => {
    const { sessionId, cut } = await importStory()
    await agents.disposeAgent(sessionId)
    const request = { sessionId, retainedCount: cut, expectedGeneration: 0 }
    {
      await using owner = await ctx.sessionPersistence.open(sessionId, 'write')
      await expect(commands.truncateToFloor(request)).rejects.toMatchObject({ code: 'session/writer-held', details: { sessionId } })
      expect(owner.generation).toBe(0)
    }
    expect((await commands.truncateToFloor(request)).generation).toBe(1)
  })

  it('同一会话在恢复完成后才开始下一次回溯，其他会话可独立提交', async () => {
    const { sessionId, cut } = await importStory()
    const other = await importStory()
    const restoring = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const resolve = agents.resolveAgent.bind(agents)
    vi.spyOn(agents, 'resolveAgent').mockImplementationOnce(async (id) => {
      restoring.resolve(undefined)
      await release.promise
      return resolve(id)
    })
    const request = { sessionId, retainedCount: cut }
    const first = commands.truncateToFloor({ ...request, expectedGeneration: 0 })
    await restoring.promise
    const second = commands.truncateToFloor({ ...request, expectedGeneration: 1 })
    try {
      const independent = await commands.truncateToFloor({ sessionId: other.sessionId, retainedCount: other.cut })
      expect(independent.generation).toBe(1)
      await using reader = await ctx.sessionPersistence.open(sessionId, 'read')
      expect(reader.generation).toBe(1)
    } finally {
      release.resolve(undefined)
    }
    expect((await first).generation).toBe(1)
    expect((await second).generation).toBe(2)
    expect(live(sessionId).header.truncationGeneration).toBe(2)
  })

  it('保留回复的重生成、选中分支、修订、发言人和异步结算，删除后续楼层并能继续对话', async () => {
    const { sessionId, session, greeting, floor, cut } = await importStory()
    const targetSeq = floor.seq
    await commands.regenerateSwipe({ sessionId, targetSeq })
    await ctx.agents.get(sessionId)?.whenIdle()
    await commands.selectSwipe({ sessionId, targetSeq, swipeIndex: 0 })
    await commands.editMessage({ sessionId, targetSeq, swipeIndex: 0, text: '原候选修订' })
    await commands.selectSwipe({ sessionId, targetSeq, swipeIndex: 1 })
    await send(sessionId, '下一轮')
    const later = session.ownEvents().findLast(event => event.type === 'assistant/message')
    if (!later || later.seq < cut) throw new Error('未生成待删除的楼层')

    await commands.editMessage({ sessionId, targetSeq, swipeIndex: 1, text: '保留候选修订' })
    await commands.editMessage({ sessionId, targetSeq: later.seq, text: '删除候选修订' })
    await commands.editMessage({ sessionId, targetSeq: greeting.seq, text: '开场修订' })
    function settle(seq: SessionEvent['seq'], swipeIndex: number, name: string) {
      session.append('tavern/floor-speaker', { targetSeq: seq, swipeIndex, cardId: name, cardName: name })
      session.append('tavern/state-committed', { targetSeq: seq, swipeIndex, variables: { name } })
      session.append('tavern/posture-updated', { targetSeq: seq, swipeIndex, summary: name, characters: [], updatedAt: 7 })
      session.append('tavern/candidates-ready', {
        targetSeq: seq, swipeIndex, candidates: [{ id: name, kind: 'scene', text: name }], updatedAt: 8,
      })
    }
    settle(targetSeq, 1, '店主')
    settle(later.seq, 0, '访客')
    const prefix = session.ownEvents().slice(0, cut)
    const result = await commands.truncateToFloor({ sessionId, retainedCount: cut, expectedGeneration: 0 })
    expect(result).toEqual({ generation: 1, retainedCount: cut + 10 })
    const restored = live(sessionId)
    expect(textOf(restored)).toEqual(['开场修订', '请开门', '保留候选修订'].map(blocks))
    const persisted = await stored(sessionId)
    expect(persisted.slice(0, cut)).toEqual(prefix)
    expect(persisted.every((event, index) => event.seq === index)).toBe(true)
    expect(persisted.slice(cut, result.retainedCount)).toMatchObject([
      { type: 'tavern/swipe-added', data: { targetSeq, swipeIndex: 1, message: { content: blocks('重生成的回复') } } },
      { type: 'tavern/swipe-selected', data: { targetSeq, swipeIndex: 0 } },
      { type: 'tavern/message-edited', data: { targetSeq, swipeIndex: 0 } },
      { type: 'tavern/swipe-selected', data: { targetSeq, swipeIndex: 1 } },
      { type: 'tavern/message-edited', data: { targetSeq, swipeIndex: 1 } },
      { type: 'tavern/message-edited', data: { targetSeq: greeting.seq } },
      { type: 'tavern/floor-speaker', data: { targetSeq, swipeIndex: 1, cardName: '店主' } },
      { type: 'tavern/state-committed', data: { targetSeq, swipeIndex: 1, variables: { name: '店主' } } },
      { type: 'tavern/posture-updated', data: { targetSeq, swipeIndex: 1, summary: '店主' } },
      { type: 'tavern/candidates-ready', data: { targetSeq, swipeIndex: 1, candidates: [{ text: '店主' }] } },
    ])
    await commands.selectSwipe({ sessionId, targetSeq, swipeIndex: 0 })
    expect(textOf(restored).at(-1)).toEqual(blocks('原候选修订'))
    await commands.selectSwipe({ sessionId, targetSeq, swipeIndex: 1 })
    expect(textOf(restored).at(-1)).toEqual(blocks('保留候选修订'))
    await send(sessionId, '继续')
    expect(textOf(restored).at(-1)).toEqual(blocks('回溯后继续'))
  })

  it('冷会话回到开场白仍能切换导入候选，二次回溯不重复追加且旧代次不能覆盖新日志', async () => {
    const { sessionId, greeting, floor } = await importStory()
    const targetSeq = greeting.seq
    await commands.selectSwipe({ sessionId, targetSeq, swipeIndex: 1 })
    await commands.editMessage({ sessionId, targetSeq, swipeIndex: 1, text: '晚安，旅人' })
    await commands.editMessage({ sessionId, targetSeq: floor.seq, text: '后文' })
    await agents.disposeAgent(sessionId)
    const request = { sessionId, retainedCount: targetSeq + 1 }
    const writer = await ctx.sessionPersistence.open(sessionId, 'write')
    vi.spyOn(ctx.sessionPersistence, 'open').mockResolvedValueOnce(writer)
    const rewrite = vi.spyOn(writer, 'rewriteFrom')
    const truncate = vi.spyOn(writer, 'truncateTo')
    const append = vi.spyOn(writer, 'append')
    const flush = vi.spyOn(writer, 'flush')
    const result = await commands.truncateToFloor({ ...request, expectedGeneration: 0 })
    expect(result).toEqual({ generation: 1, retainedCount: targetSeq + 4 })
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
    const first = await stored(sessionId)
    expect(first).toHaveLength(result.retainedCount)
    expect(rewrite).toHaveBeenCalledExactlyOnceWith(request.retainedCount, first.slice(request.retainedCount), { expectedGeneration: 0 })
    expect(truncate).not.toHaveBeenCalled()
    expect(append).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
    await expect(commands.truncateToFloor({ ...request, expectedGeneration: 0 }))
      .rejects.toMatchObject({
        code: 'session/truncation-conflict', details: { sessionId, expectedGeneration: 0, actualGeneration: 1 },
      })
    expect(await stored(sessionId)).toEqual(first)
    const repeated = await commands.truncateToFloor({ ...request, expectedGeneration: 1, reactivate: true })
    expect(repeated).toEqual({ generation: 2, retainedCount: result.retainedCount })
    expect(live(sessionId).ownEvents().slice(0, repeated.retainedCount)).toEqual(first)
    expect(textOf(live(sessionId))).toEqual([blocks('晚安，旅人')])
    await commands.selectSwipe({ sessionId, targetSeq, swipeIndex: 0 })
    expect(textOf(live(sessionId))).toEqual([blocks('早安')])
    await commands.selectSwipe({ sessionId, targetSeq, swipeIndex: 1 })
    expect(textOf(live(sessionId))).toEqual([blocks('晚安，旅人')])
  })

  it('开场白重新选卡后沿用新候选集，忽略随后没有替换开场白的独立绑卡', async () => {
    const { sessionId, greeting } = await importStory()
    await commands.bindCard({ sessionId, cardId: 'next', cardName: '新店主', greetings: ['甲', '乙', '丙'] })
    await commands.selectSwipe({ sessionId, targetSeq: greeting.seq, swipeIndex: 2 })
    await commands.bindCard({ sessionId, cardId: 'other', cardName: '访客', greetings: ['无关'], rebindGreeting: false })
    await commands.truncateToFloor({ sessionId, retainedCount: greeting.seq + 1 })
    expect(textOf(live(sessionId))).toEqual([blocks('丙')])
    expect(live(sessionId).ownEvents().filter(event => event.type === 'tavern/card-bound').map(event => event.data.cardId))
      .toEqual(['keeper', 'next'])
    await commands.selectSwipe({ sessionId, targetSeq: greeting.seq, swipeIndex: 1 })
    expect(textOf(live(sessionId))).toEqual([blocks('乙')])
  })

  it.each([true, false])('回到玩家楼层（保留本楼：%s），清除随后回复，保留前楼修订并闭合轮次', async (keep) => {
    const { sessionId, session, floor, cut } = await importStory()
    await send(sessionId, '再次敲门')
    const user = session.ownEvents().findLast(event => event.type === 'user/message')
    const start = session.ownEvents().findLast(event => event.type === 'turn/start')
    if (!user || !start || start.seq < cut) throw new Error('缺少后续用户轮次')
    await commands.editMessage({ sessionId, targetSeq: user.seq, text: '用户修订' })
    await commands.editMessage({ sessionId, targetSeq: floor.seq, text: '先前修订' })
    await commands.truncateToFloor({ sessionId, retainedCount: keep ? user.seq + 1 : start.seq })
    const restored = live(sessionId)
    expect(textOf(restored)).toEqual(['早安', '请开门', '先前修订', ...(keep ? ['用户修订'] : [])].map(blocks))
    expect(restored.ownEvents().filter(event => event.type === 'assistant/message')).toHaveLength(1)
    expect(ctx.agents.turnBoundaryOf(restored).openTurnStartSeq).toBeNull()
    expect(restored.ownEvents().every((event, index) => event.seq === index)).toBe(true)
  })

  it('在 whenIdle 后取消时保留原活跃代理且不调用 disposeAgent', async () => {
    const { sessionId, session, cut } = await importStory()
    const agent = ctx.agents.get(sessionId)
    if (!agent) throw new Error('未找到活跃会话')
    const controller = new AbortController()
    const reason = new Error('idle-abort')
    const dispose = vi.spyOn(agents, 'disposeAgent')
    vi.spyOn(agent, 'whenIdle').mockImplementationOnce(async () => {
      controller.abort(reason)
    })
    await expect(commands.truncateToFloor({ sessionId, retainedCount: cut }, controller.signal))
      .rejects.toBe(reason)
    expect(dispose).not.toHaveBeenCalled()
    expect(ctx.agents.get(sessionId)).toBe(agent)
    expect(live(sessionId)).toBe(session)
  })

  it.each(['AbortError', 'wrapped-cause'] as const)('提交前抛出 %s 时识别为取消并恢复原活跃代理', async (kind) => {
    const { sessionId, cut } = await importStory()
    const controller = new AbortController()
    const reason = new Error('aborted-by-caller')
    const thrown = kind === 'AbortError'
      ? Object.assign(new Error('wrapped abort'), { name: 'AbortError' })
      : new Error('open failed after abort', { cause: reason })
    vi.spyOn(ctx.sessionPersistence, 'open').mockImplementationOnce(async () => {
      controller.abort(reason)
      throw thrown
    })
    await expect(commands.truncateToFloor({ sessionId, retainedCount: cut }, controller.signal))
      .rejects.toBe(thrown)
    expect(ctx.agents.get(sessionId)?.session).toBe(live(sessionId))
  })
})
