/**
 * Regex script execution: pattern parsing, find-pattern interpolation, the
 * backtracking guard, and every stage/flag/depth filter that decides whether a
 * rule runs. Each refusal here decides whether a card's script reaches a turn.
 */
import { describe, expect, it } from 'vitest'
import {
  applyTavernRegex,
  escapeRegExpLiteral,
  hasCatastrophicBacktracking,
} from '../src/regex-engine.ts'
import {
  TAVERN_PROMPT_PLACEMENT,
  TAVERN_REGEX_PLACEMENT,
  type TavernRegexRule,
} from '../src/types.ts'

/**
 * Build a rule with the defaults an imported card produces.
 * @param overrides - Fields the case under test changes.
 * @returns A complete rule.
 */
function rule(overrides: Partial<TavernRegexRule> = {}): TavernRegexRule {
  return {
    id: 'r',
    scriptName: 'Rule',
    findRegex: '/x/g',
    replaceString: 'X',
    trimStrings: [],
    placement: [TAVERN_REGEX_PLACEMENT.AI_OUTPUT],
    disabled: false,
    markdownOnly: false,
    promptOnly: false,
    runOnEdit: true,
    minDepth: null,
    maxDepth: null,
    ...overrides,
  }
}

describe('escapeRegExpLiteral', () => {
  it('escapes every metacharacter and leaves plain text alone', () => {
    expect(escapeRegExpLiteral('a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o'))
      .toBe('a\\.b\\*c\\+d\\?e\\^f\\$g\\{h\\}i\\(j\\)k\\|l\\[m\\]n\\\\o')
    expect(escapeRegExpLiteral('plain text 123')).toBe('plain text 123')
  })

  it('produces a pattern that matches the literal text', () => {
    const escaped = escapeRegExpLiteral('a.c')
    expect(new RegExp(escaped, 'u').test('a.c')).toBe(true)
    expect(new RegExp(escaped, 'u').test('abc')).toBe(false)
  })
})

describe('parseRegexString', () => {
  it('reads a slash-delimited pattern with its flags', () => {
    const out = applyTavernRegex({
      text: 'AAA bbb',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '/aaa/i', replaceString: 'X' })],
    })
    expect(out).toBe('X bbb')
  })

  it('drops flags the engine does not accept', () => {
    const out = applyTavernRegex({
      text: 'abc',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '/b/gzq', replaceString: 'X' })],
    })
    expect(out).toBe('aXc')
  })

  it('reads a bare pattern as a global unicode regex', () => {
    const out = applyTavernRegex({
      text: 'x x',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: 'x', replaceString: 'Y' })],
    })
    expect(out).toBe('Y Y')
  })

  it('skips a rule whose pattern does not compile', () => {
    for (const findRegex of ['/[unclosed/g', '(unclosed', '']) {
      const out = applyTavernRegex({
        text: 'unchanged',
        placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
        rules: [rule({ findRegex })],
      })
      expect(out, findRegex).toBe('unchanged')
    }
  })

  it('skips a slash-delimited pattern with no closing slash', () => {
    // A leading slash with no second slash falls through to the bare-pattern
    // path, where the slash is a literal character the match consumes.
    const out = applyTavernRegex({
      text: 'a/b',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '/b', replaceString: 'X' })],
    })
    expect(out).toBe('aX')
  })

  it('skips a pattern that is only a slash', () => {
    const out = applyTavernRegex({
      text: 'a/b',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '/', replaceString: 'X' })],
    })
    expect(out).toBe('aXb')
  })
})

