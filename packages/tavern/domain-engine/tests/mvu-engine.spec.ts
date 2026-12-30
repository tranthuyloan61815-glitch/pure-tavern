/**
 * The MVU variable engine: path safety, command parsing, application, and
 * protocol-block stripping. Every branch decides whether a model-written command
 * mutates session state, so each refusal is pinned.
 */
import { describe, expect, it } from 'vitest'
import {
  applyMvuCommands,
  extractInitVar,
  extractInlineInitVar,
  extractMvuUpdateRules,
  getByPath,
  isSafeMvuPath,
  parseInlineMvuCommands,
  stripMvuProtocolBlocks,
  summarizeMvuChanges,
  toTavernVarMap,
} from '../src/mvu-engine.ts'
import type { TavernWorldInfoEntry } from '../src/types.ts'

/**
 * Build a World Info entry.
 * @param comment - Entry comment, which carries the `[initvar]` / `[mvu_update]` tag.
 * @param content - Entry body.
 * @returns A complete entry.
 */
function entry(comment: string, content: string): TavernWorldInfoEntry {
  return {
    id: 'e1',
    comment,
    keys: [],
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

describe('toTavernVarMap', () => {
  it('returns an empty map for anything that is not a plain object', () => {
    for (const input of [null, undefined, 'text', 42, true, [1, 2]]) {
      expect(toTavernVarMap(input), String(input)).toEqual({})
    }
  })

  it('drops keys whose value does not survive JSON serialization', () => {
    expect(toTavernVarMap({ a: 1, b: undefined, c: () => 1 })).toEqual({ a: 1 })
  })

  it('returns an empty map when serialization yields a non-object', () => {
    // A value with a `toJSON` that returns a string serializes to a bare string.
    expect(toTavernVarMap({ toJSON: () => 'text' })).toEqual({})
  })
})

describe('isSafeMvuPath', () => {
  it('accepts a bounded path of plain segments', () => {
    expect(isSafeMvuPath('a')).toBe(true)
    expect(isSafeMvuPath('a.b.c')).toBe(true)
    expect(isSafeMvuPath('$.affection')).toBe(true)
    expect(isSafeMvuPath('$.npc.lin.mood')).toBe(true)
    expect(isSafeMvuPath('/a/b')).toBe(true)
    expect(isSafeMvuPath('a.b'.repeat(16))).toBe(true)
  })

  it('refuses an empty path, a traversal segment, and an over-long path', () => {
    expect(isSafeMvuPath('')).toBe(false)
    expect(isSafeMvuPath('   ')).toBe(false)
    expect(isSafeMvuPath('$')).toBe(false)
    expect(isSafeMvuPath('$.')).toBe(false)
    expect(isSafeMvuPath('.')).toBe(false)
    expect(isSafeMvuPath('a.__proto__.b')).toBe(false)
    expect(isSafeMvuPath('$.__proto__.b')).toBe(false)
    expect(isSafeMvuPath('a.constructor')).toBe(false)
    expect(isSafeMvuPath('a.prototype')).toBe(false)
    expect(isSafeMvuPath('/a/__proto__')).toBe(false)
    expect(isSafeMvuPath('a'.repeat(2000))).toBe(false)
    expect(isSafeMvuPath(Array.from({ length: 40 }, (_, i) => `s${String(i)}`).join('.'))).toBe(false)
    expect(isSafeMvuPath(42 as never)).toBe(false)
  })

  it('unescapes the JSON Pointer forms', () => {
    expect(isSafeMvuPath('/a~1b')).toBe(true)
    expect(isSafeMvuPath('/a~0b')).toBe(true)
  })
})

describe('getByPath', () => {
  it('reads a nested value and answers undefined for a missing one', () => {
    const tree = { a: { b: [1, { c: 'x' }] } }
    expect(getByPath(tree, 'a.b.1.c')).toBe('x')
    expect(getByPath(tree, 'a.missing')).toBeUndefined()
    expect(getByPath(tree, 'a.b.9')).toBeUndefined()
    // An empty path splits to no segments, so the read returns the root itself.
    expect(getByPath(tree, '')).toBe(tree)
    // A traversal segment makes `splitPath` refuse the whole path, which yields
    // no segments, so the read answers the root rather than the prototype.
    expect(getByPath(tree, 'a.__proto__')).toBe(tree)
  })

  it('does not read an inherited property', () => {
    // `toString` exists on the prototype but not as an own key.
    expect(getByPath({}, 'toString')).toBeUndefined()
  })

  it('stops at a scalar before the path ends', () => {
    expect(getByPath({ a: 1 }, 'a.b')).toBeUndefined()
    expect(getByPath({ a: null }, 'a.b')).toBeUndefined()
  })
})

describe('extractInitVar', () => {
  it('merges every tagged entry in order', () => {
    const merged = extractInitVar([
      entry('[initvar]', '{"a":1}'),
      entry('[INITVAR]', '{"b":2}'),
      entry('MVU 初始状态（常驻）', '[initvar]\n{"affection":15,"stage":"初遇"}'),
      entry('MVU fenced', '[initvar]\n```json\n{"trust":20}\n```'),
      entry('MVU with prose notes', '### [initvar]\n{"clues":0,"note":"含{花括号}说明"}\n\n（以上为初始状态）'),
      entry('untagged', '{"c":3}'),
    ])
    expect(merged).toEqual({ a: 1, b: 2, affection: 15, stage: '初遇', trust: 20, clues: 0, note: '含{花括号}说明' })
  })

  it('extracts [mvu_update] rules tagged in content as well as comment', () => {
    const rules = extractMvuUpdateRules([
      entry('[mvu_update]', 'rule-from-comment'),
      entry('MVU 每轮更新规则（常驻）', '[mvu_update]\nrule-from-content'),
      entry('unrelated', 'ignore-me'),
    ])
    expect(rules).toBe('rule-from-comment\n\nrule-from-content')
  })

  it('normalizes $. JSONPath prefix in applyMvuCommands & getByPath without creating a literal $ key', () => {
    const applied = applyMvuCommands(
      { affection: 15, trust: 20 },
      parseInlineMvuCommands("<UpdateVariable>_.add('$.affection', 1); _.set('$.stage', '微甜')</UpdateVariable>"),
    )
    expect(applied.rejected).toEqual([])
    expect(applied.nextState).toEqual({ affection: 16, trust: 20, stage: '微甜' })
    expect(getByPath(applied.nextState, '$.affection')).toBe(16)
  })

  it('lets a later entry win a shared key', () => {
    expect(extractInitVar([entry('[initvar]', '{"a":1}'), entry('[initvar]', '{"a":2}')])).toEqual({ a: 2 })
  })

  it('deep-merges nested objects and ignores prototype pollution keys', () => {
    const merged = extractInitVar([
      entry('[initvar]', '{"stats":{"hp":100,"mp":50}}'),
      entry('[initvar]', '{"stats":{"mp":80,"gold":10},"__proto__":{"polluted":true}}'),
    ])
    expect(merged).toEqual({ stats: { hp: 100, mp: 80, gold: 10 } })
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('strips a JSON fence and skips blank, malformed, and non-object entries', () => {
    expect(extractInitVar([entry('[initvar]', '```json\n{"a":1}\n```')])).toEqual({ a: 1 })
    expect(extractInitVar([entry('[initvar]', '   ')])).toBeNull()
    expect(extractInitVar([entry('[initvar]', '{ broken')])).toBeNull()
    expect(extractInitVar([entry('[initvar]', '[1,2]')])).toBeNull()
    expect(extractInitVar([entry('[initvar]', '"text"')])).toBeNull()
    expect(extractInitVar([])).toBeNull()
    expect(extractInitVar()).toBeNull()
  })
})

describe('extractMvuUpdateRules', () => {
  it('joins the trimmed content of every tagged entry', () => {
    const rules = extractMvuUpdateRules([
      entry('[mvu_update]', '  规则一  '),
      entry('untagged', '忽略'),
      entry('[MVU_UPDATE]', '规则二'),
      entry('[mvu_update]', '   '),
    ])
    expect(rules).toBe('规则一\n\n规则二')
  })

  it('returns an empty string for no entries', () => {
    expect(extractMvuUpdateRules([])).toBe('')
    expect(extractMvuUpdateRules()).toBe('')
  })
})

describe('parseInlineMvuCommands', () => {
  it('returns nothing for a non-string or empty input', () => {
    expect(parseInlineMvuCommands('')).toEqual([])
    expect(parseInlineMvuCommands(undefined as never)).toEqual([])
  })

  it('reads every call form inside a protocol block', () => {
    const ops = parseInlineMvuCommands(
      '<UpdateVariable>_.set("a", 1); _.add("b", 2); _.assign("c", {"k":1}); '
      + '_.insert("d", 3); _.remove("e"); _.unset("f")</UpdateVariable>',
    )
    expect(ops).toEqual([
      { op: 'set', path: 'a', value: 1 },
      { op: 'add', path: 'b', value: 2 },
      { op: 'assign', path: 'c', value: { k: 1 } },
      { op: 'insert', path: 'd', value: 3 },
      { op: 'remove', path: 'e' },
      { op: 'remove', path: 'f' },
    ])
  })

  it('reads calls from bare text with no protocol block', () => {
    expect(parseInlineMvuCommands('_.set("a", 1)')).toEqual([{ op: 'set', path: 'a', value: 1 }])
  })

  it('按原文顺序执行分块的函数和 JSON 命令', () => {
    const set = '<mvu>_.set("x", 1)</mvu>'
    const add = '<mvu>[{"op":"add","path":"x","value":1}]</mvu>'
    expect(applyMvuCommands({}, parseInlineMvuCommands(set + '\n' + add)).nextState).toStrictEqual({ x: 2 })
    expect(applyMvuCommands({}, parseInlineMvuCommands(add + '\n' + set)).nextState).toStrictEqual({ x: 1 })
  })

  it('单独的 [mvu_update] 标题以下一块或文末为界', () => {
    const text = [
      '[mvu_update]',
      '{"path":"x","value":1}',
      '<mvu>_.add("x", 2)</mvu>',
      '正文里的 _.set("x", 99) 不应执行。',
      '[mvu_update]',
      '[{"op":"add","path":"x","value":4}]',
    ].join('\n')
    expect(applyMvuCommands({}, parseInlineMvuCommands(text)).nextState).toStrictEqual({ x: 7 })
  })

  it('混用三种协议块及块内语法时按顺序执行，跳过正文与字符串中的调用', () => {
    const text = [
      '正文 _.set("x", 99)',
      '<UpdateVariable>_.set("x", 1); [{"op":"add","path":"x","value":2}]</UpdateVariable>',
      '[mvu_update]{"op":"add","path":"x","value":4} _.insert("items", {"name":"[药]"})[/mvu_update]',
      '<mvu>{"operations":[{"path":"note","value":"_.remove(1)"}]}; _.add("x", 8)</mvu>',
    ].join('\n')
    const result = applyMvuCommands({ '1': true }, parseInlineMvuCommands(text))
    expect(result.nextState).toStrictEqual({ '1': true, x: 15, items: [{ name: '[药]' }], note: '_.remove(1)' })
    expect(result.rejected).toEqual([])
  })

  it('跳过缺少 value 的 JSON 写入，保留显式 null 和无需值的删除命令', () => {
    const missing = parseInlineMvuCommands('<mvu>[{"op":"set","path":"x"}]</mvu>')
    const { nextState } = applyMvuCommands({}, missing)
    expect(nextState).toStrictEqual({})
    expect(JSON.parse(JSON.stringify(nextState))).toStrictEqual(nextState)
    const text = '<mvu>[{"op":"add","path":"a"},{"op":"assign","path":"b"},{"op":"insert","path":"c"},'
      + '{"path":"d","value":null},{"op":"unset","path":"e"}]</mvu>'
    expect(parseInlineMvuCommands(text)).toStrictEqual([{ op: 'set', path: 'd', value: null }, { op: 'remove', path: 'e' }])
  })

  it('reads a JSON operations array inside a block', () => {
    const ops = parseInlineMvuCommands(
      '<mvu>{"operations":[{"op":"set","path":"a","value":1},{"op":"remove","path":"b"}]}</mvu>',
    )
    expect(ops).toEqual([{ op: 'set', path: 'a', value: 1 }, { op: 'remove', path: 'b' }])
  })

  it('reads a bare JSON array inside a block', () => {
    expect(parseInlineMvuCommands('<mvu>[{"path":"a","value":1}]</mvu>'))
      .toEqual([{ op: 'set', path: 'a', value: 1 }])
  })

  it('strips a JSON fence inside a block', () => {
    expect(parseInlineMvuCommands('<UpdateVariable>```json\n[{"path":"a","value":1}]\n```</UpdateVariable>'))
      .toEqual([{ op: 'set', path: 'a', value: 1 }])
  })

  it('falls through to the call parser when the JSON block does not parse', () => {
    expect(parseInlineMvuCommands('<UpdateVariable>{ broken _.set("a", 1)</UpdateVariable>'))
      .toEqual([{ op: 'set', path: 'a', value: 1 }])
  })

  it('skips a JSON candidate that carries no string path', () => {
    expect(parseInlineMvuCommands('<mvu>[{"op":"set","value":1},{"path":"b","value":2}]</mvu>'))
      .toEqual([{ op: 'set', path: 'b', value: 2 }])
    expect(parseInlineMvuCommands('<mvu>[null,"text",42]</mvu>')).toEqual([])
  })

  it('defaults a JSON candidate with no op to set and maps unset to remove', () => {
    expect(parseInlineMvuCommands('<mvu>[{"path":"a","value":1},{"op":"unset","path":"b"}]</mvu>'))
      .toEqual([{ op: 'set', path: 'a', value: 1 }, { op: 'remove', path: 'b' }])
  })

  it('maps each JSON op name to its command kind', () => {
    const ops = parseInlineMvuCommands(
      '<mvu>[{"op":"add","path":"a","value":1},{"op":"assign","path":"b","value":{}},'
      + '{"op":"insert","path":"c","value":1},{"op":"remove","path":"d"},{"op":"other","path":"e","value":1}]</mvu>',
    )
    expect(ops).toEqual([
      { op: 'add', path: 'a', value: 1 },
      { op: 'assign', path: 'b', value: {} },
      { op: 'insert', path: 'c', value: 1 },
      { op: 'remove', path: 'd' },
      { op: 'set', path: 'e', value: 1 },
    ])
  })

  it('reads an op name case-insensitively and a non-string op as set', () => {
    expect(parseInlineMvuCommands('<mvu>[{"op":"ADD","path":"a","value":1},{"op":7,"path":"b","value":1}]</mvu>'))
      .toEqual([{ op: 'add', path: 'a', value: 1 }, { op: 'set', path: 'b', value: 1 }])
  })

  it('reads a JSON block whose operations field is not an array', () => {
    expect(parseInlineMvuCommands('<mvu>{"operations":"text"}</mvu>')).toEqual([])
    expect(parseInlineMvuCommands('<mvu>{}</mvu>')).toEqual([])
  })

  it('reads a JSON array with no usable entry and falls through to the call scan', () => {
    expect(parseInlineMvuCommands('<mvu>[{"op":"set","value":1}] _.set("a", 1)</mvu>'))
      .toEqual([{ op: 'set', path: 'a', value: 1 }])
  })

  it('skips a call whose value argument is absent', () => {
    expect(parseInlineMvuCommands('_.set("a")')).toEqual([])
    expect(parseInlineMvuCommands('_.add("a")')).toEqual([])
  })

  it('skips a call whose first argument is an object or a boolean', () => {
    expect(parseInlineMvuCommands('_.set({a:1}, 2)')).toEqual([])
    expect(parseInlineMvuCommands('_.set(true, 2)')).toEqual([])
  })

  it('reads a set call whose third argument is the value', () => {
    // A three-argument set takes the third as its value.
    expect(parseInlineMvuCommands('_.set("a", "ignored", 7)')).toEqual([{ op: 'set', path: 'a', value: 7 }])
  })

  it('skips a call with no argument, an empty path, or an unbalanced parenthesis', () => {
    expect(parseInlineMvuCommands('_.set()')).toEqual([])
    expect(parseInlineMvuCommands('_.set("", 1)')).toEqual([])
    expect(parseInlineMvuCommands('_.set(null, 1)')).toEqual([])
    expect(parseInlineMvuCommands('_.set("a", 1')).toEqual([])
  })

  it('reads the literal forms a model writes', () => {
    expect(parseInlineMvuCommands("_.set(\"a\", 'text')")).toEqual([{ op: 'set', path: 'a', value: 'text' }])
    expect(parseInlineMvuCommands('_.set("a", true)')).toEqual([{ op: 'set', path: 'a', value: true }])
    expect(parseInlineMvuCommands('_.set("a", false)')).toEqual([{ op: 'set', path: 'a', value: false }])
    expect(parseInlineMvuCommands('_.set("a", null)')).toEqual([{ op: 'set', path: 'a', value: null }])
    expect(parseInlineMvuCommands('_.set("a", -1.5)')).toEqual([{ op: 'set', path: 'a', value: -1.5 }])
    expect(parseInlineMvuCommands('_.set("a", {sword: 1})')).toEqual([{ op: 'set', path: 'a', value: { sword: 1 } }])
  })

  it('reads a numeric path argument', () => {
    expect(parseInlineMvuCommands('_.set(0, 1)')).toEqual([{ op: 'set', path: '0', value: 1 }])
  })

  it('splits arguments at top level only', () => {
    expect(parseInlineMvuCommands('_.set("a", {"x":1,"y":2})'))
      .toEqual([{ op: 'set', path: 'a', value: { x: 1, y: 2 } }])
    expect(parseInlineMvuCommands('_.set("a", "x,y")')).toEqual([{ op: 'set', path: 'a', value: 'x,y' }])
    expect(parseInlineMvuCommands('_.set("a", [1,2])')).toEqual([{ op: 'set', path: 'a', value: [1, 2] }])
  })

  it('keeps a quoted string holding a parenthesis or a comma intact', () => {
    expect(parseInlineMvuCommands('_.set("a", "x)y")')).toEqual([{ op: 'set', path: 'a', value: 'x)y' }])
    expect(parseInlineMvuCommands("_.set('a', 'x)y')")).toEqual([{ op: 'set', path: 'a', value: 'x)y' }])
  })

  it('leaves a bare-key object that cannot be repaired as its source text', () => {
    expect(parseInlineMvuCommands('_.set("a", {broken})')).toEqual([{ op: 'set', path: 'a', value: '{broken}' }])
  })

  it('reads a single-quoted value inside a bare-key object', () => {
    expect(parseInlineMvuCommands("_.set(\"a\", {k: 'v'})")).toEqual([{ op: 'set', path: 'a', value: { k: 'v' } }])
  })

  it('leaves a value holding a colon-like string unquoted', () => {
    // A value such as "hello, world: ok" must not have its interior quoted.
    expect(parseInlineMvuCommands('_.set("a", {k: "hello, world: ok"})'))
      .toEqual([{ op: 'set', path: 'a', value: { k: 'hello, world: ok' } }])
  })

  it('reads an escaped quote inside a single-quoted value', () => {
    expect(parseInlineMvuCommands("_.set(\"a\", {k: 'it\\'s'})"))
      .toEqual([{ op: 'set', path: 'a', value: { k: "it's" } }])
  })

  it('skips a trailing semicolon on a bare literal', () => {
    expect(parseInlineMvuCommands('_.set("a", 1;)')).toEqual([{ op: 'set', path: 'a', value: 1 }])
    // The semicolon form fails JSON.parse, so the keyword and number fallbacks
    // below are reached through it rather than through the parsed value.
    expect(parseInlineMvuCommands('_.set("a", true;)')).toEqual([{ op: 'set', path: 'a', value: true }])
    expect(parseInlineMvuCommands('_.set("a", false;)')).toEqual([{ op: 'set', path: 'a', value: false }])
    expect(parseInlineMvuCommands('_.set("a", null;)')).toEqual([{ op: 'set', path: 'a', value: null }])
  })

  it('leaves an unquoted operand as its trimmed text', () => {
    expect(parseInlineMvuCommands('_.set("a", someWord)')).toEqual([{ op: 'set', path: 'a', value: 'someWord' }])
  })

  it('ignores a trailing blank argument after a value', () => {
    // The argument splitter drops a blank piece, so the trailing `  )` leaves
    // the value argument at its second position.
    expect(parseInlineMvuCommands('_.set("a", 1,  )')).toEqual([{ op: 'set', path: 'a', value: 1 }])
  })

  it('reads a double-quoted operand that JSON rejects', () => {
    // A lone double quote is not valid JSON, so the quoted fallback reads it.
    expect(parseInlineMvuCommands('_.set("a", "\\"")')).toEqual([{ op: 'set', path: 'a', value: '"' }])
    // An invalid escape also fails JSON.parse and takes the same fallback.
    expect(parseInlineMvuCommands('_.set("a", "x\\qy")')).toEqual([{ op: 'set', path: 'a', value: 'x\\qy' }])
  })

  it('keeps a nested object literal and an escaped backslash', () => {
    expect(parseInlineMvuCommands('_.set("a", {k: {n: 1}})'))
      .toEqual([{ op: 'set', path: 'a', value: { k: { n: 1 } } }])
    expect(parseInlineMvuCommands("_.set(\"a\", {k: 'x\\\\y'})"))
      .toEqual([{ op: 'set', path: 'a', value: { k: 'x\\y' } }])
  })

  it('keeps a double quote inside a single-quoted value escaped', () => {
    expect(parseInlineMvuCommands("_.set(\"a\", {k: 'say \"hi\"'})"))
      .toEqual([{ op: 'set', path: 'a', value: { k: 'say "hi"' } }])
  })

  it('leaves a bare-key object whose key is followed by whitespace unquoted', () => {
    expect(parseInlineMvuCommands('_.set("a", {k : 1})')).toEqual([{ op: 'set', path: 'a', value: { k: 1 } }])
  })

  it('leaves an object literal whose value is an unquoted word as its source', () => {
    // Quoting the key alone does not make `word` a JSON value, so the repair
    // fails and the literal is kept as its source text.
    expect(parseInlineMvuCommands('_.set("a", {k: word})')).toEqual([{ op: 'set', path: 'a', value: '{k: word}' }])
  })

  it('counts a nested parenthesis in a call argument', () => {
    expect(parseInlineMvuCommands('_.set("a", (1))')).toEqual([{ op: 'set', path: 'a', value: '(1)' }])
  })

  it('keeps a quoted string holding an escaped quote intact', () => {
    expect(parseInlineMvuCommands('_.set("a", "x\\"y")')).toEqual([{ op: 'set', path: 'a', value: 'x"y' }])
  })
})

describe('applyMvuCommands', () => {
  it('rejects an unsafe path without touching the state', () => {
    const result = applyMvuCommands({ a: 1 }, [{ op: 'set', path: '__proto__.polluted', value: 1 }])
    expect(result.nextState).toEqual({ a: 1 })
    expect(result.rejected).toEqual([{ op: 'set', path: '__proto__.polluted', reason: 'unsafe path' }])
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('sets a value and records an add for a new key and a set for an existing one', () => {
    const result = applyMvuCommands({ a: 1 }, [
      { op: 'set', path: 'a', value: 2 },
      { op: 'set', path: 'b', value: 3 },
    ])
    expect(result.nextState).toEqual({ a: 2, b: 3 })
    expect(result.changes).toEqual([
      { kind: 'set', path: 'a', before: 1, after: 2 },
      { kind: 'add', path: 'b', before: undefined, after: 3 },
    ])
  })

  it('adds numerically, treating a non-numeric operand as zero', () => {
    expect(applyMvuCommands({ a: 1 }, [{ op: 'add', path: 'a', value: 2 }]).nextState).toEqual({ a: 3 })
    expect(applyMvuCommands({ a: 'x' }, [{ op: 'add', path: 'a', value: 2 }]).nextState).toEqual({ a: 2 })
    expect(applyMvuCommands({ a: 1 }, [{ op: 'add', path: 'a', value: 'y' }]).nextState).toEqual({ a: 1 })
  })

  it('直接应用缺值、显式 undefined 或继承值的写入时逐条拒绝，不创建路径', () => {
    for (const op of ['set', 'add', 'assign', 'insert'] as const) {
      const inherited = { op, path: 'x.y' }
      Object.setPrototypeOf(inherited, { value: 7 })
      const result = applyMvuCommands({ keep: 0 }, [{ op, path: 'x.y' }, { op, path: 'x.y', value: undefined }, inherited])
      expect(result.nextState).toStrictEqual({ keep: 0 })
      expect(result.changes).toStrictEqual([])
      expect(result.rejected).toStrictEqual(Array.from({ length: 3 }, () => ({ op, path: 'x.y', reason: '缺少操作值' })))
    }
  })

  it('assigns object keys without a prototype key', () => {
    const result = applyMvuCommands({ o: { keep: 1 } }, [
      { op: 'assign', path: 'o', value: { add: 2, __proto__: { polluted: 1 }, constructor: 3, prototype: 4 } },
    ])
    expect(result.nextState['o']).toEqual({ keep: 1, add: 2 })
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('assigns onto a non-object current value as a fresh object', () => {
    expect(applyMvuCommands({ o: 'text' }, [{ op: 'assign', path: 'o', value: { a: 1 } }]).nextState['o'])
      .toEqual({ a: 1 })
    expect(applyMvuCommands({ o: [1] }, [{ op: 'assign', path: 'o', value: { a: 1 } }]).nextState['o'])
      .toEqual({ a: 1 })
    expect(applyMvuCommands({ o: {} }, [{ op: 'assign', path: 'o', value: 'text' }]).nextState['o']).toEqual({})
  })

  it('inserts onto an existing array and onto a non-array as a new one', () => {
    expect(applyMvuCommands({ a: [1] }, [{ op: 'insert', path: 'a', value: 2 }]).nextState['a']).toEqual([1, 2])
    expect(applyMvuCommands({ a: 'text' }, [{ op: 'insert', path: 'a', value: 2 }]).nextState['a']).toEqual([2])
  })

  it('removes an object key, an array element, and reports a miss', () => {
    expect(applyMvuCommands({ a: 1 }, [{ op: 'remove', path: 'a' }]).nextState).toEqual({})
    expect(applyMvuCommands({ a: [1, 2] }, [{ op: 'remove', path: 'a.0' }]).nextState['a']).toEqual([2])
    const miss = applyMvuCommands({ a: 1 }, [{ op: 'remove', path: 'b' }])
    expect(miss.rejected).toEqual([{ op: 'remove', path: 'b', reason: 'nothing to remove' }])
  })

  it('refuses a removal whose parent path is missing or scalar', () => {
    expect(applyMvuCommands({}, [{ op: 'remove', path: 'a.b' }]).rejected[0]!.reason).toBe('nothing to remove')
    expect(applyMvuCommands({ a: 1 }, [{ op: 'remove', path: 'a.b' }]).rejected[0]!.reason).toBe('nothing to remove')
    expect(applyMvuCommands({ a: [1] }, [{ op: 'remove', path: 'a.9' }]).rejected[0]!.reason).toBe('nothing to remove')
  })

  it('creates the intermediate objects a write needs', () => {
    expect(applyMvuCommands({}, [{ op: 'set', path: 'a.b.c', value: 1 }]).nextState).toEqual({ a: { b: { c: 1 } } })
  })

  it('refuses a write that would exceed an array bound', () => {
    const result = applyMvuCommands({ a: [1] }, [{ op: 'set', path: 'a.5', value: 2 }])
    expect(result.rejected).toEqual([{ op: 'set', path: 'a.5', reason: 'path not writable' }])
    expect(result.nextState['a']).toEqual([1])
  })

  it('writes an array index at or within its length', () => {
    expect(applyMvuCommands({ a: [1] }, [{ op: 'set', path: 'a.1', value: 2 }]).nextState['a']).toEqual([1, 2])
    expect(applyMvuCommands({ a: [1] }, [{ op: 'set', path: 'a.0', value: 2 }]).nextState['a']).toEqual([2])
  })

  it('refuses a write through a non-object intermediate', () => {
    const result = applyMvuCommands({ a: [1] }, [{ op: 'set', path: 'a.x.y', value: 1 }])
    expect(result.rejected).toEqual([{ op: 'set', path: 'a.x.y', reason: 'path not writable' }])
  })

  it('leaves the base state untouched', () => {
    const base = { a: { b: 1 } }
    applyMvuCommands(base, [{ op: 'set', path: 'a.b', value: 2 }])
    expect(base).toEqual({ a: { b: 1 } })
  })

  it('reports a rejected command for each unwritable op kind', () => {
    for (const op of ['set', 'add', 'assign', 'insert'] as const) {
      const result = applyMvuCommands({ a: [1] }, [{ op, path: 'a.x.y', value: 1 }])
      expect(result.rejected[0], op).toEqual({ op, path: 'a.x.y', reason: 'path not writable' })
    }
  })
})

describe('stripMvuProtocolBlocks', () => {
  it('removes both block spellings and collapses the blank runs', () => {
    expect(stripMvuProtocolBlocks('正文<UpdateVariable>_.set("a",1)</UpdateVariable>更多'))
      .toBe('正文更多')
    expect(stripMvuProtocolBlocks('正文<mvu>_.set("a",1)</mvu>更多')).toBe('正文更多')
    expect(stripMvuProtocolBlocks('正文\n<initvar>{"好感":25}</initvar>\n<mvu-status/>')).toBe('正文')
    expect(stripMvuProtocolBlocks('a\n\n\n\nb')).toBe('a\n\nb')
  })

  it('extracts greeting-embedded <initvar> blocks and strips internal $meta', () => {
    expect(extractInlineInitVar('故事正文\n<initvar>{"$meta":{"strictSet":true},"好感":25,"场景":{"地点":"空教室"}}</initvar>'))
      .toEqual({ 好感: 25, 场景: { 地点: '空教室' } })
  })

  it('returns an empty string for empty or non-string input', () => {
    expect(stripMvuProtocolBlocks('')).toBe('')
    expect(stripMvuProtocolBlocks(undefined as never)).toBe('')
  })
})

describe('summarizeMvuChanges', () => {
  it('summarizes the first six changes and marks a removal', () => {
    const changes = Array.from({ length: 8 }, (_, i) => ({
      kind: 'set' as const,
      path: `p${String(i)}`,
      before: undefined,
      after: i,
    }))
    const summary = summarizeMvuChanges(changes)
    expect(summary).toBe('p0=0, p1=1, p2=2, p3=3, p4=4, p5=5')
  })

  it('writes a removal as a bare minus path and answers empty for no changes', () => {
    expect(summarizeMvuChanges([{ kind: 'remove', path: 'gone', before: 1 }])).toBe('-gone')
    expect(summarizeMvuChanges([])).toBe('')
  })
})
