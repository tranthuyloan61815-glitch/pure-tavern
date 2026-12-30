/**
 * Automatic cast-profile settlement and rolling chapter summaries driven by
 * `runSettlement`, sharing one LLM call per settlement with the posture task.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  LlmAdapter,
  ReasoningEffortId,
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import type { TavernCastMember } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyBackgroundCastUpdates, clearBackgroundEffortCache } from '../src/background-helpers.ts'
import { TavernBackgroundRunner } from '../src/background-runner.ts'
import { DEFAULT_TAVERN_CONFIG, type ResolvedConfig } from '../src/config.ts'

/** An adapter whose reply text the test controls and whose calls are recorded. */
class ScriptedAdapter extends LlmAdapter {
  beforeReply?: () => void
  readonly requests: GenerateOptions[] = []
  replies: string[] = []
  /** Every prompt sent through the adapter, in call order. */
  prompts: { system: string; user: string }[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const texts = options.messages.map(m => (m.content ?? [])
      .map(block => block.type === 'text' && typeof block.text === 'string' ? block.text : '')
      .join(''))
    this.prompts.push({ system: texts[0] ?? '', user: texts[1] ?? '' })
    this.requests.push(options)
    this.beforeReply?.()
    const reply = this.replies.shift() ?? '{"posture":{"summary":"Aria 站着"}}'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Rig {
  readonly ctx: Context
  readonly session: ReturnType<Context['sessions']['create']>
  readonly runner: TavernBackgroundRunner
  readonly adapter: ScriptedAdapter
  readonly statuses: () => { task: string; status: string; error?: string }[]
}

async function boot(config: Partial<ResolvedConfig> = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-cast-bg-'))
  tempDirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
  await ctx.plugin(LlmRuntime)

  const adapter = new ScriptedAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'mock', model: 'mock' }),
  } as never)

  const session = ctx.sessions.create(SessionId(`cast-bg-${tempDirs.length}`))
  const runner = new TavernBackgroundRunner(
    ctx,
    ctx.tavernAssets.store,
    { ...DEFAULT_TAVERN_CONFIG, ...config },
  )
  const statuses = (): { task: string; status: string; error?: string }[] =>
    session.snapshotEvents()
      .filter(e => e.type === 'tavern/background-status')
      .map(e => ({
        task: e.data.task,
        status: e.data.status,
        ...(typeof e.data.error === 'string' ? { error: e.data.error } : {}),
      }))
  return { ctx, session, runner, adapter, statuses }
}

const baseCast = (overrides: Partial<TavernCastMember> = {}): TavernCastMember => ({
  id: 'aria',
  sessionId: '',
  name: 'Aria',
  aliases: ['酒保', 'A'],
  roleSummary: '酒馆老板',
  motivation: '守住秘密',
  personality: '冷静',
  appearance: '黑发',
  outfit: '围裙',
  speechStyle: '简短',
  relationships: '陌生',
  secrets: [{ id: 'sec-1', text: '她持有地窖钥匙', revealed: false }],
  updatedAt: 1,
  ...overrides,
})

function seedTurn(rig: Rig, storyText = 'Aria 推开了门。'): void {
  rig.session.append('tavern/card-bound', {
    cardId: 'c1', cardName: 'Aria', greetings: ['Hello'], initialGreetingIndex: 0,
  })
  rig.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '我走进酒吧。' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  rig.session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: storyText }],
      source: { provider: 'mock', model: 'mock' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
}

