/** 酒馆分叉在真实 JSONL 关闭、重开和再次写入后的候选归属。 */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Session, SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import type { SessionController } from '../src/index.ts'
import { createSessionTestController } from './test-remote.ts'

const greeting = '客人想喝点什么？'
const original = {
  swipeIndex: 0, draft: '端来茶水。', edit: '端来一壶热茶。', cardId: 'owner', name: '店主', drink: '茶', pose: '站在柜台后',
}
const alternate = {
  swipeIndex: 1, draft: '斟满酒杯。', edit: '斟满一杯果酒。', cardId: 'guest', name: '旅人', drink: '酒', pose: '坐在窗边',
}

function blocks(text: string) {
  return [{ type: 'text', text }]
}

function expectStory(session: Session, text: string) {
  expect(session.deriveMessages().map(message => message.content)).toEqual([blocks(greeting), blocks(text)])
}

function overlays(targetSeq: SessionSeq, candidate: typeof original) {
  const { swipeIndex, edit, cardId, name, drink, pose } = candidate
  const floor = { targetSeq, swipeIndex }
  return [
    { type: 'tavern/message-edited', data: { ...floor, message: { content: blocks(edit) } } },
    { type: 'tavern/floor-speaker', data: { ...floor, cardId, cardName: name } },
    { type: 'tavern/state-committed', data: { ...floor, variables: { drink } } },
    { type: 'tavern/posture-updated', data: { ...floor, summary: pose, characters: [{ name, posture: pose }] } },
  ]
}

function tavernTail(events: readonly SessionEvent[], targetSeq: SessionSeq) {
  return events.slice(targetSeq + 1).filter(event => event.type.startsWith('tavern/'))
}

