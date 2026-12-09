import { describe, expect, it } from 'vitest'
import {
  compareMacroValues,
  evaluateVariableExpression,
  getMacro,
  hasMacro,
  listMacroNames,
  parseVariableExpression,
  stringifyMacroValue,
  type MacroRuntime,
  type VariableExpression,
} from '../src/macro-registry.ts'
import type { MvuCommand } from '../src/types.ts'

/** Build a runtime with fixed state and a recording mutation list. */
function makeRuntime(
  vars: Record<string, unknown> = {},
  globalVars: Record<string, unknown> = {},
  resolve: (fragment: string) => string = fragment => fragment,
): { runtime: MacroRuntime; varOps: MvuCommand[] } {
  const varOps: MvuCommand[] = []
  return {
    varOps,
    runtime: {
      vars,
      globalVars,
      charName: 'Aria',
      userName: 'Traveler',
      persona: '',
      scenario: '',
      personality: '',
      description: '',
      pipe: '',
      now: new Date('2026-12-10T01:30:00+08:00'),
      varOps,
      resolve,
    },
  }
}

/** Parse and evaluate one shorthand, returning its text and the mutations it made. */
function run(
  inner: string,
  vars: Record<string, unknown> = {},
  globalVars: Record<string, unknown> = {},
  resolve: (fragment: string) => string = fragment => fragment,
): { text: string; varOps: MvuCommand[] } {
  const expression = parseVariableExpression(inner)
  if (expression === null) return { text: inner, varOps: [] }
  const { runtime, varOps } = makeRuntime(vars, globalVars, resolve)
  return { text: evaluateVariableExpression(expression, runtime), varOps }
}

describe('parseVariableExpression', () => {
  it('reads a bare name with no operator', () => {
    expect(parseVariableExpression('.name')).toEqual({ scope: 'local', name: 'name', operand: '' })
    expect(parseVariableExpression('$flag')).toEqual({ scope: 'global', name: 'flag', operand: '' })
    // SillyTavern ignores whitespace around macro parts, so a space after the
    // scope prefix is accepted. The caller trims the braces' contents first.
    expect(parseVariableExpression('. spaced')).toEqual({ scope: 'local', name: 'spaced', operand: '' })
    expect(parseVariableExpression('  .name  ')).toBeNull()
  })

  it('accepts every operator SillyTavern defines', () => {
    // The fifteen from the Operators block in upstream MacroLexer.js.
    const operators = ['++', '--', '??=', '??', '||=', '||', '-=', '==', '!=', '>=', '>', '<=', '<', '+=', '=']
    for (const operator of operators) {
      const parsed = parseVariableExpression(`.a ${operator} 5`)
      expect(parsed?.operator, operator).toBe(operator)
      expect(parsed?.name, operator).toBe('a')
    }
  })

  it('rejects an operator SillyTavern does not define', () => {
    // `&&=` and a bare `|` are not in the upstream set, so they must not parse
    // and then silently emit nothing.
    expect(parseVariableExpression('.a &&= 5')).toBeNull()
    expect(parseVariableExpression('.a | f')).toBeNull()
    expect(parseVariableExpression('.a ** 2')).toBeNull()
  })

  it('rejects text that is not a variable shorthand', () => {
    expect(parseVariableExpression('name')).toBeNull()
    expect(parseVariableExpression('.')).toBeNull()
    expect(parseVariableExpression('.9lives')).toBeNull()
    expect(parseVariableExpression('{{.a}}')).toBeNull()
  })

  it('keeps a hyphen inside a name but not at its end', () => {
    // A trailing hyphen would read as an operator, so a name cannot end with one;
    // `a--` is the decrement operator rather than a name.
    expect(parseVariableExpression('.my-var')?.name).toBe('my-var')
    expect(parseVariableExpression('.a-')).toBeNull()
    expect(parseVariableExpression('.a--')).toEqual({ scope: 'local', name: 'a', operator: '--', operand: '' })
    expect(parseVariableExpression('.a-=1')).toEqual({ scope: 'local', name: 'a', operator: '-=', operand: '1' })
  })

  it('trims the operand', () => {
    expect(parseVariableExpression('.a =   7  ')).toEqual({
      scope: 'local',
      name: 'a',
      operator: '=',
      operand: '7',
    })
  })
})

