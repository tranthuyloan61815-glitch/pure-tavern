/** 经典聊天导入使用原会话目录，保留原会话和候选回复。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { ApiSessionAgentController, ApiSessionCwdConflict, ApiSessionSubagentOwnership } from '../src/agent.ts'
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
    vi.restoreAllMocks()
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

  it('旧会话头没有目录且导入未指定目录时保留原日志，在默认目录新建', async () => {
    const sessionId = SessionId('legacy-without-cwd')
    {
      await using writer = await ctx.sessionPersistence.create(Session.create(sessionId).header)
      await writer.flush()
    }
    const imported = await controller.importClassicChat({ sessionId, ...chat })
    expect(imported.sessionId).not.toBe(sessionId)
    expect(live(imported.sessionId).header.cwd).toBe(join(root, 'default'))
    await using original = await ctx.sessionPersistence.open(sessionId, 'read')
    expect(original.header.cwd).toBeUndefined()
    expect((await original.read()).events).toEqual([])
  })

  it('重启后激活首帧和并发读取等待同一次恢复，普通历史读取独立完成', async () => {
    const { sessionId } = await controller.importClassicChat({ ...chat })
    await ctx.sessions.flush(live(sessionId))
    await ctx.fiber.dispose()
    await start()
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const resume = ctx.agents.resume.bind(ctx.agents)
    const activation = vi.spyOn(ctx.agents, 'resume').mockImplementation(async (request) => {
      started.resolve(undefined)
      await release.promise
      return resume(request)
    })
    const address = { kind: 'session', sessionId } as const
    const abort = new AbortController()
    const active = controller.follow({ address, activate: true }, abort.signal)[Symbol.asyncIterator]()
    const passive = controller.follow({ address }, abort.signal)[Symbol.asyncIterator]()
    const opening = active.next().then(frame => ({ frame, session: ctx.sessions.get(sessionId) }))
    try {
      await started.promise
      const concurrent = controller.resolveAgent(sessionId)
      const first = await Promise.race([
        opening.then(() => '激活首帧'),
        concurrent.then(() => '并发读取'),
        passive.next().then(frame => frame.done ? '结束' : frame.value.type),
      ])
      expect(first).toBe('snapshot')
      expect(ctx.sessions.get(sessionId)).toBeUndefined()
      release.resolve(undefined)
      const [{ frame, session }, result] = await Promise.all([opening, concurrent])
      expect(frame).toMatchObject({ done: false, value: { type: 'snapshot' } })
      expect(session).toBe(live(sessionId))
      if ('error' in result) throw result.error
      expect(result.agent.session).toBe(session)
      expect(activation).toHaveBeenCalledOnce()
    } finally {
      release.resolve(undefined)
      abort.abort()
      await Promise.all([active.return?.(), passive.return?.()])
    }
  })

  it('真实不存在的会话仍返回未找到，不创建替代会话', async () => {
    const sessionId = SessionId('missing-history')
    const address = { kind: 'session', sessionId } as const
    const iterator = controller.follow({ address, activate: true }, new AbortController().signal)[Symbol.asyncIterator]()
    await expect(iterator.next()).rejects.toMatchObject({ code: 'session/not-found' })
    await expect(controller.resolveAgent(sessionId)).resolves.toMatchObject({ error: { code: 'session/not-found' } })
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
    expect(await ctx.sessionPersistence.stat(sessionId)).toBeUndefined()
  })

  it.each(['', sep])('显式目录与原工作区匹配时另建的会话仍挂接（路径后缀：%s）', async (suffix) => {
    const workspace = await ctx.workspaceRegistry.create(root)
    const { sessionId } = await controller.create({ workspaceId: workspace.id })
    await controller.importClassicChat({ sessionId, ...chat })
    const imported = await controller.importClassicChat({ sessionId, cwd: workspace.path + suffix, ...chat })
    expect(imported.sessionId).not.toBe(sessionId)
    expect(new Set(workspace.sessionIds)).toEqual(new Set([sessionId, imported.sessionId]))
  })

  it('挂接失败时释放新会话及写锁，不影响原会话', async () => {
    const workspace = await ctx.workspaceRegistry.create(root)
    const { sessionId } = await controller.create({ workspaceId: workspace.id })
    await controller.importClassicChat({ sessionId, ...chat })
    const source = live(sessionId)
    const attach = vi.spyOn(workspace, 'attachSession').mockRejectedValueOnce(new Error('工作区写入失败'))
    await expect(controller.importClassicChat({ sessionId, ...chat })).rejects.toMatchObject({
      code: 'session/workspace-attach-failed', details: { workspaceId: workspace.id },
    })
    const orphan = attach.mock.calls[0]?.[0]
    if (!orphan) throw new Error('未尝试挂接新会话')
    expect(orphan).not.toBe(sessionId)
    expect(ctx.agents.get(orphan)).toBeUndefined()
    expect(ctx.sessions.get(orphan)).toBeUndefined()
    expect(live(sessionId)).toBe(source)
    expect(workspace.sessionIds).toEqual([sessionId])
    expect(ctx.workspaceRegistry.archivedSessionIds).toContain(orphan)
    await using writer = await ctx.sessionPersistence.open(orphan, 'write')
    expect((await writer.read()).events.some(event => event.type === 'turn/start')).toBe(false)
  })

  it('继承目录时遇到真正的目录冲突不改用新标识，创建拒绝统一映射', async () => {
    const sessionId = SessionId('conflict')
    const conflict = new ApiSessionCwdConflict(sessionId, root, join(root, 'other'))
    const create = vi.spyOn(ApiSessionAgentController.prototype, 'createSession')
      .mockRejectedValueOnce(conflict)
      .mockRejectedValueOnce(new ApiSessionSubagentOwnership(sessionId))
    await expect(controller.importClassicChat({ sessionId, ...chat })).rejects.toMatchObject({
      code: 'session/conflict', details: { sessionId, requestedCwd: root, existingCwd: conflict.existingCwd },
    })
    await expect(controller.importClassicChat({ sessionId, ...chat })).rejects.toMatchObject({ code: 'session/agent-busy' })
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('工作区挂接与归档均失败时保留原错误码并报告清理失败', async () => {
    const workspace = await ctx.workspaceRegistry.create(root)
    const { sessionId } = await controller.create({ workspaceId: workspace.id })
    await controller.importClassicChat({ sessionId, ...chat })
    vi.spyOn(workspace, 'attachSession').mockRejectedValueOnce(new Error('挂接失败'))
    vi.spyOn(ctx.workspaceRegistry, 'archiveSession').mockRejectedValueOnce(new Error('归档失败'))
    const imported = controller.importClassicChat({ sessionId, ...chat })
    await expect(imported).rejects.toMatchObject({ code: 'session/workspace-attach-failed', details: { workspaceId: workspace.id } })
    await expect(imported).rejects.toThrow(/挂接和清理均失败/)
  })
})
