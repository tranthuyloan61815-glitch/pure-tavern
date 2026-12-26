/**
 * M9 long-session stress & performance regression coverage for the full Tavern
 * prompt assembly stack over 200- and 500-floor histories.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import {
  TAVERN_PROMPT_PLACEMENT,
  TAVERN_REGEX_PLACEMENT,
  type TavernCastMember,
  type TavernMemoryEntry,
  type TavernRegexRule,
  type TavernWorldInfoEntry,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_TAVERN_CONFIG } from '../src/config.ts'
import { assembleTavernMessages, inspectTavernPromptAssembly } from '../src/prompt-assembler.ts'
import type { TavernAssemblyDiagnostic } from '../src/prompt-assembler.ts'
import type { TavernWorldTimedState } from '../src/types.ts'
import { evaluateWorldInfo } from '../src/world-info.ts'

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Boot a session with an empty asset store in a disposable temp directory. */
async function boot(id: string) {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-stress-'))
  tempDirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId(id))
  const store = new TavernAssetStore(dir)
  await store.ensureReady()
  return { ctx, session, store }
}

/** Build one World Info entry with card-export defaults. */
function wiEntry(overrides: Partial<TavernWorldInfoEntry> = {}): TavernWorldInfoEntry {
  return {
    id: 'wi',
    comment: 'wi',
    keys: [],
    secondaryKeys: [],
    content: '世界设定正文',
    enabled: true,
    constant: false,
    selective: false,
    selectiveLogic: 0,
    order: 100,
    depth: 4,
    position: 'before_char',
    role: 'system',
    probability: 100,
    ...overrides,
  }
}

/** Build the exact 150-entry World Info mix used by the 200-floor full-stack fixture. */
function buildWorldInfoEntries(): TavernWorldInfoEntry[] {
  const entries: TavernWorldInfoEntry[] = []
  for (let i = 0; i < 5; i++) {
    entries.push(wiEntry({
      id: `wi-const-${i}`,
      comment: `常驻规则 ${i}`,
      keys: [],
      content: `常驻设定段落 ${i}：钟楼与雾港的基本秩序，所有场次均须遵守。`,
      constant: true,
      order: i + 1,
    }))
  }
  for (let i = 0; i < 30; i++) {
    entries.push(wiEntry({
      id: `wi-kw-${i}`,
      comment: `关键词 ${i}`,
      keys: [i % 3 === 0 ? '拔剑' : i % 3 === 1 ? '线索' : '雨夜'],
      content: `关键词设定 ${i}：街灯映出石阶上的旧痕，{{char}} 记得每一处拐角。`,
      order: 10 + i,
    }))
  }
  for (let i = 0; i < 20; i++) {
    const notAny = i % 2 === 1
    entries.push(wiEntry({
      id: `wi-sel-${i}`,
      comment: `选择性 ${i}`,
      keys: ['线索'],
      secondaryKeys: notAny ? ['封印', '禁区'] : ['钟楼', '旧档'],
      selective: true,
      selectiveLogic: notAny ? 2 : 0,
      content: `选择性设定 ${i}：只有满足筛选条件时才浮现的档案片段。`,
      order: 50 + i,
    }))
  }
  for (let i = 0; i < 10; i++) {
    entries.push(wiEntry({
      id: `wi-rec-${i}`,
      comment: `递归 ${i}`,
      keys: [i % 2 === 0 ? '二级线索' : '石阶上的旧痕'],
      content: `递归设定 ${i}：旧痕指向更深的二级线索，牵出被抹去的记录。`,
      order: 80 + i,
    }))
  }
  for (let i = 0; i < 15; i++) {
    entries.push(wiEntry({
      id: `wi-timed-${i}`,
      comment: `定时 ${i}`,
      keys: ['雨夜'],
      content: `定时设定 ${i}：粘性或冷却窗口中的天气与传闻。`,
      sticky: (i % 3) + 1,
      cooldown: i % 4,
      order: 100 + i,
    }))
  }
  for (let i = 0; i < 70; i++) {
    entries.push(wiEntry({
      id: `wi-noise-${i}`,
      comment: `噪声 ${i}`,
      keys: [`无关词-${i}`],
      content: `噪声条目 ${i}：本轮不应被触发的无关背景。`,
      order: 200 + i,
    }))
  }
  return entries
}

