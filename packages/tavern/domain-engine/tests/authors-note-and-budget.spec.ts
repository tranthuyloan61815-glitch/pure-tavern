import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { ConfigSchema } from '../src/config.ts'
import { executeSlashCommand } from '../src/macro-slash.ts'
import { assembleTavernMessages, inspectTavernPromptAssembly } from '../src/prompt-assembler.ts'

describe('Author\'s Note & Context Budget integration (N1)', () => {
  let dir = ''
  let store: TavernAssetStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tavern-n1-'))
    store = new TavernAssetStore(dir)
    await store.ensureReady()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('persists Author\'s Note and Context Budget via TavernAssetStore with bounds clamping', async () => {
    const sid = 'sess-n1-store'
    expect(await store.getSessionConfig(sid)).toBeNull()
    const saved = await store.updateSessionConfig(sid, {
      authorsNote: { content: 'Keep tension sharp for {{char}}.', enabled: true, depth: 2, interval: 1, role: 'system', position: 'in_chat' },
      contextBudget: { maxContextTokens: 2048, reserveResponseTokens: 256, worldInfoBudgetRatio: 0.3, memoryBudgetRatio: 0.15, trimStrategy: 'keep_greeting_and_tail' },
    })
    expect(saved.authorsNote?.content).toContain('{{char}}')
    expect(saved.authorsNote?.depth).toBe(2)
    expect(saved.contextBudget?.maxContextTokens).toBe(2048)

    const loaded = await store.getSessionConfig(sid)
    expect(loaded?.authorsNote?.enabled).toBe(true)
    expect(loaded?.contextBudget?.trimStrategy).toBe('keep_greeting_and_tail')
  })

  it('parses /an slash commands for content, depth, interval, role, on, off, and clear', () => {
    const r1 = executeSlashCommand('/an Focus on rain and lantern light.')
    expect(r1.handled).toBe(true)
    expect(r1.authorsNotePatch).toEqual({ content: 'Focus on rain and lantern light.', enabled: true })

    const r2 = executeSlashCommand('/an depth=2 | /an interval=3 | /an role=user')
    expect(r2.authorsNotePatch).toEqual({ depth: 2, interval: 3, role: 'user' })

    const r3 = executeSlashCommand('/an off')
    expect(r3.authorsNotePatch).toEqual({ enabled: false })

    const r4 = executeSlashCommand('/an clear')
    expect(r4.authorsNotePatch).toEqual({ content: '', enabled: false })
  })

  it('injects Author\'s Note without trailing system role and trims history/WI under tight token budget', async () => {
    const cardJson = JSON.stringify({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Lin',
        description: 'A lantern keeper in the misty alley.',
        personality: 'Quiet and observant.',
        scenario: 'Midnight market.',
        first_mes: 'Welcome to the lantern stall, {{user}}.',
        mes_example: '',
        system_prompt: 'Stay in character.',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: [],
        creator: 'tester',
        character_version: '1.0',
      },
    })
    const card = await store.importCardBuffer(Buffer.from(cardJson), 'lin.json')
    await store.upsertWorldBook({
      id: 'wb-budget',
      name: 'Budget Lore',
      enabled: true,
      entries: [
        {
          id: 'wi-const',
          comment: 'Core Rule',
          keys: [],
          secondaryKeys: [],
          content: 'Core world constant fact.',
          enabled: true,
          constant: true,
          selective: false,
          selectiveLogic: 0,
          order: 100,
          depth: 4,
          position: 'before_char',
          role: 'system',
          probability: 100,
        },
        {
          id: 'wi-huge',
          comment: 'Huge Lore',
          keys: ['lantern'],
          secondaryKeys: [],
          content: 'Massive historical encyclopedia entry about lanterns. '.repeat(120),
          enabled: true,
          constant: false,
          selective: false,
          selectiveLogic: 0,
          order: 10,
          depth: 4,
          position: 'after_char',
          role: 'system',
          probability: 100,
        },
      ],
    })

    const session = Session.create(SessionId('sess-n1-assemble'))
    session.append('tavern/card-bound', {
      cardId: card.cardId,
      cardRevisionId: card.cardRevisionId,
      cardName: card.name,
      greetings: [...card.greetings],
      initialGreetingIndex: 0,
    })
    const baseMessages: Message[] = [
      createAssistantMessage({ content: [{ type: 'text', text: 'Greeting: Welcome to the lantern stall.' }], source: { provider: 'tavern', model: 'greeting' } }),
    ]
    for (let i = 1; i <= 10; i++) {
      const uMsg = createUserMessage({ content: [{ type: 'text', text: `User turn ${String(i)}: asking about the lantern in detail. ${'word '.repeat(35)}` }], source: { kind: 'user' } })
      const aMsg = createAssistantMessage({ content: [{ type: 'text', text: `Assistant turn ${String(i)}: describing the glowing lantern carefully. ${'prose '.repeat(35)}` }], source: { provider: 'mock', model: 'm' } })
      session.append('user/message', uMsg, { surfaceOp: 'append' })
      session.append('assistant/message', { turn: i, step: 0, message: aMsg, stream: [] }, { surfaceOp: 'append' })
      baseMessages.push(uMsg, aMsg)
    }

    await store.updateSessionConfig(session.id, {
      authorsNote: {
        content: 'Keep {{char}} speaking softly to {{user}}.',
        enabled: true,
        depth: 2,
        interval: 1,
        role: 'system',
        position: 'in_chat',
      },
      contextBudget: {
        maxContextTokens: 600,
        reserveResponseTokens: 100,
        worldInfoBudgetRatio: 0.15,
        memoryBudgetRatio: 0.1,
        trimStrategy: 'keep_greeting_and_tail',
      },
    })

    const assembled = await assembleTavernMessages({
      session,
      baseMessages,
      assetStore: store,
      config: ConfigSchema({}),
    })
    // Invariant: trailingSystemCount === 0 even though Author's Note role is 'system'
    expect(assembled.slice(1).filter(m => m.role === 'system')).toHaveLength(0)
    const allText = assembled.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')
    expect(allText).toContain('[Author\'s Note]')
    expect(allText).toContain('Keep Lin speaking softly to')

    const preview = await inspectTavernPromptAssembly({
      session,
      assetStore: store,
      config: ConfigSchema({}),
    })
    expect(preview.trailingSystemCount).toBe(0)
    expect(preview.authorsNoteInjected).toBe(true)
    expect(preview.budgetSummary).toBeDefined()
    expect(preview.budgetSummary?.trimmedFloorsCount).toBeGreaterThan(0)
    expect(preview.budgetSummary?.droppedWorldInfoIds).toContain('wi-huge')
    expect(preview.activatedWorldInfoIds).toContain('wi-const')
  })
})
