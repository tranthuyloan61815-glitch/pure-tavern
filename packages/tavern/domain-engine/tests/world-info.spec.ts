/**
 * World Info evaluation: key matching, selective logic, bounded recursion,
 * timed windows, and placement grouping. Every branch here decides whether an
 * entry reaches the prompt, so each is pinned against a real entry set.
 */
import { describe, expect, it } from 'vitest'
import type { TavernWorldInfoEntry, TavernWorldInfoSelectiveLogic } from '../src/types.ts'
import { evaluateWorldInfo } from '../src/world-info.ts'

/**
 * Build one entry with the defaults a card export produces.
 * @param overrides - Fields the case under test changes.
 * @returns A complete entry.
 */
function entry(overrides: Partial<TavernWorldInfoEntry> = {}): TavernWorldInfoEntry {
  return {
    id: 'e1',
    comment: 'c',
    keys: ['lantern'],
    secondaryKeys: [],
    content: '正文',
    enabled: true,
    constant: false,
    selective: false,
    selectiveLogic: 0,
    order: 100,
    depth: 4,
    position: 'before_char',
    role: 'system',
    probability: 100,
    ...overrides,
  }
}

describe('matchesKeyword', () => {
  it('never matches a blank keyword', () => {
    const blank = entry({ keys: ['', '   '] })
    expect(evaluateWorldInfo({ entries: [blank], messages: ['lantern'] }).activatedIds).toEqual([])
  })

  it('reads a /pattern/flags keyword as a regex', () => {
    const re = entry({ keys: ['/l{2,}tern/i'] })
    expect(evaluateWorldInfo({ entries: [re], messages: ['THE LLLTERN'] }).activatedIds).toEqual(['e1'])

    // A regex that does not match the corpus leaves the entry inactive.
    const miss = entry({ keys: ['/^never$/'] })
    expect(evaluateWorldInfo({ entries: [miss], messages: ['lantern'] }).activatedIds).toEqual([])
  })

  it('keeps an entry inactive when its keyword is not a valid regex', () => {
    const broken = entry({ keys: ['/(unclosed/'] })
    expect(evaluateWorldInfo({ entries: [broken], messages: ['unclosed'] }).activatedIds).toEqual([])
  })

  it('honours caseSensitive and matchWholeWords', () => {
    const insensitive = entry({ keys: ['Lantern'] })
    expect(evaluateWorldInfo({ entries: [insensitive], messages: ['a lantern'] }).activatedIds).toEqual(['e1'])

    const sensitive = entry({ keys: ['Lantern'], caseSensitive: true })
    expect(evaluateWorldInfo({ entries: [sensitive], messages: ['a lantern'] }).activatedIds).toEqual([])
    expect(evaluateWorldInfo({ entries: [sensitive], messages: ['a Lantern'] }).activatedIds).toEqual(['e1'])

    const whole = entry({ keys: ['lantern'], matchWholeWords: true })
    expect(evaluateWorldInfo({ entries: [whole], messages: ['a lantern'] }).activatedIds).toEqual(['e1'])
    expect(evaluateWorldInfo({ entries: [whole], messages: ['lanterns'] }).activatedIds).toEqual([])

    // Whole-word matching is case-insensitive by default too.
    const wholeMixed = entry({ keys: ['Lantern'], matchWholeWords: true })
    expect(evaluateWorldInfo({ entries: [wholeMixed], messages: ['a LANTERN'] }).activatedIds).toEqual(['e1'])
  })
})

