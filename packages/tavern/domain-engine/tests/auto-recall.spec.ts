import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { ConfigSchema } from '../src/config.ts'
import { clearBm25IndexCache } from '../src/history-bm25.ts'
import { buildTavernHistoryRecallTools } from '../src/history-recall-tools.ts'
import { assembleTavernMessages, inspectTavernPromptAssembly } from '../src/prompt-assembler.ts'

describe('BM25 recall tools & automatic RAG-lite floor recall (N2)', () => {
  let dir = ''
  let store: TavernAssetStore

  beforeEach(async () => {
    clearBm25IndexCache()
    dir = await mkdtemp(join(tmpdir(), 'tavern-n2-'))
    store = new TavernAssetStore(dir)
    await store.ensureReady()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('auto-recalls relevant older floors via BM25 when autoRecallRelevantFloors is enabled', async () => {
    const cardJson = JSON.stringify({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Su',
        description: 'Archivist',
        personality: 'Sharp',
        scenario: 'Old library',
        first_mes: 'Welcome.',
        mes_example: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: [],
        creator: 'tester',
        character_version: '1.0',
      },
    })
    const card = await store.importCardBuffer(Buffer.from(cardJson), 'su.json')
    const session = Session.create(SessionId('sess-n2-rag'))
    session.append('tavern/card-bound', {
      cardId: card.cardId,
      cardRevisionId: card.cardRevisionId,
      cardName: card.name,
      greetings: [...card.greetings],
      initialGreetingIndex: 0,
    })

    const turns: Array<[string, string]> = [
      ['我们在青铜地窖里发现了一把刻着血月符文的银钥匙。', '苏轻声记下血月银钥匙的纹路，说它能打开钟楼密道。'],
      ['今天集市上人很多，我们买了热汤和面包。', '热汤冒着白气，两人安静地吃完晚饭。'],
      ['走廊里传来钟摆的滴答声。', '风吹过窗棂，雨点打在石阶上。'],
      ['我们在旅馆大厅休息了一会儿。', '炉火微微跳动，夜色渐深。'],
      ['现在回到钟楼前，该怎么打开那扇密道铁门？', '我想起血月银钥匙的事，翻找随身行囊。'],
    ]
    const baseMessages: Message[] = []
    for (const [u, a] of turns) {
      const um = createUserMessage({ content: [{ type: 'text', text: u }], source: { kind: 'user' } })
      const am = createAssistantMessage({ content: [{ type: 'text', text: a }], source: { provider: 'm', model: 'm' } })
      session.append('user/message', um, { surfaceOp: 'append' })
      session.append('assistant/message', { turn: 1, step: 0, message: am, stream: [] }, { surfaceOp: 'append' })
      baseMessages.push(um, am)
    }

    // Off by default
    const offPreview = await inspectTavernPromptAssembly({ session, assetStore: store, config: ConfigSchema({}) })
    expect(offPreview.recalledFloorNumbers).toBeUndefined()

    // Enable auto-recall
    await store.updateSessionConfig(session.id, { autoRecallRelevantFloors: true, autoRecallTopK: 2 })
    const assembled = await assembleTavernMessages({
      session,
      baseMessages,
      assetStore: store,
      config: ConfigSchema({}),
    })
    const combined = assembled.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')
    expect(combined).toContain('[Auto-Recalled Earlier Story Context (BM25)]')
    expect(combined).toContain('血月')
    expect(assembled.slice(1).filter(m => m.role === 'system')).toHaveLength(0)

    const onPreview = await inspectTavernPromptAssembly({ session, assetStore: store, config: ConfigSchema({}) })
    expect(onPreview.recalledFloorNumbers).toBeDefined()
    expect(onPreview.recalledFloorNumbers?.some(f => f <= 2)).toBe(true)
  })

  it('queries MVU state commit history via tavern_query_state_history', async () => {
    const session = Session.create(SessionId('sess-n2-state'))
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'First move' }], source: { kind: 'user' } })
    session.append('user/message', u1, { surfaceOp: 'append' })
    session.append('tavern/state-committed', {
      targetSeq: SessionSeq(1),
      variables: { hp: 90, mood: 'calm' },
      summary: 'Took minor scratch',
      changes: [{ kind: 'change', path: '$.hp', before: 100, after: 90 }],
    })
    const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'Healed up' }], source: { provider: 'm', model: 'm' } })
    session.append('assistant/message', { turn: 1, step: 0, message: a1, stream: [] }, { surfaceOp: 'append' })
    session.append('tavern/state-committed', {
      targetSeq: SessionSeq(3),
      variables: { hp: 100, mood: 'relieved' },
      summary: 'Recovered full health',
      changes: [{ kind: 'change', path: '$.hp', before: 90, after: 100 }],
    })

    const fakeCtx = {
      get: (name: string) => name === 'sessions'
        ? { get: (id: SessionId) => id === session.id ? session : undefined }
        : undefined,
    }
    const tools = buildTavernHistoryRecallTools(fakeCtx as never)
    const stateTool = tools.find(t => t.name === 'tavern_query_state_history')
    expect(stateTool).toBeDefined()
    const raw = await stateTool!.execute(
      { path: '$.hp', limit: 5 },
      { agent: { id: session.id }, signal: new AbortController().signal } as never,
    )
    const parsed = JSON.parse(String(raw)) as { totalCommits: number; entries: Array<{ value?: unknown; summary: string }> }
    expect(parsed.totalCommits).toBe(2)
    expect(parsed.entries[0]?.value).toBe(100)
    expect(parsed.entries[1]?.value).toBe(90)
  })
})
