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


describe('renderTavernDisplayTemplate v2 sandbox macros', () => {
  it('supports setvar, addvar, incvar, decvar without mutating caller vars', () => {
    const original: Record<string, unknown> = { score: 10, label: '序' }
    const out = renderTavernDisplayTemplate(
      '{{setvar::gold::5}}{{addvar::gold::3}}{{incvar::score}}/{{decvar::gold}}/{{getvar::gold}}/{{addvar::label::章}}{{getvar::label}}{{#when::gold::gte::7}}!{{/when}}',
      { vars: original },
    )
    expect(out).toBe('11/7/7/序章!')
    expect(original).toEqual({ score: 10, label: '序' })
  })

  it('collapses adjacent whitespace around {{trim}}', () => {
    const out = renderTavernDisplayTemplate('第一句  \n  {{trim}}  \n  第二句')
    expect(out).toBe('第一句第二句')
  })

  it('evaluates random, pick, and roll deterministically for a given seed', () => {
    const tpl = '{{random::红::蓝::绿}}|{{pick::剑::盾::杖}}|{{roll::2d6+3}}'
    const a = renderTavernDisplayTemplate(tpl, { seed: 'tavern-seed-42' })
    const b = renderTavernDisplayTemplate(tpl, { seed: 'tavern-seed-42' })
    expect(a).toBe(b)
    const parts = a.split('|')
    expect(['红', '蓝', '绿']).toContain(parts[0])
    expect(['剑', '盾', '杖']).toContain(parts[1])
    const rollVal = Number(parts[2])
    expect(rollVal).toBeGreaterThanOrEqual(5)
    expect(rollVal).toBeLessThanOrEqual(15)
  })

  it('iterates arrays with {{#each}} supporting this, @index, object props, else, and item cap', () => {
    const items = [
      { name: '短剑', qty: 1 },
      { name: '药水', qty: 3 },
    ]
    const out = renderTavernDisplayTemplate(
      '{{#each bag}}[{{@index}}:{{.name}}x{{getvar::this.qty}}]{{/each}}',
      { vars: { bag: items } },
    )
    expect(out).toBe('[0:短剑x1][1:药水x3]')

    const empty = renderTavernDisplayTemplate('{{#each bag}}x{{:else}}空背包{{/each}}', { vars: { bag: [] } })
    expect(empty).toBe('空背包')

    const huge = Array.from({ length: 120 }, (_, i) => String(i))
    const capped = renderTavernDisplayTemplate('{{#each list}}#{{/each}}', { vars: { list: huge } })
    expect(capped.length).toBe(64)
  })

  it('enforces macro step budget cleanly without hanging', () => {
    const many = '{{incvar::c}},'.repeat(800)
    const start = performance.now()
    const out = renderTavernDisplayTemplate(many, { vars: {} })
    expect(performance.now() - start).toBeLessThan(100)
    expect(out.endsWith(',500')).toBe(true)
    expect(out).not.toContain(',501')
  })
})
