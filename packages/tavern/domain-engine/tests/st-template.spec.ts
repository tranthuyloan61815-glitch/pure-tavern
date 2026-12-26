/**
 * Display-layer SillyTavern conditional template rendering.
 *
 * Conditions stay in a pure, eval-free evaluator while card text can nest
 * `{{#when}}`, `{{#if}}`, and `{{#unless}}` blocks around Markdown and macros.
 */
import { describe, expect, it } from 'vitest'
import { renderTavernDisplayTemplate, type TavernTemplateContext } from '../src/st-template.ts'

const vars: Record<string, unknown> = {
  affection: 80,
  'stats.hp': 12,
  mood: 'happy',
  inventory: ['key', 'lantern'],
  npc: { alice: { mood: 'warm' }, bob: { mood: 'cold' } },
  flag: false,
  zero: 0,
  empty: '',
  note: 'warm welcome',
  tags: ['friend', 'ally'],
}
const ctx: TavernTemplateContext = {
  vars,
  charName: 'Alice',
  userName: 'Sam',
}

describe('renderTavernDisplayTemplate — plain text and macro basics', () => {
  it('returns text with no template tags verbatim', () => {
    const text = '# Chapter 1\n\nHello, **world**. `{{code}}` stays.'
    expect(renderTavernDisplayTemplate(text, ctx)).toBe(text)
  })

  it('replaces {{getvar::path}} and {{getglobalvar::path}} in bodies', () => {
    expect(renderTavernDisplayTemplate('Mood: {{getvar::mood}} / {{getglobalvar::npc.alice.mood}}', ctx))
      .toBe('Mood: happy / warm')
  })

  it('resolves $.affection and stats.hp dot-paths', () => {
    expect(renderTavernDisplayTemplate('{{getvar::$.affection}} {{getvar::stats.hp}}', ctx))
      .toBe('80 12')
  })

  it('replaces {{char}} and {{user}} only when names are supplied', () => {
    expect(renderTavernDisplayTemplate('{{char}} smiles at {{user}}.', ctx)).toBe('Alice smiles at Sam.')
    expect(renderTavernDisplayTemplate('{{char}} smiles at {{user}}.', {}))
      .toBe('{{char}} smiles at {{user}}.')
    expect(renderTavernDisplayTemplate('{{char}}', { charName: 'Alice' })).toBe('Alice')
    expect(renderTavernDisplayTemplate('{{user}}', { userName: 'Sam' })).toBe('Sam')
  })

  it('preserves Markdown surrounding rendered blocks', () => {
    const src = '**Intro**\n\n{{#when::mood is happy}}\n*She beams.*\n{{:else}}\n*She frowns.*\n{{/when}}\n\n> End'
    expect(renderTavernDisplayTemplate(src, ctx)).toBe('**Intro**\n\n*She beams.*\n\n> End')
  })
})

