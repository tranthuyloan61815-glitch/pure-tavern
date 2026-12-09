/**
 * Preset compilation, sampling extraction, narrative damper scoring, and World
 * Info merging. Each decides what reaches the model request, so the branches are
 * pinned against concrete preset shapes rather than a happy-path preset.
 */
import { describe, expect, it } from 'vitest'
import type { TavernPreset, TavernPresetPromptItem, TavernWorldInfoEntry } from '../src/types.ts'
import {
  compilePresetSegments,
  evaluateNarrativeDamper,
  extractPresetSamplingOverrides,
  mergeWorldInfoEntries,
} from '../src/preset-engine.ts'

/**
 * Build a prompt item with the defaults a preset export produces.
 * @param overrides - Fields the case under test changes.
 * @returns A complete prompt item.
 */
function prompt(overrides: Partial<TavernPresetPromptItem> = {}): TavernPresetPromptItem {
  return {
    identifier: 'main',
    name: 'Main',
    role: 'system',
    content: '',
    enabled: true,
    ...overrides,
  }
}

/**
 * Build a preset from prompt items, in the given order.
 * @param prompts - Prompt items.
 * @param promptOrder - Identifiers in order; empty means every item in declaration order.
 * @returns A complete preset.
 */
function presetOf(prompts: readonly TavernPresetPromptItem[], promptOrder: readonly string[] = []): TavernPreset {
  return { id: 'p1', name: 'Preset', sampling: {}, promptOrder, prompts, createdAt: 0, updatedAt: 0 }
}

/** The interpolation inputs every compile call needs, all empty by default. */
const EMPTY_INPUT = {
  charName: 'Lyra',
  userName: 'Traveler',
  charDescription: '',
  charPersonality: '',
  scenario: '',
  personaDescription: '',
  dialogueExamples: '',
  worldInfoBefore: '',
  worldInfoAfter: '',
  postHistoryCardInstructions: '',
}

