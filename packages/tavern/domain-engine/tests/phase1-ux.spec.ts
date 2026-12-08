import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assembleTavernMessages,
  resolveSessionGuides,
  resolveSessionUserName,
} from '../src/prompt-assembler.ts'

async function createTestSession(id: string) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId(id))
  return { ctx, session }
}

describe('Phase 1 Tavern UX helpers', () => {
  it('resolves dynamic player name from card-bound and player-updated events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-p1n-'))
    const { ctx, session } = await createTestSession('s-name')
    try {
      expect(resolveSessionUserName(session.snapshotEvents())).toBe('Traveler')

      session.append('tavern/card-bound', {
        cardId: 'card-1',
        cardName: 'Lin',
        greetings: ['Hello'],
        initialGreetingIndex: 0,
        userName: '林见深',
      })
      expect(resolveSessionUserName(session.snapshotEvents())).toBe('林见深')

      session.append('tavern/player-updated', {
        userName: '沈砚',
        updatedAt: Date.now(),
      })
      expect(resolveSessionUserName(session.snapshotEvents())).toBe('沈砚')
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('tracks enabled and disabled ongoing guides across updates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-p1g-'))
    const { ctx, session } = await createTestSession('s-guide')
    try {
      session.append('tavern/guide-updated', {
        guides: [
          { id: 'g1', text: '少写旁白，多写对话', enabled: true, createdAt: 1 },
          { id: 'g2', text: '暂停生效的规则', enabled: false, createdAt: 2 },
        ],
        updatedAt: 3,
      })
      expect(resolveSessionGuides(session.snapshotEvents(), true)).toHaveLength(1)
      expect(resolveSessionGuides(session.snapshotEvents(), false)).toHaveLength(2)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('injects active guides and revision guidance draft into assembled prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-p1-'))
    const { ctx, session } = await createTestSession('s-asm')
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      session.append('tavern/card-bound', {
        cardId: 'missing-card',
        cardName: 'Alice',
        greetings: ['Welcome, {{user}}.'],
        initialGreetingIndex: 0,
        userName: 'Alex',
      })
      session.append('tavern/guide-updated', {
        guides: [{ id: 'g1', text: '保持冷峻克制文风', enabled: true, createdAt: 1 }],
        updatedAt: 2,
      })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Hi' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const floor = session.append('assistant/message', {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Old verbose draft.' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      }, { surfaceOp: 'append' })

      const msgs = await assembleTavernMessages({
        session,
        baseMessages: [],
        settlement: { kind: 'swipe', targetSeq: floor.seq, swipeIndex: 1, guidance: '减少环境描写' },
        assetStore: store,
        timedStates: new Map(),
        scenario: null,
      })
      const joined = msgs.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')
      expect(joined).toContain('保持冷峻克制文风')
      expect(joined).toContain('Old verbose draft.')
      expect(joined).toContain('减少环境描写')
      expect(msgs.some(m => m.role === 'user')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps at least one non-system message when regenerating a first-floor greeting with empty prefix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-p1-empty-'))
    const { ctx, session } = await createTestSession('s-empty-swipe')
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      session.append('tavern/card-bound', {
        cardId: 'missing-card',
        cardName: 'Alice',
        greetings: ['Opening v1'],
        initialGreetingIndex: 0,
      })
      const greeting = session.append('tavern/greeting', {
        cardId: 'missing-card',
        cardName: 'Alice',
        greetingIndex: 0,
        greetingTotal: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Opening v1' }],
          source: { provider: 'tavern', model: 'greeting' },
        }),
      }, { surfaceOp: 'append' })
      const msgs = await assembleTavernMessages({
        session,
        baseMessages: [],
        settlement: { kind: 'swipe', targetSeq: greeting.seq, swipeIndex: 1 },
        assetStore: store,
        timedStates: new Map(),
        scenario: null,
      })
      expect(msgs.some(m => m.role !== 'system')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('respects promptMode minimal and granular injectGuides/injectPosture toggles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-p1-mode-'))
    const { ctx, session } = await createTestSession('s-mode')
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      session.append('tavern/card-bound', {
        cardId: 'missing-card',
        cardName: 'Alice',
        greetings: ['Welcome'],
        initialGreetingIndex: 0,
      })
      session.append('tavern/guide-updated', {
        guides: [{ id: 'g1', text: '禁止使用现代俚语', enabled: true, createdAt: 1 }],
        updatedAt: 2,
      })
      session.append('tavern/posture-updated', {
        targetSeq: SessionSeq(1),
        summary: 'Alice 靠在窗边',
        characters: [{ name: 'Alice', posture: '靠在窗边' }],
        updatedAt: 3,
      })
      session.append('tavern/settings-updated', {
        promptMode: 'full',
        injectGuides: false,
        injectPosture: true,
        updatedAt: 4,
      })
      const msg1 = await assembleTavernMessages({
        session,
        baseMessages: [createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } })],
        assetStore: store,
        timedStates: new Map(),
        scenario: null,
      })
      const joined1 = msg1.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')
      expect(joined1).not.toContain('禁止使用现代俚语')
      expect(joined1).toContain('Alice 靠在窗边')

      session.append('tavern/settings-updated', {
        promptMode: 'minimal',
        updatedAt: 5,
      })
      const msg2 = await assembleTavernMessages({
        session,
        baseMessages: [createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } })],
        assetStore: store,
        timedStates: new Map(),
        scenario: null,
      })
      const joined2 = msg2.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')
      expect(joined2).not.toContain('Alice 靠在窗边')
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
