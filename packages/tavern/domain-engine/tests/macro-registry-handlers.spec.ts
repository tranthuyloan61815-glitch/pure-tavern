/**
 * The macro registry surface beyond the variable shorthand: dice evaluation,
 * value stringification, comparison, list splitting, and every registered macro
 * handler. Each handler decides what a card's template emits into a prompt.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  compareMacroValues,
  evaluateVariableExpression,
  getMacro,
  hasMacro,
  listMacroNames,
  registerMacro,
  rollDiceExpr,
  splitListArgument,
  stringifyMacroValue,
  type MacroHandler,
  type MacroRuntime,
} from '../src/macro-registry.ts'
import type { MvuCommand } from '../src/types.ts'

/**
 * Build a runtime with fixed state and a recording mutation list.
 * @param vars - Session variable tree.
 * @param globalVars - Cross-session variable tree.
 * @returns The runtime and the list its mutations append to.
 */
function makeRuntime(
  vars: Record<string, unknown> = {},
  globalVars: Record<string, unknown> = {},
): { runtime: MacroRuntime; varOps: MvuCommand[] } {
  const varOps: MvuCommand[] = []
  return {
    varOps,
    runtime: {
      vars,
      globalVars,
      charName: 'Aria',
      userName: 'Traveler',
      persona: '旅人',
      scenario: '钟楼',
      personality: '沉默',
      description: '守钟人',
      pipe: '管道值',
      now: new Date('2026-12-10T01:30:00'),
      varOps,
      resolve: fragment => fragment,
    },
  }
}

/**
 * Run one registered macro by name.
 * @param name - Macro name as a template writes it.
 * @param args - Positional arguments.
 * @param vars - Session variable tree.
 * @param globalVars - Cross-session variable tree.
 * @returns The macro's output and the mutations it appended.
 */
function call(
  name: string,
  args: readonly string[] = [],
  vars: Record<string, unknown> = {},
  globalVars: Record<string, unknown> = {},
): { text: string; varOps: MvuCommand[] } {
  const handler = getMacro(name)
  if (handler === undefined) throw new Error(`macro not registered: ${name}`)
  const { runtime, varOps } = makeRuntime(vars, globalVars)
  return { text: handler.execute(args, runtime), varOps }
}

describe('rollDiceExpr', () => {
  it('rolls the declared count and sides with a modifier', () => {
    const result = rollDiceExpr('2d6+3')
    expect(result.rolls).toHaveLength(2)
    expect(result.rolls.every(r => r >= 1 && r <= 6)).toBe(true)
    expect(result.mod).toBe(3)
    expect(result.total).toBe(result.rolls[0]! + result.rolls[1]! + 3)
    expect(result.expr).toBe('2d6+3')
  })

  it('defaults the count to one and reads a negative modifier', () => {
    const result = rollDiceExpr('d20-2')
    expect(result.rolls).toHaveLength(1)
    expect(result.mod).toBe(-2)
    expect(result.expr).toBe('1d20-2')
  })

  it('omits a zero modifier from the normalized expression', () => {
    expect(rollDiceExpr('1d6').expr).toBe('1d6')
    expect(rollDiceExpr('1d6+0').expr).toBe('1d6')
  })

  it('falls back to 1d20 for a blank expression', () => {
    const result = rollDiceExpr('   ')
    expect(result.rolls).toHaveLength(1)
    expect(result.expr).toBe('1d20')
    expect(result.mod).toBe(0)
  })

  it('clamps the count and the sides to the configured bounds', () => {
    const bounded = rollDiceExpr('999d999', { diceLimit: 3, diceSidesLimit: 4 })
    expect(bounded.rolls).toHaveLength(3)
    expect(bounded.rolls.every(r => r <= 4)).toBe(true)
    expect(bounded.expr).toBe('3d4')
  })

  it('raises the count to one and the sides to two', () => {
    const result = rollDiceExpr('0d1')
    expect(result.rolls).toHaveLength(1)
    expect(result.rolls[0]).toBeGreaterThanOrEqual(1)
    expect(result.expr).toBe('1d2')
  })

  it('marks a critical on a single d20', () => {
    const random = vi.spyOn(Math, 'random')
    random.mockReturnValue(0.9999)
    expect(rollDiceExpr('1d20').crit).toBe('critical_success')
    random.mockReturnValue(0)
    expect(rollDiceExpr('1d20').crit).toBe('critical_fail')
    random.mockReturnValue(0.5)
    expect(rollDiceExpr('1d20').crit).toBe('normal')
    // Only a single d20 can crit.
    expect(rollDiceExpr('2d20').crit).toBe('normal')
    expect(rollDiceExpr('1d6').crit).toBe('normal')
    random.mockRestore()
  })

  it('rejects an expression that is not dice syntax', () => {
    for (const expr of ['abc', '2d', 'd', '2x6', '2d6+', '2 d 6']) {
      expect(() => rollDiceExpr(expr), expr).toThrow(/Invalid dice expression/)
    }
  })
})