describe('evaluateNarrativeDamper', () => {
  it('scores a short imperative turn and injects the damper', () => {
    const result = evaluateNarrativeDamper('走', 'Traveler')
    expect(result.shouldInject).toBe(true)
    expect(result.reason).toBe('short_or_open_prompt')
    expect(result.score).toBeGreaterThanOrEqual(2)
    expect(result.userActionSignal).toBe(true)
    expect(result.injectionText).toContain('Do NOT speak, decide, or act on behalf of Traveler')
  })

  it('leaves a long descriptive turn alone', () => {
    const long = '我缓缓推开钟楼那扇沉重的木门，门轴发出悠长的呻吟，灰尘在斜射的光里翻涌。'
    const result = evaluateNarrativeDamper(long, 'Traveler')
    expect(result.shouldInject).toBe(false)
    expect(result.reason).toBe('normal')
    expect(result.injectionText).toBe('')
  })

  it('adds a point for a brief turn that is longer than the short threshold', () => {
    // Between damperShortChars (28) and damperBriefChars (75).
    const brief = '我推开那扇沉重的木门，看见守钟人站在阴影里，手里提着一盏昏黄的油灯。'
    const result = evaluateNarrativeDamper(brief, 'Traveler')
    expect(brief.length).toBeGreaterThan(28)
    expect(brief.length).toBeLessThanOrEqual(75)
    expect(result.score).toBe(1)
    expect(result.shouldInject).toBe(false)
  })

  it('scores an empty turn without the brief bonus', () => {
    const result = evaluateNarrativeDamper('   ', 'Traveler')
    // A blank input trims to length 0, which is <= damperBriefChars, so the
    // brief branch adds its point even though nothing was typed.
    expect(result.score).toBe(1)
    expect(result.shouldInject).toBe(false)
  })

  it('adds a point for a trailing question mark when no action is present', () => {
    // Longer than damperBriefChars (75), so only the trailing-punctuation point applies.
    const question = `${'问'.repeat(80)}？`
    const result = evaluateNarrativeDamper(question, 'Traveler')
    expect(question.length).toBeGreaterThan(75)
    expect(result.userActionSignal).toBe(false)
    expect(result.score).toBe(1)

    // The same question wrapped in an action loses that point.
    const acted = evaluateNarrativeDamper(`（抬头）${question}`, 'Traveler')
    expect(acted.userActionSignal).toBe(true)
    expect(acted.score).toBe(0)
  })

  it('recognises quoted dialogue and a speaker prefix', () => {
    expect(evaluateNarrativeDamper('「我不去。」', 'Traveler').userDialogueSignal).toBe(true)
    expect(evaluateNarrativeDamper('“我不去。”', 'Traveler').userDialogueSignal).toBe(true)
    expect(evaluateNarrativeDamper("'我不去。'", 'Traveler').userDialogueSignal).toBe(true)
    expect(evaluateNarrativeDamper('Traveler：我不去', 'Traveler').userDialogueSignal).toBe(true)
    expect(evaluateNarrativeDamper('我：我不去', 'Traveler').userDialogueSignal).toBe(true)
    expect(evaluateNarrativeDamper('I: no', 'Traveler').userDialogueSignal).toBe(true)
    expect(evaluateNarrativeDamper('You: no', 'Traveler').userDialogueSignal).toBe(true)
    expect(evaluateNarrativeDamper('没有人说话', 'Traveler').userDialogueSignal).toBe(false)
  })

  it('adds a point for quoted dialogue with no action', () => {
    // Longer than damperBriefChars (75), so only the quoted-dialogue point applies.
    const line = `「${'话'.repeat(80)}」`
    const quoted = evaluateNarrativeDamper(line, 'Traveler')
    expect(line.length).toBeGreaterThan(75)
    expect(quoted.userActionSignal).toBe(false)
    expect(quoted.score).toBe(1)

    // Quoted text inside an action keeps the action signal and loses the point.
    const acted = evaluateNarrativeDamper(`（转身）${line}`, 'Traveler')
    expect(acted.userActionSignal).toBe(true)
    expect(acted.score).toBe(0)
  })

  it('treats an empty user name as the default', () => {
    const result = evaluateNarrativeDamper('走', '')
    expect(result.injectionText).toContain('Do NOT speak, decide, or act on behalf of ')
    // The regex is built from the escaped default, so a prefix using "User" matches.
    expect(evaluateNarrativeDamper('User：走', '').userDialogueSignal).toBe(true)
  })

  it('escapes regex metacharacters in the user name', () => {
    const weird = evaluateNarrativeDamper('走', 'A.B*C')
    expect(weird.shouldInject).toBe(true)
    // A literal name with metacharacters must not act as a pattern.
    expect(evaluateNarrativeDamper('AXBXC：走', 'A.B*C').userDialogueSignal).toBe(false)
  })

  it('honours a lowered threshold and a custom short length', () => {
    const input = '我推开门，看见守钟人站在阴影里，手里提着一盏油灯。'
    const strict = evaluateNarrativeDamper(input, 'Traveler', { damperShortChars: 200, damperBriefChars: 400, damperThreshold: 2 })
    expect(strict.shouldInject).toBe(true)

    const lax = evaluateNarrativeDamper('走', 'Traveler', { damperShortChars: 0, damperBriefChars: 0, damperThreshold: 10 })
    expect(lax.shouldInject).toBe(false)
  })

  it('detects the action verbs a card turn uses', () => {
    for (const text of ['*转身*', '（点头）', '(sigh)', '我抬头', '她说道', 'I walk']) {
      expect(evaluateNarrativeDamper(text, 'Traveler').userActionSignal, text).toBe(true)
    }
  })
})