describe('evaluateVariableExpression', () => {
  it('reads a local or global variable', () => {
    expect(run('.n', { n: 5 }).text).toBe('5')
    expect(run('$g', {}, { g: 'G' }).text).toBe('G')
    expect(run('.missing', {}).text).toBe('')
  })

  it('assigns and reports the mutations it produced', () => {
    expect(run('.a = 7', {}).varOps).toEqual([{ op: 'set', path: 'a', value: 7 }])
    expect(run('.a = text', {}).varOps).toEqual([{ op: 'set', path: 'a', value: 'text' }])
    expect(run('.a = 7', {}).text).toBe('')
  })

  it('increments and decrements, emitting the new value', () => {
    expect(run('.a++', { a: 5 })).toEqual({ text: '6', varOps: [{ op: 'set', path: 'a', value: 6 }] })
    expect(run('.a--', { a: 5 })).toEqual({ text: '4', varOps: [{ op: 'set', path: 'a', value: 4 }] })
    // A missing or non-numeric variable counts as zero.
    expect(run('.a++', {}).varOps).toEqual([{ op: 'set', path: 'a', value: 1 }])
    expect(run('.a--', { a: 'x' }).varOps).toEqual([{ op: 'set', path: 'a', value: -1 }])
  })

  it('adds numerically or appends as text', () => {
    expect(run('.a += 3', { a: 5 }).varOps).toEqual([{ op: 'set', path: 'a', value: 8 }])
    expect(run('.a += yz', { a: 'x' }).varOps).toEqual([{ op: 'set', path: 'a', value: 'xyz' }])
    expect(run('.a += 3', { a: 'x' }).varOps).toEqual([{ op: 'set', path: 'a', value: 'x3' }])
  })

  it('subtracts only from a numeric operand and otherwise leaves the variable alone', () => {
    expect(run('.a -= 3', { a: 5 }).varOps).toEqual([{ op: 'set', path: 'a', value: 2 }])
    expect(run('.a -= nope', { a: 5 })).toEqual({ text: '', varOps: [] })
  })

  it('resolves the || fallback only when the variable is falsy', () => {
    expect(run('.a || Guest', { a: 'x' }).text).toBe('x')
    expect(run('.a || Guest', { a: '' }).text).toBe('Guest')
    expect(run('.a || Guest', { a: 'off' }).text).toBe('Guest')
    expect(run('.a || Guest', { a: '0' }).text).toBe('Guest')
    expect(run('.a || Guest', {}).text).toBe('Guest')
  })

  it('resolves the ?? fallback only when the variable does not exist', () => {
    expect(run('.a ?? Guest', { a: '' }).text).toBe('')
    expect(run('.a ?? Guest', { a: 'x' }).text).toBe('x')
    expect(run('.a ?? Guest', {}).text).toBe('Guest')
  })

  it('does not resolve a fallback it does not need', () => {
    // The operand arrives unresolved, so a macro inside it must not run.
    let resolved = 0
    const count = (fragment: string): string => { resolved += 1; return fragment }
    run('.a || {{roll::1d20}}', { a: 'truthy' }, {}, count)
    expect(resolved).toBe(0)
    run('.a ?? {{roll::1d20}}', { a: '' }, {}, count)
    expect(resolved).toBe(0)
    run('.a || {{roll::1d20}}', { a: '' }, {}, count)
    expect(resolved).toBe(1)
    run('.a ?? {{roll::1d20}}', {}, {}, count)
    expect(resolved).toBe(2)
  })

  it('assigns through ||= and ??= only when the condition holds', () => {
    expect(run('.a ||= 9', { a: '' })).toEqual({ text: '9', varOps: [{ op: 'set', path: 'a', value: 9 }] })
    expect(run('.a ||= 9', { a: 'x' })).toEqual({ text: 'x', varOps: [] })
    expect(run('.a ??= 9', {})).toEqual({ text: '9', varOps: [{ op: 'set', path: 'a', value: 9 }] })
    expect(run('.a ??= 9', { a: '' })).toEqual({ text: '', varOps: [] })
  })

  it('compares and emits the literal strings true or false', () => {
    expect(run('.a == 1', { a: 1 }).text).toBe('true')
    expect(run('.a != 1', { a: 1 }).text).toBe('false')
    expect(run('.a > 5', { a: 9 }).text).toBe('true')
    expect(run('.a >= 9', { a: 9 }).text).toBe('true')
    expect(run('.a < 5', { a: 9 }).text).toBe('false')
    expect(run('.a <= 9', { a: 9 }).text).toBe('true')
    // No mutation comes from a comparison.
    expect(run('.a == 1', { a: 1 }).varOps).toEqual([])
  })

  it('refuses a global write rather than landing it in the session tree', () => {
    // Pure Tavern's MVU variables are one session-scoped tree, so there is no
    // cross-session store to commit a global assignment into.
    for (const operator of ['=', '++', '--', '+=', '-=', '||=', '??=']) {
      const expression = parseVariableExpression(`$g ${operator} 1`)
      expect(expression).not.toBeNull()
      const { runtime, varOps } = makeRuntime({}, {})
      expect(evaluateVariableExpression(expression as VariableExpression, runtime)).toBe('')
      expect(varOps, operator).toEqual([])
    }
  })
})