describe('stringifyMacroValue', () => {
  it('emits nothing for an absent value and text for a string', () => {
    expect(stringifyMacroValue(undefined)).toBe('')
    expect(stringifyMacroValue(null)).toBe('')
    expect(stringifyMacroValue('text')).toBe('text')
  })

  it('renders the scalar types directly', () => {
    expect(stringifyMacroValue(42)).toBe('42')
    expect(stringifyMacroValue(true)).toBe('true')
    expect(stringifyMacroValue(10n)).toBe('10')
  })

  it('serializes a container as JSON', () => {
    expect(stringifyMacroValue({ a: 1 })).toBe('{"a":1}')
    expect(stringifyMacroValue([1, 'x'])).toBe('[1,"x"]')
  })
})

describe('compareMacroValues', () => {
  it('treats absent, null, and empty as equal for == and !=', () => {
    expect(compareMacroValues('==', undefined, null)).toBe(true)
    expect(compareMacroValues('==', '', undefined)).toBe(true)
    expect(compareMacroValues('!=', undefined, '')).toBe(false)
    expect(compareMacroValues('==', 0, '')).toBe(false)
    expect(compareMacroValues('!=', 0, '')).toBe(true)
  })

  it('compares equality as strings', () => {
    expect(compareMacroValues('==', 5, '5')).toBe(true)
    expect(compareMacroValues('==', 'a', 'b')).toBe(false)
    expect(compareMacroValues('!=', 'a', 'b')).toBe(true)
  })

  it('compares the ordering operators numerically', () => {
    expect(compareMacroValues('>', '10', '9')).toBe(true)
    expect(compareMacroValues('>=', 9, '9')).toBe(true)
    expect(compareMacroValues('<', 8, '9')).toBe(true)
    expect(compareMacroValues('<=', 9, '9')).toBe(true)
    expect(compareMacroValues('>', 8, '9')).toBe(false)
  })

  it('answers false for an operator it does not define', () => {
    expect(compareMacroValues('~=', 1, 1)).toBe(false)
  })
})

describe('splitListArgument', () => {
  it('splits on :: when present and on commas otherwise', () => {
    expect(splitListArgument('a::b::c')).toEqual(['a', 'b', 'c'])
    expect(splitListArgument('a,b,c')).toEqual(['a', 'b', 'c'])
    // `::` wins over a comma inside an item.
    expect(splitListArgument('a,b::c')).toEqual(['a,b', 'c'])
  })

  it('trims each item and drops the empty ones', () => {
    expect(splitListArgument(' a , , b ')).toEqual(['a', 'b'])
    expect(splitListArgument('')).toEqual([])
    expect(splitListArgument('::')).toEqual([])
  })
})

describe('registry', () => {
  it('looks a macro up case-insensitively', () => {
    expect(getMacro('CHAR')).toBe(getMacro('char'))
    expect(hasMacro('Char')).toBe(true)
    expect(hasMacro('not-a-macro')).toBe(false)
    expect(getMacro('not-a-macro')).toBeUndefined()
  })

  it('lists every registered name in sorted order', () => {
    const names = listMacroNames()
    expect(names).toEqual([...names].sort())
    for (const expected of ['char', 'user', 'getvar', 'setvar', 'roll', 'random', 'pick', '//']) {
      expect(names, expected).toContain(expected)
    }
  })

  it('replaces an earlier entry with the same name', () => {
    const original = getMacro('noop')
    try {
      const replacement: MacroHandler = { name: 'noop', minArgs: 0, execute: () => 'replaced' }
      registerMacro(replacement)
      expect(getMacro('noop')).toBe(replacement)
    } finally {
      if (original !== undefined) registerMacro(original)
    }
  })
})