describe('compilePresetSegments', () => {
  it('splits prompts around the chatHistory marker', () => {
    const preset = presetOf(
      [
        prompt({ identifier: 'main', content: '系统提示' }),
        prompt({ identifier: 'chatHistory', content: '' }),
        prompt({ identifier: 'tail', content: '尾部提示' }),
      ],
      ['main', 'chatHistory', 'tail'],
    )
    const result = compilePresetSegments({ ...EMPTY_INPUT, preset })
    expect(result.preHistory).toEqual([{ role: 'system', text: '系统提示' }])
    expect(result.postHistory).toEqual([{ role: 'system', text: '尾部提示' }])
  })

  it('uses the declaration order when promptOrder is empty', () => {
    const preset = presetOf([
      prompt({ identifier: 'a', content: '甲' }),
      prompt({ identifier: 'b', content: '乙' }),
    ])
    const result = compilePresetSegments({ ...EMPTY_INPUT, preset })
    expect(result.preHistory.map(b => b.text)).toEqual(['甲', '乙'])
    expect(result.postHistory).toEqual([])
  })

  it('drops a disabled item and an item that expands to nothing', () => {
    const preset = presetOf(
      [
        prompt({ identifier: 'off', content: '关闭', enabled: false }),
        prompt({ identifier: 'blank', content: '   ' }),
        prompt({ identifier: 'kept', content: '保留' }),
      ],
      ['off', 'blank', 'kept'],
    )
    const result = compilePresetSegments({ ...EMPTY_INPUT, preset })
    expect(result.preHistory.map(b => b.text)).toEqual(['保留'])
  })

  it('fills a marker item from the matching input field', () => {
    const preset = presetOf(
      [
        prompt({ identifier: 'charDescription', marker: true }),
        prompt({ identifier: 'charPersonality', marker: true }),
        prompt({ identifier: 'scenario', marker: true }),
        prompt({ identifier: 'personaDescription', marker: true }),
        prompt({ identifier: 'dialogueExamples', marker: true }),
        prompt({ identifier: 'worldInfoBefore', marker: true }),
        prompt({ identifier: 'worldInfoAfter', marker: true }),
      ],
      ['charDescription', 'charPersonality', 'scenario', 'personaDescription', 'dialogueExamples', 'worldInfoBefore', 'worldInfoAfter'],
    )
    const result = compilePresetSegments({
      ...EMPTY_INPUT,
      preset,
      charDescription: '守钟人',
      charPersonality: '沉默',
      scenario: '钟楼',
      personaDescription: '旅人',
      dialogueExamples: '示例',
      worldInfoBefore: '前置世界书',
      worldInfoAfter: '后置世界书',
    })
    expect(result.preHistory.map(b => b.text)).toEqual([
      '[Character: Lyra]\n守钟人',
      '[Personality]\n沉默',
      '[Scenario]\n钟楼',
      '[User Persona: Traveler]\n旅人',
      '[Example Dialogue]\n示例',
      '前置世界书',
      '后置世界书',
    ])
  })

  it('emits nothing for a marker whose input field is empty', () => {
    const preset = presetOf(
      [
        prompt({ identifier: 'charDescription', marker: true }),
        prompt({ identifier: 'scenario', marker: true }),
        prompt({ identifier: 'worldInfoBefore', marker: true }),
      ],
      ['charDescription', 'scenario', 'worldInfoBefore'],
    )
    const result = compilePresetSegments({ ...EMPTY_INPUT, preset })
    expect(result.preHistory).toEqual([])
  })

  it('drops a declared item with neither content nor a marker field', () => {
    const preset = presetOf(
      [
        prompt({ identifier: 'noSuchMarker', content: '' }),
        prompt({ identifier: 'kept', content: '保留' }),
      ],
      ['noSuchMarker', 'kept'],
    )
    // Both the item content and the marker map are empty, so the text is the
    // empty string and the item contributes nothing.
    expect(compilePresetSegments({ ...EMPTY_INPUT, preset }).preHistory.map(b => b.text)).toEqual(['保留'])
  })

  it('falls back to the marker field when an item has content but no marker flag', () => {
    const preset = presetOf(
      [prompt({ identifier: 'scenario', content: '' })],
      ['scenario'],
    )
    const result = compilePresetSegments({ ...EMPTY_INPUT, preset, scenario: '钟楼' })
    expect(result.preHistory.map(b => b.text)).toEqual(['[Scenario]\n钟楼'])
  })

  it('resolves an identifier that no prompt item declares', () => {
    const preset = presetOf([], ['worldInfoBefore'])
    const result = compilePresetSegments({ ...EMPTY_INPUT, preset, worldInfoBefore: '未声明条目' })
    // An unknown id reads the marker map and defaults its role to system.
    expect(result.preHistory).toEqual([{ role: 'system', text: '未声明条目' }])
  })

  it('drops an unknown identifier with no marker field', () => {
    const preset = presetOf([], ['noSuchMarker'])
    expect(compilePresetSegments({ ...EMPTY_INPUT, preset }).preHistory).toEqual([])
  })

  it('keeps the role each item declares', () => {
    const preset = presetOf(
      [
        prompt({ identifier: 'u', role: 'user', content: '用户块' }),
        prompt({ identifier: 'a', role: 'assistant', content: '助手块' }),
      ],
      ['u', 'a'],
    )
    const result = compilePresetSegments({ ...EMPTY_INPUT, preset })
    expect(result.preHistory).toEqual([
      { role: 'user', text: '用户块' },
      { role: 'assistant', text: '助手块' },
    ])
  })

  it('expands macros in item content and marker text', () => {
    const preset = presetOf(
      [
        prompt({ identifier: 'main', content: '{{char}} 与 {{user}}' }),
        prompt({ identifier: 'charDescription', marker: true }),
      ],
      ['main', 'charDescription'],
    )
    const result = compilePresetSegments({
      ...EMPTY_INPUT,
      preset,
      charDescription: '{{char}} 的描述',
    })
    expect(result.preHistory.map(b => b.text)).toEqual(['Lyra 与 Traveler', '[Character: Lyra]\nLyra 的描述'])
  })

  it('appends the card instructions and the MVU summary after history', () => {
    const preset = presetOf(
      [
        prompt({ identifier: 'main', content: '系统提示' }),
        prompt({ identifier: 'chatHistory', content: '' }),
      ],
      ['main', 'chatHistory'],
    )
    const result = compilePresetSegments({
      ...EMPTY_INPUT,
      preset,
      postHistoryCardInstructions: '  卡片指令 {{char}}  ',
      mvuSummary: '  变量摘要  ',
    })
    expect(result.postHistory).toEqual([
      { role: 'system', text: '卡片指令 Lyra' },
      { role: 'system', text: '变量摘要' },
    ])
  })

  it('omits blank card instructions and a blank MVU summary', () => {
    const preset = presetOf([], [])
    const result = compilePresetSegments({
      ...EMPTY_INPUT,
      preset,
      postHistoryCardInstructions: '   ',
      mvuSummary: '   ',
    })
    expect(result.postHistory).toEqual([])
  })

  it('places items after chatHistory into the post-history bucket', () => {
    const preset = presetOf(
      [
        prompt({ identifier: 'chatHistory', content: '' }),
        prompt({ identifier: 'after', content: '历史之后' }),
        prompt({ identifier: 'chatHistory', content: '' }),
        prompt({ identifier: 'later', content: '更晚' }),
      ],
      ['chatHistory', 'after', 'chatHistory', 'later'],
    )
    const result = compilePresetSegments({ ...EMPTY_INPUT, preset })
    expect(result.preHistory).toEqual([])
    expect(result.postHistory.map(b => b.text)).toEqual(['历史之后', '更晚'])
  })
})

