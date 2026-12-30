import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import { extractSessionEventText } from '@deepseek-ai/dsh-session-query'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { applySessionListMetadata } from '../src/list.ts'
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

describe('SessionController pure-tavern commands e2e', () => {
  let root: string
  let ctx: Context
  let agents: ApiSessionAgentController
  let commands: SessionCommandController
  let agentErrors: unknown[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-tavern-ctrl-'))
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
      'Elena draws closer to the hearth.',
      'Alt swipe: Elena pours mulled wine.',
      ' Then she smiles warmly.',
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

  it('supports bindCard, rebind, swipe selection, edit, live regenerate/continue, forkAtSwipe, import, and Epoch truncateToFloor', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId

    const bound = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-elena',
      cardName: 'Elena',
      cardRevisionId: 'rev-1',
      greetings: ['Hello traveler!', 'Halt, who goes there?'],
      initialGreetingIndex: 0,
      presetId: 'default-rp',
      worldInfoIds: ['wi-main'],
    })
    expect(bound.greetingSeq).toBeDefined()

    const session = ctx.sessions.get(sid)!
    expect(extractSessionEventText(session.snapshotEvents()[bound.greetingSeq!]!)).toContain('Hello traveler!')

    // bindCard 后列表元数据立即脱离 blank 状态
    const meta = session.snapshotEvents().reduce(
      applySessionListMetadata,
      { blank: true, lastPromptAt: null },
    )
    expect(meta.blank).toBe(false)
    expect(meta.lastPromptAt).not.toBeNull()

    // 切换第 2 条开场白
    await commands.selectSwipe({ sessionId: sid, targetSeq: bound.greetingSeq!, swipeIndex: 1 })
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'Halt, who goes there?' }])

    // 原地编辑第 2 条开场白
    await commands.editMessage({
      sessionId: sid,
      targetSeq: bound.greetingSeq!,
      swipeIndex: 1,
      text: 'Halt! State your name.',
    })
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'Halt! State your name.' }])

    // 重绑新卡时自动替换当前开场白（避免旧版开场白重复堆积）
    const rebound = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-lyra',
      cardName: 'Lyra',
      greetings: ['The tavern harp starts playing.'],
    })
    expect(rebound.greetingSeq).toBe(bound.greetingSeq)
    expect(session.deriveMessages()).toHaveLength(1)
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'The tavern harp starts playing.' }])

    // 无假消息直接在开场白后触发生成第一条助手回复，再重生成 Swipe 并续写
    const liveAgent = ctx.agents.get(sid)!
    await commands.continueMessage({ sessionId: sid, targetSeq: bound.greetingSeq!, replyAsNewTurn: true })
    await liveAgent.whenIdle()
    expect(agentErrors).toEqual([])
    expect(session.deriveMessages().map(m => m.content)).toEqual([
      [{ type: 'text', text: 'The tavern harp starts playing.' }],
      [{ type: 'text', text: 'Elena draws closer to the hearth.' }],
    ])

    const assistFloor = session.snapshotEvents().findLast(e => e.type === 'assistant/message')!
    await commands.regenerateSwipe({ sessionId: sid, targetSeq: assistFloor.seq })
    await liveAgent.whenIdle()
    expect(agentErrors).toEqual([])
    expect(session.deriveMessages().map(m => m.content)).toEqual([
      [{ type: 'text', text: 'The tavern harp starts playing.' }],
      [{ type: 'text', text: 'Alt swipe: Elena pours mulled wine.' }],
    ])

    await commands.continueMessage({ sessionId: sid, targetSeq: assistFloor.seq, swipeIndex: 1 })
    await liveAgent.whenIdle()
    expect(agentErrors).toEqual([])
    expect(session.deriveMessages().map(m => m.content)).toEqual([
      [{ type: 'text', text: 'The tavern harp starts playing.' }],
      [{ type: 'text', text: 'Alt swipe: Elena pours mulled wine. Then she smiles warmly.' }],
    ])

    // 重生成及编辑发生在原楼层后，仍能从该楼层分叉到编辑过的候选。
    await commands.editMessage({ sessionId: sid, targetSeq: assistFloor.seq, swipeIndex: 1, text: '修订后的热酒' })
    const revised = await commands.forkAtSwipe({
      sessionId: sid,
      atSeq: assistFloor.seq,
      swipeSelection: { targetSeq: assistFloor.seq, swipeIndex: 1 },
    })
    expect(ctx.sessions.get(revised.sessionId)?.deriveMessages().at(-1)?.content).toEqual([{ type: 'text', text: '修订后的热酒' }])

    // 无损导入经典记录并创建带多候选 Swipe 的会话
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-import',
      cardName: 'Bard',
      greetings: ['Original song.'],
      messages: [
        { role: 'assistant', text: 'Original song.' },
        { role: 'user', text: 'Sing a ballad.' },
        { role: 'assistant', text: 'Ballad v1', swipes: ['Ballad v1', 'Ballad v2'], swipeIndex: 1 },
      ],
    })
    expect(imported.importedCount).toBe(3)
    const importedSession = ctx.sessions.get(imported.sessionId)!
    expect(importedSession.deriveMessages().map(m => m.content)).toEqual([
      [{ type: 'text', text: 'Original song.' }],
      [{ type: 'text', text: 'Sing a ballad.' }],
      [{ type: 'text', text: 'Ballad v2' }],
    ])

    // 在 Swipe 0 上分支出独立子会话（父会话仍为 Ballad v2）
    const importedAssistFloor = importedSession.snapshotEvents().find(e => e.type === 'assistant/message')!
    const forked = await commands.forkAtSwipe({
      sessionId: imported.sessionId,
      atSeq: importedAssistFloor.seq,
      swipeSelection: { targetSeq: importedAssistFloor.seq, swipeIndex: 0 },
    })
    const forkedSession = ctx.sessions.get(forked.sessionId)!
    expect(forkedSession.deriveMessages().map(m => m.content)).toEqual([
      [{ type: 'text', text: 'Original song.' }],
      [{ type: 'text', text: 'Sing a ballad.' }],
      [{ type: 'text', text: 'Ballad v1' }],
    ])

    // 执行 Epoch 保护物理截断（裁掉最后一个 assistant turn，保留 greeting + turn/start + user/message）
    const truncPoint = importedSession.snapshotEvents().findIndex(e => e.type === 'user/message') + 1
    await ctx.sessions.flush(importedSession)
    const truncRes = await commands.truncateToFloor({
      sessionId: imported.sessionId,
      retainedCount: truncPoint,
      expectedGeneration: 0,
      reactivate: true,
    })
    expect(truncRes).toEqual({ generation: 1, retainedCount: truncPoint })

    // 截断后重连的活跃会话自动闭合未结束回合，表面仅保留 greeting + user，且过期 generation 再截断被拒绝
    const reloaded = ctx.sessions.get(imported.sessionId)!
    expect(reloaded.deriveMessages().map(m => m.content)).toEqual([
      [{ type: 'text', text: 'Original song.' }],
      [{ type: 'text', text: 'Sing a ballad.' }],
    ])
    expect(reloaded.snapshotEvents().some(e => e.type === 'assistant/message')).toBe(false)
    await expect(commands.truncateToFloor({
      sessionId: imported.sessionId,
      retainedCount: 1,
      expectedGeneration: 0,
    })).rejects.toThrow(/generation conflict/)
  })

  it('retains a valid protected system/message head after import + live prompts + rollback to greeting', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'json',
      cardId: 'card-migrate',
      cardName: 'Migrated',
      greetings: ['Opening line.'],
      messages: [
        { role: 'system', text: 'Keep tone gothic.' },
        { role: 'assistant', text: 'Opening line.' },
        { role: 'user', text: 'Step inside.' },
        { role: 'system', text: 'Scene note.' },
        { role: 'assistant', text: 'Candles flicker.' },
      ],
    })
    expect(imported.importedCount).toBe(5)
    const session = ctx.sessions.get(imported.sessionId)!
    const eventsBeforePrompt = session.snapshotEvents()
    expect(eventsBeforePrompt.find(e => e.type === 'system/message')?.seq).toBeLessThan(
      eventsBeforePrompt.find(e => e.type === 'tavern/greeting')!.seq,
    )

    // 再发一条真实新消息，模拟迁移后继续游玩再执行物理截断回溯
    ctx.agents.get(imported.sessionId)!.followup(createUserMessage({
      content: [{ type: 'text', text: 'Look closer.' }],
      source: { kind: 'user' },
    }))
    await ctx.agents.get(imported.sessionId)!.whenIdle()
    expect(agentErrors).toEqual([])
    await ctx.sessions.flush(session)

    // 先截断到第 2 轮 user/message，确认不触发 SessionFormatError: system/message requires a protected first surface head
    const secondUserSeq = session.snapshotEvents().findLast(e => e.type === 'user/message')!.seq
    const truncMid = await commands.truncateToFloor({
      sessionId: imported.sessionId,
      retainedCount: secondUserSeq,
      expectedGeneration: 0,
      reactivate: true,
    })
    expect(truncMid.generation).toBe(1)

    // 再一直截断回开场白（greetingSeq + 1），随后再次发送消息并二次截断，验证保护头在开场白之前不会被误删
    const reloadedMid = ctx.sessions.get(imported.sessionId)!
    const greetingSeq = reloadedMid.snapshotEvents().find(e => e.type === 'tavern/greeting')!.seq
    await ctx.sessions.flush(reloadedMid)
    const truncGreeting = await commands.truncateToFloor({
      sessionId: imported.sessionId,
      retainedCount: greetingSeq + 1,
      expectedGeneration: 1,
      reactivate: true,
    })
    expect(truncGreeting.generation).toBe(2)

    ctx.agents.get(imported.sessionId)!.followup(createUserMessage({
      content: [{ type: 'text', text: 'Start fresh.' }],
      source: { kind: 'user' },
    }))
    await ctx.agents.get(imported.sessionId)!.whenIdle()
    expect(agentErrors).toEqual([])

    const finalSession = ctx.sessions.get(imported.sessionId)!
    await ctx.sessions.flush(finalSession)
    const finalRes = await commands.truncateToFloor({
      sessionId: imported.sessionId,
      retainedCount: greetingSeq + 1,
      expectedGeneration: 2,
      reactivate: true,
    })
    expect(finalRes.generation).toBe(3)

    // 再验证无 system 消息的经典导入在发送真实消息后亦可安全截断回溯
    const noSys = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-migrate-nosys',
      cardName: 'MigratedNoSys',
      greetings: ['Opening line.'],
      messages: [
        { role: 'assistant', text: 'Opening line.' },
        { role: 'user', text: 'Knock.' },
        { role: 'assistant', text: 'Door opens.' },
      ],
    })
    ctx.agents.get(noSys.sessionId)!.followup(createUserMessage({
      content: [{ type: 'text', text: 'Enter.' }],
      source: { kind: 'user' },
    }))
    await ctx.agents.get(noSys.sessionId)!.whenIdle()
    expect(agentErrors).toEqual([])
    const noSysSession = ctx.sessions.get(noSys.sessionId)!
    await ctx.sessions.flush(noSysSession)
    const noSysFirstUser = noSysSession.snapshotEvents().find(e => e.type === 'user/message')!.seq
    const truncNoSys = await commands.truncateToFloor({
      sessionId: noSys.sessionId,
      retainedCount: noSysFirstUser,
      expectedGeneration: 0,
      reactivate: true,
    })
    expect(truncNoSys.generation).toBe(1)
  })

  it('imports multi-swipe opening greetings as selectable variants without a greeting list', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-multi-greeting',
      cardName: 'Bard',
      greetings: [],
      messages: [
        { role: 'assistant', text: 'Greeting A', swipes: ['Greeting A', 'Greeting B'], swipeIndex: 0 },
      ],
    })
    const session = ctx.sessions.get(imported.sessionId)!
    const greeting = session.snapshotEvents().find(e => e.type === 'tavern/greeting')!
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'Greeting A' }])

    await commands.selectSwipe({ sessionId: imported.sessionId, targetSeq: greeting.seq, swipeIndex: 1 })
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'Greeting B' }])

    await commands.selectSwipe({ sessionId: imported.sessionId, targetSeq: greeting.seq, swipeIndex: 0 })
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'Greeting A' }])
  })

  it('resolves card B greetings after rebinding a multi-greeting card A', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const first = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-a',
      cardName: 'Card A',
      greetings: ['A greeting 0', 'A greeting 1'],
      initialGreetingIndex: 0,
    })
    const second = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-b',
      cardName: 'Card B',
      greetings: ['B greeting 0', 'B greeting 1'],
      initialGreetingIndex: 0,
      rebindGreeting: true,
    })
    expect(second.greetingSeq).toBe(first.greetingSeq)
    const session = ctx.sessions.get(sid)!
    await commands.selectSwipe({ sessionId: sid, targetSeq: second.greetingSeq!, swipeIndex: 1 })
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'B greeting 1' }])
    await commands.selectSwipe({ sessionId: sid, targetSeq: second.greetingSeq!, swipeIndex: 0 })
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'B greeting 0' }])
  })

  it('换到开场白更少的卡后不能切回原卡的初始候选', async () => {
    const { sessionId } = await commands.create({ cwd: join(root, 'work') })
    const first = await commands.bindCard({
      sessionId, cardId: 'a', cardName: '甲', greetings: ['甲一', '甲二'], initialGreetingIndex: 1,
    })
    await commands.bindCard({ sessionId, cardId: 'b', cardName: '乙', greetings: ['乙一'], rebindGreeting: true })
    const targetSeq = first.greetingSeq
    if (targetSeq === undefined) throw new Error('缺少开场白')
    await expect(commands.selectSwipe({ sessionId, targetSeq, swipeIndex: 1 })).rejects.toThrow(/does not exist/)
    expect(ctx.sessions.get(sessionId)?.deriveMessages()[0]?.content).toEqual([{ type: 'text', text: '乙一' }])
  })

  it('换卡重生成从新卡开场白数量起算，忽略旧卡生成的候选', async () => {
    const { sessionId } = await commands.create({ cwd: join(root, 'work') })
    const first = await commands.bindCard({ sessionId, cardId: 'a', cardName: '甲', greetings: ['甲一', '甲二'] })
    const targetSeq = first.greetingSeq
    if (targetSeq === undefined) throw new Error('缺少开场白')
    await commands.regenerateSwipe({ sessionId, targetSeq })
    await ctx.agents.get(sessionId)?.whenIdle()
    await commands.bindCard({ sessionId, cardId: 'c', cardName: '丙', greetings: ['一', '二', '三', '四'], rebindGreeting: true })
    const larger = await commands.regenerateSwipe({ sessionId, targetSeq })
    await ctx.agents.get(sessionId)?.whenIdle()
    expect(larger.swipeIndex).toBe(4)
    await commands.bindCard({ sessionId, cardId: 'b', cardName: '乙', greetings: ['乙一'], rebindGreeting: true })
    const smaller = await commands.regenerateSwipe({ sessionId, targetSeq })
    await ctx.agents.get(sessionId)?.whenIdle()
    expect(smaller.swipeIndex).toBe(1)
    expect(agentErrors).toEqual([])
  })

  it('rejects a command whose target floor or swipe does not exist', async () => {
    const created = await commands.create({ cwd: join(root, 'work') })
    const sid = created.sessionId
    const bound = await commands.bindCard({
      sessionId: sid,
      cardId: 'card-elena',
      cardName: 'Elena',
      greetings: ['Hello traveler!'],
      initialGreetingIndex: 0,
    })

    // A floor that is not on the visible surface.
    await expect(commands.selectSwipe({
      sessionId: sid,
      targetSeq: 4242,
      swipeIndex: 0,
    })).rejects.toThrow(/is not active on session .* surface/)

    // A swipe index that was never added to an existing floor.
    await expect(commands.selectSwipe({
      sessionId: sid,
      targetSeq: bound.greetingSeq!,
      swipeIndex: 7,
    })).rejects.toThrow(/swipe 7 does not exist on floor/)

    // A negative swipe index never reaches the surface lookup.
    await expect(commands.selectSwipe({
      sessionId: sid,
      targetSeq: bound.greetingSeq!,
      swipeIndex: -1,
    })).rejects.toThrow(/swipeIndex must be a non-negative safe integer/)

    // A non-integer target sequence.
    await expect(commands.editMessage({
      sessionId: sid,
      targetSeq: 1.5,
      text: 'nope',
    })).rejects.toThrow(/targetSeq must be a non-negative safe integer/)

    // An empty card identity.
    await expect(commands.bindCard({
      sessionId: sid,
      cardId: '   ',
      cardName: 'Elena',
      greetings: ['Hi.'],
    })).rejects.toThrow(/cardId and cardName must be non-empty/)

    // The session log is untouched by every rejection above.
    const session = ctx.sessions.get(sid)!
    expect(session.deriveMessages()).toHaveLength(1)
  })

  it('rejects a fork whose boundary or swipe selection lies outside the source history', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-fork',
      cardName: 'Bard',
      greetings: ['Original song.'],
      messages: [
        { role: 'assistant', text: 'Original song.' },
        { role: 'user', text: 'Sing a ballad.' },
        { role: 'assistant', text: 'Ballad v1', swipes: ['Ballad v1', 'Ballad v2'], swipeIndex: 0 },
      ],
    })
    const session = ctx.sessions.get(imported.sessionId)!
    const floor = session.snapshotEvents().find(e => e.type === 'assistant/message')!

    // A boundary beyond the recorded history.
    await expect(commands.forkAtSwipe({
      sessionId: imported.sessionId,
      atSeq: 9999,
    })).rejects.toThrow(/does not exist in session/)

    // A swipe selection pointing past the chosen boundary.
    await expect(commands.forkAtSwipe({
      sessionId: imported.sessionId,
      atSeq: floor.seq - 1,
      swipeSelection: { targetSeq: floor.seq, swipeIndex: 0 },
    })).rejects.toThrow(/cannot exceed fork boundary/)

    // A swipe that does not exist within the boundary.
    await expect(commands.forkAtSwipe({
      sessionId: imported.sessionId,
      atSeq: floor.seq,
      swipeSelection: { targetSeq: floor.seq, swipeIndex: 5 },
    })).rejects.toThrow(/unavailable within fork boundary/)

    // An import with nothing to import.
    await expect(commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-empty',
      cardName: 'Nobody',
      greetings: [],
      messages: [],
    })).rejects.toThrow(/requires at least one greeting or message/)
  })

  it('rejects a truncate request with an out-of-range retainedCount', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-trunc',
      cardName: 'Bard',
      greetings: ['Original song.'],
      messages: [
        { role: 'assistant', text: 'Original song.' },
        { role: 'user', text: 'Sing a ballad.' },
        { role: 'assistant', text: 'Ballad v1' },
      ],
    })
    const session = ctx.sessions.get(imported.sessionId)!
    await ctx.sessions.flush(session)

    await expect(commands.truncateToFloor({
      sessionId: imported.sessionId,
      retainedCount: -1,
      expectedGeneration: 0,
    })).rejects.toThrow(/retainedCount must be a non-negative safe integer/)

    await expect(commands.truncateToFloor({
      sessionId: imported.sessionId,
      retainedCount: 1.5,
      expectedGeneration: 0,
    })).rejects.toThrow(/retainedCount must be a non-negative safe integer/)

    // The log is unchanged, so the next valid truncate still sees generation 0.
    const userSeq = session.snapshotEvents().find(e => e.type === 'user/message')!.seq
    const ok = await commands.truncateToFloor({
      sessionId: imported.sessionId,
      retainedCount: userSeq,
      expectedGeneration: 0,
      reactivate: true,
    })
    expect(ok.generation).toBe(1)
  })

  it('tracks forked AgentHandle so truncateToFloor works immediately on a forked session', async () => {
    const imported = await commands.importClassicChat({
      cwd: join(root, 'work'),
      format: 'jsonl',
      cardId: 'card-fork-trunc',
      cardName: 'Chronicler',
      greetings: ['Opening chapter.'],
      messages: [
        { role: 'assistant', text: 'Opening chapter.' },
        { role: 'user', text: 'Ask about the key.' },
        { role: 'assistant', text: 'Key v1', swipes: ['Key v1', 'Key v2'], swipeIndex: 1 },
      ],
    })
    const parentSession = ctx.sessions.get(imported.sessionId)!
    await ctx.sessions.flush(parentSession)
    const assistantSeq = parentSession.snapshotEvents().find(e => e.type === 'assistant/message')!.seq

    const forked = await commands.forkAtSwipe({
      sessionId: imported.sessionId,
      swipeSelection: { targetSeq: assistantSeq, swipeIndex: 1 },
    })
    const forkedSession = ctx.sessions.get(forked.sessionId)!
    await ctx.sessions.flush(forkedSession)

    const forkUserSeq = forkedSession.snapshotEvents().find(e => e.type === 'user/message')!.seq
    const truncated = await commands.truncateToFloor({
      sessionId: forked.sessionId,
      retainedCount: forkUserSeq,
      reactivate: true,
    })
    expect(truncated.generation).toBeGreaterThanOrEqual(1)
    expect(truncated.retainedCount).toBe(forkUserSeq)
  })
})