describe('field macros', () => {
  it('reads each runtime field', () => {
    expect(call('char').text).toBe('Aria')
    expect(call('user').text).toBe('Traveler')
    expect(call('persona').text).toBe('旅人')
    expect(call('scenario').text).toBe('钟楼')
    expect(call('personality').text).toBe('沉默')
    expect(call('description').text).toBe('守钟人')
    expect(call('pipe').text).toBe('管道值')
    expect(call('noop').text).toBe('')
  })

  it('formats the date and time in the local zone', () => {
    expect(call('date').text).toBe('2026-12-10')
    expect(call('time').text).toBe('01:30')
  })
})

describe('variable macros', () => {
  it('reads a local and a global variable by path', () => {
    expect(call('getvar', ['a'], { a: 5 }).text).toBe('5')
    expect(call('getglobalvar', ['g'], {}, { g: 'G' }).text).toBe('G')
    expect(call('getvar', ['missing'], {}).text).toBe('')
    // An absent argument reads the root path, which stringifies the whole tree.
    expect(call('getvar', [], { a: 1 }).text).toBe('{"a":1}')
  })

  it('reports presence for local and global variables', () => {
    expect(call('hasvar', ['a'], { a: 1 }).text).toBe('true')
    expect(call('hasvar', ['a'], {}).text).toBe('false')
    expect(call('hasglobalvar', ['g'], {}, { g: 1 }).text).toBe('true')
    expect(call('hasglobalvar', ['g'], {}, {}).text).toBe('false')
  })

  it('reads a nested key from a local and a global variable', () => {
    expect(call('getvarkey', ['obj', 'k'], { obj: { k: 'v' } }).text).toBe('v')
    expect(call('getglobalvarkey', ['obj', 'k'], {}, { obj: { k: 'G' } }).text).toBe('G')
    expect(call('getvarkey', ['obj', 'missing'], { obj: {} }).text).toBe('')
  })

  it('sets a nested key and refuses a path that starts with a dot', () => {
    expect(call('setvarkey', ['obj', 'k', '7'], { obj: {} }).varOps)
      .toEqual([{ op: 'set', path: 'obj.k', value: 7 }])
    expect(call('setvarkey', ['', 'k', 'v']).varOps).toEqual([])
  })

  it('sets, adds, increments, decrements, and deletes a variable', () => {
    expect(call('setvar', ['a', '7']).varOps).toEqual([{ op: 'set', path: 'a', value: 7 }])
    expect(call('setvar', ['a', 'text']).varOps).toEqual([{ op: 'set', path: 'a', value: 'text' }])

    expect(call('addvar', ['a', '2'], { a: 1 }).varOps).toEqual([{ op: 'set', path: 'a', value: 3 }])
    expect(call('addvar', ['a', 'x'], { a: 1 }).varOps).toEqual([{ op: 'set', path: 'a', value: '1x' }])
    expect(call('addvar', ['a', 'x'], { a: 's' }).varOps).toEqual([{ op: 'set', path: 'a', value: 'sx' }])

    expect(call('incvar', ['a'], { a: 1 })).toEqual({ text: '2', varOps: [{ op: 'set', path: 'a', value: 2 }] })
    expect(call('decvar', ['a'], { a: 1 })).toEqual({ text: '0', varOps: [{ op: 'set', path: 'a', value: 0 }] })
    expect(call('incvar', ['a'], {}).text).toBe('1')

    expect(call('deletevar', ['a'], { a: 1 }).varOps).toEqual([{ op: 'remove', path: 'a' }])
  })

  it('refuses a mutating macro with no path', () => {
    for (const name of ['setvar', 'addvar', 'incvar', 'decvar', 'deletevar']) {
      expect(call(name, []).varOps, name).toEqual([])
      expect(call(name, ['  ']).text, name).toBe('')
    }
  })

  it('reads and reports with an absent argument', () => {
    // An absent argument reads the root path, which is the whole tree.
    expect(call('hasvar', [], { a: 1 }).text).toBe('true')
    expect(call('hasglobalvar', [], {}, { g: 1 }).text).toBe('true')
    expect(call('getvarkey', [], {}).text).toBe('{}')
    expect(call('getglobalvarkey', [], {}).text).toBe('{}')
    expect(call('setvarkey', []).varOps).toEqual([])
  })

  it('adds a variable whose current value is absent', () => {
    // An absent current value stringifies to the empty string, so the operand
    // is concatenated onto nothing rather than onto a zero.
    expect(call('addvar', ['a', 'x'], {}).varOps).toEqual([{ op: 'set', path: 'a', value: 'x' }])
    expect(call('addvar', ['a', '2'], {}).varOps).toEqual([{ op: 'set', path: 'a', value: '2' }])
  })

  it('treats a missing value argument as the empty string', () => {
    expect(call('setvar', ['a']).varOps).toEqual([{ op: 'set', path: 'a', value: '' }])
    expect(call('addvar', ['a'], { a: 1 }).varOps).toEqual([{ op: 'set', path: 'a', value: '1' }])
    expect(call('setvarkey', ['o', 'k']).varOps).toEqual([{ op: 'set', path: 'o.k', value: '' }])
  })
})

