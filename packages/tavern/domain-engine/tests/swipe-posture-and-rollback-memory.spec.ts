import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  createTavernGreetingMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, type SessionSeq } from '@deepseek-ai/dsh-session'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import { describe, expect, it, onTestFinished } from 'vitest'
import { collectVisibleStoryFloors, isChapterMemoryValidForFloors } from '../src/background-helpers.ts'
import { TavernBackgroundRunner } from '../src/background-runner.ts'
import { DEFAULT_TAVERN_CONFIG } from '../src/config.ts'
import { assembleTavernMessages } from '../src/prompt-assembler.ts'
import {
  extractMessageText,
  resolveSessionCandidates,
  resolveSessionPosture,
  scanSessionAssemblyState,
} from '../src/session-state.ts'

class StoryAdapter extends LlmAdapter {
  reply = ''
  beforeReply?: () => Promise<void>
  readonly prompts: string[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.prompts.push(options.messages.map(extractMessageText).join('\n'))
    await this.beforeReply?.()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function boot() {
  const dataDir = await mkdtemp(join(tmpdir(), 'tavern-swipe-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(dataDir, { recursive: true, force: true })
  })
  await ctx.plugin(TavernAssetLibrary, { dataDir })
  await ctx.plugin(LlmRuntime)
  const adapter = new StoryAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const session = Session.create(SessionId('swipe-story'))
  session.append('tavern/card-bound', { cardId: 'c', cardName: '阿岚', greetings: [], initialGreetingIndex: 0 })
  session.append('tavern/settings-updated', { backgroundModel: { provider: 'mock', model: 'mock' }, updatedAt: 1 })
  const assetStore = ctx.tavernAssets.store
  const config = { ...DEFAULT_TAVERN_CONFIG, autoCastSettlement: false, firstChapterSummaryFloors: 4, chapterSummaryInterval: 6 }
  const runner = new TavernBackgroundRunner(ctx, assetStore, config)
  const prompt = async (active: Session = session) => {
    const baseMessages = active.deriveMessages()
    const messages = await assembleTavernMessages({ session: active, assetStore, config, baseMessages })
    return messages.map(extractMessageText).join('\n')
  }
  return { ctx, session, adapter, assetStore, runner, prompt }
}

const story = (text: string) => createAssistantMessage({
  content: [{ type: 'text', text }], source: { provider: 'mock', model: 'mock' },
})

function assistant(session: Session, text: string) {
  return session.append('assistant/message', {
    turn: 1, step: 1, message: story(text), stream: [],
  }, { surfaceOp: 'append' })
}

function player(session: Session, text: string) {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

function settle(session: Session, targetSeq: SessionSeq, text: string, swipeIndex?: number) {
  const target = { targetSeq, ...(swipeIndex !== undefined ? { swipeIndex } : {}), updatedAt: 2 }
  session.append('tavern/posture-updated', { ...target, summary: text, characters: [] })
  session.append('tavern/candidates-ready', { ...target, candidates: [{ id: 'a', kind: 'action', text }] })
}

function expectActive(session: Session, posture: string | null, candidate: string | null = posture) {
  const events = session.snapshotEvents()
  expect(resolveSessionPosture(events)?.summary ?? null).toBe(posture)
  expect(scanSessionAssemblyState(events).posture?.summary ?? null).toBe(posture)
  expect(resolveSessionCandidates(events).candidates.map(item => item.text)).toEqual(candidate === null ? [] : [candidate])
}

describe('最新助手楼层的分支结算', () => {
  it.each([undefined, 0])('重开后只为分支 1 生成候选，切回时恢复原姿势和候选（原索引 %s）', async (swipeIndex) => {
    const { session, prompt } = await boot()
    const floor = assistant(session, '她来到湖边。')
    const targetSeq = floor.seq
    const branch = swipeIndex === undefined ? {} : { swipeIndex }
    const original = { id: 'shore', kind: 'action' as const, text: '捡起石子' }
    session.append('tavern/posture-updated', { targetSeq, ...branch, summary: '站在岸边', characters: [], updatedAt: 1 })
    session.append('tavern/candidates-ready', { targetSeq, ...branch, candidates: [original], guidance: '慢走', updatedAt: 2 })
    const alternate = story('她走上码头。')
    session.append('tavern/swipe-added', { targetSeq, swipeIndex: 1, message: alternate, activate: true, turn: 1, step: 1 })
    const replay = Session.create(session.id, session.snapshotEvents())
    expectActive(replay, null)
    expect(resolveSessionCandidates(replay.snapshotEvents())).toEqual({ candidates: [] })
    expect(await prompt(replay)).not.toContain('站在岸边')
    replay.append('tavern/candidates-ready', {
      targetSeq, swipeIndex: 1, candidates: [{ id: 'dock', kind: 'scene', text: '渡船靠岸' }], guidance: '上船', updatedAt: 3,
    })
    expectActive(replay, null, '渡船靠岸')
    replay.append('tavern/swipe-selected', { targetSeq, swipeIndex: 0, message: floor.data.message })
    const restored = Session.create(session.id, replay.snapshotEvents())
    expectActive(restored, '站在岸边', '捡起石子')
    expect(resolveSessionCandidates(restored.snapshotEvents())).toEqual({ targetSeq, candidates: [original], guidance: '慢走' })
    expect(await prompt(restored)).toContain('站在岸边')
  })

  it('切换到未结算分支时清空姿势和候选，分别结算后切回恢复各自的结果', async () => {
    const { session, runner, adapter, prompt } = await boot()
    const floor = assistant(session, '她走出房间。')
    const targetSeq = floor.seq
    const alternate = story('她走进书房。')
    adapter.reply = JSON.stringify({ posture: { summary: '靠在廊柱旁' }, candidates: [{ kind: 'action', text: '走向长廊' }] })
    await runner.runSettlement(session, undefined, undefined, { includeCandidates: true })
    expectActive(session, '靠在廊柱旁', '走向长廊')
    expect(await prompt()).toContain('靠在廊柱旁')

    session.append('tavern/swipe-added', { targetSeq, swipeIndex: 1, message: alternate, activate: true, turn: 1, step: 1 })
    expectActive(session, null)
    const unsettled = await prompt()
    expect(unsettled).not.toContain('靠在廊柱旁')
    expect(unsettled).not.toContain('走向长廊')
    expect(resolveSessionCandidates(session.snapshotEvents())).toEqual({ candidates: [] })

    adapter.reply = JSON.stringify({ posture: { summary: '坐在窗前' }, candidates: [{ kind: 'action', text: '打开书柜' }] })
    await runner.runSettlement(session, undefined, undefined, { includeCandidates: true })
    expectActive(session, '坐在窗前', '打开书柜')
    adapter.reply = JSON.stringify({ candidates: [{ kind: 'action', text: '翻开日记' }] })
    await runner.generateCandidates(session, { guidance: '探索书房' })
    expectActive(session, '坐在窗前', '翻开日记')
    expect(resolveSessionCandidates(session.snapshotEvents()).guidance).toBe('探索书房')
    const results = session.snapshotEvents().filter(e => e.type === 'tavern/posture-updated' || e.type === 'tavern/candidates-ready')
    expect(results.map(e => e.data.swipeIndex)).toEqual([0, 0, 1, 1, 1])

    session.append('tavern/swipe-selected', { targetSeq, swipeIndex: 0, message: floor.data.message })
    expectActive(session, '靠在廊柱旁', '走向长廊')
    expect(resolveSessionCandidates(session.snapshotEvents()).guidance).toBeUndefined()
    const original = await prompt()
    expect(original).toContain('靠在廊柱旁')
    expect(original).not.toContain('坐在窗前')
    session.append('tavern/swipe-selected', { targetSeq, swipeIndex: 1, message: alternate })
    expectActive(session, '坐在窗前', '翻开日记')
    expect(await prompt()).toContain('坐在窗前')
  })

  it('旧日志只补充分支 0，未激活的分支与旧楼层的迟到事件不改变当前结算', () => {
    const session = Session.create(SessionId('legacy-swipe'))
    const floor = assistant(session, '初稿')
    const targetSeq = floor.seq
    settle(session, targetSeq, '旧日志')
    session.append('tavern/swipe-added', { targetSeq, swipeIndex: 1, message: story('另稿'), activate: false, turn: 1, step: 1 })
    expectActive(session, '旧日志')
    session.append('tavern/swipe-selected', { targetSeq, swipeIndex: 1, message: story('另稿') })
    expectActive(session, null)
    session.append('tavern/swipe-selected', { targetSeq, swipeIndex: 0, message: floor.data.message })
    expectActive(session, '旧日志')
    settle(session, targetSeq, '明确归属', 0)
    settle(session, targetSeq, '旧版迟到')
    expectActive(session, '明确归属')
    const newer = assistant(session, '下一层')
    expectActive(session, null)
    settle(session, newer.seq, '最新楼层', 0)
    session.append('tavern/swipe-selected', { targetSeq, swipeIndex: 1, message: story('历史改写') })
    settle(session, targetSeq, '旧楼层新版', 1)
    settle(session, targetSeq, '旧楼层旧版')
    expectActive(session, '最新楼层')
  })

  it('沿用开场白选中的非零索引，不套用历史缺省分支', () => {
    const session = Session.create(SessionId('greeting-swipe'))
    const greeting = { cardId: 'c', cardName: '阿岚', greetingIndex: 2, greetingTotal: 3 }
    const message = createTavernGreetingMessage({ ...greeting, content: [{ type: 'text', text: '欢迎。' }] })
    const floor = session.append('tavern/greeting', { ...greeting, message }, { surfaceOp: 'append' })
    settle(session, floor.seq, '缺省分支')
    expectActive(session, null)
    settle(session, floor.seq, '第三个开场', 2)
    expectActive(session, '第三个开场')
  })
})

describe('章节摘要随可见楼层回滚', () => {
  it('回滚至空正文时清理所有越界摘要，原样保留手写笔记和置顶记忆', async () => {
    const { session, assetStore, runner, prompt, adapter } = await boot()
    const retained = session.snapshotEvents()
    player(session, '敲门。')
    assistant(session, '门开了。')
    const bounds = { floorStart: 1, floorEnd: 2 }
    const note = await assetStore.upsertMemory(session.id, {
      kind: 'note', title: '手写', content: '带上地图', pinned: false, ...bounds,
    })
    await assetStore.upsertMemory(session.id, { kind: 'summary', title: '旧章', content: '门内的世界', pinned: false, ...bounds })
    const pinned = await assetStore.upsertMemory(session.id, {
      kind: 'pinned', title: '置顶', content: '遵守约定', pinned: true, ...bounds,
    })
    await assetStore.upsertMemory(session.id, { kind: 'summary', title: '旧章二', content: '门后的客人', pinned: false, floorStart: 2 })
    const rolled = Session.create(session.id, retained)
    expect(await runner.summarizeChapterNow(rolled)).toEqual({ memory: null, totalFloors: 0, lastSummarizedFloor: 0 })
    expect(await assetStore.listMemories(session.id)).toEqual([note, pinned])
    const text = await prompt(rolled)
    expect(text).toContain(note.content)
    expect(text).toContain(pinned.content)
    expect(adapter.prompts).toHaveLength(0)
  })

  it('同一会话回滚重开时不复用旧摘要任务，也不写入迟到的旧剧情', async () => {
    const { ctx, session, assetStore, runner, adapter } = await boot()
    await ctx.plugin(SessionStore)
    const detach = ctx.effect(() => ctx.sessions.enter(session))
    ctx.sessions.announce(session)
    player(session, '打开信。')
    const retained = session.snapshotEvents()
    assistant(session, '信上写着旧地址。')
    const rolled = Session.create(session.id, retained)
    let reopened: ReturnType<typeof runner.summarizeChapterNow> | undefined
    adapter.reply = JSON.stringify({ title: '过期摘要', content: '已删除的地址' })
    adapter.beforeReply = async () => {
      await detach()
      ctx.effect(() => ctx.sessions.enter(rolled))
      ctx.sessions.announce(rolled)
      reopened = runner.summarizeChapterNow(rolled, { force: false })
    }
    const old = await runner.summarizeChapterNow(session)
    expect(await reopened).toEqual({ memory: null, totalFloors: 1, lastSummarizedFloor: 0 })
    expect(old.memory).toBeNull()
    expect(await assetStore.listMemories(session.id)).toEqual([])
    expect(adapter.prompts).toHaveLength(1)
  })

  it('末楼恰好有效时保留旧章；越界的首楼或来源序号失效，置顶条目不受影响', async () => {
    const { session, assetStore, runner, prompt } = await boot()
    player(session, '上楼。')
    const floor = assistant(session, '请进。')
    const valid = await assetStore.upsertMemory(session.id, {
      kind: 'summary', title: '保留章', content: '客人到访', floorStart: 1, floorEnd: 2, pinned: false,
    })
    const floors = collectVisibleStoryFloors(session)
    expect(isChapterMemoryValidForFloors({ ...valid, sourceLastSeq: floor.seq }, floors, floor.seq)).toBe(true)
    expect(isChapterMemoryValidForFloors({ ...valid, floorStart: 3, floorEnd: undefined }, floors, floor.seq)).toBe(false)
    const source = { sourceLastSeq: floor.seq + 1 }
    await assetStore.upsertMemory(session.id, {
      kind: 'summary', title: '未来章', content: '尚未发生', floorStart: 1, floorEnd: 2, pinned: false, ...source,
    })
    const pinned = await assetStore.upsertMemory(session.id, {
      kind: 'pinned', title: '置顶', content: '保留约定', floorEnd: 5, pinned: true,
    })
    const text = await prompt()
    expect(text).toContain('客人到访')
    expect(text).toContain('保留约定')
    expect(text).not.toContain('尚未发生')
    expect((await runner.summarizeChapterNow(session)).lastSummarizedFloor).toBe(2)
    expect(await assetStore.listMemories(session.id)).toEqual([valid, pinned])
  })

  it('八楼回到三楼后立即排除一至六楼的摘要，阈值前清理，第四楼重新生成', async () => {
    const { session, assetStore, runner, adapter, prompt } = await boot()
    player(session, '走进大厅。')
    assistant(session, '她在楼梯上。')
    player(session, '我问她要去哪里。')
    const retained = session.snapshotEvents()
    assistant(session, '她说要去码头。')
    player(session, '跟上去。')
    assistant(session, '旧船已经离岸。')
    player(session, '在岸边等待。')
    assistant(session, '夜幕降临。')
    const summary = await assetStore.upsertMemory(session.id, {
      kind: 'summary', title: '旧章', content: '船长失踪的秘密', floorStart: 1, floorEnd: 6, pinned: false,
    })
    const note = await assetStore.upsertMemory(session.id, {
      kind: 'note', title: '笔记', content: '保留纸条', floorStart: 7, floorEnd: 8, pinned: false,
    })
    expect(collectVisibleStoryFloors(session)).toHaveLength(8)
    expect(await prompt()).toContain(summary.content)

    // 按截断后重新打开同一会话的方式，仅回放保留的日志前缀，复用原来的记忆文件。
    const rolled = Session.create(session.id, retained)
    const preview = await prompt(rolled)
    expect(preview).not.toContain(summary.content)
    expect(preview).toContain(note.content)
    expect(await assetStore.listMemories(rolled.id)).toHaveLength(2)
    const idle = await runner.summarizeChapterNow(rolled, { force: false })
    expect(idle).toEqual({ memory: null, totalFloors: 3, lastSummarizedFloor: 0 })
    expect(adapter.prompts).toHaveLength(0)
    expect(await assetStore.listMemories(rolled.id)).toEqual([note])

    const final = assistant(rolled, '她改道去剧院。')
    adapter.reply = JSON.stringify({ title: '新章', content: '剧院门前的会合' })
    const next = await runner.summarizeChapterNow(rolled, { force: false })
    expect(next.memory).toMatchObject({ floorStart: 1, floorEnd: 4, sourceLastSeq: final.seq, title: '新章' })
    expect(adapter.prompts).toHaveLength(1)
    expect(adapter.prompts[0]).toContain('她改道去剧院')
    expect(adapter.prompts[0]).not.toContain('码头')
    const refreshed = await prompt(rolled)
    expect(refreshed).toContain('剧院门前的会合')
    expect(refreshed).not.toContain(summary.content)
    expect((await runner.summarizeChapterNow(rolled)).memory).toBeNull()
  })

  it('即使回滚后楼层数与末尾序号已追平，也不会复用旧时间线的正文摘要', async () => {
    const { session, assetStore, runner, adapter, prompt } = await boot()
    player(session, '去哪里？')
    const retained = session.snapshotEvents()
    const original = Session.create(session.id, retained)
    assistant(original, '南下。')
    adapter.reply = JSON.stringify({ title: '旧路线', content: '渡过长江' })
    await runner.summarizeChapterNow(original)
    expect(await prompt(original)).toContain('渡过长江')
    const replay = Session.create(session.id, retained)
    assistant(replay, '北上。')
    expect(replay.seq).toBe(original.seq)
    expect(await prompt(replay)).not.toContain('渡过长江')
    adapter.reply = JSON.stringify({ title: '新路线', content: '穿过雪原' })
    expect((await runner.summarizeChapterNow(replay)).memory).toMatchObject({ floorStart: 1, floorEnd: 2, title: '新路线' })
    expect((await assetStore.listMemories(session.id)).map(m => m.title)).toEqual(['新路线'])
  })
})