describe('renderTavernDisplayTemplate — {{#when}} operators', () => {
  const run = (expr: string, context: TavernTemplateContext = ctx): string =>
    renderTavernDisplayTemplate(`{{#when::${expr}}}YES{{:else}}NO{{/when}}`, context)

  it('evaluates equality operators: is, ==, eq', () => {
    expect(run('affection is 80')).toBe('YES')
    expect(run('mood == happy')).toBe('YES')
    expect(run('eq {{getvar::mood}} "happy"')).toBe('YES')
    expect(run('mood is sad')).toBe('NO')
    expect(run('affection eq 79')).toBe('NO')
  })

  it('evaluates inequality operators: is not, !=, neq', () => {
    expect(run('mood is not sad')).toBe('YES')
    expect(run('affection != 12')).toBe('YES')
    expect(run('neq mood "happy"')).toBe('NO')
    expect(run('mood != happy')).toBe('NO')
  })

  it('evaluates ordering operators: gt, >, gte, >=, lt, <, lte, <=', () => {
    expect(run('affection gt 50')).toBe('YES')
    expect(run('affection > 80')).toBe('NO')
    expect(run('affection gte 80')).toBe('YES')
    expect(run('affection >= 81')).toBe('NO')
    expect(run('affection lt 100')).toBe('YES')
    expect(run('affection < 80')).toBe('NO')
    expect(run('affection lte 80')).toBe('YES')
    expect(run('affection <= 79')).toBe('NO')
  })

  it('rejects non-finite numbers in numeric comparisons', () => {
    expect(run('mood > 5')).toBe('NO')
    expect(run('affection > Infinity')).toBe('NO')
  })

  it('compares trimmed string values', () => {
    expect(run('mood is " happy "')).toBe('YES')
    expect(run('" warm " == npc.alice.mood')).toBe('YES')
    expect(run('affection::gte::80')).toBe('YES')
  })

  it('evaluates in and not in for arrays and substrings', () => {
    expect(run('key in {{getvar::inventory}}')).toBe('YES')
    expect(run('sword not in {{getvar::inventory}}')).toBe('YES')
    expect(run('warm in note')).toBe('YES')
    expect(run('cold in note')).toBe('NO')
    expect(run('friend in [friend, ally]')).toBe('YES')
  })

  it('evaluates and / or with comparison operands', () => {
    expect(run('affection gt 50 and mood is happy')).toBe('YES')
    expect(run('affection gt 50 and mood is sad')).toBe('NO')
    expect(run('affection lt 10 or mood is happy')).toBe('YES')
    expect(run('affection lt 10 or mood is sad')).toBe('NO')
  })

  it('supports unary truthiness and not:: / not prefix', () => {
    expect(run('flag')).toBe('NO')
    expect(run('mood')).toBe('YES')
    expect(run('not::flag')).toBe('YES')
    expect(run('not mood')).toBe('NO')
    expect(run('not::{{getvar::zero}}')).toBe('YES')
  })

  it('accepts space-separated #when and {{else}} alias', () => {
    expect(renderTavernDisplayTemplate('{{#when affection is 80}}A{{else}}B{{/when}}', ctx)).toBe('A')
    expect(renderTavernDisplayTemplate('{{#when affection is 0}}A{{else}}B{{/when}}', ctx)).toBe('B')
  })

  it('uses the truthiness falsy set for bare conditions', () => {
    for (const value of ['false', '0', 'off', '']) {
      expect(run(`"${value}"`, ctx)).toBe('NO')
    }
    expect(run('"true"')).toBe('YES')
  })

  it('resolves getvar inside conditions', () => {
    expect(run('{{getvar::npc.alice.mood}} is warm')).toBe('YES')
    expect(run('{{getvar::affection}} gte {{getvar::stats.hp}}')).toBe('YES')
  })
})

describe('renderTavernDisplayTemplate — {{#if}} and {{#unless}}', () => {
  it('evaluates #if truthiness, comparisons, and :else', () => {
    expect(renderTavernDisplayTemplate('{{#if mood}}yes{{:else}}no{{/if}}', ctx)).toBe('yes')
    expect(renderTavernDisplayTemplate('{{#if flag}}yes{{:else}}no{{/if}}', ctx)).toBe('no')
    expect(renderTavernDisplayTemplate('{{#if affection > 60}}high{{:else}}low{{/if}}', ctx)).toBe('high')
    expect(renderTavernDisplayTemplate('{{#if npc.bob.mood}}yes{{:else}}no{{/if}}', ctx)).toBe('yes')
  })

  it('evaluates #unless as a negated truthy check', () => {
    expect(renderTavernDisplayTemplate('{{#unless flag}}ok{{:else}}no{{/unless}}', ctx)).toBe('ok')
    expect(renderTavernDisplayTemplate('{{#unless mood}}ok{{:else}}no{{/unless}}', ctx)).toBe('no')
    expect(renderTavernDisplayTemplate('{{#unless affection < 10}}ok{{/unless}}', ctx)).toBe('ok')
  })
})