describe('extractPresetSamplingOverrides', () => {
  it('returns only the finite numeric fields a preset declares', () => {
    expect(extractPresetSamplingOverrides({ temperature: 0.8, topP: 0.95, maxTokens: 512, stop: ['END'] }))
      .toEqual({ temperature: 0.8, topP: 0.95, maxTokens: 512, stop: ['END'] })
    expect(extractPresetSamplingOverrides({})).toEqual({})
  })

  it('drops non-finite numbers and a non-positive maxTokens', () => {
    expect(extractPresetSamplingOverrides({ temperature: Number.NaN, topP: Number.POSITIVE_INFINITY })).toEqual({})
    expect(extractPresetSamplingOverrides({ maxTokens: 0 })).toEqual({})
    expect(extractPresetSamplingOverrides({ maxTokens: -10 })).toEqual({})
  })

  it('floors a fractional maxTokens', () => {
    expect(extractPresetSamplingOverrides({ maxTokens: 512.9 })).toEqual({ maxTokens: 512 })
  })

  it('keeps a zero temperature and a zero topP', () => {
    expect(extractPresetSamplingOverrides({ temperature: 0, topP: 0 })).toEqual({ temperature: 0, topP: 0 })
  })

  it('omits an empty stop list and one that is not an array', () => {
    expect(extractPresetSamplingOverrides({ stop: [] })).toEqual({})
    expect(extractPresetSamplingOverrides({ stop: 'END' as never })).toEqual({})
  })

  it('filters non-string entries out of a stop list', () => {
    expect(extractPresetSamplingOverrides({ stop: ['END', 42, null] as never })).toEqual({ stop: ['END'] })
  })
})