describe('selective logic', () => {
  it('needs a primary key before consulting secondary keys', () => {
    const noPrimary = entry({ keys: [], selective: true, secondaryKeys: ['x'] })
    expect(evaluateWorldInfo({ entries: [noPrimary], messages: ['x'] }).activatedIds).toEqual([])

    const noPrimaryMatch = entry({ keys: ['absent'], selective: true, secondaryKeys: ['x'] })
    expect(evaluateWorldInfo({ entries: [noPrimaryMatch], messages: ['x'] }).activatedIds).toEqual([])
  })

  it('activates on the primary key alone when not selective or without secondary keys', () => {
    const plain = entry({ selective: false, secondaryKeys: ['absent'] })
    expect(evaluateWorldInfo({ entries: [plain], messages: ['lantern'] }).activatedIds).toEqual(['e1'])

    const noSecondary = entry({ selective: true, secondaryKeys: [] })
    expect(evaluateWorldInfo({ entries: [noSecondary], messages: ['lantern'] }).activatedIds).toEqual(['e1'])
  })

  it('applies each selectiveLogic over the secondary keys', () => {
    const one = 'lantern and brass'
    const all = 'lantern, brass and iron'
    const selective = (logic: TavernWorldInfoSelectiveLogic): TavernWorldInfoEntry =>
      entry({ keys: ['lantern'], selective: true, secondaryKeys: ['brass', 'iron'], selectiveLogic: logic })

    // 0 AND_ANY: at least one secondary key present.
    expect(evaluateWorldInfo({ entries: [selective(0)], messages: [one] }).activatedIds).toEqual(['e1'])
    expect(evaluateWorldInfo({ entries: [selective(0)], messages: ['lantern'] }).activatedIds).toEqual([])

    // 1 NOT_ALL: true unless every secondary key matches.
    expect(evaluateWorldInfo({ entries: [selective(1)], messages: [one] }).activatedIds).toEqual(['e1'])
    expect(evaluateWorldInfo({ entries: [selective(1)], messages: [all] }).activatedIds).toEqual([])

    // 2 NOT_ANY: true only when no secondary key matches.
    expect(evaluateWorldInfo({ entries: [selective(2)], messages: ['lantern'] }).activatedIds).toEqual(['e1'])
    expect(evaluateWorldInfo({ entries: [selective(2)], messages: [one] }).activatedIds).toEqual([])

    // 3 AND_ALL: every secondary key must match.
    expect(evaluateWorldInfo({ entries: [selective(3)], messages: [all] }).activatedIds).toEqual(['e1'])
    expect(evaluateWorldInfo({ entries: [selective(3)], messages: [one] }).activatedIds).toEqual([])

    // An unrecognised logic falls through to activating.
    const unknown = selective(9 as never)
    expect(evaluateWorldInfo({ entries: [unknown], messages: ['lantern'] }).activatedIds).toEqual(['e1'])
  })
})

describe('entry eligibility', () => {
  it('skips a disabled entry and one whose content is blank', () => {
    const disabled = entry({ enabled: false })
    const blank = entry({ id: 'e2', content: '   ' })
    expect(evaluateWorldInfo({ entries: [disabled, blank], messages: ['lantern'] }).activatedIds).toEqual([])
  })

  it('activates a constant entry without a keyword match', () => {
    const constant = entry({ constant: true, keys: ['absent'] })
    expect(evaluateWorldInfo({ entries: [constant], messages: ['nothing'] }).activatedIds).toEqual(['e1'])
  })

  it('holds an entry until enough messages exist for its delay', () => {
    const delayed = entry({ delay: 3 })
    expect(evaluateWorldInfo({ entries: [delayed], messages: ['lantern'] }).activatedIds).toEqual([])
    expect(evaluateWorldInfo({ entries: [delayed], messages: ['lantern', 'x', 'y'] }).activatedIds).toEqual(['e1'])
  })

  it('respects probability through the injected random function', () => {
    const half = entry({ probability: 50 })
    // randomFn returns 0.2, so 20 < 50 activates; 0.9 does not.
    expect(evaluateWorldInfo({ entries: [half], messages: ['lantern'], randomFn: () => 0.2 }).activatedIds).toEqual(['e1'])
    expect(evaluateWorldInfo({ entries: [half], messages: ['lantern'], randomFn: () => 0.9 }).activatedIds).toEqual([])
  })

  it('scans only the last scanDepth messages', () => {
    const shallow = entry({ scanDepth: 1 })
    expect(evaluateWorldInfo({ entries: [shallow], messages: ['lantern', 'quiet'] }).activatedIds).toEqual([])
    expect(evaluateWorldInfo({ entries: [shallow], messages: ['quiet', 'lantern'] }).activatedIds).toEqual(['e1'])

    // A scanDepth of zero reads no history at all.
    const none = entry({ scanDepth: 0 })
    expect(evaluateWorldInfo({ entries: [none], messages: ['lantern'] }).activatedIds).toEqual([])
  })
})

