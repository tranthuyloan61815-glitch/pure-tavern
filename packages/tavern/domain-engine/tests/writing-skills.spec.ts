/**
 * Built-in writing skills and deterministic scene activation: keyword and regex
 * triggers, ReDoS rejection, scenario scoping, ranking, caps, and prompt output.
 */
import { describe, expect, it } from 'vitest'
import { createBuiltinWritingSkills, evaluateWritingSkills } from '../src/writing-skills.ts'
import type { TavernWritingSkill } from '../src/types.ts'

function skill(overrides: Partial<TavernWritingSkill> = {}): TavernWritingSkill {
  return {
    id: 'skill-a',
    name: '测试技法',
    sceneType: 'custom',
    description: '用于验证匹配与排序的写作技法。',
    triggers: ['线索'],
    instructions: '  - 保持具体细节。  ',
    priority: 50,
    enabled: true,
    isBuiltin: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('createBuiltinWritingSkills', () => {
  it('returns the six curated built-in skills in priority-stable order', () => {
    const skills = createBuiltinWritingSkills(1234)
    expect(skills).toHaveLength(6)
    expect(skills.map(s => [s.id, s.sceneType, s.priority])).toEqual([
      ['builtin-dialogue', 'dialogue', 70],
      ['builtin-combat', 'combat', 85],
      ['builtin-mystery', 'mystery', 80],
      ['builtin-romance', 'romance', 75],
      ['builtin-atmosphere', 'atmosphere', 60],
      ['builtin-crisis', 'crisis', 90],
    ])
    for (const entry of skills) {
      expect(entry.enabled).toBe(true)
      expect(entry.isBuiltin).toBe(true)
      expect(entry.scenarioId).toBeUndefined()
      expect(entry.createdAt).toBe(1234)
      expect(entry.updatedAt).toBe(1234)
      expect(entry.triggers.length).toBeGreaterThan(5)
      expect(entry.instructions.trim().split('\n').length).toBeGreaterThanOrEqual(2)
      expect(entry.instructions.trim().split('\n').length).toBeLessThanOrEqual(4)
      expect(entry.instructions.trim().startsWith('- ')).toBe(true)
    }
  })

  it('defaults the timestamp to the current clock when omitted', () => {
    const before = Date.now()
    const skills = createBuiltinWritingSkills()
    const after = Date.now()
    for (const entry of skills) {
      expect(entry.createdAt).toBeGreaterThanOrEqual(before)
      expect(entry.createdAt).toBeLessThanOrEqual(after)
    }
  })

  it('covers every trigger vocabulary group with the corresponding scene', () => {
    const skills = createBuiltinWritingSkills(0)
    const samples: readonly [string, string][] = [
      ['builtin-dialogue', '他冷笑一声，反问对方是否敢坦白。'],
      ['builtin-combat', '她拔剑格挡，随即反击。'],
      ['builtin-mystery', '密室里的脚印成了关键线索。'],
      ['builtin-romance', '指尖靠近时他微微脸红，低语一句。'],
      ['builtin-atmosphere', '雨夜的酒馆里烛火摇曳。'],
      ['builtin-crisis', '倒计时响起，陷阱已经合拢。'],
    ]
    for (const [id, text] of samples) {
      const result = evaluateWritingSkills({ skills, recentTexts: [text], maxActive: 6 })
      expect(result.activatedIds).toContain(id)
    }
  })

  it('matches case-insensitive English triggers', () => {
    const result = evaluateWritingSkills({
      skills: createBuiltinWritingSkills(0),
      recentTexts: ['The ARGUE turned into a CONFESS'],
      maxActive: 6,
    })
    expect(result.activatedIds).toContain('builtin-dialogue')
  })
})

describe('evaluateWritingSkills trigger matching', () => {
  it('matches plain substring triggers case-insensitively', () => {
    const result = evaluateWritingSkills({
      skills: [skill({ id: 'upper', triggers: ['CLUE', 'FootPrint'] })],
      recentTexts: ['a clue and a FOOTPRINT'],
    })
    expect(result.activatedIds).toEqual(['upper'])
  })

  it('supports /pattern/flags regex triggers', () => {
    const result = evaluateWritingSkills({
      skills: [
        skill({ id: 'regex', triggers: ['/刀|剑/i', '/\\bwhisper(?:ed|ing)?\\b/i'] }),
        skill({ id: 'miss', triggers: ['/^never$/u'] }),
      ],
      recentTexts: ['他低声 whispered 了一句，手按在刀柄上'],
    })
    expect(result.activatedIds).toEqual(['regex'])
  })

  it('ignores invalid regex triggers and empty triggers without failing the pass', () => {
    const result = evaluateWritingSkills({
      skills: [skill({ id: 'mixed', triggers: ['/[unclosed', '/(?<bad>/u', '', '   ', '线索'] })],
      recentTexts: ['发现一条线索'],
    })
    expect(result.activatedIds).toEqual(['mixed'])
  })

  it('rejects catastrophic backtracking regex triggers', () => {
    const slow = skill({ id: 'redos', triggers: ['/(a+)+$/u'] })
    const safe = skill({ id: 'safe', triggers: ['/a+/u'] })
    const result = evaluateWritingSkills({
      skills: [slow, safe],
      recentTexts: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaX'],
      maxActive: 5,
    })
    expect(result.activatedIds).toEqual(['safe'])
  })

  it('resets lastIndex on cached global/sticky regex triggers across evaluations', () => {
    const regexSkill = skill({ id: 'global', triggers: ['/陷阱/gu'] })
    const opts = { skills: [regexSkill], recentTexts: ['陷阱已经布好'], scanMessages: 1 }
    expect(evaluateWritingSkills(opts).activatedIds).toEqual(['global'])
    expect(evaluateWritingSkills(opts).activatedIds).toEqual(['global'])
  })

  it('uses postureSummary and only the last scanMessages texts', () => {
    const recent = skill({ id: 'recent', triggers: ['拔剑'] })
    const old = skill({ id: 'old', triggers: ['雨夜'] })
    const posture = skill({ id: 'posture', triggers: ['戒备'] })
    const result = evaluateWritingSkills({
      skills: [recent, old, posture],
      recentTexts: ['雨夜', '街道安静', '他拔剑站起', '对面没有动'],
      postureSummary: '  当前气氛：戒备  ',
      scanMessages: 2,
      maxActive: 5,
    })
    expect(result.activatedIds).toEqual(['posture', 'recent'])
  })
})

describe('evaluateWritingSkills ranking and scoping', () => {
  it('ranks by priority then trigger hit count then deterministic id', () => {
    const low = skill({ id: 'a-low', priority: 10, triggers: ['线索', '脚印', '疑点'] })
    const high = skill({ id: 'z-high', priority: 90, triggers: ['线索'] })
    const tieMoreHits = skill({ id: 'z-tie-more', priority: 50, triggers: ['线索', '脚印'] })
    const tieFewerHits = skill({ id: 'a-tie-fewer', priority: 50, triggers: ['线索'] })
    const result = evaluateWritingSkills({
      skills: [low, tieFewerHits, high, tieMoreHits],
      recentTexts: ['线索、脚印与疑点'],
      maxActive: 4,
    })
    expect(result.activatedIds).toEqual(['z-high', 'z-tie-more', 'a-tie-fewer', 'a-low'])
  })

  it('applies a +100 bonus to scenario-specific skills and excludes other scenarios', () => {
    const generic = skill({ id: 'generic', priority: 95, triggers: ['危机'] })
    const scoped = skill({ id: 'scoped', priority: 10, scenarioId: 's-1', triggers: ['危机'] })
    const other = skill({ id: 'other', priority: 99, scenarioId: 's-2', triggers: ['危机'] })
    const result = evaluateWritingSkills({
      skills: [generic, scoped, other],
      recentTexts: ['危机降临'],
      scenarioId: 's-1',
      maxActive: 5,
    })
    expect(result.activatedIds).toEqual(['scoped', 'generic'])
  })

  it('keeps scenario-scoped skills inactive when scenarioId is missing or empty', () => {
    const scoped = skill({ id: 'scoped', scenarioId: 's-1', triggers: ['危机'] })
    const emptyScoped = skill({ id: 'empty-scoped', scenarioId: '', triggers: ['危机'] })
    const corpus = { skills: [scoped, emptyScoped], recentTexts: ['危机降临'], maxActive: 5 }
    expect(evaluateWritingSkills(corpus).activatedIds).toEqual(['empty-scoped'])
    expect(evaluateWritingSkills({ ...corpus, scenarioId: '' }).activatedIds).toEqual(['empty-scoped'])
  })

  it('skips disabled skills', () => {
    const disabled = skill({ id: 'disabled', enabled: false, priority: 99, triggers: ['危机'] })
    const enabled = skill({ id: 'enabled', triggers: ['危机'] })
    const result = evaluateWritingSkills({ skills: [disabled, enabled], recentTexts: ['危机'] })
    expect(result.activatedIds).toEqual(['enabled'])
  })

  it('caps activation at maxActive with 0..5 clamping', () => {
    const skills = createBuiltinWritingSkills(0)
    const corpus = ['对质', '拔剑', '线索', '低语', '雨夜', '陷阱'].join('，')
    expect(evaluateWritingSkills({ skills, recentTexts: [corpus], maxActive: 0 }).activated).toEqual([])
    expect(evaluateWritingSkills({ skills, recentTexts: [corpus], maxActive: 2 }).activated).toHaveLength(2)
    expect(evaluateWritingSkills({ skills, recentTexts: [corpus], maxActive: 99 }).activated).toHaveLength(5)
    expect(evaluateWritingSkills({ skills, recentTexts: [corpus], maxActive: -3 }).activated).toEqual([])
    expect(evaluateWritingSkills({ skills, recentTexts: [corpus] }).activated).toHaveLength(2)
  })

  it('returns empty activated metadata and prompt block when nothing matches', () => {
    const result = evaluateWritingSkills({
      skills: createBuiltinWritingSkills(0),
      recentTexts: ['今天天气普通'],
    })
    expect(result).toEqual({
      activated: [],
      activatedIds: [],
      matchedSceneTypes: [],
      promptBlock: '',
    })
  })

  it('returns empty result for an empty corpus even with constant-like triggers', () => {
    const result = evaluateWritingSkills({
      skills: [skill({ triggers: [''] })],
      recentTexts: ['', '   '],
      postureSummary: '  ',
    })
    expect(result.activatedIds).toEqual([])
    expect(result.promptBlock).toBe('')
  })

  it('formats the prompt block with trimmed instructions and deduplicated scene types', () => {
    const first = skill({ id: 'first', name: ' crisis ', sceneType: 'crisis', triggers: ['危机'], priority: 90 })
    const second = skill({ id: 'second', name: 'another crisis', sceneType: 'crisis', triggers: ['陷阱'], priority: 85 })
    const result = evaluateWritingSkills({
      skills: [first, second],
      recentTexts: ['危机与陷阱'],
    })
    expect(result.matchedSceneTypes).toEqual(['crisis'])
    expect(result.promptBlock).toBe([
      '[Active Scene Writing Skills]',
      '###  crisis  (crisis)\n- 保持具体细节。',
      '### another crisis (crisis)\n- 保持具体细节。',
    ].join('\n\n'))
  })
})