describe('repeat macros', () => {
  it('emits one unit by default', () => {
    expect(call('space').text).toBe(' ')
    expect(call('newline').text).toBe('\n')
  })

  it('repeats a positive count', () => {
    expect(call('space', ['3']).text).toBe('   ')
    expect(call('newline', ['2']).text).toBe('\n\n')
  })

  it('falls back to one for a non-positive or non-numeric count', () => {
    for (const arg of ['0', '-5', 'abc', '']) {
      expect(call('space', [arg]).text, arg).toBe(' ')
    }
  })

  it('floors a fractional count but keeps at least one unit', () => {
    expect(call('space', ['2.9']).text).toBe('  ')
    expect(call('space', ['0.5']).text).toBe(' ')
  })

  it('caps an enormous count', () => {
    expect(call('space', ['99999999']).text).toHaveLength(4096)
  })
})

describe('random macros', () => {
  it('picks one item from a list', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    expect(call('random', ['a::b::c']).text).toBe('a')
    random.mockReturnValue(0.9999)
    expect(call('pick', ['a,b,c']).text).toBe('c')
    random.mockRestore()
  })

  it('emits nothing for an empty list', () => {
    expect(call('random', ['']).text).toBe('')
    expect(call('pick', []).text).toBe('')
  })
})

describe('roll macro', () => {
  it('emits the total of the parsed formula', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    // 0.5 * 20 + 1 = 11
    expect(call('roll', ['1d20']).text).toBe('11')
    random.mockRestore()
  })

  it('defaults to 1d20 and echoes an unparsable formula', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    expect(call('roll').text).toBe('1')
    random.mockRestore()
    expect(call('roll', ['abc']).text).toBe('abc')
    // A blank argument is also unparsable as written but falls back to 1d20.
    const blank = vi.spyOn(Math, 'random').mockReturnValue(0)
    expect(call('roll', ['']).text).toBe('1')
    blank.mockRestore()
  })
})

describe('evaluateVariableExpression: unsupported operator', () => {
  it('emits nothing for an operator the evaluator does not implement', () => {
    const { runtime } = makeRuntime({ a: 1 })
    // The parser never produces this shape, so the default arm exists for a
    // caller that builds an expression by hand.
    expect(evaluateVariableExpression(
      { scope: 'local', name: 'a', operator: '**', operand: '2' },
      runtime,
    )).toBe('')
  })
})

describe('comment macro', () => {
  it('emits nothing and never expands its body', () => {
    const handler = getMacro('//')
    expect(handler?.scoped).toBe(true)
    expect(handler?.delayArgs).toBe(true)
    expect(call('//').text).toBe('')
  })
})