describe('interpolateFindPattern', () => {
  it('substitutes the names only in the two enabled modes', () => {
    const out = applyTavernRegex({
      text: 'Lyra meets Traveler',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '{{char}}', replaceString: 'X', substituteRegex: 1 })],
      charName: 'Lyra',
      userName: 'Traveler',
    })
    expect(out).toBe('X meets Traveler')

    const userOut = applyTavernRegex({
      text: 'Lyra meets Traveler',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '{{user}}', replaceString: 'X', substituteRegex: 2 })],
      charName: 'Lyra',
      userName: 'Traveler',
    })
    expect(userOut).toBe('Lyra meets X')
  })

  it('leaves the pattern alone in the disabled and unknown modes', () => {
    // In mode 1 the name is interpolated, so the pattern matches and the rule
    // runs. In every other mode the literal `{{char}}` stays, and an unescaped
    // brace is a syntax error under the `u` flag, so the rule is skipped.
    const interpolated = applyTavernRegex({
      text: 'Lyra stays',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '{{char}}', replaceString: 'X', substituteRegex: 1 })],
      charName: 'Lyra',
    })
    expect(interpolated).toBe('X stays')

    for (const mode of [0, undefined, 3]) {
      const out = applyTavernRegex({
        text: 'Lyra stays',
        placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
        rules: [rule({ findRegex: '{{char}}', replaceString: 'X', substituteRegex: mode as never })],
        charName: 'Lyra',
      })
      expect(out, String(mode)).toBe('Lyra stays')
    }
  })

  it('escapes the names in mode 2 and leaves them raw in mode 1', () => {
    const escaped = applyTavernRegex({
      text: 'a.c',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '{{char}}', replaceString: 'X', substituteRegex: 2 })],
      charName: 'a.c',
    })
    // Mode 2 escapes the metacharacters, so the pattern matches only the literal.
    expect(escaped).toBe('X')

    const raw = applyTavernRegex({
      text: 'abc',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '{{char}}', replaceString: 'X', substituteRegex: 1 })],
      charName: 'a.c',
    })
    // Mode 1 interpolates raw, so the metacharacter matches any character.
    expect(raw).toBe('X')
  })
})

describe('hasCatastrophicBacktracking', () => {
  it('refuses a group with an unbounded outer and an unbounded inner quantifier', () => {
    for (const pattern of ['(a+)+', '(a*)*', '(\\w+|x)+b', '(a+){2,}', '(a*){3,}', '(?:(?:a+))+']) {
      expect(hasCatastrophicBacktracking(pattern), pattern).toBe(true)
    }
  })

  it('accepts a bounded pattern and one with no nesting', () => {
    for (const pattern of ['a+', '(a+)', '(a+){2}', '(a+){2,3}', '[a+]+', '(a\\+)+', 'abc', '(?:a|b)+']) {
      expect(hasCatastrophicBacktracking(pattern), pattern).toBe(false)
    }
  })

  it('ignores quantifiers inside a character class and after an escape', () => {
    expect(hasCatastrophicBacktracking('([a+])+')).toBe(false)
    expect(hasCatastrophicBacktracking('(a\\+)+')).toBe(false)
    expect(hasCatastrophicBacktracking('([{2,}])+')).toBe(false)
  })

  it('sees a group nested inside another group', () => {
    // The earlier `[^()]*` scan could not match this shape.
    expect(hasCatastrophicBacktracking('(?:(?:a+))+')).toBe(true)
    expect(hasCatastrophicBacktracking('((a+))+')).toBe(true)
  })

  it('tolerates an unbalanced closing parenthesis', () => {
    expect(hasCatastrophicBacktracking('a)+')).toBe(false)
    expect(hasCatastrophicBacktracking('(a+')).toBe(false)
  })

  it('recognises only the unbounded brace form', () => {
    expect(hasCatastrophicBacktracking('(a+){2,}')).toBe(true)
    expect(hasCatastrophicBacktracking('(a+){2}')).toBe(false)
    expect(hasCatastrophicBacktracking('(a+){2,3}')).toBe(false)
  })
})