describe('recursive activation', () => {
  it('activates an entry whose keyword appears only in another entry content', () => {
    const first = entry({ id: 'e1', keys: ['lantern'], content: '提到黄铜钥匙' })
    const second = entry({ id: 'e2', keys: ['黄铜钥匙'], content: '二段正文' })
    const result = evaluateWorldInfo({ entries: [first, second], messages: ['lantern'] })
    expect(result.activatedIds).toEqual(['e1', 'e2'])
  })

  it('stops at an entry marked preventRecursion', () => {
    const first = entry({ id: 'e1', keys: ['lantern'], content: '提到黄铜钥匙', preventRecursion: true })
    const second = entry({ id: 'e2', keys: ['黄铜钥匙'], content: '二段正文' })
    expect(evaluateWorldInfo({ entries: [first, second], messages: ['lantern'] }).activatedIds).toEqual(['e1'])
  })

  it('skips an entry marked excludeRecursion on later passes', () => {
    const first = entry({ id: 'e1', keys: ['lantern'], content: '提到黄铜钥匙' })
    const second = entry({ id: 'e2', keys: ['黄铜钥匙'], content: '二段正文', excludeRecursion: true })
    expect(evaluateWorldInfo({ entries: [first, second], messages: ['lantern'] }).activatedIds).toEqual(['e1'])
  })

  it('does not recurse when recursion is disabled', () => {
    const first = entry({ id: 'e1', keys: ['lantern'], content: '提到黄铜钥匙' })
    const second = entry({ id: 'e2', keys: ['黄铜钥匙'], content: '二段正文' })
    expect(evaluateWorldInfo({ entries: [first, second], messages: ['lantern'], recursive: false }).activatedIds)
      .toEqual(['e1'])
  })

  it('honours a bounded recursion step count', () => {
    const a = entry({ id: 'a', keys: ['lantern'], content: '一级' })
    const b = entry({ id: 'b', keys: ['一级'], content: '二级' })
    const c = entry({ id: 'c', keys: ['二级'], content: '三级' })
    const entries = [a, b, c]

    expect(evaluateWorldInfo({ entries, messages: ['lantern'], maxRecursionSteps: 1 }).activatedIds).toEqual(['a', 'b'])
    expect(evaluateWorldInfo({ entries, messages: ['lantern'], maxRecursionSteps: 2 }).activatedIds)
      .toEqual(['a', 'b', 'c'])
    // A negative step count clamps to zero, which is the single-pass case.
    expect(evaluateWorldInfo({ entries, messages: ['lantern'], maxRecursionSteps: -5 }).activatedIds).toEqual(['a'])
  })
})

describe('timed windows', () => {
  it('keeps an entry active across its sticky window and holds it through cooldown', () => {
    const sticky = entry({ sticky: 2, cooldown: 2 })
    const first = evaluateWorldInfo({ entries: [sticky], messages: ['lantern'], turn: 1 })
    expect(first.activatedIds).toEqual(['e1'])
    expect(first.nextTimedState.entries['e1']).toEqual({ stickyUntilTurn: 2, cooldownUntilTurn: 4 })

    // Sticky: still active without the keyword on turn 2.
    const second = evaluateWorldInfo({ entries: [sticky], messages: ['nothing'], turn: 2, timedState: first.nextTimedState })
    expect(second.activatedIds).toEqual(['e1'])
    // A sticky window already running carries its own end forward rather than restarting.
    expect(second.nextTimedState.entries['e1']!.stickyUntilTurn).toBe(2)

    // Cooldown: turn 3 has no keyword and the sticky window has elapsed.
    const third = evaluateWorldInfo({ entries: [sticky], messages: ['nothing'], turn: 3, timedState: second.nextTimedState })
    expect(third.activatedIds).toEqual([])

    // Turn 4 is still inside cooldown, so even a keyword does not activate it.
    const fourth = evaluateWorldInfo({ entries: [sticky], messages: ['lantern'], turn: 4, timedState: third.nextTimedState })
    expect(fourth.activatedIds).toEqual([])

    // Turn 5 is past both windows.
    const fifth = evaluateWorldInfo({ entries: [sticky], messages: ['lantern'], turn: 5, timedState: fourth.nextTimedState })
    expect(fifth.activatedIds).toEqual(['e1'])
  })

  it('records a cooldown-only entry without a sticky window', () => {
    const cooldown = entry({ cooldown: 3 })
    const first = evaluateWorldInfo({ entries: [cooldown], messages: ['lantern'], turn: 1 })
    expect(first.nextTimedState.entries['e1']).toEqual({ stickyUntilTurn: 1, cooldownUntilTurn: 4 })
  })

  it('advances the turn counter from the previous state when none is given', () => {
    const plain = entry()
    const first = evaluateWorldInfo({ entries: [plain], messages: ['lantern'] })
    expect(first.nextTimedState.turn).toBe(1)
    const second = evaluateWorldInfo({ entries: [plain], messages: ['lantern'], timedState: first.nextTimedState })
    expect(second.nextTimedState.turn).toBe(2)
  })
})

