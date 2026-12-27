import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { ConfigSchema } from '../src/config.ts'
import { selectNextGroupSpeaker } from '../src/group-chat.ts'
import { executeSlashCommand } from '../src/macro-slash.ts'
import { assembleTavernMessages, inspectTavernPromptAssembly } from '../src/prompt-assembler.ts'

function cardJson(name: string, personality: string): Buffer {
  return Buffer.from(JSON.stringify({
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name,
      description: `${name} description`,
      personality,
      scenario: 'Tavern hall',
      first_mes: `Hello from ${name}.`,
      mes_example: '',
      system_prompt: '',
      post_history_instructions: '',
      alternate_greetings: [],
      tags: [],
      creator: 'tester',
      character_version: '1.0',
    },
  }))
}

describe('Group Cast Room integration & slash commands (N3)', () => {
  let dir = ''
  let store: TavernAssetStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tavern-n3-'))
    store = new TavernAssetStore(dir)
    await store.ensureReady()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('cycles 3-member round_robin accurately when allowSelfResponse is false', async () => {
    const a = await store.importCardBuffer(cardJson('Alice', 'Calm'), 'a.json')
    const b = await store.importCardBuffer(cardJson('Bob', 'Bold'), 'b.json')
    const c = await store.importCardBuffer(cardJson('Clara', 'Sharp'), 'c.json')
    const res = selectNextGroupSpeaker({
      config: {
        sessionId: 's1',
        enabled: true,
        memberCardIds: [a.cardId, b.cardId, c.cardId],
        strategy: 'round_robin',
        talkativenessByCardId: {},
        mutedCardIds: [],
        allowSelfResponse: false,
        lastSpeakerCardId: b.cardId,
        updatedAt: 1,
      },
      cards: [a, b, c],
      latestUserText: 'Next!',
    })
    expect(res.speakerCardId).toBe(c.cardId)
    expect(res.reason).toBe('round_robin')
  })

  it('parses /speak, /mute, and /unmute slash commands', () => {
    expect(executeSlashCommand('/speak Clara').groupAction).toEqual({ kind: 'speak', target: 'Clara' })
    expect(executeSlashCommand('/mute Bob').groupAction).toEqual({ kind: 'mute', target: 'Bob' })
    expect(executeSlashCommand('/unmute Bob').groupAction).toEqual({ kind: 'unmute', target: 'Bob' })
  })

  it('routes prompt assembly to the selected group speaker and injects group cast block', async () => {
    const alice = await store.importCardBuffer(cardJson('Alice', 'Warm innkeeper'), 'alice.json')
    const clara = await store.importCardBuffer(cardJson('Clara', 'Silver-tongued bard'), 'clara.json')
    const session = Session.create(SessionId('sess-n3-group'))
    session.append('tavern/card-bound', {
      cardId: alice.cardId,
      cardRevisionId: alice.cardRevisionId,
      cardName: alice.name,
      greetings: [...alice.greetings],
      initialGreetingIndex: 0,
    })
    const u1 = createUserMessage({ content: [{ type: 'text', text: '@Clara play a tune for us!' }], source: { kind: 'user' } })
    session.append('user/message', u1, { surfaceOp: 'append' })

    await store.updateSessionConfig(session.id, {
      groupConfig: {
        enabled: true,
        memberCardIds: [alice.cardId, clara.cardId],
        strategy: 'natural',
        allowSelfResponse: false,
      },
    })

    const assembled = await assembleTavernMessages({
      session,
      baseMessages: [u1],
      assetStore: store,
      config: ConfigSchema({}),
    })
    expect(assembled.slice(1).filter(m => m.role === 'system')).toHaveLength(0)
    const combined = assembled.map(m => m.content.map(x => x.type === 'text' ? x.text : '').join('')).join('\n')
    expect(combined).toContain('[Group Scene Cast & Active Speaker]')
    expect(combined).toContain('Clara')
    expect(combined).toContain('Silver-tongued bard')

    const preview = await inspectTavernPromptAssembly({ session, assetStore: store, config: ConfigSchema({}) })
    expect(preview.groupSpeakerCardId).toBe(clara.cardId)
    expect(preview.groupSpeakerName).toBe('Clara')
  })

  it('expands {{char}} in Authors Note to active group speaker and notifies onGroupSpeakerSelected', async () => {
    const alice = await store.importCardBuffer(cardJson('Alice', 'Warm innkeeper'), 'alice.json')
    const clara = await store.importCardBuffer(cardJson('Clara', 'Silver-tongued bard'), 'clara.json')
    const session = Session.create(SessionId('sess-n3-an-callback'))
    session.append('tavern/card-bound', {
      cardId: alice.cardId,
      cardRevisionId: alice.cardRevisionId,
      cardName: alice.name,
      greetings: [...alice.greetings],
      initialGreetingIndex: 0,
    })
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'Continue the evening.' }], source: { kind: 'user' } })
    session.append('user/message', u1, { surfaceOp: 'append' })

    await store.updateSessionConfig(session.id, {
      authorsNote: { content: 'Focus on {{char}} reaction.', enabled: true, depth: 0, interval: 1, position: 'in_chat' },
      groupConfig: {
        enabled: true,
        memberCardIds: [alice.cardId, clara.cardId],
        strategy: 'round_robin',
        nextSpeakerCardId: clara.cardId,
      },
    })

    const selections: Array<{ speakerCardId: string; usedManualOverride: boolean }> = []
    const assembled = await assembleTavernMessages({
      session,
      baseMessages: [u1],
      assetStore: store,
      config: ConfigSchema({}),
      onGroupSpeakerSelected: (sel) => { selections.push(sel) },
    })
    expect(assembled.slice(1).filter(m => m.role === 'system')).toHaveLength(0)
    const combined = assembled.map(m => m.content.map(x => x.type === 'text' ? x.text : '').join('')).join('\n')
    expect(combined).toContain('Focus on Clara reaction.')
    expect(selections).toEqual([{ speakerCardId: clara.cardId, usedManualOverride: true }])
  })
})
