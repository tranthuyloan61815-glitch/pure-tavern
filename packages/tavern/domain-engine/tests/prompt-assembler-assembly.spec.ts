/**
 * Request assembly: the settlement slices (swipe with and without guidance,
 * continue, append) and the tail blocks a turn receives. Each slice decides
 * which history the model reads, so each is driven through a real session.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  createAssistantMessage,
  createSystemMessage,
  createTavernGreetingMessage,
  createUserMessage,
  type Message,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_TAVERN_CONFIG } from '../src/config.ts'
import { clearBm25IndexCache, TavernHistoryBm25Index } from '../src/history-bm25.ts'
import {
  assembleTavernMessages,
  inspectTavernPromptAssembly,
  resolveScenarioForSession,
  resolveSessionTavernAssets,
  resolveWorldTimedState,
} from '../src/prompt-assembler.ts'
import type { MvuCommand, TavernWorldTimedState } from '../src/types.ts'

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Boot a session with an empty asset store.
 * @param id - Session id.
 * @returns The context, the session, and the store.
 */
async function boot(id: string) {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-asm-'))
  tempDirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId(id))
  const store = new TavernAssetStore(dir)
  await store.ensureReady()
  return { ctx, session, store }
}

/** The text of every message, joined for assertion. */
const textOf = (msgs: readonly Message[]): string =>
  msgs.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')

describe('resolveScenarioForSession', () => {
  it('finds a scenario through the owning workspace', async () => {
    const { ctx, session, store } = await boot('s-scen-1')
    await store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', synopsis: '', directory: '/tmp/ws-1',
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    const workspaces = [{ id: 'ws-1', path: '/tmp/ws-1', title: '剧本', sessionIds: [session.id] }]
    const found = await resolveScenarioForSession(workspaces as never, session, store)
    expect(found?.workspaceId).toBe('ws-1')
    await ctx.fiber.dispose()
  })

  it('falls back to the session cwd when no workspace owns the session', async () => {
    const { ctx, session, store } = await boot('s-scen-2')
    await store.upsertScenario({
      workspaceId: 'ws-2', title: '按目录', synopsis: '', directory: '/tmp/by-dir',
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    // A workspace that does not own this session, and a session whose cwd names
    // the scenario directory.
    const other = [{ id: 'ws-9', path: '/tmp/other', title: 'x', sessionIds: [SessionId('someone-else')] }]
    const withCwd = { id: session.id, header: { ...session.header, cwd: '/tmp/by-dir' } }
    const found = await resolveScenarioForSession(other as never, withCwd, store)
    expect(found?.workspaceId).toBe('ws-2')
    await ctx.fiber.dispose()
  })

  it('returns null when no workspace owns the session and the cwd names nothing', async () => {
    const { ctx, session, store } = await boot('s-scen-3')
    expect(await resolveScenarioForSession(undefined, session, store)).toBeNull()
    await ctx.fiber.dispose()
  })

  it('falls through when the owning workspace carries no scenario row', async () => {
    const { ctx, session, store } = await boot('s-scen-4')
    // The workspace owns the session but has no scenario, so the lookup falls
    // through to the cwd and then to null.
    const workspaces = [{ id: 'ws-empty', path: '/tmp/empty', title: 'x', sessionIds: [session.id] }]
    expect(await resolveScenarioForSession(workspaces as never, session, store)).toBeNull()
    await ctx.fiber.dispose()
  })
})

describe('resolveSessionTavernAssets', () => {
  it('merges global and card World Info and both regex sources', async () => {
    const { ctx, session, store } = await boot('s-assets')
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: 'Aria',
          first_mes: '开场',
          character_book: { entries: [{ uid: 1, keys: ['卡'], content: '卡条目' }] },
          extensions: { regex_scripts: [{ scriptName: '卡规则', findRegex: '/c/', placement: [2] }] },
        },
      })),
      'aria.json',
    )
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    const assets = await resolveSessionTavernAssets(session.snapshotEvents(), store, null)
    expect(assets.card?.name).toBe('Aria')
    expect(assets.boundEvent?.data.cardId).toBe(card.cardId)
    expect(assets.mergedWorldEntries.map(e => e.content)).toContain('卡条目')
    expect(assets.rules.map(r => r.scriptName)).toContain('卡规则')
    await ctx.fiber.dispose()
  })

  it('returns no card for a session with no binding', async () => {
    const { ctx, session, store } = await boot('s-assets-none')
    const assets = await resolveSessionTavernAssets(session.snapshotEvents(), store, null)
    expect(assets.card).toBeNull()
    expect(assets.boundEvent).toBeUndefined()
    expect(assets.mergedWorldEntries).toEqual([])
    await ctx.fiber.dispose()
  })
})

