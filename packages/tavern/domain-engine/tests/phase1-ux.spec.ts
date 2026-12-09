import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema, DEFAULT_TAVERN_CONFIG } from '../src/config.ts'
import {
  assembleTavernMessages,
  resolveSessionGuides,
  resolveSessionUserName,
  resolveWorldTimedState,
} from '../src/prompt-assembler.ts'
import type { MvuCommand, TavernWorldTimedState } from '../src/types.ts'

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
        config: DEFAULT_TAVERN_CONFIG,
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
        config: DEFAULT_TAVERN_CONFIG,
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
        config: DEFAULT_TAVERN_CONFIG,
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
        config: DEFAULT_TAVERN_CONFIG,
        scenario: null,
      })
      const joined2 = msg2.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')
      expect(joined2).not.toContain('Alice 靠在窗边')
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps committed system messages from the base request in a roleplay assembly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-p1-system-'))
    const { ctx, session } = await createTestSession('s-inherited-system')
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      session.append('tavern/card-bound', {
        cardId: 'missing-card',
        cardName: 'Alice',
        greetings: ['Welcome'],
        initialGreetingIndex: 0,
      })

      const msgs = await assembleTavernMessages({
        session,
        baseMessages: [
          createSystemMessage('Another plugin requires terse answers.'),
          createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }),
        ],
        assetStore: store,
        config: DEFAULT_TAVERN_CONFIG,
        scenario: null,
      })
      const joined = msgs.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')
      expect(joined).toContain('Another plugin requires terse answers.')
      // The inherited context precedes the roleplay prompt.
      expect(msgs[0]?.role).toBe('system')
      expect(msgs.some(m => m.role === 'user')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('omits the card system_prompt in minimal mode while keeping inherited log context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-p1-minimal-sp-'))
    const { ctx, session } = await createTestSession('s-minimal-system-prompt')
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: 'Alice',
          first_mes: 'Welcome',
          system_prompt: 'CARD_SYSTEM_PROMPT_MARKER',
        },
      })), 'alice.json')
      session.append('tavern/card-bound', {
        cardId: card.cardId,
        cardName: 'Alice',
        greetings: ['Welcome'],
        initialGreetingIndex: 0,
      })

      const full = await assembleTavernMessages({
        session,
        baseMessages: [createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } })],
        assetStore: store,
        config: DEFAULT_TAVERN_CONFIG,
        scenario: null,
      })
      expect(full.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n'))
        .toContain('CARD_SYSTEM_PROMPT_MARKER')

      session.append('tavern/settings-updated', { promptMode: 'minimal', updatedAt: 9 })
      const minimal = await assembleTavernMessages({
        session,
        baseMessages: [
          createSystemMessage('Inherited standing context.'),
          createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }),
        ],
        assetStore: store,
        config: DEFAULT_TAVERN_CONFIG,
        scenario: null,
      })
      const joined = minimal.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')
      expect(joined).not.toContain('CARD_SYSTEM_PROMPT_MARKER')
      // Minimal mode still carries committed conversation context.
      expect(joined).toContain('Inherited standing context.')
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves World Info timed state from the log and reports the next state for logging', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-timed-'))
    const { ctx, session } = await createTestSession('s-timed')
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      await store.upsertWorldBook({
        id: 'sticky-book',
        name: 'Sticky',
        enabled: true,
        entries: [{
          id: 'e1',
          comment: 'Sticky entry',
          keys: ['lantern'],
          secondaryKeys: [],
          content: 'The lantern remembers.',
          enabled: true,
          constant: false,
          selective: false,
          selectiveLogic: 0,
          order: 100,
          depth: 4,
          position: 'before_char',
          role: 'system',
          probability: 100,
          sticky: 2,
        }],
      })
      session.append('tavern/card-bound', {
        cardId: 'card-1',
        cardName: 'Aria',
        greetings: ['Hello.'],
        initialGreetingIndex: 0,
        worldInfoIds: ['sticky-book'],
      })

      expect(resolveWorldTimedState(session.snapshotEvents())).toBeUndefined()

      let reported: TavernWorldTimedState | undefined
      const base = [createUserMessage({ content: [{ type: 'text', text: 'lantern' }], source: { kind: 'user' } })]
      await assembleTavernMessages({
        session,
        baseMessages: base,
        assetStore: store,
        config: DEFAULT_TAVERN_CONFIG,
        scenario: null,
        onTimedState: (state) => { reported = state },
      })
      expect(reported?.entries['e1']).toBeDefined()

      // Once logged, a fresh assembly resolves the same windows from the log
      // rather than from process memory.
      session.append('tavern/world-timed-state', {
        turn: reported!.turn,
        entries: { ...reported!.entries },
        updatedAt: Date.now(),
      })
      expect(resolveWorldTimedState(session.snapshotEvents())).toEqual(reported)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves plugin config to the documented defaults and accepts overrides', () => {
    expect(ConfigSchema({})).toEqual(DEFAULT_TAVERN_CONFIG)
    const overridden = ConfigSchema({ settlementWaitMs: 250, prescreenThreshold: 3 })
    expect(overridden.settlementWaitMs).toBe(250)
    expect(overridden.prescreenThreshold).toBe(3)
    // Untouched fields keep their defaults.
    expect(overridden.prescreenTimeoutMs).toBe(DEFAULT_TAVERN_CONFIG.prescreenTimeoutMs)
  })

  it('reports macro variable assignments instead of editing the derived snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-p1-varops-'))
    const { ctx, session } = await createTestSession('s-varops')
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      session.append('tavern/card-bound', {
        cardId: 'missing-card',
        cardName: 'Alice',
        greetings: ['Welcome'],
        initialGreetingIndex: 0,
      })

      const reported: MvuCommand[][] = []
      await assembleTavernMessages({
        session,
        baseMessages: [createUserMessage({
          content: [{ type: 'text', text: '{{.counter++}} and {{.flag = on}}' }],
          source: { kind: 'user' },
        })],
        assetStore: store,
        config: DEFAULT_TAVERN_CONFIG,
        scenario: null,
        onVarOps: (commit) => {
          reported.push(commit.ops.map(op => ({ op: op.op, path: op.path, value: op.value })))
          // The commit carries the state the prompt was built from, so the caller
          // never re-reads a log that may have moved on.
          expect(commit.events.length).toBeGreaterThan(0)
          expect(Array.isArray(commit.mergedWorldEntries)).toBe(true)
        },
      })

      expect(reported).toHaveLength(1)
      expect(reported[0]).toEqual([
        { op: 'set', path: 'counter', value: 1 },
        { op: 'set', path: 'flag', value: 'on' },
      ])
      // The prompt still shows the macro's output, and no session event was written
      // by the assembler itself; the caller owns the commit.
      expect(session.snapshotEvents().some(e => e.type === 'tavern/state-committed')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves a macro assignment in an untaken branch unexecuted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-p1-lazy-'))
    const { ctx, session } = await createTestSession('s-lazy')
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      session.append('tavern/card-bound', {
        cardId: 'missing-card',
        cardName: 'Alice',
        greetings: ['Welcome'],
        initialGreetingIndex: 0,
      })

      const reported: MvuCommand[][] = []
      await assembleTavernMessages({
        session,
        baseMessages: [createUserMessage({
          content: [{ type: 'text', text: '{{if .off}}{{.counter++}}{{else}}safe{{/if}}' }],
          source: { kind: 'user' },
        })],
        assetStore: store,
        config: DEFAULT_TAVERN_CONFIG,
        scenario: null,
        onVarOps: (commit) => {
          reported.push(commit.ops.map(op => ({ op: op.op, path: op.path, value: op.value })))
        },
      })

      expect(reported).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