function appendTurn(rig: Rig, storyText: string): void {
  rig.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '继续。' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  rig.session.append('assistant/message', {
    turn: rig.session.snapshotEvents().length,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: storyText }],
      source: { provider: 'mock', model: 'mock' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
}

describe('后台并发保护', () => {
  it('编辑非激活候选不会让当前候选的后台结果失效', async () => {
    const rig = await boot()
    seedTurn(rig)
    const { session, runner, adapter } = rig
    const floor = session.snapshotEvents().findLast(event => event.type === 'assistant/message')
    if (!floor) throw new Error('缺少助手楼层')
    const message = createAssistantMessage({
      content: [{ type: 'text', text: '旁支' }], source: { provider: 'mock', model: 'mock' },
    })
    session.append('tavern/swipe-added', { targetSeq: floor.seq, swipeIndex: 1, activate: false, turn: 1, step: 1, message })
    adapter.beforeReply = () => {
      session.append('tavern/message-edited', { targetSeq: floor.seq, swipeIndex: 1, editor: 'user', message })
    }
    await runner.runSettlement(session)
    expect(session.snapshotEvents().some(event => event.type === 'tavern/posture-updated')).toBe(true)
  })

  it.each(['结算', '候选', '切换'])('%s 期间正文被编辑或候选切换，忽略旧结果', async (action) => {
    const rig = await boot()
    seedTurn(rig)
    const { session, runner, adapter } = rig
    const floor = session.snapshotEvents().findLast(event => event.type === 'assistant/message')
    if (!floor) throw new Error('缺少助手楼层')
    adapter.beforeReply = () => {
      const message = createAssistantMessage({
        content: [{ type: 'text', text: '用户修订' }], source: { provider: 'mock', model: 'mock' },
      })
      if (action === '切换') {
        session.append('tavern/swipe-selected', { targetSeq: floor.seq, swipeIndex: 1, message })
      } else {
        session.append('tavern/message-edited', { targetSeq: floor.seq, swipeIndex: 0, editor: 'user', message })
      }
    }
    adapter.replies = [JSON.stringify({
      posture: { summary: '过期姿态' }, candidates: [{ kind: 'action', text: '旧候选' }], mvuScript: '<mvu>_.set("hp",1)</mvu>',
    })]
    if (action === '结算') await runner.runSettlement(session, floor.seq, 0, { includeCandidates: true })
    else expect(await runner.generateCandidates(session)).toEqual([])
    const types = session.snapshotEvents().map(event => event.type)
    expect(types).not.toContain('tavern/posture-updated')
    expect(types).not.toContain('tavern/state-committed')
    expect(types).not.toContain('tavern/candidates-ready')
  })

  it('前台抢先结算变量时，后台仍更新角色、行动候选和章节摘要', async () => {
    const rig = await boot({ firstChapterSummaryFloors: 2, chapterSummaryInterval: 2 })
    seedTurn(rig)
    const { session, ctx, runner, adapter } = rig
    const floor = session.snapshotEvents().findLast(event => event.type === 'assistant/message')
    if (!floor) throw new Error('缺少助手楼层')
    await ctx.tavernAssets.store.upsertCastMember(session.id, baseCast())
    adapter.beforeReply = () => {
      if (adapter.prompts.length === 1) {
        session.append('tavern/state-committed', { targetSeq: floor.seq, swipeIndex: 0, variables: { hp: 10 } })
      }
    }
    adapter.replies = [JSON.stringify({
      mvuScript: '<mvu>_.set("hp",1)</mvu>', castUpdates: [{ name: 'Aria', relationshipStage: '盟友' }],
      candidates: [{ kind: 'action', text: '前进' }],
    }), '{"title":"第一章","content":"相遇"}']
    await runner.runSettlement(session, floor.seq, 0, { includeCandidates: true })
    const events = session.snapshotEvents()
    expect(events.filter(event => event.type === 'tavern/state-committed').map(event => event.data.variables)).toEqual([{ hp: 10 }])
    expect(events.some(event => event.type === 'tavern/candidates-ready')).toBe(true)
    expect((await ctx.tavernAssets.store.listCast(session.id))[0]?.relationshipStage).toBe('盟友')
    expect((await ctx.tavernAssets.store.listMemories(session.id))[0]?.title).toBe('第一章')
  })

  it('工作室在角色匹配后修改档案，场记只合并增量字段', async () => {
    const { session, ctx } = await boot()
    const store = ctx.tavernAssets.store
    const original = await store.upsertCastMember(session.id, baseCast())
    const list = store.listCast.bind(store)
    vi.spyOn(store, 'listCast').mockImplementationOnce(async (id) => {
      const previous = await list(id)
      await store.upsertCastMember(id, { ...original, roleSummary: '手写角色', personality: '活泼' })
      return previous
    })
    await applyBackgroundCastUpdates({
      assetStore: store, sessionId: session.id, existingCast: [original], rawCastUpdates: [{ name: 'Aria', relationshipStage: '盟友' }],
      rawNewCast: [], floorNumber: 1, userName: '玩家', allowDiscover: false, maxAutoDiscovered: 0,
    })
    expect((await list(session.id))[0]).toMatchObject({ roleSummary: '手写角色', personality: '活泼', relationshipStage: '盟友' })
  })
})

describe('后台摘要和推理档位', () => {
  it('未达到自动摘要阈值时，同步到达的手动请求仍能强制生成', async () => {
    const rig = await boot({ firstChapterSummaryFloors: 8 })
    seedTurn(rig)
    rig.adapter.replies = ['{"title":"序章","content":"初遇"}']
    const [auto, manual] = await Promise.all([
      rig.runner.summarizeChapterNow(rig.session, { force: false }),
      rig.runner.summarizeChapterNow(rig.session),
    ])
    expect(manual.memory?.title).toBe('序章')
    expect(auto.memory?.id).toBe(manual.memory?.id)
    expect(rig.adapter.prompts).toHaveLength(1)
  })

  it('自动与手动摘要并发时复用一次生成，完成后可处理下一章', async () => {
    const rig = await boot({ firstChapterSummaryFloors: 2 })
    seedTurn(rig)
    const { session, runner, adapter, ctx } = rig
    adapter.replies = Array.from({ length: 3 }, () => '{"title":"新章","content":"新故事"}')
    const [auto, manual] = await Promise.all([
      runner.summarizeChapterNow(session, { force: false }),
      runner.summarizeChapterNow(session),
    ])
    expect(adapter.prompts).toHaveLength(1)
    expect(manual.memory?.id).toBe(auto.memory?.id)
    expect(await ctx.tavernAssets.store.listMemories(session.id)).toHaveLength(1)
    appendTurn(rig, '下一章')
    expect((await runner.summarizeChapterNow(session)).memory?.floorStart).toBe(3)
  })

  it('预算只容纳部分完整楼层时，下一章从未纳入的楼层接续', async () => {
    const rig = await boot({ settlementFloorChars: 1000 })
    seedTurn(rig, '甲'.repeat(3000))
    appendTurn(rig, '乙'.repeat(2000))
    const { session, runner, adapter } = rig
    adapter.replies = ['{"title":"一","content":"甲"}', '{"title":"二","content":"乙"}']
    const first = await runner.summarizeChapterNow(session)
    expect(first).toMatchObject({ totalFloors: 4, lastSummarizedFloor: 3, memory: { floorStart: 1, floorEnd: 3 } })
    expect(adapter.prompts[0]?.user).not.toContain('乙')
    const second = await runner.summarizeChapterNow(session)
    expect(second.memory).toMatchObject({ floorStart: 4, floorEnd: 4 })
    expect(adapter.prompts[1]?.user).toContain('乙'.repeat(2000))
  })

  it('模型能力查询短暂失败后会重试，只缓存成功结果', async ({ onTestFinished }) => {
    clearBackgroundEffortCache()
    onTestFinished(clearBackgroundEffortCache)
    const rig = await boot()
    seedTurn(rig)
    const { session, runner, adapter, ctx } = rig
    const info = {
      provider: 'mock', id: 'mock', name: 'mock',
      reasoning: { efforts: [{ id: ReasoningEffortId('off'), name: '关闭' }] },
    }
    const lookup = vi.fn().mockRejectedValueOnce(new Error('临时失败')).mockResolvedValue(info)
    Object.assign(ctx.llm, { resolveModelInfo: lookup })
    Object.assign(adapter, { resolveModel: async () => info })
    for (let i = 0; i < 3; i++) await runner.runSettlement(session)
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(adapter.requests.map(request => request.reasoningEffort)).toEqual([undefined, 'off', 'off'])
  })
})

describe('automatic incremental cast settlement', () => {
  it('merges castUpdates by name and alias, appending milestones and revealing secrets without extra LLM calls', async () => {
    const rig = await boot({ chapterSummaryInterval: 0 })
    seedTurn(rig)
    await rig.ctx.tavernAssets.store.upsertCastMember(rig.session.id, baseCast({ sessionId: rig.session.id }))
    await rig.ctx.tavernAssets.store.upsertCastMember(rig.session.id, baseCast({
      id: 'bob', name: 'Bob', aliases: ['老鲍勃'], roleSummary: '常客', secrets: [], updatedAt: 2,
    }))

    rig.adapter.replies = [JSON.stringify({
      posture: { summary: 'Aria 站在吧台后' },
      castUpdates: [
        {
          name: '  ARIA  ',
          presentInScene: true,
          relationshipStage: 'wary ally',
          currentState: {
            mood: '紧张', location: '吧台', outfitOverride: '皮夹克', condition: '擦伤',
          },
          milestone: '打开了地窖',
          revealSecret: '她持有地窖钥匙',
        },
        {
          name: '老鲍勃',
          milestone: '替 Aria 挡下一击',
          revealSecret: '他曾在王都当卫兵',
        },
        {
          name: '陌生路人',
          milestone: '不应被记录',
          revealSecret: '不应被记录',
        },
      ],
    })]

    await rig.runner.runSettlement(rig.session)
    expect(rig.adapter.prompts).toHaveLength(1)
    expect(rig.adapter.prompts[0]?.system).toContain('castUpdates')
    expect(rig.adapter.prompts[0]?.system).toContain('酒保')
    expect(rig.statuses().at(-1)?.status).toBe('done')

    const cast = await rig.ctx.tavernAssets.store.listCast(rig.session.id)
    expect(cast).toHaveLength(2)

    const aria = cast.find(m => m.id === 'aria')
    expect(aria?.presentInScene).toBe(true)
    expect(aria?.relationshipStage).toBe('wary ally')
    expect(aria?.currentState).toEqual({
      mood: '紧张', location: '吧台', outfitOverride: '皮夹克', condition: '擦伤',
    })
    expect(aria?.milestones?.map(m => ({ floor: m.floor, summary: m.summary })))
      .toEqual([{ floor: 2, summary: '打开了地窖' }])
    expect(aria?.secrets).toEqual([{ id: 'sec-1', text: '她持有地窖钥匙', revealed: true }])

    const bob = cast.find(m => m.id === 'bob')
    expect(bob?.milestones?.map(m => m.summary)).toEqual(['替 Aria 挡下一击'])
    expect(bob?.secrets).toEqual([
      expect.objectContaining({ text: '他曾在王都当卫兵', revealed: true }),
    ])
  })

  it('disables the cast prompt and updates when autoCastSettlement is false', async () => {
    const rig = await boot({ autoCastSettlement: false, chapterSummaryInterval: 0 })
    seedTurn(rig)
    await rig.ctx.tavernAssets.store.upsertCastMember(rig.session.id, baseCast({ sessionId: rig.session.id }))

    rig.adapter.replies = [JSON.stringify({
      posture: { summary: 'Aria 站着' },
      castUpdates: [{ name: 'Aria', milestone: '不应写入' }],
    })]
    await rig.runner.runSettlement(rig.session)

    expect(rig.adapter.prompts[0]?.system).not.toContain('castUpdates')
    const cast = await rig.ctx.tavernAssets.store.listCast(rig.session.id)
    expect(cast[0]?.milestones).toBeUndefined()
    expect(cast[0]?.relationshipStage).toBeUndefined()
  })

  it('leaves the settlement prompt unchanged when casting is disabled', async () => {
    const rig = await boot({ chapterSummaryInterval: 0, autoCastSettlement: false, autoDiscoverCast: false })
    seedTurn(rig)
    rig.adapter.replies = [JSON.stringify({ posture: { summary: 'Aria 站着' } })]
    await rig.runner.runSettlement(rig.session)
    expect(rig.adapter.prompts[0]?.system).not.toContain('castUpdates')
    expect(rig.adapter.prompts[0]?.system).not.toContain('newCast')
  })
})

describe('rolling chapter auto-summary', () => {
  it('summarizes once an interval of floors accumulates and records floorStart/floorEnd', async () => {
    const rig = await boot({ chapterSummaryInterval: 3, autoCastSettlement: false })
    seedTurn(rig, '第一节')
    appendTurn(rig, '第二节')
    rig.adapter.replies = [JSON.stringify({ posture: { summary: 'Aria 站着' } })]
    await rig.runner.runSettlement(rig.session)
    expect(await rig.ctx.tavernAssets.store.listMemories(rig.session.id)).toEqual([])
    // Two turns each have a user floor and an assistant floor: 4 visible floors.

    appendTurn(rig, '第三节')
    rig.adapter.replies = [
      JSON.stringify({ posture: { summary: 'Aria 站着' } }),
      JSON.stringify({ title: '第一章', content: 'Aria 开门后与旅人交谈。' }),
    ]
    await rig.runner.runSettlement(rig.session)

    const memories = await rig.ctx.tavernAssets.store.listMemories(rig.session.id)
    expect(memories).toHaveLength(1)
    expect(memories[0]).toMatchObject({
      kind: 'summary', title: '第一章', content: 'Aria 开门后与旅人交谈。',
      floorStart: 1, floorEnd: 6, pinned: false,
    })
    // Two settlement calls plus one summary call.
    expect(rig.adapter.prompts).toHaveLength(4)
    expect(rig.adapter.prompts[3]?.user).toContain('第一节')
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('does not duplicate a summary before the next interval accumulates', async () => {
    const rig = await boot({ chapterSummaryInterval: 2, autoCastSettlement: false })
    seedTurn(rig, '第一节')
    appendTurn(rig, '第二节')
    rig.adapter.replies = [
      JSON.stringify({ posture: { summary: 'Aria 站着' } }),
      JSON.stringify({ title: '第一章', content: '开篇。' }),
    ]
    await rig.runner.runSettlement(rig.session)
    expect(await rig.ctx.tavernAssets.store.listMemories(rig.session.id)).toHaveLength(1)
    const callsBeforeQuietTurn = rig.adapter.prompts.length

    appendTurn(rig, '第三节')
    rig.adapter.replies = [JSON.stringify({ posture: { summary: 'Aria 站着' } })]
    await rig.runner.runSettlement(rig.session)
    // 6 visible floors minus floorEnd 4 is less than the interval of 2.
    expect(await rig.ctx.tavernAssets.store.listMemories(rig.session.id)).toHaveLength(1)
    expect(rig.adapter.prompts).toHaveLength(callsBeforeQuietTurn + 2)

    appendTurn(rig, '第四节')
    rig.adapter.replies = [
      JSON.stringify({ posture: { summary: 'Aria 站着' } }),
      JSON.stringify({ title: '第二章', content: '继续。' }),
    ]
    await rig.runner.runSettlement(rig.session)
    const memories = await rig.ctx.tavernAssets.store.listMemories(rig.session.id)
    expect(memories).toHaveLength(2)
    expect(memories[1]).toMatchObject({ title: '第二章', floorStart: 5, floorEnd: 8 })
  })

  it('does not fail settlement when the chapter summary call fails', async () => {
    const rig = await boot({ chapterSummaryInterval: 1, autoCastSettlement: false })
    seedTurn(rig)
    rig.adapter.replies = [
      JSON.stringify({ posture: { summary: 'Aria 站着' } }),
      '上游渠道拦截',
    ]
    await expect(rig.runner.runSettlement(rig.session)).resolves.toBeUndefined()
    expect(rig.statuses().at(-1)?.status).toBe('done')
    expect(await rig.ctx.tavernAssets.store.listMemories(rig.session.id)).toEqual([])
  })
})