describe('placement grouping', () => {
  it('routes each position to its bucket and substitutes the names', () => {
    const entries = [
      entry({ id: 'bc', position: 'before_char', content: '{{char}} 在 {{user}} 面前', order: 1 }),
      entry({ id: 'ac', position: 'after_char', content: 'after_char', order: 2 }),
      entry({ id: 'ban', position: 'before_an', content: 'before_an', order: 3 }),
      entry({ id: 'aan', position: 'after_an', content: 'after_an', order: 4 }),
      entry({ id: 'depth', position: 'at_depth', content: 'at_depth', order: 5, depth: 7, role: 'user' }),
    ]
    const result = evaluateWorldInfo({ entries, messages: ['lantern'], charName: 'Lyra', userName: 'Traveler' })

    expect(result.beforeChar).toEqual(['Lyra 在 Traveler 面前'])
    expect(result.afterChar).toEqual(['after_char'])
    expect(result.beforeAn).toEqual(['before_an'])
    expect(result.afterAn).toEqual(['after_an'])
    expect(result.atDepth).toEqual([{ depth: 7, role: 'user', order: 5, content: 'at_depth' }])
    expect(result.combinedText).toBe('Lyra 在 Traveler 面前\n\nafter_char\n\nbefore_an\n\nafter_an\n\nat_depth')
  })

  it('accepts the numeric position values a card export writes', () => {
    const entries = [
      entry({ id: 'a', position: 1 as never, content: '一', order: 1 }),
      entry({ id: 'b', position: 2 as never, content: '二', order: 2 }),
      entry({ id: 'c', position: 3 as never, content: '三', order: 3 }),
      entry({ id: 'd', position: 4 as never, content: '四', order: 4 }),
    ]
    const result = evaluateWorldInfo({ entries, messages: ['lantern'] })
    expect(result.afterChar).toEqual(['一'])
    expect(result.beforeAn).toEqual(['二'])
    expect(result.afterAn).toEqual(['三'])
    expect(result.atDepth.map(d => d.content)).toEqual(['四'])
  })

  it('drops an entry whose formatted content is empty and orders by depth then order', () => {
    const entries = [
      // Non-blank content that formats to nothing: the names substitute to an
      // empty string, so the entry activates but contributes no text.
      entry({ id: 'blank', position: 'at_depth', content: '{{char}}', order: 1 }),
      entry({ id: 'deep', position: 'at_depth', content: '深', order: 1, depth: 9 }),
      entry({ id: 'shallow', position: 'at_depth', content: '浅', order: 2, depth: 2 }),
      entry({ id: 'same', position: 'at_depth', content: '同', order: 0, depth: 2 }),
    ]
    const result = evaluateWorldInfo({ entries, messages: ['lantern'], charName: '' })
    // Deepest first; equal depths fall back to order.
    expect(result.atDepth.map(d => d.content)).toEqual(['深', '同', '浅'])
    expect(result.activatedIds).toContain('blank')
  })

  it('falls back to the default names when none are given', () => {
    const named = entry({ content: '{{char}}/{{user}}' })
    const result = evaluateWorldInfo({ entries: [named], messages: ['lantern'] })
    expect(result.beforeChar).toEqual(['Character/User'])
  })
})