describe('compareMacroValues', () => {
  it('treats an absent variable, null, and the empty string as the same', () => {
    expect(compareMacroValues('==', undefined, null)).toBe(true)
    expect(compareMacroValues('==', undefined, '')).toBe(true)
    expect(compareMacroValues('==', null, '')).toBe(true)
    expect(compareMacroValues('!=', undefined, null)).toBe(false)
    expect(compareMacroValues('==', undefined, 'x')).toBe(false)
  })

  it('compares as strings for equality and as numbers for ordering', () => {
    expect(compareMacroValues('==', 1, '1')).toBe(true)
    expect(compareMacroValues('!=', 'a', 'b')).toBe(true)
    expect(compareMacroValues('>', '10', '9')).toBe(true)
    expect(compareMacroValues('<', '10', '9')).toBe(false)
  })

  it('answers false for an operator it does not know', () => {
    expect(compareMacroValues('~=', 1, 1)).toBe(false)
  })
})

describe('stringifyMacroValue', () => {
  it('renders each value the way a macro emits it', () => {
    expect(stringifyMacroValue(undefined)).toBe('')
    expect(stringifyMacroValue(null)).toBe('')
    expect(stringifyMacroValue('x')).toBe('x')
    expect(stringifyMacroValue(5)).toBe('5')
    expect(stringifyMacroValue(true)).toBe('true')
    expect(stringifyMacroValue({ a: 1 })).toBe('{"a":1}')
    expect(stringifyMacroValue([1, 2])).toBe('[1,2]')
  })
})

describe('macro registry', () => {
  it('matches names case-insensitively', () => {
    expect(hasMacro('CHAR')).toBe(true)
    expect(hasMacro('char')).toBe(true)
    expect(getMacro('Roll')?.name).toBe('roll')
    expect(hasMacro('notAMacro')).toBe(false)
    expect(getMacro('notAMacro')).toBeUndefined()
  })

  it('registers every macro the engine claims', () => {
    const names = listMacroNames()
    for (const expected of [
      '//', 'char', 'date', 'description', 'getglobalvar', 'getglobalvarkey', 'getvar', 'getvarkey',
      'hasglobalvar', 'hasvar', 'newline', 'noop', 'persona', 'personality', 'pick', 'pipe',
      'random', 'roll', 'scenario', 'setvar', 'addvar', 'incvar', 'decvar', 'deletevar',
      'setvarkey', 'space', 'time', 'user',
    ]) {
      expect(names, expected).toContain(expected)
    }
  })
})
