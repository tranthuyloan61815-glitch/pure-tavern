import { describe, expect, it } from 'vitest'
import type { TavernCardData, TavernCardRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import {
  buildGroupCastPromptBlock,
  createDefaultGroupConfig,
  normalizeGroupConfig,
  selectNextGroupSpeaker,
  type TavernGroupConfig,
} from '../src/group-chat.ts'

function cardData(overrides: Partial<TavernCardData> = {}): TavernCardData {
  return {
    name: '',
    description: '',
    personality: '',
    scenario: '',
    first_mes: '',
    mes_example: '',
    creator_notes: '',
    system_prompt: '',
    post_history_instructions: '',
    alternate_greetings: [],
    tags: [],
    creator: '',
    character_version: '',
    extensions: {},
    ...overrides,
  }
}

function card(cardId: string, name: string, personality = '', description = ''): TavernCardRecord {
  return {
    cardId,
    cardRevisionId: `${cardId}:rev`,
    name,
    creator: '',
    tags: [],
    greetings: [],
    data: cardData({ name, personality, description }),
    worldInfoEntries: [],
    embeddedRegex: [],
    hasAvatar: false,
    createdAt: 1,
    updatedAt: 1,
  }
}

const ALICE = card('a', 'Alice', 'Cautious archivist')
const BOB = card('b', 'Bob', 'Boisterous sailor')
const CAROL = card('c', 'Carol', 'Sharp-tongued alchemist')
const CARDS = [ALICE, BOB, CAROL]

function config(overrides: Partial<TavernGroupConfig> = {}): TavernGroupConfig {
  return {
    ...createDefaultGroupConfig('session-1', 10),
    enabled: true,
    memberCardIds: ['a', 'b', 'c'],
    ...overrides,
  }
}

describe('createDefaultGroupConfig', () => {
  it('creates a disabled natural-strategy config with empty member and mute lists', () => {
    expect(createDefaultGroupConfig('s1', 42)).toEqual({
      sessionId: 's1',
      enabled: false,
      memberCardIds: [],
      strategy: 'natural',
      talkativenessByCardId: {},
      mutedCardIds: [],
      allowSelfResponse: false,
      nextSpeakerCardId: null,
      lastSpeakerCardId: null,
      updatedAt: 42,
    })
  })
})

describe('normalizeGroupConfig', () => {
  it('dedupes member and muted ids, drops blank muted entries, and clamps talkativeness', () => {
    const result = normalizeGroupConfig('s1', {
      memberCardIds: ['a', 'b', 'a', '', 'c', '  b  '],
      mutedCardIds: ['', '  ', 'b', 'b', 'c'],
      talkativenessByCardId: { a: -2, b: 1.7, c: Number.NaN, d: 0.25, '': 1 },
    })
    expect(result.memberCardIds).toEqual(['a', 'b', 'c'])
    expect(result.mutedCardIds).toEqual(['b', 'c'])
    expect(result.talkativenessByCardId).toEqual({ a: 0, b: 1, c: 0.5, d: 0.25 })
    expect(result.updatedAt).toBeGreaterThan(0)
  })

  it('validates strategy and falls back to base or natural for invalid values', () => {
    const base = config({ strategy: 'round_robin', updatedAt: 77 })
    expect(normalizeGroupConfig('s1', { strategy: 'random' }, base).strategy).toBe('random')
    expect(normalizeGroupConfig('s1', { strategy: 'bogus' as TavernGroupConfig['strategy'] }, base).strategy)
      .toBe('round_robin')
    expect(normalizeGroupConfig('s1', { strategy: 'bogus' as TavernGroupConfig['strategy'] }).strategy)
      .toBe('natural')
    expect(normalizeGroupConfig('s1', {}, base).updatedAt).toBe(77)
  })
})

describe('selectNextGroupSpeaker', () => {
  it('returns none when the member list is empty, cards are missing, or everyone is muted', () => {
    const none = { speakerCardId: null, speakerName: null, reason: 'none' } as const
    expect(selectNextGroupSpeaker({ config: config({ memberCardIds: [] }), cards: CARDS, latestUserText: 'hi' }))
      .toEqual(none)
    expect(selectNextGroupSpeaker({ config: config({ memberCardIds: ['missing'] }), cards: CARDS, latestUserText: 'hi' }))
      .toEqual(none)
    expect(selectNextGroupSpeaker({
      config: config({ mutedCardIds: ['a', 'b', 'c'] }),
      cards: CARDS,
      latestUserText: 'hi',
    })).toEqual(none)
  })

  it('honors nextSpeakerCardId above mentions and strategy, unless overridden member is ineligible', () => {
    expect(selectNextGroupSpeaker({
      config: config({ nextSpeakerCardId: 'c', lastSpeakerCardId: 'c', mutedCardIds: [] }),
      cards: CARDS,
      latestUserText: '@Alice speak',
    })).toEqual({ speakerCardId: 'c', speakerName: 'Carol', reason: 'manual_override' })
    expect(selectNextGroupSpeaker({
      config: config({ nextSpeakerCardId: 'b', mutedCardIds: ['b'] }),
      cards: CARDS,
      latestUserText: '@Alice speak',
    })).toEqual({ speakerCardId: 'a', speakerName: 'Alice', reason: 'mention' })
  })

  it('detects @Name mentions case-insensitively and prefers @Name over bare names', () => {
    expect(selectNextGroupSpeaker({
      config: config({ strategy: 'natural' }),
      cards: CARDS,
      latestUserText: 'What do you think, @BOB?',
    })).toEqual({ speakerCardId: 'b', speakerName: 'Bob', reason: 'mention' })
    expect(selectNextGroupSpeaker({
      config: config({ strategy: 'natural' }),
      cards: CARDS,
      latestUserText: '@Bob, ask Carol about the ledger',
    })).toEqual({ speakerCardId: 'b', speakerName: 'Bob', reason: 'mention' })
    expect(selectNextGroupSpeaker({
      config: config({ strategy: 'natural' }),
      cards: CARDS,
      latestUserText: 'carol can you explain?',
    })).toEqual({ speakerCardId: 'c', speakerName: 'Carol', reason: 'mention' })
  })

  it('prefers the longest matching card name for bare mentions', () => {
    const longName = card('d', 'Alice the Archivist')
    expect(selectNextGroupSpeaker({
      config: config({ memberCardIds: ['a', 'd'] }),
      cards: [ALICE, longName],
      latestUserText: 'Alice the Archivist, report!',
    })).toEqual({ speakerCardId: 'd', speakerName: 'Alice the Archivist', reason: 'mention' })
  })

  it('ignores mentions for round_robin and random strategies', () => {
    expect(selectNextGroupSpeaker({
      config: config({ strategy: 'round_robin' }),
      cards: CARDS,
      latestUserText: '@Carol are you there?',
    }).reason).toBe('round_robin')
    expect(selectNextGroupSpeaker({
      config: config({ strategy: 'random' }),
      cards: CARDS,
      latestUserText: '@Carol are you there?',
    }).reason).toBe('random')
  })

  it('excludes lastSpeakerCardId when allowSelfResponse is false and more than one member remains', () => {
    const result = selectNextGroupSpeaker({
      config: config({ strategy: 'natural', lastSpeakerCardId: 'a', talkativenessByCardId: { a: 1, b: 0, c: 0 } }),
      cards: CARDS,
      latestUserText: 'continue',
      turnSeed: 1,
    })
    expect(result.speakerCardId).not.toBe('a')
    expect(result.reason).toBe('natural_talkativeness')
    const solo = selectNextGroupSpeaker({
      config: config({ memberCardIds: ['a'], lastSpeakerCardId: 'a' }),
      cards: CARDS,
      latestUserText: 'continue',
    })
    expect(solo).toEqual({ speakerCardId: 'a', speakerName: 'Alice', reason: 'natural_talkativeness' })
    const allowed = selectNextGroupSpeaker({
      config: config({ strategy: 'manual', lastSpeakerCardId: 'a', allowSelfResponse: true }),
      cards: CARDS,
      latestUserText: 'continue',
    })
    expect(allowed.speakerCardId).toBe('a')
  })

  it('cycles through eligible members in round_robin order after lastSpeakerCardId', () => {
    const seen: string[] = []
    let last: string | null = null
    for (let turn = 0; turn < 6; turn++) {
      const result = selectNextGroupSpeaker({
        config: config({ strategy: 'round_robin', lastSpeakerCardId: last, mutedCardIds: ['c'] }),
        cards: CARDS,
        latestUserText: `turn ${turn}`,
      })
      expect(result.reason).toBe('round_robin')
      seen.push(result.speakerCardId ?? '')
      last = result.speakerCardId
    }
    expect(seen).toEqual(['a', 'b', 'a', 'b', 'a', 'b'])
  })

  it('picks the first eligible member for manual strategy', () => {
    expect(selectNextGroupSpeaker({
      config: config({ strategy: 'manual', mutedCardIds: ['a'], lastSpeakerCardId: 'b' }),
      cards: CARDS,
      latestUserText: 'go on',
    })).toEqual({ speakerCardId: 'c', speakerName: 'Carol', reason: 'manual_override' })
  })

  it('selects natural speakers deterministically and biases toward higher talkativeness across seeds', () => {
    const weights = { a: 1, b: 0, c: 0 }
    const first = selectNextGroupSpeaker({
      config: config({ talkativenessByCardId: weights }),
      cards: CARDS,
      latestUserText: ' Hi There ',
      turnSeed: 3,
    })
    const second = selectNextGroupSpeaker({
      config: config({ talkativenessByCardId: weights }),
      cards: CARDS,
      latestUserText: ' Hi There ',
      turnSeed: 3,
    })
    expect(first).toEqual(second)
    expect(first.reason).toBe('natural_talkativeness')
    let highCount = 0
    let lowCount = 0
    for (let seed = 0; seed < 120; seed++) {
      const picked = selectNextGroupSpeaker({
        config: config({ talkativenessByCardId: { a: 1, b: 0.05, c: 0.05 } }),
        cards: CARDS,
        latestUserText: 'scene',
        turnSeed: seed,
      })
      if (picked.speakerCardId === 'a') highCount++
      else lowCount++
    }
    expect(highCount).toBeGreaterThan(lowCount)
  })

  it('selects random speakers deterministically for the same text and seed', () => {
    const opts = {
      config: config({ strategy: 'random' as const }),
      cards: CARDS,
      latestUserText: 'surprise',
      turnSeed: 7,
    }
    const first = selectNextGroupSpeaker(opts)
    expect(selectNextGroupSpeaker(opts)).toEqual(first)
    expect(first.reason).toBe('random')
    const picked: string[] = []
    for (let seed = 0; seed < 30; seed++) {
      picked.push(selectNextGroupSpeaker({ ...opts, turnSeed: seed }).speakerCardId ?? '')
    }
    expect(new Set(picked).size).toBe(3)
  })
})

describe('buildGroupCastPromptBlock', () => {
  it('names the active speaker and lists other non-muted members with 160-char summaries', () => {
    const longPersonality = 'x'.repeat(200)
    const dave = card('d', 'Dave', '', longPersonality)
    const muted = card('m', 'Muted', 'Should not appear')
    const block = buildGroupCastPromptBlock({
      speakerCard: ALICE,
      otherMembers: [ALICE, BOB, CAROL, dave, muted],
      mutedCardIds: ['m'],
    })
    expect(block).toContain('[Group Scene Cast & Active Speaker]')
    expect(block).toContain('Active speaker: Alice. Reply primarily as Alice.')
    expect(block).toContain('Other active members:')
    expect(block).toContain('- Bob: Boisterous sailor')
    expect(block).toContain('- Carol: Sharp-tongued alchemist')
    expect(block).toContain(`- Dave: ${'x'.repeat(160)}`)
    expect(block).not.toContain('Muted')
    expect(block).not.toContain('- Alice:')
  })

  it('falls back to description and caps the list at eight other members', () => {
    const others = Array.from({ length: 12 }, (_, index) => card(`n${index}`, `NPC${index}`, '', `Bio ${index}`))
    const block = buildGroupCastPromptBlock({ speakerCard: ALICE, otherMembers: others })
    expect(block).toContain('- NPC0: Bio 0')
    expect(block).toContain('- NPC7: Bio 7')
    expect(block).not.toContain('NPC8')
  })

  it('omits the member list when all other members are muted', () => {
    const block = buildGroupCastPromptBlock({
      speakerCard: ALICE,
      otherMembers: [BOB],
      mutedCardIds: ['b'],
    })
    expect(block).toBe('[Group Scene Cast & Active Speaker]\nActive speaker: Alice. Reply primarily as Alice.')
  })
})
