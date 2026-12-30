/** 经典聊天导入使用原会话目录，保留原会话和候选回复。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import type { SessionController } from '../src/index.ts'
import { createSessionTestController } from './test-remote.ts'

const chat = {
  format: 'jsonl',
  messages: [
    { role: 'user', text: '有人吗？' },
    { role: 'assistant', text: '请进。', swipes: ['门开了。', '请进。'], swipeIndex: 1 },
  ],
} as const

describe('经典聊天导入的会话目录与复用', () => {
  let root: string
  let ctx: Context
  let controller: SessionController

  async function start() {
    ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, 'kv') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
    controller = await createSessionTestController(ctx, {
      cwd: join(root, 'default'), defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
    })
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-tavern-import-'))
    await start()
  })

  afterEach(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  function live(id: SessionId) {
    const session = ctx.sessions.get(id)
    if (!session) throw new Error('未找到导入后的会话')
    return session
  }

  it.each([false, true])('工作区已有聊天时在同目录新建，原日志不变，玩家消息与候选可切换（重启：%s）', async (restart) => {
    const workspace = await ctx.workspaceRegistry.create(root)
    const { sessionId } = await controller.create({ workspaceId: workspace.id })
    const original = await controller.importClassicChat({
      sessionId, cwd: workspace.path, messages: [{ role: 'user', text: '旧故事' }],
    })
    expect(original.sessionId).toBe(sessionId)
    const source = live(sessionId)
    await ctx.sessions.flush(source)
    const before = source.ownEvents().slice()
    if (restart) {
      await ctx.fiber.dispose()
      await start()
      expect(ctx.agents.get(sessionId)).toBeUndefined()
    }
    expect(ctx.workspaceRegistry.get(workspace.id)?.sessionIds).toContain(sessionId)

    const imported = await controller.importClassicChat({ sessionId, ...chat })
    expect(imported.sessionId).not.toBe(sessionId)
    expect(imported.importedCount).toBe(2)
    const session = live(imported.sessionId)
    expect(session.header.cwd).toBe(workspace.path)
    expect(ctx.workspaceRegistry.get(workspace.id)?.sessionIds).toContain(imported.sessionId)
    const floor = session.ownEvents().find(event => event.type === 'assistant/message')
    if (!floor) throw new Error('导入缺少助手楼层')
    function expectReply(text: string) {
      expect(session.deriveMessages().map(message => [message.role, message.content])).toEqual([
        ['user', [{ type: 'text', text: '有人吗？' }]],
        ['assistant', [{ type: 'text', text }]],
      ])
    }
    expectReply('请进。')
    await controller.selectSwipe({ sessionId: imported.sessionId, targetSeq: floor.seq, swipeIndex: 0 })
    expectReply('门开了。')
    await controller.selectSwipe({ sessionId: imported.sessionId, targetSeq: floor.seq, swipeIndex: 1 })
    expectReply('请进。')
    await using reader = await ctx.sessionPersistence.open(sessionId, 'read')
    expect((await reader.read()).events).toEqual(before)
  })

  it('工作区路径经过规范化时，冷会话仍按原始目录字符串复用', async () => {
    const workspace = await ctx.workspaceRegistry.create(root)
    const cwd = workspace.path + sep
    const { sessionId } = await controller.create({ cwd })
    await workspace.attachSession(sessionId)
    await ctx.sessions.flush(live(sessionId))
    await ctx.fiber.dispose()
    await start()
    expect(ctx.workspaceRegistry.get(workspace.id)?.sessionIds).toContain(sessionId)
    const imported = await controller.importClassicChat({ sessionId, ...chat })
    expect(imported.sessionId).toBe(sessionId)
    expect(live(sessionId).header.cwd).toBe(cwd)
  })

  it('不属于工作区的冷会话从持久化头部恢复目录', async () => {
    const cwd = join(root, 'custom')
    const { sessionId } = await controller.importClassicChat({ cwd, ...chat })
    await ctx.fiber.dispose()
    await start()
    expect(ctx.workspaceRegistry.list()).toHaveLength(0)
    const imported = await controller.importClassicChat({ sessionId, ...chat })
    expect(imported.sessionId).not.toBe(sessionId)
    expect(live(imported.sessionId).header.cwd).toBe(cwd)
  })

  it('显式指定目录时优先使用该目录', async () => {
    const cwd = join(root, 'chosen')
    const sessionId = SessionId('import-chosen')
    const imported = await controller.importClassicChat({ sessionId, cwd, ...chat })
    expect(imported.sessionId).toBe(sessionId)
    expect(live(sessionId).header.cwd).toBe(cwd)
  })

  it('显式改选其他目录时新建会话，不迁移原会话', async () => {
    const workspace = await ctx.workspaceRegistry.create(root)
    const { sessionId } = await controller.create({ workspaceId: workspace.id })
    const cwd = join(root, 'another')
    const imported = await controller.importClassicChat({ sessionId, cwd, ...chat })
    expect(imported.sessionId).not.toBe(sessionId)
    expect(live(imported.sessionId).header.cwd).toBe(cwd)
    expect(live(sessionId).header.cwd).toBe(workspace.path)
    expect(workspace.sessionIds).toEqual([sessionId])
  })

  it('空的工作区会话仍按原标识复用', async () => {
    const workspace = await ctx.workspaceRegistry.create(root)
    const { sessionId } = await controller.create({ workspaceId: workspace.id })
    const imported = await controller.importClassicChat({ sessionId, ...chat })
    expect(imported.sessionId).toBe(sessionId)
    expect(live(sessionId).header.cwd).toBe(workspace.path)
  })

  it('全新标识没有可继承的目录时使用默认目录', async () => {
    const sessionId = SessionId('import-new')
    const imported = await controller.importClassicChat({ sessionId, ...chat })
    expect(imported.sessionId).toBe(sessionId)
    expect(live(sessionId).header.cwd).toBe(join(root, 'default'))
  })
})
