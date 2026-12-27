/**
 * Prompt Inspector diagnostics: World Info trigger attribution, writing-skill
 * trigger attribution, token estimation, and breakdowns for the outbound prompt.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_TAVERN_CONFIG } from '../src/config.ts'
import {
  deriveSessionMvuProjection,
  estimateTavernTokens,
  findLatestAssistantFloor,
  inspectTavernPromptAssembly,
} from '../src/prompt-assembler.ts'
import type { TavernWorldInfoEntry } from '../src/types.ts'
import { evaluateWorldInfo } from '../src/world-info.ts'
import { evaluateWritingSkills } from '../src/writing-skills.ts'

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Build one World Info entry with the defaults a card export produces. */
function wiEntry(overrides: Partial<TavernWorldInfoEntry> = {}): TavernWorldInfoEntry {
  return {
    id: 'e1',
    comment: 'c',
    keys: ['lantern'],
    secondaryKeys: [],
    content: '正文',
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

/** Boot a session with an empty asset store. */
async function boot(id: string) {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-inspector-'))
  tempDirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId(id))
  const store = new TavernAssetStore(dir)
  await store.ensureReady()
  return { ctx, session, store }
}

/** Count the estimated tokens of a message's text using the same estimator as the inspector. */
function messageTokens(text: string): number {
  return estimateTavernTokens(text)
}

describe('estimateTavernTokens', () => {
  it('estimates bilingual text and bare character counts', () => {
    expect(estimateTavernTokens('汉字')).toBe(2) // 2 * 0.75 = 1.5 -> 2
    expect(estimateTavernTokens('abcd')).toBe(2) // 4 * 0.28 = 1.12 -> 2
    expect(estimateTavernTokens('汉字abcd')).toBe(3) // 1.5 + 1.12 = 2.62 -> 3
    expect(estimateTavernTokens('')).toBe(0)
    expect(estimateTavernTokens(0)).toBe(0)
    expect(estimateTavernTokens(7)).toBe(3)
    expect(estimateTavernTokens('日本語')).toBe(3)
    expect(estimateTavernTokens('한글')).toBe(2)
  })
})

describe('evaluateWorldInfo activation details', () => {
  it('attributes constant, keyword, sticky, and recursive entries in order', () => {
    const constant = wiEntry({ id: 'always', comment: 'Always on', constant: true, keys: [], content: '常驻设定', order: 10 })
    const keyword = wiEntry({ id: 'kw', comment: 'Lantern', keys: ['absent', 'lantern'], content: '{{char}} 的灯', order: 20 })
    const sticky = wiEntry({ id: 'stick', comment: 'Sticky', keys: ['lantern'], content: '粘性条目，提到二级线索', sticky: 2, order: 30 })
    const recursive = wiEntry({ id: 'rec', comment: 'Recursive', keys: ['二级线索'], content: '递归条目', order: 40 })

    // First activation: the keyword entry fires on pass 0, its formatted content
    // mentions `二级线索` which activates the recursive entry on pass 1.
    const first = evaluateWorldInfo({
      entries: [constant, recursive, keyword, sticky],
      messages: ['lantern'],
      charName: 'Aria',
      userName: 'Traveler',
      turn: 1,
    })
    expect(first.activatedIds).toEqual(['always', 'kw', 'stick', 'rec'])
    expect(first.activationDetails).toEqual([
      { id: 'always', comment: 'Always on', reason: 'constant', chars: 4 },
      { id: 'kw', comment: 'Lantern', reason: 'keyword', matchedKey: 'lantern', chars: 7 },
      { id: 'stick', comment: 'Sticky', reason: 'keyword', matchedKey: 'lantern', chars: 11 },
      { id: 'rec', comment: 'Recursive', reason: 'recursion', matchedKey: '二级线索', chars: 4 },
    ])

    // Next turn without the keyword: only the sticky entry activates, still with its window.
    const second = evaluateWorldInfo({
      entries: [constant, recursive, keyword, sticky],
      messages: ['nothing'],
      turn: 2,
      timedState: first.nextTimedState,
    })
    expect(second.activatedIds).toEqual(['always', 'stick', 'rec'])
    expect(second.activationDetails).toEqual([
      { id: 'always', comment: 'Always on', reason: 'constant', chars: 4 },
      { id: 'stick', comment: 'Sticky', reason: 'sticky', chars: 11 },
      { id: 'rec', comment: 'Recursive', reason: 'recursion', matchedKey: '二级线索', chars: 4 },
    ])
  })

  it('records the first matching primary key for keyword and recursive entries', () => {
    const first = wiEntry({ id: 'a', keys: ['first', 'second'], content: '提到暗号', order: 1 })
    const second = wiEntry({ id: 'b', keys: ['另一', '暗号'], content: '二段', order: 2 })
    const result = evaluateWorldInfo({ entries: [first, second], messages: ['SECOND 和 first'] })
    expect(result.activationDetails).toEqual([
      { id: 'a', comment: 'c', reason: 'keyword', matchedKey: 'first', chars: 4 },
      { id: 'b', comment: 'c', reason: 'recursion', matchedKey: '暗号', chars: 2 },
    ])
  })

  it('omits matchedKey for constant and sticky entries and reports formatted content length', () => {
    const constant = wiEntry({ id: 'c', comment: 'C', constant: true, keys: [], content: '{{char}} 与 {{user}}', order: 1 })
    const sticky = wiEntry({ id: 's', comment: 'S', keys: ['lantern'], content: '粘性', sticky: 2, order: 2 })
    const first = evaluateWorldInfo({ entries: [constant, sticky], messages: ['lantern'], charName: 'Aria', userName: 'Lin', turn: 1 })
    expect(first.activationDetails).toEqual([
      { id: 'c', comment: 'C', reason: 'constant', chars: 10 },
      { id: 's', comment: 'S', reason: 'keyword', matchedKey: 'lantern', chars: 2 },
    ])
    const second = evaluateWorldInfo({
      entries: [constant, sticky],
      messages: ['quiet'],
      charName: 'Aria',
      userName: 'Lin',
      turn: 2,
      timedState: first.nextTimedState,
    })
    expect(second.activationDetails).toEqual([
      { id: 'c', comment: 'C', reason: 'constant', chars: 10 },
      { id: 's', comment: 'S', reason: 'sticky', chars: 2 },
    ])
  })

  it('does not match a selective secondary key as the primary matchedKey', () => {
    const entry = wiEntry({ keys: ['lantern'], selective: true, secondaryKeys: ['brass'], selectiveLogic: 0 })
    const result = evaluateWorldInfo({ entries: [entry], messages: ['lantern and brass'] })
    expect(result.activationDetails).toEqual([
      { id: 'e1', comment: 'c', reason: 'keyword', matchedKey: 'lantern', chars: 2 },
    ])
  })
})

describe('evaluateWritingSkills trigger attribution', () => {
  it('records every matched trigger string for activated skills', () => {
    const result = evaluateWritingSkills({
      skills: [
        {
          id: 'combat',
          name: 'Combat',
          sceneType: 'combat',
          description: '',
          triggers: ['拔剑', '格挡', '/blade/i', 'absent'],
          instructions: '- keep distance',
          priority: 90,
          enabled: true,
          isBuiltin: false,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      recentTexts: ['他拔剑格挡，BLADE 出鞘'],
      maxActive: 2,
    })
    expect(result.matchedTriggersById).toEqual({ combat: ['拔剑', '格挡', '/blade/i'] })
  })

  it('omits matchedTriggersById when nothing activated', () => {
    const result = evaluateWritingSkills({
      skills: [{
        id: 'unused',
        name: 'Unused',
        sceneType: 'dialogue',
        description: '',
        triggers: ['不存在'],
        instructions: '',
        priority: 10,
        enabled: true,
        isBuiltin: false,
        createdAt: 0,
        updatedAt: 0,
      }],
      recentTexts: ['普通的一句'],
    })
    expect(result).toEqual({
      activated: [],
      activatedIds: [],
      matchedSceneTypes: [],
      promptBlock: '',
    })
  })
})

describe('inspectTavernPromptAssembly diagnostics', () => {
  it('populates token estimate, breakdown, and trigger attribution with no session side effects', async () => {
    const { ctx, session, store } = await boot('s-inspector-full')
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Lin',
      description: '角色设定',
      system_prompt: '核心规则',
      mes_example: '示例对白',
      post_history_instructions: '尾部指示',
      first_mes: '开场',
      character_book: {
        entries: [
          { uid: 'const', comment: '常驻', keys: [], content: '常驻背景', constant: true, enabled: true },
          { uid: 'kw', comment: '雨夜', keys: ['雨夜'], content: '雨夜街景', enabled: true },
        ],
      },
    })))
    const preset = await store.upsertPreset({
      name: 'Inspector Preset',
      mergeSystemMessages: true,
      promptOrder: ['main', 'worldInfoBefore', 'chatHistory', 'worldInfoAfter'],
      prompts: [
        { identifier: 'main', name: 'Main', role: 'system', enabled: true, content: '主规则' },
        { identifier: 'worldInfoBefore', name: 'WI Before', role: 'system', enabled: true, marker: true, content: '' },
        { identifier: 'chatHistory', name: 'History', role: 'system', enabled: true, marker: true, content: '' },
        { identifier: 'worldInfoAfter', name: 'WI After', role: 'system', enabled: true, marker: true, content: '' },
      ],
    })
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '雨夜' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '他拔剑冲向巷口，脚印留在石阶上。' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    await store.upsertMemory(session.id, { kind: 'pinned', title: '旧伤', content: '左手有疤', pinned: true })

    const eventsBefore = session.snapshotEvents()
    const snapshotBefore = JSON.stringify(eventsBefore.map(e => ({ seq: e.seq, type: e.type, data: e.data })))
    const preview = await inspectTavernPromptAssembly({
      session,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      draftUserMessage: '雨夜逼近，拔剑相对',
      previewLimit: 0,
    })

    expect(JSON.stringify(session.snapshotEvents().map(e => ({ seq: e.seq, type: e.type, data: e.data }))))
      .toBe(snapshotBefore)
    expect(session.snapshotEvents().length).toBe(eventsBefore.length)
    expect(preview.trailingSystemCount).toBe(0)

    expect(preview.estimatedTokens).toBe(
      preview.messages.reduce((sum, msg) => sum + messageTokens(msg.preview ?? ''), 0),
    )
    expect(preview.estimatedTokens).toBeGreaterThan(0)
    expect(preview.totalChars).toBe(preview.messages.reduce((sum, msg) => sum + msg.chars, 0))

    const fullText = preview.messages.map(m => m.preview ?? '').join('\n')
    expect(preview.breakdown.userProfileChars).toBe(0)
    expect(preview.breakdown.cardSystemChars).toBe('核心规则'.length)
    expect(preview.breakdown.mesExampleChars).toBe('示例对白'.length)
    expect(preview.breakdown.postHistoryChars).toBe('尾部指示'.length)
    expect(preview.breakdown.worldInfoChars).toBeGreaterThan(0)
    expect(preview.breakdown.castChars).toBe(0)
    expect(preview.breakdown.writingSkillsChars).toBeGreaterThan(0)
    expect(preview.breakdown.memoriesChars).toBe('[Long-Term Story Memory]\n- 旧伤: 左手有疤'.length)
    expect(preview.breakdown.historyChars).toBeGreaterThan(0)
    expect(fullText).toContain('常驻背景')
    expect(fullText).toContain('雨夜街景')
    expect(fullText).toContain('[Active Scene Writing Skills]')
    expect(fullText).toContain('旧伤')

    expect(preview.activatedWorldInfoIds).toEqual(['const', 'kw'])
    expect(preview.activatedWorldInfoDetails).toEqual([
      { id: 'const', comment: '常驻', reason: 'constant', chars: 4 },
      { id: 'kw', comment: '雨夜', reason: 'keyword', matchedKey: '雨夜', chars: 4 },
    ])
    expect(preview.activatedWritingSkillIds).toEqual(['builtin-combat', 'builtin-mystery'])
    expect(preview.activatedWritingSkillDetails).toEqual([
      {
        id: 'builtin-combat',
        name: '动作交锋与节奏控制',
        sceneType: 'combat',
        matchedTriggers: ['拔剑'],
      },
      {
        id: 'builtin-mystery',
        name: '悬疑推理与线索铺陈',
        sceneType: 'mystery',
        matchedTriggers: ['脚印'],
      },
    ])
    await ctx.fiber.dispose()
  })

  it('zeroes out optional injections in promptMode minimal', async () => {
    const { ctx, session, store } = await boot('s-inspector-minimal')
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Lin',
      description: '角色设定',
      system_prompt: '核心规则',
      first_mes: '开场',
      character_book: {
        entries: [{ uid: 'kw', comment: '雨夜', keys: ['雨夜'], content: '雨夜街景', enabled: true }],
      },
    })))
    const preset = await store.upsertPreset({
      name: 'Minimal Preset',
      mergeSystemMessages: true,
      promptOrder: ['main', 'worldInfoBefore', 'chatHistory'],
      prompts: [
        { identifier: 'main', name: 'Main', role: 'system', enabled: true, content: '主规则' },
        { identifier: 'worldInfoBefore', name: 'WI Before', role: 'system', enabled: true, marker: true, content: '' },
        { identifier: 'chatHistory', name: 'History', role: 'system', enabled: true, marker: true, content: '' },
      ],
    })
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })
    await store.upsertMemory(session.id, { kind: 'note', title: '旧伤', content: '左手有疤', pinned: false })
    await store.upsertCastMember(session.id, {
      id: 'kael', name: 'Kael', roleSummary: 'Innkeeper', presentInScene: true,
      aliases: [], motivation: '', personality: '', appearance: '', outfit: '', speechStyle: '', relationships: '',
    })

    const full = await inspectTavernPromptAssembly({
      session,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      draftUserMessage: '雨夜，拔剑',
      previewLimit: 0,
    })
    expect(full.activatedWorldInfoDetails?.length).toBeGreaterThan(0)
    expect(full.activatedWritingSkillDetails?.length).toBeGreaterThan(0)
    expect(full.breakdown.castChars).toBeGreaterThan(0)
    expect(full.breakdown.memoriesChars).toBeGreaterThan(0)

    session.append('tavern/settings-updated', { promptMode: 'minimal', updatedAt: 2 })
    const minimal = await inspectTavernPromptAssembly({
      session,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      draftUserMessage: '雨夜，拔剑',
      previewLimit: 0,
    })

    expect(minimal.promptMode).toBe('minimal')
    expect(minimal.trailingSystemCount).toBe(0)
    expect(minimal.activatedWorldInfoIds).toEqual([])
    expect(minimal.activatedWorldInfoDetails).toBeUndefined()
    expect(minimal.activatedWritingSkillIds).toBeUndefined()
    expect(minimal.activatedWritingSkillDetails).toBeUndefined()
    expect(minimal.activeCastIds).toBeUndefined()
    expect(minimal.breakdown).toEqual({
      userProfileChars: 0,
      cardSystemChars: 0,
      mesExampleChars: 0,
      postHistoryChars: 0,
      worldInfoChars: 0,
      castChars: 0,
      writingSkillsChars: 0,
      memoriesChars: 0,
      historyChars: minimal.breakdown.historyChars,
    })
    expect(minimal.breakdown.historyChars).toBeGreaterThan(0)
    expect(minimal.estimatedTokens).toBe(
      minimal.messages.reduce((sum, msg) => sum + messageTokens(msg.preview ?? ''), 0),
    )
    const minimalText = minimal.messages.map(m => m.preview ?? '').join('\n')
    expect(minimalText).not.toContain('雨夜街景')
    expect(minimalText).not.toContain('[Active Scene Writing Skills]')
    expect(minimalText).not.toContain('[Active Cast Profiles]')
    expect(minimalText).not.toContain('旧伤')
    await ctx.fiber.dispose()
  })

  it('findLatestAssistantFloor ignores inactive swipe-added and tracks swipe-selected back to swipe 0', async () => {
    const { ctx, session } = await boot('s-latest-floor-active-swipe')
    const primaryMsg = createAssistantMessage({
      content: [{ type: 'text', text: 'Swipe 0 text' }],
      source: { provider: 'tavern-import', model: 'jsonl' },
    })
    const altMsg = createAssistantMessage({
      content: [{ type: 'text', text: 'Swipe 1 text' }],
      source: { provider: 'tavern-import', model: 'jsonl' },
    })
    const floor = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: primaryMsg,
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('tavern/swipe-added', {
      targetSeq: floor.seq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: false,
      message: altMsg,
    })

    // Swipe 1 was added with activate: false, so active anchor must stay swipeIndex 0.
    const beforeSelect = findLatestAssistantFloor(session.snapshotEvents())
    expect(beforeSelect).toEqual({
      targetSeq: floor.seq,
      swipeIndex: 0,
      text: 'Swipe 0 text',
    })

    // Switching to swipe 1 then back to swipe 0 updates active anchor accordingly.
    session.append('tavern/swipe-selected', { targetSeq: floor.seq, swipeIndex: 1, message: altMsg })
    expect(findLatestAssistantFloor(session.snapshotEvents())).toEqual({
      targetSeq: floor.seq,
      swipeIndex: 1,
      text: 'Swipe 1 text',
    })
    session.append('tavern/swipe-selected', { targetSeq: floor.seq, swipeIndex: 0, message: primaryMsg })
    const afterReturn = findLatestAssistantFloor(session.snapshotEvents())
    expect(afterReturn).toEqual({
      targetSeq: floor.seq,
      swipeIndex: 0,
      text: 'Swipe 0 text',
    })

    // Committing MVU against that anchor is immediately visible in deriveSessionMvuProjection.
    session.append('tavern/state-committed', {
      targetSeq: afterReturn!.targetSeq,
      swipeIndex: afterReturn!.swipeIndex,
      variables: { hp: 77 },
      summary: 'manual edit',
    })
    expect(deriveSessionMvuProjection(session.snapshotEvents(), []).variables).toEqual({ hp: 77 })
    await ctx.fiber.dispose()
  })
})