describe('applyTavernRegex: stage and flag filters', () => {
  it('returns the text unchanged for empty text or no rules', () => {
    expect(applyTavernRegex({ text: '', placement: 2, rules: [rule()] })).toBe('')
    expect(applyTavernRegex({ text: 'abc', placement: 2, rules: [] })).toBe('abc')
  })

  it('skips a disabled rule', () => {
    expect(applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ disabled: true })],
    })).toBe('x')
  })

  it('matches the prompt stage against every SillyTavern target plus its own', () => {
    for (const placement of [
      TAVERN_REGEX_PLACEMENT.USER_INPUT,
      TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      TAVERN_REGEX_PLACEMENT.SLASH_COMMAND,
      TAVERN_REGEX_PLACEMENT.WORLD_INFO,
      TAVERN_REGEX_PLACEMENT.REASONING,
      TAVERN_PROMPT_PLACEMENT,
    ]) {
      const out = applyTavernRegex({
        text: 'x',
        placement: TAVERN_PROMPT_PLACEMENT,
        rules: [rule({ placement: [placement] })],
      })
      expect(out, String(placement)).toBe('X')
    }
  })

  it('requires an exact placement match outside the prompt stage', () => {
    expect(applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.USER_INPUT,
      rules: [rule({ placement: [TAVERN_REGEX_PLACEMENT.AI_OUTPUT] })],
    })).toBe('x')

    expect(applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.USER_INPUT,
      rules: [rule({ placement: [TAVERN_REGEX_PLACEMENT.USER_INPUT] })],
    })).toBe('X')
  })

  it('defaults an empty placement list to AI_OUTPUT', () => {
    expect(applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ placement: [] })],
    })).toBe('X')
    expect(applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.USER_INPUT,
      rules: [rule({ placement: [] })],
    })).toBe('x')
  })

  it('skips a rule that does not run on edit during an edit', () => {
    expect(applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ runOnEdit: false })],
      isEdit: true,
    })).toBe('x')
    expect(applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ runOnEdit: false })],
    })).toBe('X')
  })

  it('skips a rule whose channel flags disagree with the caller', () => {
    expect(applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ promptOnly: true })],
      markdownOnly: true,
    })).toBe('x')
    expect(applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ markdownOnly: true })],
      promptOnly: true,
    })).toBe('x')
    expect(applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ markdownOnly: true, promptOnly: true })],
    })).toBe('X')
  })

  it('applies the depth bounds inclusively', () => {
    const bounded = rule({ minDepth: 2, maxDepth: 4 })
    for (const [depth, expected] of [[0, 'x'], [1, 'x'], [2, 'X'], [4, 'X'], [5, 'x']] as const) {
      expect(applyTavernRegex({
        text: 'x',
        placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
        rules: [bounded],
        depth,
      }), String(depth)).toBe(expected)
    }
  })

  it('skips a rule whose pattern would backtrack catastrophically', () => {
    const evil = 'a'.repeat(30) + 'b'
    expect(applyTavernRegex({
      text: evil,
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '(a+)+b' })],
    })).toBe(evil)
  })
})

describe('applyTavernRegex: replacement', () => {
  it('substitutes the match, the numbered groups, and the names', () => {
    const out = applyTavernRegex({
      text: 'Lyra: hello',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({
        findRegex: '/(\\w+): (\\w+)/',
        replaceString: '$2 by {{char}} for {{user}} (match {{match}})',
      })],
      charName: 'Lyra',
      userName: 'Traveler',
    })
    expect(out).toBe('hello by Lyra for Traveler (match Lyra: hello)')
  })

  it('resolves an out-of-range group index to the empty string', () => {
    const out = applyTavernRegex({
      text: 'abc',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '/(b)/', replaceString: '[$1][$9]' })],
    })
    expect(out).toBe('a[b][]c')
  })

  it('resolves a group holding an object to the empty string', () => {
    // A named-group match passes the groups object as the last argument.
    const out = applyTavernRegex({
      text: 'abc',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ findRegex: '/(?<mid>b)/', replaceString: '[$1]' })],
    })
    expect(out).toBe('a[b]c')
  })

  it('trims the configured strings from the match before substituting it', () => {
    const out = applyTavernRegex({
      text: 'a[OOC]b',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({
        findRegex: '/\\[OOC\\]/',
        replaceString: '«{{match}}»',
        trimStrings: ['[', ']', ''],
      })],
    })
    expect(out).toBe('a«OOC»b')
  })

  it('leaves an unmatched rule alone and chains the ones that match', () => {
    const out = applyTavernRegex({
      text: 'abc',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [
        rule({ id: 'a', findRegex: '/a/', replaceString: '1' }),
        rule({ id: 'b', findRegex: '/z/', replaceString: '2' }),
        rule({ id: 'c', findRegex: '/1/', replaceString: '3' }),
      ],
    })
    expect(out).toBe('3bc')
  })

  it('defaults the names when the caller omits them', () => {
    const out = applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ replaceString: '{{char}}/{{user}}' })],
    })
    expect(out).toBe('Character/User')
  })

  it('defaults the depth to zero when the caller omits it', () => {
    const out = applyTavernRegex({
      text: 'x',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule({ minDepth: 1 })],
    })
    expect(out).toBe('x')
  })
})