describe('assembleTavernMessages: settlement slices', () => {
  /**
   * Boot a bound session with one user turn and one assistant floor.
   * @param id - Session id.
   * @returns The context, session, store, and the assistant floor's seq.
   */
  async function boundSession(id: string) {
    const booted = await boot(id)
    booted.session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    booted.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '第一句' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const floor = booted.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '回复正文' }],
        source: { provider: 'm', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    return { ...booted, floorSeq: floor.seq }
  }

  it('未激活候选复用自动召回索引，切换候选后只召回当前正文，草稿按请求独立匹配', async () => {
    const { session, store, floorSeq } = await boundSession('s-recall-swipes')
    await store.updateSessionConfig(session.id, { autoRecallRelevantFloors: true })
    for (const text of ['春雨', '夏风', '秋叶', '冬雪', '远山', '江水']) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    const preview = (draftUserMessage: string) => inspectTavernPromptAssembly({
      session, assetStore: store, config: DEFAULT_TAVERN_CONFIG, draftUserMessage,
    })
    const alternate = createAssistantMessage({
      content: [{ type: 'text', text: '钟楼暗门<mvu>回复正文</mvu>' }], source: { provider: 'm', model: 'm' },
    })
    const search = vi.spyOn(TavernHistoryBm25Index.prototype, 'search')
    try {
      expect((await preview('回复正文')).recalledFloorNumbers).toEqual([2])
      session.append('tavern/swipe-added', {
        targetSeq: floorSeq, swipeIndex: 1, message: alternate, activate: false, turn: 1, step: 1,
      })
      expect((await preview('回复正文')).recalledFloorNumbers).toEqual([2])
      expect(search).toHaveBeenCalledTimes(2)
      expect(search.mock.contexts[1]).toBe(search.mock.contexts[0])
      session.append('tavern/swipe-selected', { targetSeq: floorSeq, swipeIndex: 1, message: alternate })
      expect((await preview('回复正文')).recalledFloorNumbers).toBeUndefined()
      const selected = await preview('钟楼暗门')
      expect(selected.recalledFloorNumbers).toEqual([2])
      expect(selected.messages.some(msg => msg.preview?.includes('[Floor #2 (assistant)]: 钟楼暗门'))).toBe(true)
      expect((await preview('回复正文')).recalledFloorNumbers).toBeUndefined()
    } finally {
      search.mockRestore()
      clearBm25IndexCache()
    }
  })

  it('相同会话和事件快照下，等长改写请求中的旧楼层不会召回回滚前的正文', async () => {
    const { session, store } = await boundSession('s-recall-rewrite')
    await store.updateSessionConfig(session.id, { autoRecallRelevantFloors: true })
    const user = (text: string) => createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'user' },
    })
    const tail = ['春雨', '夏风', '秋叶', '冬雪', '远山', '白塔 黑桥'].map(user)
    const recall = async (text: string) => {
      const floor = createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'm', model: 'm' } })
      const assembled = await assembleTavernMessages({
        session, assetStore: store, config: DEFAULT_TAVERN_CONFIG, baseMessages: [user('序幕'), floor, ...tail],
      })
      return textOf(assembled).split('\n').filter(line => line.startsWith('- [Floor #'))
    }
    try {
      expect(await recall('白塔')).toEqual(['- [Floor #2 (assistant)]: 白塔'])
      expect(await recall('黑桥')).toEqual(['- [Floor #2 (assistant)]: 黑桥'])
    } finally {
      clearBm25IndexCache()
    }
  })

  it('slices the history before a swipe target and asks for a fresh alternative', async () => {
    const { ctx, session, store, floorSeq } = await boundSession('s-swipe')
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [],
      settlement: { kind: 'swipe', targetSeq: floorSeq, swipeIndex: 1 },
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    const text = textOf(msgs)
    // The target floor is excluded, so its own text is not in the prompt.
    expect(text).not.toContain('回复正文')
    expect(text).toContain('Regenerate a fresh alternative response')
    await ctx.fiber.dispose()
  })

  it('includes the current draft and the guidance when a swipe carries one', async () => {
    const { ctx, session, store, floorSeq } = await boundSession('s-swipe-guide')
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [],
      settlement: { kind: 'swipe', targetSeq: floorSeq, swipeIndex: 1, guidance: '  更冷静  ' },
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    const text = textOf(msgs)
    expect(text).toContain('[Current Draft to Revise]')
    expect(text).toContain('回复正文')
    expect(text).toContain('[Revision Guidance]')
    expect(text).toContain('更冷静')
    await ctx.fiber.dispose()
  })

  it('falls back to the regenerate note when the guidance finds no draft text', async () => {
    const { ctx, session, store } = await boot('s-swipe-empty')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [],
      settlement: { kind: 'swipe', targetSeq: SessionSeq(1), swipeIndex: 0, guidance: '换一种语气' },
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    expect(textOf(msgs)).toContain('[Regenerate Response Guidance]')
    await ctx.fiber.dispose()
  })

  it('asks for an alternative opening when the swipe target is a greeting', async () => {
    const { ctx, session, store } = await boot('s-swipe-greeting')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    const greeting = session.append('tavern/greeting', {
      cardId: 'missing', cardName: 'Aria', greetingIndex: 0, greetingTotal: 1,
      message: createTavernGreetingMessage({
        content: [{ type: 'text', text: '开场' }],
        cardId: 'missing', cardName: 'Aria', greetingIndex: 0, greetingTotal: 1,
      }),
    }, { surfaceOp: 'append' })
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [],
      settlement: { kind: 'swipe', targetSeq: greeting.seq, swipeIndex: 1 },
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    expect(textOf(msgs)).toContain('alternative opening scene greeting')
    await ctx.fiber.dispose()
  })

  it('slices through a continue target and names the reply tail', async () => {
    const { ctx, session, store, floorSeq } = await boundSession('s-continue')
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [],
      settlement: { kind: 'continue', targetSeq: floorSeq },
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    const text = textOf(msgs)
    expect(text).toContain('回复正文')
    expect(text).toContain('Continue seamlessly right after')
    await ctx.fiber.dispose()
  })

  it('continues from a target that carries no message', async () => {
    const { ctx, session, store } = await boot('s-continue-empty')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [],
      settlement: { kind: 'continue', targetSeq: SessionSeq(99) },
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    // No floor matches the target, so the tail is empty but the note still emits.
    expect(textOf(msgs)).toContain('Continue seamlessly right after')
    await ctx.fiber.dispose()
  })

  it('keeps the inherited system and developer messages ahead of the roleplay prompt', async () => {
    const { ctx, session, store } = await boot('s-inherited')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    // Without a settlement the derived surface is the caller's base messages, so
    // another plugin's committed system contribution arrives through them.
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [createSystemMessage('另一插件的系统上下文')],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    expect(msgs[0]?.role).toBe('system')
    expect(textOf(msgs)).toContain('另一插件的系统上下文')
    await ctx.fiber.dispose()
  })

  it('opens the scene when nothing else produced a non-system message', async () => {
    const { ctx, session, store } = await boot('s-begin')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    expect(textOf(msgs)).toContain('[Begin the scene naturally.]')
    await ctx.fiber.dispose()
  })

  it('folds the event log when a settlement of kind append is given', async () => {
    const { ctx, session, store } = await boot('s-append')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '日志里的用户句' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [],
      settlement: { kind: 'append' },
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    // The append slice folds the committed log rather than the caller's base.
    expect(textOf(msgs)).toContain('日志里的用户句')
    await ctx.fiber.dispose()
  })

  it('returns the base messages unchanged when neither card nor scenario is bound', async () => {
    const { ctx, session, store } = await boot('s-unbound')
    const base = [createUserMessage({ content: [{ type: 'text', text: '原样' }], source: { kind: 'user' } })]
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: base,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    expect(msgs).toBe(base)
    await ctx.fiber.dispose()
  })
})

