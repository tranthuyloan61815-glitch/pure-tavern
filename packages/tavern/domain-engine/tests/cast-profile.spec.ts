import { describe, expect, it } from 'vitest'
import type { TavernCastMember } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { applyCastIncrementalPatch, formatIncrementalCastPrompt } from '../src/cast-profile.ts'

function member(overrides: Partial<TavernCastMember> & Pick<TavernCastMember, 'id' | 'name'>): TavernCastMember {
  return {
    sessionId: 'session-1',
    aliases: [],
    roleSummary: '',
    motivation: '',
    personality: '',
    appearance: '',
    outfit: '',
    speechStyle: '',
    relationships: '',
    updatedAt: 100,
    ...overrides,
  }
}

describe('formatIncrementalCastPrompt', () => {
  it('returns an empty prompt block for an empty cast', () => {
    expect(formatIncrementalCastPrompt({ cast: [], recentTexts: [] })).toEqual({
      activeIds: [],
      indexedIds: [],
      promptBlock: '',
    })
  })

  it('separates in-scene, mentioned, and off-scene members', () => {
    const cast = [
      member({ id: 'off', name: 'Dorian', roleSummary: 'Retired bellringer', updatedAt: 300 }),
      member({ id: 'mentioned', name: 'Mira', roleSummary: 'Archivist', updatedAt: 200 }),
      member({ id: 'scene', name: 'Kael', roleSummary: 'Innkeeper', presentInScene: true, updatedAt: 100 }),
    ]
    const result = formatIncrementalCastPrompt({
      cast,
      recentTexts: ['older floor', 'Mira entered the vault'],
      scanMessages: 1,
    })
    expect(result.activeIds).toEqual(['scene', 'mentioned'])
    expect(result.indexedIds).toEqual(['off'])
    expect(result.promptBlock).toContain('[Active Cast Profiles]')
    expect(result.promptBlock).toContain('- Kael: Innkeeper')
    expect(result.promptBlock).toContain('- Mira: Archivist')
    expect(result.promptBlock).toContain('[Off-Scene Cast Index]')
    expect(result.promptBlock).toContain('- Dorian: Retired bellringer [off-scene]')
  })

  it('ignores mentions outside the trailing scanMessages window', () => {
    const cast = [member({ id: 'mira', name: 'Mira', roleSummary: 'Archivist' })]
    const result = formatIncrementalCastPrompt({
      cast,
      recentTexts: ['Mira was here', 'nothing', 'still nothing', 'nothing again', 'almost nothing'],
      scanMessages: 4,
    })
    expect(result.activeIds).toEqual([])
    expect(result.indexedIds).toEqual(['mira'])
  })

  it('matches aliases case-insensitively in both posture entries and recent text', () => {
    const cast = [
      member({ id: 'alias-posture', name: 'Seraphine', aliases: ['Sera'], roleSummary: 'Scribe' }),
      member({ id: 'alias-text', name: 'Bram', aliases: ['Ironjaw'], roleSummary: 'Blacksmith' }),
    ]
    const result = formatIncrementalCastPrompt({
      cast,
      recentTexts: ['IRONJAW hammered at the forge'],
      postureCharacters: [{ name: 'sErA', posture: 'leaning over the ledger' }],
    })
    expect(result.activeIds).toEqual(['alias-posture', 'alias-text'])
    expect(result.indexedIds).toEqual([])
  })

  it('formats all rich profile sections with current state, posture merge, secrets, and milestones', () => {
    const cast = [
      member({
        id: 'kael',
        name: 'Kael',
        aliases: ['The Innkeeper'],
        roleSummary: 'Owner of the Lantern',
        personality: 'Wry and watchful',
        motivation: 'Protect the tavern',
        speechStyle: 'Clipped and dry',
        relationshipStage: 'wary ally',
        relationships: 'Owes Mira a favor',
        outfit: 'Linen apron',
        presentInScene: true,
        currentState: {
          mood: 'Guarded',
          location: 'Taproom',
          condition: 'Bruised ribs',
        },
        secrets: [
          { id: 's1', text: 'Hides a letter from the crown', revealed: false },
          { id: 's2', text: 'Once served as a spy', revealed: true },
        ],
        milestones: [
          { id: 'm1', floor: 3, summary: 'Opened the cellar', createdAt: 10 },
          { id: 'm2', summary: 'Broke the seal', createdAt: 11 },
          { id: 'm3', floor: 9, summary: 'Confessed the debt', createdAt: 12 },
        ],
        updatedAt: 50,
      }),
    ]
    const result = formatIncrementalCastPrompt({
      cast,
      recentTexts: [],
      postureCharacters: [{
        name: 'Kael',
        location: 'Taproom',
        outfit: 'Bloodstained apron',
        posture: 'Wiping the counter',
      }],
    })
    const block = result.promptBlock
    expect(block).toContain('- Kael (The Innkeeper): Owner of the Lantern')
    expect(block).toContain('Personality: Wry and watchful')
    expect(block).toContain('Motivation: Protect the tavern')
    expect(block).toContain('Speech Style: Clipped and dry')
    expect(block).toContain('Relationship Stage: wary ally')
    expect(block).toContain('Relationships: Owes Mira a favor')
    expect(block).toContain('Mood: Guarded')
    expect(block).toContain('Location: Taproom')
    expect(block).toContain('Outfit: Bloodstained apron')
    expect(block).toContain('Condition: Bruised ribs')
    expect(block).toContain('Posture: Wiping the counter')
    expect(block).toContain('[Hidden Secrets - Do NOT reveal prematurely]')
    expect(block).toContain('Hides a letter from the crown')
    expect(block).toContain('[Revealed Facts]')
    expect(block).toContain('Once served as a spy')
    expect(block.indexOf('[Hidden Secrets - Do NOT reveal prematurely]'))
      .toBeLessThan(block.indexOf('[Revealed Facts]'))
    expect(block).toContain('[Recent Milestones]')
    expect(block).toContain('#3: Opened the cellar')
    expect(block).toContain('Broke the seal')
    expect(block).toContain('#9: Confessed the debt')
    expect(block).not.toContain('Observed Location')
  })

  it('fills effective location and outfit from posture when currentState omits them', () => {
    const cast = [
      member({
        id: 'mira',
        name: 'Mira',
        outfit: 'Travel cloak',
        presentInScene: true,
        currentState: { mood: 'Curious' },
      }),
    ]
    const result = formatIncrementalCastPrompt({
      cast,
      recentTexts: [],
      postureCharacters: [{ name: 'Mira', location: 'Library', outfit: 'Dusty cloak', posture: 'Reading' }],
    })
    expect(result.promptBlock).toContain('Location: Library')
    expect(result.promptBlock).toContain('Outfit: Dusty cloak')
    expect(result.promptBlock).toContain('Posture: Reading')
  })

  it('caps full profiles and uses relationshipStage or off-scene in the index', () => {
    const cast = [
      member({ id: 'a', name: 'A', roleSummary: 'First', presentInScene: true, updatedAt: 10 }),
      member({ id: 'b', name: 'B', roleSummary: 'Second', presentInScene: true, updatedAt: 20 }),
      member({ id: 'c', name: 'C', roleSummary: 'Third', relationshipStage: 'confidant', updatedAt: 30 }),
      member({ id: 'd', name: 'D', roleSummary: 'Fourth', updatedAt: 40 }),
    ]
    const result = formatIncrementalCastPrompt({
      cast,
      recentTexts: [],
      maxFullProfiles: 2,
      maxIndexProfiles: 2,
    })
    expect(result.activeIds).toEqual(['b', 'a'])
    expect(result.indexedIds).toEqual(['d', 'c'])
    expect(result.promptBlock).toContain('- C: Third [confidant]')
    expect(result.promptBlock).toContain('- D: Fourth [off-scene]')
  })

  it('shows only the latest maxMilestonesPerChar milestones with floor numbers', () => {
    const cast = [
      member({
        id: 'e',
        name: 'E',
        roleSummary: 'Fifth',
        presentInScene: true,
        milestones: [1, 2, 3, 4, 5, 6].map(n => ({
          id: `m${n}`,
          floor: n,
          summary: `Event ${n}`,
          createdAt: n,
        })),
        updatedAt: 5,
      }),
    ]
    const result = formatIncrementalCastPrompt({
      cast,
      recentTexts: [],
      maxMilestonesPerChar: 3,
    })
    expect(result.promptBlock).toContain('#4: Event 4')
    expect(result.promptBlock).toContain('#6: Event 6')
    expect(result.promptBlock).not.toContain('Event 3')
  })

  it('prioritizes presentInScene over posture match over text mention, then updatedAt', () => {
    const cast = [
      member({ id: 'mention', name: 'Mention', presentInScene: false, updatedAt: 900 }),
      member({ id: 'posture', name: 'Posture', updatedAt: 100 }),
      member({ id: 'scene', name: 'Scene', updatedAt: 50 }),
      member({ id: 'elsewhere', name: 'Elsewhere', updatedAt: 5 }),
    ]
    const result = formatIncrementalCastPrompt({
      cast,
      recentTexts: ['Mention and Posture and Scene'],
      postureCharacters: [
        { name: 'Posture', posture: 'standing' },
        { name: 'Scene', posture: 'sitting' },
      ],
      maxFullProfiles: 3,
    })
    expect(result.activeIds).toEqual(['posture', 'scene', 'mention'])
    expect(result.indexedIds).toEqual(['elsewhere'])
  })
})