describe('酒馆楼层的候选分叉与冷重开', () => {
  let root: string
  let ctx: Context
  let controller: SessionController

  async function start() {
    ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, 'kv') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '' },
    })
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse(original.draft), textResponse(alternate.draft)]))
    controller = await createSessionTestController(ctx, {
      cwd: join(root, 'work'), defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
    })
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-tavern-fork-'))
    await start()
  })

  afterEach(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  async function resolve(sessionId: SessionId) {
    const result = await controller.resolveAgent(sessionId)
    if ('error' in result) throw result.error
    return result.agent
  }

  async function stored(sessionId: SessionId) {
    const reader = await ctx.sessionPersistence.open(sessionId, 'read')
    try {
      return { inheritedEventCount: reader.inheritedEventCount, events: (await reader.read()).events }
    } finally {
      await reader.close()
    }
  }

  async function snapshot(sessionId: SessionId) {
    const location = (await ctx.sessionPersistence.stat(sessionId))?.location
    if (!location) throw new Error('未找到会话的 JSONL 文件')
    return { bytes: await readFile(location.path), events: (await stored(sessionId)).events }
  }

  async function settle(session: Session, targetSeq: SessionSeq, candidate: typeof original) {
    const { swipeIndex, edit, cardId, name, drink, pose } = candidate
    const floor = { targetSeq, swipeIndex }
    await controller.editMessage({ sessionId: session.id, ...floor, text: edit })
    session.append('tavern/floor-speaker', { ...floor, cardId, cardName: name })
    session.append('tavern/state-committed', { ...floor, variables: { drink } })
    session.append('tavern/posture-updated', {
      ...floor, summary: pose, characters: [{ name, posture: pose }], updatedAt: 100 + swipeIndex,
    })
    expectStory(session, edit)
  }

  async function createParent() {
    const { sessionId } = await controller.create({})
    const { greetingSeq } = await controller.bindCard({
      sessionId, cardId: original.cardId, cardName: original.name, greetings: [greeting],
    })
    if (greetingSeq === undefined) throw new Error('绑卡后缺少开场白')
    const agent = await resolve(sessionId)
    const { session } = agent
    await controller.continueMessage({ sessionId, targetSeq: greetingSeq, replyAsNewTurn: true })
    await agent.whenIdle()
    expectStory(session, original.draft)
    await ctx.sessions.flush(session)
    const floor = (await stored(sessionId)).events.find(event => event.type === 'assistant/message')
    if (!floor) throw new Error('落盘后缺少助手楼层')
    const targetSeq = floor.seq
    await settle(session, targetSeq, original)
    const regenerated = await controller.regenerateSwipe({ sessionId, targetSeq })
    expect(regenerated.swipeIndex).toBe(1)
    await agent.whenIdle()
    expectStory(session, alternate.draft)
    await settle(session, targetSeq, alternate)
    await ctx.sessions.flush(session)
    return { sessionId, atSeq: targetSeq }
  }

  async function checkFamily(parentId: SessionId, selectedId: SessionId, bookmarkId: SessionId, targetSeq: SessionSeq) {
    const parent = (await resolve(parentId)).session
    const selected = (await resolve(selectedId)).session
    const bookmark = (await resolve(bookmarkId)).session
    expectStory(parent, alternate.edit)
    expectStory(selected, alternate.edit)
    expectStory(bookmark, original.edit)
    await ctx.sessionPersistence.flush()

    const source = await stored(parentId)
    expect(source.inheritedEventCount).toBe(0)
    expect(tavernTail(source.events, targetSeq)).toMatchObject([
      ...overlays(targetSeq, original),
      { type: 'tavern/swipe-added', data: { targetSeq, swipeIndex: 1, activate: true, message: { content: blocks(alternate.draft) } } },
      ...overlays(targetSeq, alternate),
    ])

    // 两个分支都继承原始回复；只有边界后的选择和结算应当互斥。
    const cut = targetSeq + 1
    const explicit = await stored(selectedId)
    const implicit = await stored(bookmarkId)
    for (const child of [explicit, implicit]) {
      expect(child.inheritedEventCount).toBe(cut)
      expect(child.events.slice(0, cut)).toEqual(source.events.slice(0, cut))
      expect(child.events[cut]).toMatchObject({ type: 'session/end-seed', data: { inherited: true } })
    }
    expect(tavernTail(explicit.events, targetSeq)).toMatchObject([
      { type: 'tavern/swipe-selected', data: { targetSeq, swipeIndex: 1, message: { content: blocks(alternate.edit) } } },
      ...overlays(targetSeq, alternate),
    ])
    expect(tavernTail(implicit.events, targetSeq)).toMatchObject(overlays(targetSeq, original))
    return { parent, selected, bookmark }
  }

  it('越界候选被拒绝，磁盘上不遗留子会话目录或文件', async () => {
    const parent = await createParent()
    const tree = async () => (await readdir(join(root, 'sessions'), { recursive: true })).sort()
    const before = await tree()
    expect(before.filter(path => path.endsWith('.jsonl'))).toHaveLength(1)
    const prior = await snapshot(parent.sessionId)
    await expect(controller.forkAtSwipe({
      ...parent, swipeSelection: { targetSeq: parent.atSeq, swipeIndex: 2 },
    })).rejects.toMatchObject({ code: 'session/tavern-target-not-found' })
    await ctx.sessionPersistence.flush()
    expect(await tree()).toEqual(before)
    expect(await snapshot(parent.sessionId)).toEqual(prior)
  })

  it('同一楼层显式选中候选 1，书签保留边界候选 0，冷重开后单独改写显式分支', async () => {
    const fork = await createParent()
    const { sessionId: parentId, atSeq: targetSeq } = fork
    const { sessionId: selectedId } = await controller.forkAtSwipe({
      ...fork, swipeSelection: { targetSeq, swipeIndex: 1 },
    })
    const { sessionId: bookmarkId } = await controller.forkAtSwipe(fork)
    await checkFamily(parentId, selectedId, bookmarkId, targetSeq)

    await ctx.fiber.dispose()
    await start()
    for (const id of [parentId, selectedId, bookmarkId]) expect(ctx.sessions.get(id)).toBeUndefined()
    const { parent, selected, bookmark } = await checkFamily(parentId, selectedId, bookmarkId, targetSeq)
    const beforeParent = await snapshot(parentId)
    const beforeBookmark = await snapshot(bookmarkId)
    const beforeSelected = await snapshot(selectedId)

    const text = '旅人把果酒推给同伴。'
    await controller.editMessage({ sessionId: selectedId, targetSeq, swipeIndex: 1, text })
    await ctx.sessionPersistence.flush()
    expectStory(selected, text)
    const after = await snapshot(selectedId)
    expect(after.bytes.equals(beforeSelected.bytes)).toBe(false)
    expect(after.events.slice(0, beforeSelected.events.length)).toEqual(beforeSelected.events)
    expect(after.events.slice(beforeSelected.events.length)).toMatchObject([
      { type: 'tavern/message-edited', data: { targetSeq, swipeIndex: 1, message: { content: blocks(text) } } },
    ])

    expectStory(parent, alternate.edit)
    expectStory(bookmark, original.edit)
    expect(parent.seq).toBe(beforeParent.events.length)
    expect(bookmark.seq).toBe(beforeBookmark.events.length)
    expect(await snapshot(parentId)).toEqual(beforeParent)
    expect(await snapshot(bookmarkId)).toEqual(beforeBookmark)
  })
})