describe('assembleTavernMessages: tail blocks', () => {
  it('injects guides, posture, memories, and cast in the tail', async () => {
    const { ctx, session, store } = await boot('s-tail')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    session.append('tavern/guide-updated', {
      guides: [{ id: 'g', text: '保持克制', enabled: true, createdAt: 1 }],
      updatedAt: 1,
    })
    session.append('tavern/posture-updated', {
      targetSeq: SessionSeq(1), summary: 'Aria 站在窗边', characters: [], updatedAt: 2,
    })
    await store.upsertMemory(session.id, { kind: 'pinned', title: '旧伤', content: '左手有疤', pinned: true })
    await store.upsertCastMember(session.id, {
      name: '守钟人', roleSummary: '看守', speechStyle: '低沉',
      aliases: [], motivation: '', personality: '', appearance: '', outfit: '', relationships: '',
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '你好' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const text = textOf(await assembleTavernMessages({
      session,
      baseMessages: [],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    }))
    expect(text).toContain('保持克制')
    expect(text).toContain('Aria 站在窗边')
    expect(text).toContain('旧伤')
    expect(text).toContain('守钟人')
    await ctx.fiber.dispose()
  })

  it('omits the tail blocks a minimal prompt mode disables', async () => {
    const { ctx, session, store } = await boot('s-minimal')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    session.append('tavern/guide-updated', {
      guides: [{ id: 'g', text: '保持克制', enabled: true, createdAt: 1 }],
      updatedAt: 1,
    })
    session.append('tavern/posture-updated', {
      targetSeq: SessionSeq(1), summary: 'Aria 站在窗边', characters: [], updatedAt: 2,
    })
    session.append('tavern/settings-updated', { promptMode: 'minimal', updatedAt: 3 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '你好' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const text = textOf(await assembleTavernMessages({
      session,
      baseMessages: [],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    }))
    expect(text).not.toContain('保持克制')
    expect(text).not.toContain('Aria 站在窗边')
    await ctx.fiber.dispose()
  })

  it('reports the timed state and the macro mutations it produced', async () => {
    const { ctx, session, store } = await boot('s-callbacks')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    const base = [createUserMessage({
      content: [{ type: 'text', text: '{{.counter = 1}}' }],
      source: { kind: 'user' },
    })]

    const reported: TavernWorldTimedState[] = []
    const ops: MvuCommand[][] = []
    await assembleTavernMessages({
      session,
      baseMessages: base,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
      onTimedState: (state) => { reported.push(state) },
      onVarOps: (commit) => { ops.push([...commit.ops]) },
    })
    expect(reported).toHaveLength(1)
    // Only the newest turn collects mutations, so the assignment is reported once.
    expect(ops.flat()).toEqual([{ op: 'set', path: 'counter', value: 1 }])
    await ctx.fiber.dispose()
  })

  it('does not collect a mutation from an older turn', async () => {
    const { ctx, session, store } = await boot('s-older-turn')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    const base = [
      createUserMessage({ content: [{ type: 'text', text: '{{.old = 1}}' }], source: { kind: 'user' } }),
      createAssistantMessage({
        content: [{ type: 'text', text: '回复' }],
        source: { provider: 'm', model: 'm' },
      }),
      createUserMessage({ content: [{ type: 'text', text: '最新' }], source: { kind: 'user' } }),
    ]

    const ops: MvuCommand[][] = []
    await assembleTavernMessages({
      session,
      baseMessages: base,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
      onVarOps: (commit) => { ops.push([...commit.ops]) },
    })
    // A multi-step turn reassembles the same history, so an older message's
    // assignment must not apply again.
    expect(ops.flat()).toEqual([])
    await ctx.fiber.dispose()
  })

  it('inserts an at-depth World Info entry of each role into the history', async () => {
    const roles: Array<'system' | 'user' | 'assistant'> = ['system', 'user', 'assistant']
    for (const role of roles) {
      const { ctx, session, store } = await boot(`s-depth-${role}`)
      const card = await store.importCardBuffer(
        Buffer.from(JSON.stringify({
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: {
            name: 'Aria',
            first_mes: '开场',
            character_book: {
              entries: [{
                uid: 1, keys: ['你好'], content: `深处-${role}`, position: 4, depth: 1,
                role, constant: false, enabled: true,
              }],
            },
          },
        })),
        'aria.json',
      )
      session.append('tavern/card-bound', {
        cardId: card.cardId, cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
      })
      const base = [
        createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }),
        createAssistantMessage({
          content: [{ type: 'text', text: '回复' }],
          source: { provider: 'm', model: 'm' },
        }),
      ]
      const text = textOf(await assembleTavernMessages({
        session,
        baseMessages: base,
        assetStore: store,
        config: DEFAULT_TAVERN_CONFIG,
        scenario: null,
      }))
      expect(text, role).toContain(`深处-${role}`)
      await ctx.fiber.dispose()
    }
  })

  it('keeps at-depth World Info entries non-system even when the entry requests role system', async () => {
    const { ctx, session, store } = await boot('s-depth-role-guard')
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: 'Aria',
          first_mes: '开场',
          system_prompt: '核心演绎规则',
          character_book: {
            entries: [{
              uid: 1, keys: ['你好'], content: '深处系统条目', position: 4, depth: 1,
              role: 'system', constant: false, enabled: true,
            }],
          },
        },
      })),
      'aria.json',
    )
    const preset = await store.upsertPreset({
      name: 'Structured', mergeSystemMessages: true,
      prompts: [
        { identifier: 'main', name: 'Main', role: 'system', enabled: true, content: '主规则说明' },
        { identifier: 'chatHistory', name: 'History', role: 'system', enabled: true, marker: true, content: '' },
      ],
      promptOrder: ['main', 'chatHistory'],
    })
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })
    const base = [
      createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }),
      createAssistantMessage({ content: [{ type: 'text', text: '回复' }], source: { provider: 'm', model: 'm' } }),
    ]
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: base,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    expect(msgs[0]?.role).toBe('system')
    expect(msgs.filter(m => m.role === 'system')).toHaveLength(1)
    const text = textOf(msgs)
    expect(text).toContain('深处系统条目')
    // Depth 1 inserts one slot before the tail, so the guarded entry still lands
    // inside the conversation history rather than being folded into the leading system.
    const guardedIndex = msgs.findIndex(m => textOf([m]).includes('深处系统条目'))
    expect(msgs[guardedIndex]?.role).toBe('user')
    expect(guardedIndex).toBeGreaterThan(0)
    expect(guardedIndex).toBeLessThan(msgs.length - 1)
    await ctx.fiber.dispose()
  })

  it('drops an at-depth entry whose regex leaves nothing', async () => {
    const { ctx, session, store } = await boot('s-depth-empty')
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: 'Aria',
          first_mes: '开场',
          character_book: {
            entries: [{
              uid: 1, keys: ['你好'], content: '被规则清空', position: 4, depth: 1,
              role: 'system', constant: false, enabled: true,
            }],
          },
          extensions: {
            regex_scripts: [{
              scriptName: '清空', findRegex: '/[\\s\\S]*/', replaceString: '', placement: [1, 2],
            }],
          },
        },
      })),
      'aria.json',
    )
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    const base = [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })]
    const text = textOf(await assembleTavernMessages({
      session,
      baseMessages: base,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    }))
    expect(text).not.toContain('被规则清空')
    await ctx.fiber.dispose()
  })

  it('drops a prescreened World Info entry and keeps a constant one', async () => {
    const { ctx, session, store } = await boot('s-prescreen')
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: 'Aria',
          first_mes: '开场',
          character_book: {
            entries: [
              { uid: 1, keys: ['你好'], content: '被筛掉', constant: false, enabled: true },
              { uid: 2, keys: [], content: '常驻设定', constant: true, enabled: true },
            ],
          },
        },
      })),
      'aria.json',
    )
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    const base = [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })]

    const text = textOf(await assembleTavernMessages({
      session,
      baseMessages: base,
      assetStore: store,
      config: { ...DEFAULT_TAVERN_CONFIG, prescreenThreshold: 1 },
      scenario: null,
      prescreenWorldInfo: () => Promise.resolve(['2']),
    }))
    expect(text).not.toContain('被筛掉')
    expect(text).toContain('常驻设定')
    await ctx.fiber.dispose()
  })

  it('reads the timed state a previous turn logged', async () => {
    const { ctx, session, store } = await boot('s-timed')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    session.append('tavern/world-timed-state', { turn: 3, entries: {}, updatedAt: 3 })
    expect(resolveWorldTimedState(session.snapshotEvents())).toEqual({ turn: 3, entries: {} })
    await assembleTavernMessages({
      session,
      baseMessages: [],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    await ctx.fiber.dispose()
  })

  it('orders pinned memories first and caps the list', async () => {
    const { ctx, session, store } = await boot('s-memories')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    await store.upsertMemory(session.id, { kind: 'note', title: '普通一', content: '内容一', pinned: false })
    await store.upsertMemory(session.id, { kind: 'pinned', title: '置顶', content: '内容置顶', pinned: true })
    await store.upsertMemory(session.id, { kind: 'note', title: '普通二', content: '内容二', pinned: false })

    const text = textOf(await assembleTavernMessages({
      session,
      baseMessages: [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })],
      assetStore: store,
      config: { ...DEFAULT_TAVERN_CONFIG, memoryTopN: 2 },
      scenario: null,
    }))
    expect(text).toContain('置顶')
    // The cap keeps the pinned entry and the first ordinary one.
    expect(text).toContain('普通一')
    expect(text).not.toContain('普通二')
    // The pinned entry sorts ahead of the ordinary ones.
    expect(text.indexOf('置顶')).toBeLessThan(text.indexOf('普通一'))
    await ctx.fiber.dispose()
  })

  it('keeps every entry when the prescreen returns nothing usable', async () => {
    const { ctx, session, store } = await boot('s-prescreen-null')
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: 'Aria',
          first_mes: '开场',
          character_book: {
            entries: [{ uid: 1, keys: ['你好'], content: '保留设定', constant: false, enabled: true }],
          },
        },
      })),
      'aria.json',
    )
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    const base = [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })]

    for (const result of [null, []] as const) {
      const text = textOf(await assembleTavernMessages({
        session,
        baseMessages: base,
        assetStore: store,
        config: { ...DEFAULT_TAVERN_CONFIG, prescreenThreshold: 0 },
        scenario: null,
        prescreenWorldInfo: () => Promise.resolve(result),
      }))
      expect(text, JSON.stringify(result)).toContain('保留设定')
    }
    await ctx.fiber.dispose()
  })

  it('emits a preset segment of each role with its own message kind', async () => {
    const { ctx, session, store } = await boot('s-preset-roles')
    await store.upsertPreset({
      id: 'p-roles', name: 'Roles', sampling: {},
      promptOrder: ['sys', 'usr', 'ast', 'chatHistory', 'post-usr', 'post-ast'],
      prompts: [
        { identifier: 'sys', name: 'S', role: 'system', content: '系统段', enabled: true },
        { identifier: 'usr', name: 'U', role: 'user', content: '用户段', enabled: true },
        { identifier: 'ast', name: 'A', role: 'assistant', content: '助手段', enabled: true },
        { identifier: 'chatHistory', name: 'H', role: 'system', content: '', enabled: true },
        { identifier: 'post-usr', name: 'PU', role: 'user', content: '尾部用户段', enabled: true },
        { identifier: 'post-ast', name: 'PA', role: 'assistant', content: '尾部助手段', enabled: true },
      ],
      createdAt: 0, updatedAt: 0,
    })
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0, presetId: 'p-roles',
    })
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    const roles = msgs.map(m => m.role)
    expect(roles).toContain('user')
    expect(roles).toContain('assistant')
    const text = textOf(msgs)
    expect(text).toContain('系统段')
    expect(text).toContain('用户段')
    expect(text).toContain('助手段')
    // The post-history segments carry their own roles too.
    expect(text).toContain('尾部用户段')
    expect(text).toContain('尾部助手段')
    await ctx.fiber.dispose()
  })

  it('builds the script block from the card when no scenario names one', async () => {
    const { ctx, session, store } = await boot('s-script-card')
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({
        spec: 'chara_card_v2', spec_version: '2.0',
        data: { name: 'Aria', first_mes: '开场' },
      })),
      'aria.json',
    )
    await store.importScript({ title: '卡剧本', rawText: '第一幕\n\n第二幕', boundCardId: card.cardId })
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    const text = textOf(await assembleTavernMessages({
      session,
      baseMessages: [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    }))
    expect(text).toContain('第一幕')
    await ctx.fiber.dispose()
  })

  it('reads a preset scan depth and recursion flag when the preset declares them', async () => {
    const { ctx, session, store } = await boot('s-preset-wi')
    await store.upsertPreset({
      id: 'p-wi', name: 'WI', sampling: {},
      // The World Info marker is what carries the evaluated entries into the prompt.
      promptOrder: ['worldInfoBefore'],
      prompts: [{ identifier: 'worldInfoBefore', name: 'W', role: 'system', content: '', enabled: true, marker: true }],
      wiScanDepth: 1, wiRecursive: false,
      createdAt: 0, updatedAt: 0,
    })
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({
        spec: 'chara_card_v2', spec_version: '2.0',
        data: {
          name: 'Aria', first_mes: '开场',
          character_book: {
            entries: [
              { uid: 1, keys: ['旧'], content: '被深度排除', constant: false, enabled: true },
              { uid: 2, keys: ['你好'], content: '命中设定', constant: false, enabled: true },
            ],
          },
        },
      })),
      'aria.json',
    )
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0, presetId: 'p-wi',
    })
    const base = [
      createUserMessage({ content: [{ type: 'text', text: '旧' }], source: { kind: 'user' } }),
      createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }),
    ]
    const text = textOf(await assembleTavernMessages({
      session,
      baseMessages: base,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    }))
    // A scan depth of one reads only the newest message.
    expect(text).toContain('命中设定')
    expect(text).not.toContain('被深度排除')
    await ctx.fiber.dispose()
  })

  it('assembles a session bound only through a scenario', async () => {
    const { ctx, session, store } = await boot('s-scenario-only')
    await store.upsertScenario({
      workspaceId: 'ws-only', title: '仅剧本', synopsis: '剧本简介', directory: '/tmp/only',
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    const scenario = await store.getScenario('ws-only')
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario,
    })
    const text = textOf(msgs)
    // With no card binding the scenario supplies the character name and synopsis.
    expect(text).toContain('仅剧本')
    expect(text).toContain('剧本简介')
    await ctx.fiber.dispose()
  })

  it('skips a non-text content block when reading a message', async () => {
    const { ctx, session, store } = await boot('s-nontext')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    const base = [
      createUserMessage({
        content: [
          { type: 'text', text: '文字部分' },
          { type: 'file', attachment: { attachmentId: 'a' as never, name: 'x.txt', bytes: 1 } },
        ],
        source: { kind: 'user' },
      }),
    ]
    const text = textOf(await assembleTavernMessages({
      session,
      baseMessages: base,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    }))
    expect(text).toContain('文字部分')
    await ctx.fiber.dispose()
  })

  it('falls back to the config scan depth when the preset declares none', async () => {
    const { ctx, session, store } = await boot('s-preset-default')
    await store.upsertPreset({
      id: 'p-nawi', name: 'NoWI', sampling: {},
      promptOrder: ['worldInfoBefore'],
      prompts: [{ identifier: 'worldInfoBefore', name: 'W', role: 'system', content: '', enabled: true, marker: true }],
      createdAt: 0, updatedAt: 0,
    })
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({
        spec: 'chara_card_v2', spec_version: '2.0',
        data: {
          name: 'Aria', first_mes: '开场',
          character_book: {
            entries: [{ uid: 1, keys: ['你好'], content: '默认深度命中', constant: false, enabled: true }],
          },
        },
      })),
      'aria.json',
    )
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0, presetId: 'p-nawi',
    })
    const base = [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })]
    const text = textOf(await assembleTavernMessages({
      session,
      baseMessages: base,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    }))
    // The preset declares neither field, so the config default and `true` apply.
    expect(text).toContain('默认深度命中')
    await ctx.fiber.dispose()
  })

  it('uses the folded message as the draft when a swipe target is not a floor', async () => {
    const { ctx, session, store } = await boot('s-swipe-user')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    const user = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '用户句' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [],
      settlement: { kind: 'swipe', targetSeq: user.seq, swipeIndex: 0, guidance: '换个说法' },
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    // The target is not an assistant floor, so the type-checked fallback yields
    // nothing and the folded message itself supplies the draft text.
    expect(textOf(msgs)).toContain('[Current Draft to Revise]')
    expect(textOf(msgs)).toContain('用户句')
    await ctx.fiber.dispose()
  })

  it('omits harness runtime-context and time-context snapshots from the roleplay transcript', async () => {
    const { ctx, session, store } = await boot('s-harness-context')
    session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: [], initialGreetingIndex: 0,
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '你好' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const runtimeContext = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Current working directory: "C:\\stories".' }],
      source: {
        kind: 'runtime-context', form: 'snapshot',
        sections: [{ name: 'working-directory:current', text: 'Current working directory: "C:\\stories".' }],
      },
    }), { surfaceOp: 'append' })
    const timeContext = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: 2026-12-19T07:54:41+08:00.' }],
      source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text: 'Time sampled.' }] },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '欢迎。' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const msgs = await assembleTavernMessages({
      session,
      baseMessages: session.deriveMessages(),
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    const text = textOf(msgs)
    expect(text).toContain('欢迎。')
    expect(text).not.toContain('Current working directory')
    expect(text).not.toContain('Time sampled')
    // The snapshots remain durable session events even though roleplay skips them.
    expect(runtimeContext.seq).toBeGreaterThan(0)
    expect(timeContext.seq).toBeGreaterThan(runtimeContext.seq)
    await ctx.fiber.dispose()
  })

  it('merges leading consecutive system messages with XML tags when mergeSystemMessages is true', async () => {
    const { ctx, session, store } = await boot('s-merge-system')
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Lin',
      description: '人物外貌与背景',
      personality: '冷静谨慎',
      system_prompt: '核心演绎规则',
      first_mes: '你好',
    })))
    const preset = await store.upsertPreset({
      name: 'XML Merged',
      mergeSystemMessages: true,
      prompts: [
        { identifier: 'main', name: 'Main', role: 'system', enabled: true, content: '主规则说明' },
        { identifier: 'charDescription', name: 'Desc', role: 'system', enabled: true, marker: true, content: '' },
        { identifier: 'charPersonality', name: 'Pers', role: 'system', enabled: true, marker: true, content: '' },
        { identifier: 'chatHistory', name: 'History', role: 'system', enabled: true, marker: true, content: '' },
      ],
      promptOrder: ['main', 'charDescription', 'charPersonality', 'chatHistory'],
    })
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })
    const userMsg = createUserMessage({ content: [{ type: 'text', text: '打招呼' }], source: { kind: 'user' } })
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [createSystemMessage('前置继承上下文'), userMsg],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })

    expect(msgs[0]?.role).toBe('system')
    expect(msgs[1]?.role).toBe('user')
    const sysText = textOf([msgs[0]!])
    expect(sysText).toContain('前置继承上下文')
    expect(sysText).toContain('<card_system>\n核心演绎规则\n</card_system>')
    expect(sysText).toContain('<character_description>\n人物外貌与背景\n</character_description>')
    expect(sysText).toContain('<character_personality>\n冷静谨慎\n</character_personality>')
    expect(sysText).toContain('主规则说明')
    await ctx.fiber.dispose()
  })

  it('delivers the narrative damper and other tail instructions in a trailing user turn, never after the leading system', async () => {
    const { ctx, session, store } = await boot('s-tail-roles')
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Lin',
      description: '人物外貌与背景',
      personality: '冷静谨慎',
      system_prompt: '核心演绎规则',
      first_mes: '你好',
    })))
    const preset = await store.upsertPreset({
      name: 'Tail Roles',
      mergeSystemMessages: true,
      prompts: [
        { identifier: 'main', name: 'Main', role: 'system', enabled: true, content: '主规则说明' },
        { identifier: 'chatHistory', name: 'History', role: 'system', enabled: true, marker: true, content: '' },
        { identifier: 'tail', name: 'Tail', role: 'system', enabled: true, content: '尾部系统槽位' },
      ],
      promptOrder: ['main', 'chatHistory', 'tail'],
    })
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })
    // A short greeting scores the narrative damper, which used to be emitted as
    // a trailing system message. Gateways such as WorkBuddy/Tencent only accept
    // one leading system message and reject later system instructions upstream.
    const userMsg = createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })
    const msgs = await assembleTavernMessages({
      session,
      baseMessages: [userMsg],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })

    expect(msgs[0]?.role).toBe('system')
    expect(msgs.slice(1).every(m => m.role !== 'system')).toBe(true)
    const trailing = msgs[msgs.length - 1]!
    expect(trailing.role).toBe('user')
    const trailingText = textOf([trailing])
    expect(trailingText).toContain('Narrative Pacing Constraint')
    const tailSlots = textOf(msgs.slice(1))
    expect(tailSlots).toContain('尾部系统槽位')
    await ctx.fiber.dispose()
  })

  it('delivers regenerate and continue notes in a trailing user turn', async () => {
    const swipeBoot = await boot('s-swipe-tail-role')
    swipeBoot.session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    swipeBoot.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '第一句' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const swipeFloor = swipeBoot.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '回复正文' }],
        source: { provider: 'm', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    const swipeMsgs = await assembleTavernMessages({
      session: swipeBoot.session,
      baseMessages: [],
      settlement: { kind: 'swipe', targetSeq: swipeFloor.seq, swipeIndex: 1, guidance: '更冷静' },
      assetStore: swipeBoot.store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    expect(swipeMsgs[swipeMsgs.length - 1]?.role).toBe('user')
    expect(textOf([swipeMsgs[swipeMsgs.length - 1]!])).toContain('[Revision Guidance]')
    await swipeBoot.ctx.fiber.dispose()

    const continueBoot = await boot('s-continue-tail-role')
    continueBoot.session.append('tavern/card-bound', {
      cardId: 'missing', cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    continueBoot.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '第一句' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const continueFloor = continueBoot.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '回复正文' }],
        source: { provider: 'm', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    const continueMsgs = await assembleTavernMessages({
      session: continueBoot.session,
      baseMessages: [],
      settlement: { kind: 'continue', targetSeq: continueFloor.seq },
      assetStore: continueBoot.store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    expect(continueMsgs[continueMsgs.length - 1]?.role).toBe('user')
    expect(textOf([continueMsgs[continueMsgs.length - 1]!])).toContain('Continue seamlessly right after')
    await continueBoot.ctx.fiber.dispose()
  })

  it('produces a side-effect-free outbound prompt preview', async () => {
    const { ctx, session, store } = await boot('s-preview')
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Lin',
      description: '设定描述',
      first_mes: '开场',
      character_book: { entries: [{ uid: 'w1', keys: ['咖啡'], content: '咖啡馆背景', enabled: true }] },
    })))
    const preset = await store.upsertPreset({
      name: 'Preview Preset',
      mergeSystemMessages: true,
      sampling: { temperature: 0.7, maxTokens: 4096, reasoningEffort: 'low' },
    })
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '去咖啡馆吧' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const beforeCount = session.snapshotEvents().length
    const preview = await inspectTavernPromptAssembly({
      session,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      activeModel: { provider: 'mock', model: 'mock-1', reasoningEffort: 'high' },
    })
    expect(session.snapshotEvents().length).toBe(beforeCount)
    expect(preview.presetId).toBe(preset.id)
    expect(preview.mergeSystemMessages).toBe(true)
    expect(preview.provider).toBe('mock')
    expect(preview.sampling.reasoningEffort).toBe('low')
    expect(preview.sampling.maxTokens).toBe(4096)
    expect(preview.activatedWorldInfoIds).toContain('w1')
    expect(preview.breakdown.userProfileChars).toBe(0)
    expect(preview.breakdown.worldInfoChars).toBeGreaterThan(0)
    expect(preview.trailingSystemCount).toBe(0)
    expect(preview.damperTriggered).toBe(true)
    expect(preview.totalChars).toBeGreaterThan(0)
    await ctx.fiber.dispose()
  })

  it('simulates a short draft user message in inspectTavernPromptAssembly'
    + ' and reports damperTriggered with zero trailing systems', async () => {
    const { ctx, session, store } = await boot('s-preview-draft')
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Lin',
      description: '设定描述',
      first_mes: '开场',
    })))
    const preset = await store.upsertPreset({
      name: 'Non-Merged Preset',
      mergeSystemMessages: false,
      sampling: { temperature: 0.7, maxTokens: 4096 },
    })
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })

    const preview = await inspectTavernPromptAssembly({
      session,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      draftUserMessage: '你好',
    })
    expect(preview.trailingSystemCount).toBe(0)
    expect(preview.damperTriggered).toBe(true)
    await ctx.fiber.dispose()
  })
  it('includes preview text with configurable previewLimit truncation', async () => {
    const { ctx, session, store } = await boot('s-preview-text')
    const longText = '长设定段落。'.repeat(5000)
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Lin', description: longText, first_mes: '开场',
    })))
    const preset = await store.upsertPreset({ name: 'Preview Text Preset', mergeSystemMessages: false })
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })

    const defaultPreview = await inspectTavernPromptAssembly({
      session, assetStore: store, config: DEFAULT_TAVERN_CONFIG,
    })
    const described = defaultPreview.messages.find(m => m.preview?.includes('长设定段落'))
    expect(described?.preview?.length).toBe(20_000)
    expect(described?.chars).toBeGreaterThan(20_000)

    const fullPreview = await inspectTavernPromptAssembly({
      session, assetStore: store, config: DEFAULT_TAVERN_CONFIG, previewLimit: 0,
    })
    expect(fullPreview.messages.some(m => (m.preview?.length ?? 0) > 20_000)).toBe(true)

    const tinyPreview = await inspectTavernPromptAssembly({
      session, assetStore: store, config: DEFAULT_TAVERN_CONFIG, previewLimit: 50,
    })
    expect(tinyPreview.messages.every(m => (m.preview?.length ?? 0) <= 50)).toBe(true)
    await ctx.fiber.dispose()
  })

  it('keeps leading system prefix byte-identical when dynamic keyword World Info toggles on/off', async () => {
    const { ctx, session, store } = await boot('s-kv-prefix-wi')
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: '林绵绵',
        description: '常驻角色描写',
        first_mes: '开场白',
        character_book: {
          entries: [
            { uid: 1, keys: [], content: '常驻世界规则', constant: true, enabled: true, position: 'after_char' },
            { uid: 2, keys: ['青铜星盘'], content: '动态触发的星盘秘辛', constant: false, enabled: true, position: 'after_char' },
          ],
        },
      },
    })), 'lin.json')
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: ['开场白'], initialGreetingIndex: 0,
    })

    const turn1 = await assembleTavernMessages({
      session,
      baseMessages: [createUserMessage({ content: [{ type: 'text', text: '今天天气不错' }], source: { kind: 'user' } })],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    const turn2 = await assembleTavernMessages({
      session,
      baseMessages: [
        createUserMessage({ content: [{ type: 'text', text: '今天天气不错' }], source: { kind: 'user' } }),
        createUserMessage({ content: [{ type: 'text', text: '我拿出了青铜星盘' }], source: { kind: 'user' } }),
      ],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })

    const sys1 = textOf([turn1[0]!])
    const sys2 = textOf([turn2[0]!])
    // Leading system message stays byte-for-byte identical so KV prompt cache never invalidates
    expect(sys1).toBe(sys2)
    expect(sys1).toContain('常驻世界规则')
    expect(sys2).not.toContain('动态触发的星盘秘辛')
    // Dynamic keyword lore is cleanly injected in the tail incremental block
    expect(textOf(turn2)).toContain('[Triggered World Info (Dynamic Lore)]')
    expect(textOf(turn2)).toContain('动态触发的星盘秘辛')
    await ctx.fiber.dispose()
  })
})