/** Build the exact 20-member NPC cast fixture. */
function buildCastMembers(sessionId: string): TavernCastMember[] {
  const members: TavernCastMember[] = []
  for (let i = 0; i < 20; i++) {
    const active = i < 3
    const mentioned = i >= 3 && i < 8
    const name = `人物${i}`
    members.push({
      id: `cast-${i}`,
      sessionId,
      name,
      aliases: [`别名${i}`],
      roleSummary: active ? '在场角色' : mentioned ? '近期提及角色' : '未出场角色',
      motivation: '追查钟楼旧案的真相',
      personality: '寡言而警觉',
      appearance: '深色长衣',
      outfit: '旧披风',
      speechStyle: '简短克制',
      relationships: '与旅人彼此试探',
      presentInScene: active,
      relationshipStage: active ? 'wary ally' : 'off-scene',
      currentState: { mood: 'cautious', location: '钟楼前厅' },
      milestones: mentioned || active
        ? [{ id: `ms-${i}-1`, floor: 20 + i * 10, summary: `第 ${20 + i * 10} 层留下的证词`, createdAt: 1000 + i }]
        : [],
      secrets: mentioned || active
        ? [{ id: `sec-${i}-1`, text: `人物${i} 隐瞒了钥匙的去向`, revealed: i % 2 === 0 }]
        : [],
      updatedAt: 1000 + i,
    })
  }
  return members
}

/** Build 30 regex rules, including two ReDoS-risky rules that must be skipped. */
function buildRegexRules(): TavernRegexRule[] {
  const rules: TavernRegexRule[] = []
  for (let i = 0; i < 28; i++) {
    rules.push({
      id: `rx-${i}`,
      scriptName: `规则 ${i}`,
      findRegex: `/占位标记${i}/gu`,
      replaceString: `替换${i}`,
      trimStrings: [],
      placement: i % 2 === 0
        ? [TAVERN_PROMPT_PLACEMENT]
        : [TAVERN_REGEX_PLACEMENT.AI_OUTPUT, TAVERN_REGEX_PLACEMENT.USER_INPUT],
      disabled: false,
      markdownOnly: false,
      promptOnly: i % 2 === 0,
      runOnEdit: true,
      minDepth: null,
      maxDepth: null,
    })
  }
  // Nested unbounded quantifiers over a non-matching tail: catastrophic if executed.
  rules.push({
    id: 'rx-redos-1',
    scriptName: '危险回溯 A',
    findRegex: '/(a+)+$/',
    replaceString: '不应执行',
    trimStrings: [],
    placement: [TAVERN_PROMPT_PLACEMENT],
    disabled: false,
    markdownOnly: false,
    promptOnly: true,
    runOnEdit: true,
    minDepth: null,
    maxDepth: null,
  })
  rules.push({
    id: 'rx-redos-2',
    scriptName: '危险回溯 B',
    findRegex: '/([\\w-]+)*$/',
    replaceString: '不应执行',
    trimStrings: [],
    placement: [TAVERN_PROMPT_PLACEMENT, TAVERN_REGEX_PLACEMENT.AI_OUTPUT],
    disabled: false,
    markdownOnly: false,
    promptOnly: true,
    runOnEdit: true,
    minDepth: null,
    maxDepth: null,
  })
  return rules
}

/** Build 15 memory entries mixing pinned notes and rolling chapter summaries. */
function buildMemoryEntries(sessionId: string): TavernMemoryEntry[] {
  const entries: TavernMemoryEntry[] = []
  for (let i = 0; i < 15; i++) {
    const pinned = i % 3 === 0
    const summary = i % 3 === 1
    entries.push({
      id: `mem-${i}`,
      sessionId,
      kind: pinned ? 'pinned' : summary ? 'summary' : 'note',
      title: pinned ? `置顶约定 ${i}` : summary ? `章节摘要 ${i}` : `线索笔记 ${i}`,
      content: pinned
        ? `必须牢记的规则 ${i}：不得替玩家决定行动。`
        : summary
          ? `第 ${i * 10 + 1}-${i * 10 + 10} 层的滚动摘要：钟楼调查推进。`
          : `零散观察 ${i}：门闩上有新的划痕。`,
      ...(summary ? { floorStart: i * 10 + 1, floorEnd: i * 10 + 10 } : {}),
      pinned,
      createdAt: 1000 + i,
      updatedAt: 1000 + i,
    })
  }
  return entries
}

/** Append `pairs` alternating user/assistant story floors with MVU XML on select turns. */
function appendStoryFloors(session: Session, pairs: number): void {
  for (let i = 0; i < pairs; i++) {
    const floor = i + 1
    const mvu = floor % 20 === 0
      ? `<UpdateVariable>_.set("floor", ${floor})</UpdateVariable>`
      : ''
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `第 ${floor} 层：${i % 3 === 0 ? '拔剑' : i % 3 === 1 ? '探查线索' : '穿过雨夜'}，人物3 与人物5 在石阶旁等待。` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: floor,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: `${mvu}钟楼的烛火摇晃，人物0 压低声音提到二级线索，脚印沿旧痕延伸。` }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
  }
  session.append('tavern/state-committed', {
    targetSeq: session.snapshotEvents().at(-1)?.seq ?? SessionSeq(1),
    variables: { floor: pairs, trust: 3 },
    summary: `floor=${pairs}, trust=3`,
    changes: [],
  })
}