describe('renderTavernDisplayTemplate — nesting', () => {
  it('resolves mixed nested blocks inside-out', () => {
    const src = [
      '{{#when::affection gte 80}}',
      '  {{#if mood is happy}}',
      '    {{char}} is delighted.',
      '  {{:else}}',
      '    {{char}} is calm.',
      '  {{/if}}',
      '{{:else}}',
      '  {{#unless flag}}',
      '    {{char}} is distant.',
      '  {{/unless}}',
      '{{/when}}',
    ].join('\n')
    expect(renderTavernDisplayTemplate(src, ctx).trim()).toBe('{{char}} is delighted.'.replace('{{char}}', 'Alice'))
  })

  it('does not evaluate the unselected branch', () => {
    const src = '{{#when::flag}}SHOULD NOT {{getvar::mood}}{{:else}}{{getvar::mood}}{{/when}}'
    expect(renderTavernDisplayTemplate(src, ctx)).toBe('happy')
  })
})

describe('renderTavernDisplayTemplate — safety', () => {
  it('rejects __proto__, constructor, and prototype path segments', () => {
    const hostile: TavernTemplateContext = { vars: {} }
    expect(renderTavernDisplayTemplate('{{getvar::__proto__.polluted}}', hostile)).toBe('')
    expect(renderTavernDisplayTemplate('{{getvar::constructor.prototype.polluted}}', hostile)).toBe('')
    expect(renderTavernDisplayTemplate('{{getvar::npc.prototype}}', hostile)).toBe('')
    expect(renderTavernDisplayTemplate('{{#when::__proto__ is x}}YES{{:else}}NO{{/when}}', hostile)).toBe('NO')
    expect(renderTavernDisplayTemplate('{{#when::constructor}}YES{{:else}}NO{{/when}}', hostile)).toBe('NO')
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('never executes embedded JavaScript in conditions or bodies', () => {
    const src = '{{#when::"x"; globalThis.pwned = true; "x" is "x"}}BOOM{{/when}}'
    expect(renderTavernDisplayTemplate(src, ctx)).toBe('')
    expect((globalThis as Record<string, unknown>)['pwned']).toBeUndefined()
  })

  it('degrades safely on unclosed and mismatched blocks', () => {
    expect(() => renderTavernDisplayTemplate('{{#when::mood is happy}}unclosed', ctx)).not.toThrow()
    expect(renderTavernDisplayTemplate('{{#when::mood is happy}}unclosed', ctx))
      .toBe('{{#when::mood is happy}}unclosed')
    expect(renderTavernDisplayTemplate('before {{#when::mood}}A{{/if}} after', ctx))
      .toBe('before {{#when::mood}}A{{/if}} after')
    expect(renderTavernDisplayTemplate('{{/when}}stray', ctx)).toBe('{{/when}}stray')
    expect(renderTavernDisplayTemplate('{{#when::mood}}A{{:else}}B{{:else}}C{{/when}}', ctx))
      .toBe('A')
  })

  it('bounds nesting depth and expression recursion without hanging', () => {
    const deep = `${'{{#when::mood}}'.repeat(40)}core${'{{/when}}'.repeat(40)}`
    expect(renderTavernDisplayTemplate(deep, ctx)).toContain('core')
    const longExpr = `mood ${'and mood is happy '.repeat(1000)}and mood is happy`
    expect(renderTavernDisplayTemplate(`{{#when::${longExpr}}}YES{{:else}}NO{{/when}}`, ctx))
      .toBe('NO')
  })

  it('resists ReDoS-style brace and operator runs', () => {
    const start = Date.now()
    const braces = `${'{{'.repeat(4000)}${'a'.repeat(4000)}${'}'.repeat(4000)}`
    expect(() => renderTavernDisplayTemplate(braces, ctx)).not.toThrow()
    const ops = `{{#when::${'a and '.repeat(2000)}a}}YES{{:else}}NO{{/when}}`
    expect(() => renderTavernDisplayTemplate(ops, ctx)).not.toThrow()
    expect(Date.now() - start).toBeLessThan(5000)
  })
})