describe('mergeWorldInfoEntries', () => {
  /**
   * Build a World Info entry.
   * @param id - Entry id.
   * @param content - Entry body.
   * @param keys - Primary keys.
   * @returns A complete entry.
   */
  function wi(id: string, content: string, keys: readonly string[] = ['k']): TavernWorldInfoEntry {
    return {
      id,
      comment: 'c',
      keys,
      secondaryKeys: [],
      content,
      enabled: true,
      constant: false,
      selective: false,
      selectiveLogic: 0,
      order: 100,
      depth: 4,
      position: 'before_char',
      role: 'system',
      probability: 100,
    }
  }

  it('keeps card entries first, then global entries', () => {
    const merged = mergeWorldInfoEntries([wi('g1', '全局')], [wi('c1', '卡片')])
    expect(merged.map(e => e.id)).toEqual(['c1', 'g1'])
  })

  it('drops a later entry that duplicates an earlier one exactly', () => {
    const merged = mergeWorldInfoEntries([wi('wi-0', '同文')], [wi('wi-0', '同文')])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.id).toBe('wi-0')
  })

  it('renames a colliding id whose content differs', () => {
    const merged = mergeWorldInfoEntries([wi('wi-0', '全局正文')], [wi('wi-0', '卡片正文')])
    expect(merged.map(e => e.id)).toEqual(['wi-0', 'wi-0#2'])
    // The card entry keeps the plain id; the global one is renamed.
    expect(merged[0]!.content).toBe('卡片正文')
    expect(merged[1]!.content).toBe('全局正文')
  })

  it('renames a colliding id whose keys differ even when content matches', () => {
    const merged = mergeWorldInfoEntries([wi('wi-0', '同文', ['甲'])], [wi('wi-0', '同文', ['乙'])])
    expect(merged.map(e => e.id)).toEqual(['wi-0', 'wi-0#2'])
  })

  it('walks the suffix past an id that is already taken', () => {
    const merged = mergeWorldInfoEntries(
      [wi('wi-0', '一'), wi('wi-0#2', '占位'), wi('wi-0', '二')],
      [wi('wi-0', '卡')],
    )
    // Entries merge card-first. The first global `wi-0` is renamed to `wi-0#2`,
    // so the placeholder that already declared `wi-0#2` collides with it and
    // becomes `wi-0#2#2`; the second global `wi-0` then finds `wi-0#2` taken and
    // steps to `wi-0#3`.
    expect(merged.map(e => e.id)).toEqual(['wi-0', 'wi-0#2', 'wi-0#2#2', 'wi-0#3'])
    expect(merged.map(e => e.content)).toEqual(['卡', '一', '占位', '二'])
  })

  it('renames relative to the colliding id, not the original one', () => {
    // The third entry collides with the renamed `wi-0#2` the second produced, so
    // its suffix is appended to that id rather than to `wi-0`.
    const merged = mergeWorldInfoEntries(
      [wi('wi-0', '一'), wi('wi-0#2', '二')],
      [wi('wi-0', '卡')],
    )
    expect(merged.map(e => e.id)).toEqual(['wi-0', 'wi-0#2', 'wi-0#2#2'])
  })

  it('returns an empty list when both sides are empty', () => {
    expect(mergeWorldInfoEntries([], [])).toEqual([])
  })
})
