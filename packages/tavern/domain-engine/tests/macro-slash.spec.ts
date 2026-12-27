/**
 * Macro expansion beyond the flat pass: the scoped `{{if}}` tree, the Mini-EJS
 * subset, brace unescaping, and the STscript pipe runner. Each decides what a
 * card's template or a slash command emits into a turn.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  evaluateMiniEjs,
  executeSlashCommand,
  expandDynamicMacros,
  isTavernFalsy,
  unescapeBraces,
} from '../src/macro-slash.ts'
import type { MvuCommand } from '../src/types.ts'

describe('isTavernFalsy', () => {
  it('treats the SillyTavern falsy set as false and everything else as true', () => {
    for (const falsy of ['', '   ', 'false', 'FALSE', ' False ', '0', 'off', 'OFF']) {
      expect(isTavernFalsy(falsy), JSON.stringify(falsy)).toBe(true)
    }
    for (const truthy of ['no', 'yes', '1', 'true', 'text', '0.0', 'offline']) {
      expect(isTavernFalsy(truthy), JSON.stringify(truthy)).toBe(false)
    }
  })
})

describe('unescapeBraces', () => {
  it('reduces an escaped brace to the bare character', () => {
    expect(unescapeBraces('\\{\\{if\\}\\}')).toBe('{{if}}')
    expect(unescapeBraces('a\\{b\\}c')).toBe('a{b}c')
    expect(unescapeBraces('no escapes')).toBe('no escapes')
  })
})

describe('evaluateMiniEjs', () => {
  it('returns text with no EJS tag unchanged', () => {
    expect(evaluateMiniEjs('plain text')).toBe('plain text')
  })

  it('evaluates a comparison block and picks the branch', () => {
    expect(evaluateMiniEjs('<% if (a >= 5) { %>high<% } %>', { a: 9 })).toBe('high')
    expect(evaluateMiniEjs('<% if (a >= 5) { %>high<% } %>', { a: 1 })).toBe('')
    expect(evaluateMiniEjs('<% if (a >= 5) { %>high<% } else { %>low<% } %>', { a: 1 })).toBe('low')
  })

  it('evaluates every comparison operator', () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['<% if (a === 1) { %>y<% } %>', { a: 1 }, 'y'],
      ['<% if (a !== 1) { %>y<% } %>', { a: 2 }, 'y'],
      ['<% if (a == 1) { %>y<% } %>', { a: 1 }, 'y'],
      ['<% if (a != 1) { %>y<% } %>', { a: 2 }, 'y'],
      ['<% if (a > 1) { %>y<% } %>', { a: 2 }, 'y'],
      ['<% if (a < 1) { %>y<% } %>', { a: 0 }, 'y'],
      ['<% if (a <= 1) { %>y<% } %>', { a: 1 }, 'y'],
    ]
    for (const [template, vars, expected] of cases) {
      expect(evaluateMiniEjs(template, vars), template).toBe(expected)
    }
  })

  it('reads a right-hand literal of each form', () => {
    expect(evaluateMiniEjs('<% if (a == "x") { %>y<% } %>', { a: 'x' })).toBe('y')
    expect(evaluateMiniEjs("<% if (a == 'x') { %>y<% } %>", { a: 'x' })).toBe('y')
    expect(evaluateMiniEjs('<% if (a == true) { %>y<% } %>', { a: true })).toBe('y')
    expect(evaluateMiniEjs('<% if (a == false) { %>y<% } %>', { a: false })).toBe('y')
    expect(evaluateMiniEjs('<% if (a == null) { %>y<% } %>', { a: null })).toBe('y')
    expect(evaluateMiniEjs('<% if (a == 1.5) { %>y<% } %>', { a: 1.5 })).toBe('y')
    // An unquoted right-hand word reads a variable.
    expect(evaluateMiniEjs('<% if (a == b) { %>y<% } %>', { a: 1, b: 1 })).toBe('y')
  })

  it('treats a condition with no operator as a truthiness test', () => {
    expect(evaluateMiniEjs('<% if (a) { %>y<% } %>', { a: 1 })).toBe('y')
    expect(evaluateMiniEjs('<% if (a) { %>y<% } %>', { a: 0 })).toBe('')
    expect(evaluateMiniEjs('<% if (a) { %>y<% } %>', {})).toBe('')
  })

  it('reads a nested path and a getvar call', () => {
    expect(evaluateMiniEjs('<% if (o.k) { %>y<% } %>', { o: { k: 1 } })).toBe('y')
    // The condition pattern stops at the first `)`, so a `getvar(...)` call — which
    // carries its own closing parenthesis — leaves the whole tag unevaluated.
    expect(evaluateMiniEjs("<% if (getvar('o.k')) { %>y<% } %>", { o: { k: 1 } }))
      .toBe("<% if (getvar('o.k')) { %>y<% } %>")
  })

  it('substitutes a getvar call in an expression tag', () => {
    // An expression tag has no such limit, so a `getvar(...)` call resolves.
    expect(evaluateMiniEjs("<%= getvar('o.k') %>", { o: { k: 'v' } })).toBe('v')
    expect(evaluateMiniEjs('<%= getvar("o.k") %>', { o: { k: 'v' } })).toBe('v')
  })

  it('substitutes an expression tag with either delimiter', () => {
    expect(evaluateMiniEjs('<%= a %>', { a: 1 })).toBe('1')
    expect(evaluateMiniEjs('<%- a %>', { a: 'x' })).toBe('x')
    expect(evaluateMiniEjs("<%= getvar('o.k') %>", { o: { k: 'v' } })).toBe('v')
    expect(evaluateMiniEjs('<%= missing %>', {})).toBe('')
  })

  it('answers false for a comparison operator it does not implement', () => {
    // The condition regex matches any operator, so an unknown one reaches the
    // switch default and the block picks its else branch.
    expect(evaluateMiniEjs('<% if (a <> 1) { %>y<% } else { %>n<% } %>', { a: 1 })).toBe('n')
    expect(evaluateMiniEjs('<% if (a => 1) { %>y<% } else { %>n<% } %>', { a: 1 })).toBe('n')
    expect(evaluateMiniEjs('<% if (a & 1) { %>y<% } else { %>n<% } %>', { a: 1 })).toBe('n')
  })

  it('leaves an unbalanced block alone', () => {
    expect(evaluateMiniEjs('<% if (a) { %>y', { a: 1 })).toBe('<% if (a) { %>y')
  })
})

describe('expandDynamicMacros: scoped conditionals', () => {
  it('returns an empty string for empty input', () => {
    expect(expandDynamicMacros('')).toBe('')
  })

  it('leaves text with no opener or no if tag unchanged', () => {
    expect(expandDynamicMacros('plain')).toBe('plain')
    expect(expandDynamicMacros('{{char}}', { charName: 'Lyra' })).toBe('Lyra')
  })

  it('picks a branch and leaves an unselected macro unexpanded', () => {
    const ctx = { vars: { on: true, off: false } }
    expect(expandDynamicMacros('{{if .on}}YES{{else}}NO{{/if}}', ctx)).toBe('YES')
    expect(expandDynamicMacros('{{if .off}}YES{{else}}NO{{/if}}', ctx)).toBe('NO')
    // A block with no else branch emits nothing when the condition is false.
    expect(expandDynamicMacros('{{if .off}}YES{{/if}}', ctx)).toBe('')
  })

  it('inverts a negated condition', () => {
    expect(expandDynamicMacros('{{if !.off}}YES{{/if}}', { vars: { off: false } })).toBe('YES')
    expect(expandDynamicMacros('{{if !.on}}YES{{/if}}', { vars: { on: true } })).toBe('')
  })

  it('reads a local and a global variable shorthand in a condition', () => {
    expect(expandDynamicMacros('{{if .a}}Y{{/if}}', { vars: { a: 1 } })).toBe('Y')
    expect(expandDynamicMacros('{{if $g}}Y{{/if}}', { globalVars: { g: 1 } })).toBe('Y')
    expect(expandDynamicMacros('{{if $g}}Y{{/if}}', {})).toBe('')
  })

  it('resolves a bare zero-argument macro name in a condition', () => {
    expect(expandDynamicMacros('{{if description}}Y{{else}}N{{/if}}', { description: '有' })).toBe('Y')
    expect(expandDynamicMacros('{{if description}}Y{{else}}N{{/if}}', { description: '' })).toBe('N')
    // A macro that takes arguments is not a bare-name condition, so the name
    // itself stays literal and reads as truthy.
    expect(expandDynamicMacros('{{if getvar}}Y{{else}}N{{/if}}', {})).toBe('Y')
    // An unregistered word stays literal, so it is truthy.
    expect(expandDynamicMacros('{{if notAMacro}}Y{{else}}N{{/if}}', {})).toBe('Y')
  })

  it('resolves a nested macro inside a condition', () => {
    expect(expandDynamicMacros('{{if {{getvar::a}}}}Y{{else}}N{{/if}}', { vars: { a: 1 } })).toBe('Y')
    expect(expandDynamicMacros('{{if {{getvar::a}}}}Y{{else}}N{{/if}}', { vars: { a: 0 } })).toBe('N')
  })

  it('resolves nested blocks from the inside out', () => {
    const ctx = { vars: { a: true, b: false } }
    expect(expandDynamicMacros('{{if .a}}A{{if .b}}B{{else}}C{{/if}}{{/if}}', ctx)).toBe('AC')
    expect(expandDynamicMacros('{{if .b}}A{{if .a}}B{{/if}}{{/if}}', ctx)).toBe('')
  })

  it('keeps a paired block when a later opener never closes', () => {
    // The trailing typo must not disable the conditional that already paired.
    expect(expandDynamicMacros('{{if .on}}a{{/if}}{{if .on}}b', { vars: { on: true } }))
      .toBe('a{{if .on}}b')
    expect(expandDynamicMacros('{{if .on}}unclosed', { vars: { on: true } }))
      .toBe('{{if .on}}unclosed')
    // An opener whose braces never pair leaves the whole template literal.
    expect(expandDynamicMacros('{{if .a}}x')).toBe('{{if .a}}x')
    // An opener with no closing braces at all stops the tree build immediately.
    expect(expandDynamicMacros('{{if .a')).toBe('{{if .a')
    expect(expandDynamicMacros('x{{if .a')).toBe('x{{if .a')
    // A template whose only block never closes and whose tail is empty.
    expect(expandDynamicMacros('{{if .on}}', { vars: { on: true } })).toBe('{{if .on}}')
  })

  it('keeps a closing tag with no opener and an else with no block as literal text', () => {
    expect(expandDynamicMacros('text{{/if}}more')).toBe('text{{/if}}more')
    expect(expandDynamicMacros('text{{else}}more')).toBe('text{{else}}more')
    // A stray close after a real block pairs nothing and stays literal.
    expect(expandDynamicMacros('{{if .a}}x{{/if}}{{/if}}', { vars: { a: true } })).toBe('x{{/if}}')
    // A stray else after a real block stays literal too.
    expect(expandDynamicMacros('{{if .a}}x{{/if}}{{else}}', { vars: { a: true } })).toBe('x{{else}}')
    // A second else in the same block joins the else branch as literal text, so
    // it only shows when that branch is the one chosen.
    expect(expandDynamicMacros('{{if .a}}x{{else}}y{{else}}z{{/if}}', { vars: { a: true } })).toBe('x')
    expect(expandDynamicMacros('{{if .a}}x{{else}}y{{else}}z{{/if}}', { vars: { a: false } })).toBe('y{{else}}z')
  })

  it('trims a scoped body whose branches are both empty', () => {
    expect(expandDynamicMacros('{{if .a}}{{/if}}', { vars: { a: true } })).toBe('')
    expect(expandDynamicMacros('{{if .a}}{{else}}{{/if}}', { vars: { a: false } })).toBe('')
  })

  it('leaves an escaped opener literal and strips its backslash', () => {
    expect(expandDynamicMacros('\\{{if .a}}example')).toBe('{{if .a}}example')
    expect(expandDynamicMacros('\\{{char}}', { charName: 'Lyra' })).toBe('{{char}}')
  })

  it('trims and dedents a scoped body unless the opener carried the # flag', () => {
    const ctx = { vars: { on: true } }
    expect(expandDynamicMacros('{{if .on}}\n  keep\n  lines\n{{/if}}', ctx)).toBe('keep\nlines')
    expect(expandDynamicMacros('{{#if .on}}  keep  {{/if}}', ctx)).toBe('  keep  ')
    // A line indented less than the baseline loses all its leading whitespace.
    expect(expandDynamicMacros('{{if .on}}\n    deep\n  shallow\n{{/if}}', ctx)).toBe('deep\nshallow')
  })

  it('leaves a scoped body with no indentation trimmed only', () => {
    expect(expandDynamicMacros('{{if .on}}\n  a\n  b\n{{/if}}', { vars: { on: true } })).toBe('a\nb')
    expect(expandDynamicMacros('{{if .on}} a {{/if}}', { vars: { on: true } })).toBe('a')
    // A first non-empty line indented with a tab still establishes the baseline.
    expect(expandDynamicMacros('{{if .on}}\n\tkeep\n{{/if}}', { vars: { on: true } })).toBe('keep')
    // A blank body yields nothing rather than an empty line.
    expect(expandDynamicMacros('{{#if .on}}{{/if}}', { vars: { on: true } })).toBe('')
  })

  it('leaves a block produced by the final flat pass unresolved', () => {
    // The repeat loop only re-reads a block that is present before the last flat
    // pass, so a conditional a macro's own output introduces stays literal.
    const out = expandDynamicMacros('{{if .a}}{{getvar::inner}}{{/if}}', {
      vars: { a: 1, inner: '{{if .b}}B{{/if}}', b: 1 },
    })
    expect(out).toBe('{{if .b}}B{{/if}}')
  })

  it('resolves a block a branch introduces before the flat pass', () => {
    // A block the branch text itself carries is present before the last pass, so
    // the repeat loop resolves it.
    const out = expandDynamicMacros('{{if .a}}{{if .b}}B{{/if}}{{/if}}', { vars: { a: 1, b: 1 } })
    expect(out).toBe('B')
  })

  it('does not expand a macro in the unselected branch', () => {
    const varOps: MvuCommand[] = []
    expandDynamicMacros('{{if .off}}{{setvar::a::1}}{{/if}}', { vars: { off: false }, varOps })
    expect(varOps).toEqual([])
  })
})

describe('expandDynamicMacros: flat calls', () => {
  it('splits arguments on :: and on the legacy single colon', () => {
    expect(expandDynamicMacros('{{space::3}}')).toBe('   ')
    expect(expandDynamicMacros('{{space:3}}')).toBe('   ')
    expect(expandDynamicMacros('{{space 3}}')).toBe('   ')
  })

  it('keeps an unknown macro literal', () => {
    expect(expandDynamicMacros('{{notAMacro::x}}')).toBe('{{notAMacro::x}}')
  })

  it('resolves an argument that is a nested macro with no separator inside it', () => {
    // `findTagClose` pairs the braces, so the outer argument keeps the inner call
    // whole and the flat pass resolves it before the handler runs.
    expect(expandDynamicMacros('{{getvar::{{char}}}}', { charName: 'a' })).toBe('')
    expect(expandDynamicMacros('{{setvar::k::{{char}}}}', { charName: 'v' })).toBe('')
  })

  it('splits a nested macro argument at its own separator', () => {
    // The `::` splitter is not nesting-aware, so a nested call's own separator
    // splits the outer argument and the handler reads only the first piece.
    expect(expandDynamicMacros('{{space::{{getvar::n}}}}', { vars: { n: 2 } })).toBe(' ')
  })

  it('keeps a variable shorthand that does not parse literal', () => {
    expect(expandDynamicMacros('{{.a ** 2}}')).toBe('{{.a ** 2}}')
  })

  it('skips an opener that never closes rather than ending the scan', () => {
    // The malformed opener must not stop the well-formed macro after it.
    expect(expandDynamicMacros('{{unclosed {{char}}', { charName: 'Lyra' })).toBe('{{unclosed Lyra')
  })

  it('collects the mutations a macro produces', () => {
    const varOps: MvuCommand[] = []
    expandDynamicMacros('{{setvar::a::7}}', { varOps })
    expect(varOps).toEqual([{ op: 'set', path: 'a', value: 7 }])
  })

  it('reads a scoped comment body without expanding it', () => {
    expect(expandDynamicMacros('{{//}}{{char}}{{///}}', { charName: 'Lyra' })).toBe('')
    // Without the closing tag the body is not claimed.
    expect(expandDynamicMacros('{{//}}tail')).toBe('tail')
  })

  it('reaches the repeat loop and stops when a pass changes nothing', () => {
    // A block whose condition resolves to itself produces no change on the second
    // pass, so the loop breaks rather than running all eight passes.
    const out = expandDynamicMacros('{{if .a}}{{if .a}}x{{/if}}{{/if}}', { vars: { a: true } })
    expect(out).toBe('x')
    // A template that still matches the if-pattern after a pass but resolves to
    // the same text ends the loop through the equality guard.
    expect(expandDynamicMacros('{{if .a}}\\{{if .b}}{{/if}}', { vars: { a: true } })).toBe('{{if .b}}')
    // An escaped opener inside a branch keeps the pattern present, so a pass
    // runs and the equality guard ends it.
    expect(expandDynamicMacros('{{if .a}}\\{{if}}{{/if}}', { vars: { a: true } })).toBe('{{if}}')
  })

  it('defaults every runtime field when the context omits it', () => {
    expect(expandDynamicMacros('{{char}}/{{user}}/{{persona}}/{{scenario}}/{{pipe}}'))
      .toBe('Character/User///')
  })
})

describe('executeSlashCommand', () => {
  it('reports an unhandled line that does not start with a slash', () => {
    const result = executeSlashCommand('not a command')
    expect(result.handled).toBe(false)
    expect(result.output).toBe('not a command')
    expect(result.pipe).toBe('')
    expect(result.varOps).toEqual([])
    expect(result.triggers).toEqual([])
  })

  it('rolls dice and marks a critical', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.9999)
    const result = executeSlashCommand('/roll 1d20')
    expect(result.handled).toBe(true)
    expect(result.output).toContain('20')
    expect(result.output).toContain('[CRITICAL]')
    expect(result.pipe).toBe('20')
    random.mockRestore()
  })

  it('marks a fumble and omits a zero modifier', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    const result = executeSlashCommand('/dice 1d20')
    expect(result.output).toContain('[FUMBLE]')
    expect(result.output).not.toContain(' + ')
    random.mockRestore()
  })

  it('reads a negative modifier with its sign', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const result = executeSlashCommand('/roll 1d6-2')
    expect(result.output).toContain(' - 2')
    random.mockRestore()
  })

  it('reads a positive modifier with its sign', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const result = executeSlashCommand('/roll 1d6+2')
    expect(result.output).toContain(' + 2')
    random.mockRestore()
  })

  it('defaults a blank roll argument to 1d20', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    expect(executeSlashCommand('/roll').pipe).toBe('11')
    random.mockRestore()
  })

  it('sets, adds, reads, and deletes a variable', () => {
    const set = executeSlashCommand('/setvar hp=10')
    expect(set.varOps).toEqual([{ op: 'set', path: 'hp', value: 10 }])
    expect(set.output).toBe('hp = 10')
    expect(set.pipe).toBe('10')

    const text = executeSlashCommand('/setvar name=Aria')
    expect(text.varOps).toEqual([{ op: 'set', path: 'name', value: 'Aria' }])

    const add = executeSlashCommand('/addvar hp=5')
    expect(add.varOps).toEqual([{ op: 'add', path: 'hp', value: 5 }])
    expect(add.output).toBe('hp += 5')

    const read = executeSlashCommand('/getvar hp', { hp: 10 })
    expect(read.pipe).toBe('10')
    expect(read.output).toBe('hp = 10')

    const missing = executeSlashCommand('/getvar nope')
    expect(missing.output).toBe('nope = undefined')

    const del = executeSlashCommand('/delvar hp')
    expect(del.varOps).toEqual([{ op: 'remove', path: 'hp' }])
    expect(del.output).toBe('Removed hp')
  })

  it('ignores a setvar or addvar argument that does not parse', () => {
    expect(executeSlashCommand('/setvar hp').handled).toBe(false)
    expect(executeSlashCommand('/addvar hp=x').handled).toBe(false)
    expect(executeSlashCommand('/delvar').handled).toBe(false)
  })

  it('passes, measures, echoes, announces, and triggers', () => {
    expect(executeSlashCommand('/pass hello').pipe).toBe('hello')
    expect(executeSlashCommand('/len hello').pipe).toBe('5')
    expect(executeSlashCommand('/echo hello').output).toBe('hello')
    const sys = executeSlashCommand('/sys notice')
    expect(sys.systemNotice).toBe('notice')
    expect(sys.output).toBe('[System] notice')
    const trigger = executeSlashCommand('/trigger')
    expect(trigger.triggers).toEqual(['next'])
    expect(executeSlashCommand('/trigger custom').triggers).toEqual(['custom'])
  })

  it('chains piped commands and feeds the pipe into the next', () => {
    const result = executeSlashCommand('/setvar a=1 | /echo {{pipe}}')
    expect(result.output).toBe('a = 1\n1')
    expect(result.pipe).toBe('1')
  })

  it('runs a bare command whose argument group is absent', () => {
    // The command pattern's argument group is optional, so a bare name reaches
    // the empty-string fallback rather than a capture.
    expect(executeSlashCommand('/echo').output).toBe('')
    expect(executeSlashCommand('/roll').handled).toBe(true)
    expect(executeSlashCommand('/pass').pipe).toBe('')
  })

  it('skips a part that is not a command shape', () => {
    expect(executeSlashCommand('/').handled).toBe(false)
    expect(executeSlashCommand('/123 abc').handled).toBe(false)
  })

  it('ignores a command it does not implement', () => {
    expect(executeSlashCommand('/unknowncmd arg').handled).toBe(false)
  })

  it('expands a macro in a command argument', () => {
    expect(executeSlashCommand('/echo {{getvar::a}}', { a: 'x' }).output).toBe('x')
    expect(executeSlashCommand('/echo {{char}} & {{user}}', {}, { charName: '沈青河', userName: '旅人' }).output)
      .toBe('沈青河 & 旅人')
  })

  it('preserves dynamic template macros in /an while still expanding {{pipe}}', () => {
    const res = executeSlashCommand('/pass 悬疑 | /an 保持{{pipe}}节奏，突出{{char}}与{{user}}')
    expect(res.authorsNotePatch?.enabled).toBe(true)
    expect(res.authorsNotePatch?.content).toBe('保持悬疑节奏，突出{{char}}与{{user}}')
  })
})