/** Populate a store/session with the full M9 200-floor fixture. */
async function seedFullStack(sessionId: string) {
  const { ctx, session, store } = await boot(sessionId)
  const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
    name: 'Aria',
    description: '钟楼守夜人，熟悉雾港的每一条暗巷',
    personality: '冷静、审慎、不过度承诺',
    system_prompt: '以具体动作与可验证细节推进叙事。',
    post_history_instructions: '结尾留出玩家回应空间，不代写玩家台词。',
    mes_example: '旅人：有人跟着我们吗？\n{{char}}：别回头，先数石阶。',
    first_mes: '雨夜开场',
  })))
  const preset = await store.upsertPreset({
    name: 'Stress Preset',
    mergeSystemMessages: true,
    wiRecursive: true,
    promptOrder: [
      'main', 'worldInfoBefore', 'charDescription', 'chatHistory',
      'worldInfoAfter', 'tailSystemSlot',
    ],
    prompts: [
      { identifier: 'main', name: 'Main', role: 'system', enabled: true, content: '主规则' },
      { identifier: 'worldInfoBefore', name: 'WI Before', role: 'system', enabled: true, marker: true, content: '' },
      { identifier: 'charDescription', name: 'Description', role: 'system', enabled: true, marker: true, content: '' },
      { identifier: 'chatHistory', name: 'History', role: 'system', enabled: true, marker: true, content: '' },
      { identifier: 'worldInfoAfter', name: 'WI After', role: 'system', enabled: true, marker: true, content: '' },
      { identifier: 'tailSystemSlot', name: 'Tail', role: 'system', enabled: true, content: '尾部系统指示必须改写为用户角色' },
    ],
  })
  session.append('tavern/card-bound', {
    cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
    greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
  })

  const wiEntries = buildWorldInfoEntries()
  expect(wiEntries).toHaveLength(150)
  await store.upsertWorldBook({ name: 'Stress Lorebook', enabled: true, entries: wiEntries })

  for (const member of buildCastMembers(session.id)) {
    await store.upsertCastMember(session.id, member)
  }
  for (const rule of buildRegexRules()) {
    await store.upsertRegexRule(rule)
  }
  for (const entry of buildMemoryEntries(session.id)) {
    await store.upsertMemory(session.id, entry)
  }

  appendStoryFloors(session, 100)
  return { ctx, session, store, card, preset }
}

/** Concatenate the text content of every message. */
function textOf(messages: readonly Message[]): string {
  return messages
    .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
    .join('\n')
}