describe('applyCastIncrementalPatch', () => {
  const base = member({
    id: 'kael',
    name: 'Kael',
    presentInScene: false,
    relationshipStage: 'stranger',
    currentState: { mood: 'Calm', location: 'Cellar', outfitOverride: 'Old coat' },
    milestones: [
      { id: 'm1', floor: 1, summary: 'Arrived at the tavern', createdAt: 10 },
    ],
    secrets: [
      { id: 's1', text: 'Keeps a hidden ledger', revealed: false },
      { id: 's2', text: 'Fears the harbor master', revealed: true },
    ],
    updatedAt: 100,
  })

  it('returns a new immutable member with merged state and metadata', () => {
    const result = applyCastIncrementalPatch(base, {
      presentInScene: true,
      relationshipStage: 'wary ally',
      currentState: { mood: 'Anxious', condition: 'Bleeding hand', outfitOverride: '   ' },
    }, 500)
    expect(result).not.toBe(base)
    expect(result.currentState).toEqual({
      mood: 'Anxious',
      location: 'Cellar',
      outfitOverride: 'Old coat',
      condition: 'Bleeding hand',
    })
    expect(result.presentInScene).toBe(true)
    expect(result.relationshipStage).toBe('wary ally')
    expect(result.updatedAt).toBe(500)
    expect(base.currentState).toEqual({ mood: 'Calm', location: 'Cellar', outfitOverride: 'Old coat' })
    expect(base.presentInScene).toBe(false)
  })

  it('deduplicates milestones by normalized summary and caps retained milestones to 20', () => {
    const existing = Array.from({ length: 19 }, (_, index) => ({
      id: `old-${index}`,
      floor: index + 1,
      summary: `Old event ${index}`,
      createdAt: index,
    }))
    const start = member({ id: 'kael', name: 'Kael', milestones: existing, updatedAt: 1 })
    const result = applyCastIncrementalPatch(start, {
      addMilestones: [
        { floor: 20, summary: '  OLD EVENT 0  ' },
        { floor: 21, summary: 'New event A' },
        { floor: 22, summary: 'new event a' },
        { floor: 23, summary: 'New event B' },
      ],
    }, 900)
    expect(result.milestones).toHaveLength(20)
    expect(result.milestones?.map(m => m.summary)).toEqual([
      ...existing.slice(1).map(m => m.summary),
      'New event A',
      'New event B',
    ])
    const added = result.milestones?.at(-1)
    expect(added?.floor).toBe(23)
    expect(added?.createdAt).toBe(900)
    expect(added?.id).toMatch(/^kael:milestone:900:/)
    expect(start.milestones).toHaveLength(19)
  })

  it('upserts secrets by id or normalized text while preserving untouched secrets', () => {
    const result = applyCastIncrementalPatch(base, {
      upsertSecrets: [
        { id: 's1', text: 'Keeps a hidden ledger', revealed: true },
        { text: '  FEARS THE HARBOR MASTER  ', revealed: false },
        { id: 's3', text: 'Received a coded telegram' },
      ],
    }, 700)
    expect(result.secrets).toEqual([
      { id: 's1', text: 'Keeps a hidden ledger', revealed: true },
      { id: 's2', text: 'Fears the harbor master', revealed: false },
      { id: 's3', text: 'Received a coded telegram', revealed: false },
    ])
    expect(base.secrets).toEqual([
      { id: 's1', text: 'Keeps a hidden ledger', revealed: false },
      { id: 's2', text: 'Fears the harbor master', revealed: true },
    ])
  })

  it('leaves state, milestones, and secrets untouched when the patch omits them', () => {
    const result = applyCastIncrementalPatch(base, { presentInScene: false }, 800)
    expect(result.currentState).toBe(base.currentState)
    expect(result.milestones).toBe(base.milestones)
    expect(result.secrets).toBe(base.secrets)
    expect(result.relationshipStage).toBe('stranger')
    expect(result.updatedAt).toBe(800)
  })
})
