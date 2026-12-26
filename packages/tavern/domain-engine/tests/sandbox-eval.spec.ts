/**
 * Live sandbox evaluator: read-only macro/template/slash execution, virtual
 * variable operations, per-rule regex tracing, ReDoS refusal, and sanitization.
 */
import { describe, expect, it } from 'vitest'
import { evaluateTavernSandbox } from '../src/sandbox-eval.ts'
import { TAVERN_REGEX_PLACEMENT, type TavernRegexRule } from '../src/types.ts'

/**
 * Build a complete regex rule with sandbox-test defaults.
 * @param overrides - Fields changed for this case.
 * @returns A complete rule.
 */
function rule(overrides: Partial<TavernRegexRule> = {}): TavernRegexRule {
  return {
    id: 'r1',
    scriptName: 'Rule 1',
    findRegex: '/hello/g',
    replaceString: 'hi',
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

describe('evaluateTavernSandbox — prompt-macro', () => {
  it('expands char, user, and getvar macros', () => {
    const out = evaluateTavernSandbox({
      template: '{{char}} greets {{user}} (HP {{getvar::hp}})',
      mode: 'prompt-macro',
      charName: 'Alice',
      userName: 'Sam',
      vars: { hp: 42 },
    })
    expect(out.mode).toBe('prompt-macro')
    expect(out.expandedText).toBe('Alice greets Sam (HP 42)')
    expect(out.finalText).toBe('Alice greets Sam (HP 42)')
    expect(out.varOps).toEqual([])
    expect(out.nextVars).toBeUndefined()
    expect(out.regexTrace).toEqual([])
    expect(out.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('collects virtual varOps and nextVars without mutating input vars', () => {
    const vars = { hp: 90 }
    const out = evaluateTavernSandbox({
      template: '{{setvar::hp::85}}{{addvar::hp::-5}}{{getvar::hp}}',
      mode: 'prompt-macro',
      vars,
    })
    expect(out.varOps).toEqual([
      { op: 'set', path: 'hp', value: 85 },
      { op: 'set', path: 'hp', value: 80 },
    ])
    expect(out.nextVars).toEqual({ hp: 80 })
    expect(vars).toEqual({ hp: 90 })
    expect(out.expandedText).toBe('80')
  })

  it('supports variable shorthand mutations against a cloned map', () => {
    const vars = { hp: 10 }
    const out = evaluateTavernSandbox({
      template: '{{.hp += 5}}{{.hp}}',
      mode: 'prompt-macro',
      vars,
    })
    expect(out.varOps).toEqual([{ op: 'set', path: 'hp', value: 15 }])
    expect(out.nextVars).toEqual({ hp: 15 })
    expect(vars).toEqual({ hp: 10 })
  })
})

describe('evaluateTavernSandbox — display-template', () => {
  it('evaluates {{#when}} and {{#each}} deterministically', () => {
    const vars = { affection: 80, items: ['key', 'lantern'] }
    const out = evaluateTavernSandbox({
      template: '{{#when::affection gte 80}}Warm{{:else}}Cold{{/when}}:{{#each::items}}{{this}},{{/each}}',
      mode: 'display-template',
      vars,
    })
    expect(out.expandedText).toBe('Warm:key,lantern,')
    expect(out.finalText).toBe('Warm:key,lantern,')
    expect(out.nextVars).toBeUndefined()
  })

  it('evaluates {{roll::1d6}} deterministically across repeated calls', () => {
    const input = {
      template: 'Roll: {{roll::1d6}}',
      mode: 'display-template' as const,
      vars: { hp: 12 },
    }
    const first = evaluateTavernSandbox(input)
    const second = evaluateTavernSandbox(input)
    expect(first.expandedText).toMatch(/^Roll: [1-6]$/u)
    expect(second.expandedText).toBe(first.expandedText)
  })
})

describe('evaluateTavernSandbox — slash-dry-run', () => {
  it('evaluates a slash pipe into virtual nextVars without mutating input', () => {
    const vars = { hp: 90 }
    const out = evaluateTavernSandbox({
      template: '/setvar hp=85 | /addvar hp=-5',
      mode: 'slash-dry-run',
      vars,
    })
    expect(out.slashOutput).toBe('hp = 85\nhp += -5')
    expect(out.expandedText).toBe(out.slashOutput)
    expect(out.varOps).toEqual([
      { op: 'set', path: 'hp', value: 85 },
      { op: 'add', path: 'hp', value: -5 },
    ])
    expect(out.nextVars).toEqual({ hp: 80 })
    expect(vars).toEqual({ hp: 90 })
  })

  it('returns empty output for non-slash input', () => {
    const out = evaluateTavernSandbox({ template: 'plain text', mode: 'slash-dry-run' })
    expect(out.slashOutput).toBe('plain text')
    expect(out.varOps).toEqual([])
    expect(out.nextVars).toBeUndefined()
  })
})

describe('evaluateTavernSandbox — regex trace and redos guard', () => {
  it('traces matched and unmatched rules individually', () => {
    const out = evaluateTavernSandbox({
      template: 'hello world',
      mode: 'display-template',
      rules: [
        rule({ id: 'a', scriptName: 'Greeting', findRegex: '/hello/g', replaceString: 'hi' }),
        rule({ id: 'b', scriptName: 'Missing', findRegex: '/absent/g', replaceString: 'X' }),
      ],
    })
    expect(out.finalText).toBe('hi world')
    expect(out.regexTrace).toHaveLength(2)
    expect(out.regexTrace[0]).toMatchObject({ id: 'a', scriptName: 'Greeting', matched: true, skippedRedos: false })
    expect(out.regexTrace[1]).toMatchObject({ id: 'b', scriptName: 'Missing', matched: false, skippedRedos: false })
    for (const trace of out.regexTrace) expect(trace.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('flags a catastrophic-backtracking rule as skippedRedos and never executes it', () => {
    const out = evaluateTavernSandbox({
      template: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!',
      mode: 'display-template',
      rules: [
        rule({
          id: 'redos',
          scriptName: 'Risky',
          findRegex: '/(a+)+$/',
          replaceString: 'BOOM',
        }),
        rule({ id: 'safe', scriptName: 'Tail', findRegex: '/!/g', replaceString: '?' }),
      ],
    })
    expect(out.finalText).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaa?')
    expect(out.regexTrace[0]).toMatchObject({ id: 'redos', skippedRedos: true, matched: false })
    expect(out.regexTrace[1]).toMatchObject({ id: 'safe', skippedRedos: false, matched: true })
  })

  it('ignores disabled and out-of-scope rules', () => {
    const out = evaluateTavernSandbox({
      template: 'hello',
      mode: 'display-template',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      depth: 2,
      rules: [
        rule({ id: 'off', disabled: true, findRegex: '/hello/g', replaceString: 'X' }),
        rule({ id: 'deep', minDepth: 5, findRegex: '/hello/g', replaceString: 'Y' }),
      ],
    })
    expect(out.finalText).toBe('hello')
    expect(out.regexTrace.map(t => t.matched)).toEqual([false, false])
  })

  it('applies rules in order with {{match}} and $1 substitution', () => {
    const out = evaluateTavernSandbox({
      template: 'Alice waves',
      mode: 'prompt-macro',
      charName: 'Alice',
      rules: [
        rule({ findRegex: '/(Alice) (waves)/', replaceString: '{{match}}!' }),
        rule({ id: 'r2', findRegex: '/Alice/', replaceString: 'Her' }),
      ],
    })
    expect(out.finalText).toBe('Her waves!')
    expect(out.regexTrace.map(t => t.matched)).toEqual([true, true])
  })
})

describe('evaluateTavernSandbox — HTML sanitization and bounds', () => {
  it('strips <script> from sanitizedHtml while keeping finalText raw', () => {
    const payload = 'Hi <script>alert(1)</script><b>there</b>'
    const out = evaluateTavernSandbox({ template: payload, mode: 'display-template' })
    expect(out.finalText).toBe(payload)
    expect(out.sanitizedHtml).toBe('Hi <b>there</b>')
    expect(out.sanitizedHtml).not.toContain('alert(1)')
  })

  it('omits sanitizedHtml when sanitizeHtml is false', () => {
    const out = evaluateTavernSandbox({
      template: '<script>alert(1)</script>',
      mode: 'display-template',
      sanitizeHtml: false,
    })
    expect(out.sanitizedHtml).toBeUndefined()
    expect(out.finalText).toContain('<script>')
  })

  it('returns empty safe output on blank or whitespace-only input', () => {
    for (const template of ['', '   \n\t ']) {
      const out = evaluateTavernSandbox({ template, mode: 'prompt-macro', vars: { hp: 1 } })
      expect(out.expandedText).toBe('')
      expect(out.finalText).toBe('')
      expect(out.sanitizedHtml).toBe('')
      expect(out.varOps).toEqual([])
      expect(out.regexTrace).toEqual([])
    }
  })

  it('caps oversized templates at the safety limit', () => {
    const out = evaluateTavernSandbox({
      template: 'x'.repeat(200_050),
      mode: 'display-template',
      sanitizeHtml: false,
    })
    expect(out.finalText.length).toBe(200_000)
  })
})