describe('M9 200-floor full-stack assembly stress', () => {
  it('assembles the full asset stack under 500ms with bounded casts, skills, and no trailing system messages', async () => {
    const { ctx, session, store } = await seedFullStack('s-stress-200')
    const baseMessages: Message[] = session.deriveMessages()
    const config = DEFAULT_TAVERN_CONFIG
    let diagnostic: TavernAssemblyDiagnostic | undefined

    const started = performance.now()
    const assembled = await assembleTavernMessages({
      session,
      baseMessages,
      assetStore: store,
      config,
      scenario: null,
      onDiagnostic: (diag) => { diagnostic = diag },
    })
    const elapsedMs = performance.now() - started

    expect(assembled.length).toBeGreaterThan(0)
    expect(assembled.slice(1).filter(m => m.role === 'system')).toHaveLength(0)
    expect(diagnostic).toBeDefined()
    expect(diagnostic!.activeCastIds.length).toBeLessThanOrEqual(config.castTopN)
    expect(diagnostic!.activatedWritingSkillIds.length).toBeLessThanOrEqual(config.writingSkillsMaxActive)
    expect(diagnostic!.activatedWorldInfoIds.length).toBeGreaterThan(0)
    expect(diagnostic!.historyChars).toBeGreaterThan(0)
    // The two nested-quantifier rules never execute; the remaining prompt rules still apply.
    expect(textOf(assembled)).not.toContain('不应执行')
    expect(elapsedMs, `200-floor assembly took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(500)
    await ctx.fiber.dispose()
  })

  it('inspects the 200-floor session without side effects and with populated diagnostics', async () => {
    const { ctx, session, store } = await seedFullStack('s-stress-inspect-200')
    const eventsBefore = session.snapshotEvents()
    const preview = await inspectTavernPromptAssembly({
      session,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      draftUserMessage: '拔剑冲刺，探查线索！',
    })

    expect(session.snapshotEvents().length).toBe(eventsBefore.length)
    expect(preview.trailingSystemCount).toBe(0)
    expect(preview.estimatedTokens).toBeGreaterThan(0)
    expect(preview.breakdown.historyChars).toBeGreaterThan(0)
    expect(preview.activatedWorldInfoDetails?.length).toBeGreaterThan(0)
    expect(preview.activatedWritingSkillDetails?.length).toBeGreaterThan(0)
    await ctx.fiber.dispose()
  })
})

describe('M9 multi-turn timed state pruning', () => {
  it('prunes every sticky and cooldown window once 25 turns elapse', () => {
    const entries: TavernWorldInfoEntry[] = [
      wiEntry({ id: 'sticky-short', comment: '短粘性', keys: ['信号'], content: '粘性设定', sticky: 2, cooldown: 1 }),
      wiEntry({ id: 'cooldown-long', comment: '长冷却', keys: ['信号'], content: '冷却设定', sticky: 1, cooldown: 8 }),
      wiEntry({ id: 'sticky-repeat', comment: '重复触发', keys: ['信号'], content: '重复触发设定', sticky: 3, cooldown: 2 }),
    ]
    let timedState: TavernWorldTimedState | undefined
    for (let turn = 1; turn <= 25; turn++) {
      // The key fires on turns 1 and 10, then stops so every timed window can expire.
      const messages = turn === 1 || turn === 10 ? ['信号'] : ['风声']
      const result = evaluateWorldInfo({
        entries,
        messages,
        turn,
        timedState,
        config: DEFAULT_TAVERN_CONFIG,
      })
      timedState = result.nextTimedState
      if (turn === 1) {
        expect(Object.keys(timedState.entries).sort()).toEqual(['cooldown-long', 'sticky-repeat', 'sticky-short'])
        expect(result.activationDetails?.every(d => d.reason === 'keyword')).toBe(true)
      }
      if (turn === 2) {
        expect(result.activationDetails?.filter(d => d.reason === 'sticky').map(d => d.id).sort())
          .toEqual(['sticky-repeat', 'sticky-short'])
      }
      if (turn === 10) {
        expect(result.activationDetails?.map(d => d.id).sort())
          .toEqual(['cooldown-long', 'sticky-repeat', 'sticky-short'])
      }
    }
    expect(timedState?.turn).toBe(25)
    expect(Object.keys(timedState?.entries ?? {}).length).toBe(0)
  })
})

describe('M9 500-floor single-pass assembly benchmark', () => {
  it('completes a warm + measured 500-floor pass under 500ms without trailing systems', async () => {
    const { ctx, session, store } = await boot('s-stress-500')
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria',
      description: '角色设定',
      system_prompt: '核心规则',
      first_mes: '开场',
    })))
    const preset = await store.upsertPreset({
      name: 'Benchmark Preset',
      mergeSystemMessages: true,
      promptOrder: ['main', 'chatHistory', 'tail'],
      prompts: [
        { identifier: 'main', name: 'Main', role: 'system', enabled: true, content: '主规则' },
        { identifier: 'chatHistory', name: 'History', role: 'system', enabled: true, marker: true, content: '' },
        { identifier: 'tail', name: 'Tail', role: 'system', enabled: true, content: '尾部指示' },
      ],
    })
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })
    const baseMessages: Message[] = []
    for (let i = 0; i < 250; i++) {
      const floor = i + 1
      baseMessages.push(createUserMessage({
        content: [{ type: 'text', text: `第 ${floor} 层玩家行动：拔剑查看线索。` }],
        source: { kind: 'user' },
      }))
      baseMessages.push(createAssistantMessage({
        content: [{ type: 'text', text: `第 ${floor} 层叙述：雨夜里的石阶与烛火。` }],
        source: { provider: 'mock', model: 'mock' },
      }))
    }
    expect(baseMessages).toHaveLength(500)

    const request = {
      session,
      baseMessages,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    }
    await assembleTavernMessages(request)
    let diagnostic: TavernAssemblyDiagnostic | undefined
    const measuredStart = performance.now()
    const assembled = await assembleTavernMessages({
      ...request,
      onDiagnostic: (diag) => { diagnostic = diag },
    })
    const elapsedMs = performance.now() - measuredStart

    expect(assembled.length).toBeGreaterThan(0)
    expect(assembled.slice(1).filter(m => m.role === 'system')).toHaveLength(0)
    expect(diagnostic).toBeDefined()
    // Only the newest history turn may collect MVU ops; older assistant floors
    // have their internal protocol tags stripped before the prompt is emitted.
    expect(diagnostic!.historyChars).toBe(textOf(baseMessages).length - 499)
    expect(diagnostic!.historyChars).toBeGreaterThan(0)
    expect(textOf(assembled)).toContain('尾部指示')
    expect(elapsedMs, `500-floor assembly took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(500)
    await ctx.fiber.dispose()
  })
})
