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
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import type { TavernCastMember } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { afterEach, describe, expect, it } from 'vitest'
import { TavernBackgroundRunner } from '../src/background-runner.ts'
import { DEFAULT_TAVERN_CONFIG, type ResolvedConfig } from '../src/config.ts'

/** An adapter whose reply text the test controls and whose calls are recorded. */
class ScriptedAdapter extends LlmAdapter {
  replies: string[] = []
  /** Every prompt sent through the adapter, in call order. */
  prompts: { system: string; user: string }[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const texts = options.messages.map(m => (m.content ?? [])
      .map(block => block.type === 'text' && typeof block.text === 'string' ? block.text : '')
      .join(''))
    this.prompts.push({ system: texts[0] ?? '', user: texts[1] ?? '' })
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
