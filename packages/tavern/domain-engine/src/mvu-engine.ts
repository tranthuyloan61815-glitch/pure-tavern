/**
 * Community-compatible MagVarUpdate (MVU) variable engine:
 * 1. Extracts `[initvar]` initial state across BOTH global World Info & card books.
 * 2. Extracts `[mvu_update]` rules across BOTH global World Info & card books.
 * 3. Parses `<UpdateVariable>` / `<mvu>` inline commands (`_.set`, `_.add`,
 *    `_.assign`, `_.insert`, `_.remove`, `_.unset`, JSON Patch arrays).
 * 4. Applies commands safely against `__proto__`/`constructor`/`prototype` pollution
 *    and computes structural semantic diffs + strips protocol blocks for display.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/mvu-engine
 */

import type { MvuCommand, MvuDiffEntry, TavernJsonValue, TavernVarMap, TavernWorldInfoEntry } from './types.ts'

/** Coerce an arbitrary runtime object cleanly into a strict JSON map without undefined keys. */
export function toTavernVarMap(input: unknown): TavernVarMap {
  if (input === null || input === undefined || typeof input !== 'object' || Array.isArray(input)) {
    return {}
  }
  const clean: unknown = JSON.parse(JSON.stringify(input))
  return clean !== null && typeof clean === 'object' && !Array.isArray(clean)
    ? (clean as Record<string, TavernJsonValue>)
    : {}
}

function splitPath(rawPath: string): string[] {
  let str = rawPath.trim()
  if (!str || str === '$') return []
  if (str.startsWith('$.')) str = str.slice(2)
  const parts = str.startsWith('/')
    ? str.slice(1).split('/').filter(Boolean).map(s => s.replaceAll('~1', '/').replaceAll('~0', '~'))
    : str.split('.').filter(Boolean)
  if (parts.some(p => p === '__proto__' || p === 'constructor' || p === 'prototype')) return []
  return parts
}

/** Validate that `rawPath` contains no prototype-traversal segments and stays bounded. */
export function isSafeMvuPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string' || rawPath.length > 1024) return false
  const parts = splitPath(rawPath)
  return parts.length > 0 && parts.length <= 32
}

function canWriteKey(container: unknown, key: string): boolean {
  return !Array.isArray(container) || (/^(?:0|[1-9]\d*)$/u.test(key) && Number(key) <= container.length)
}

/** Safely traverse nested MVU variable paths using `Object.hasOwn`. */
export function getByPath(obj: unknown, rawPath: string): unknown {
  const parts = splitPath(rawPath)
  let cur: unknown = obj
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || !Object.hasOwn(cur, p)) return undefined
    cur = (cur as Record<string, unknown>)[p]
  }
  return cur
}

function setByPath(obj: Record<string, unknown>, rawPath: string, value: unknown): boolean {
  const parts = splitPath(rawPath)
  // `isSafeMvuPath` already rejected an empty path before this runs.
  /* v8 ignore next -- an unsafe path is rejected before this point */
  if (parts.length === 0) return false
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i]
    if (k === undefined || !canWriteKey(cur, k)) return false
    const existing = Object.hasOwn(cur, k) ? cur[k] : undefined
    if (existing === null || existing === undefined || typeof existing !== 'object') {
      cur[k] = {}
    }
    cur = cur[k] as Record<string, unknown>
  }
  const last = parts.at(-1)
  if (last === undefined || !canWriteKey(cur, last)) return false
  cur[last] = value
  return true
}

function removeByPath(obj: Record<string, unknown>, rawPath: string): boolean {
  const parts = splitPath(rawPath)
  /* v8 ignore next -- an unsafe path is rejected before this point */
  if (parts.length === 0) return false
  let cur: unknown = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i]
    if (k === undefined || cur === null || cur === undefined || typeof cur !== 'object' || !Object.hasOwn(cur, k)) {
      return false
    }
    cur = (cur as Record<string, unknown>)[k]
  }
  if (cur === null || cur === undefined || typeof cur !== 'object') return false
  // A group is always popped as a whole, so the last segment is always present.
  /* v8 ignore next -- a non-empty path always has a last segment */
  const last = parts.at(-1)
  /* v8 ignore next -- the guard exists for the typed undefined, not a real path */
  if (last === undefined) return false
  if (Array.isArray(cur)) {
    const idx = Number(last)
    if (canWriteKey(cur, last) && idx < cur.length) {
      cur.splice(idx, 1)
      return true
    }
    return false
  }
  if (Object.hasOwn(cur, last)) {
    return Reflect.deleteProperty(cur, last)
  }
  return false
}

/**
 * Extract merged initial MVU JSON state from World Info entries tagged with `[initvar]`
 * across both global books and card books (even if `enabled === false`).
 * @param entries - Merged global and card-bound World Info entries.
 * @returns Initial variable object or null when none present.
 */
function isPlainObject(value: unknown): value is Record<string, TavernJsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function deepMergeVarMap(base: TavernVarMap, patch: TavernVarMap): TavernVarMap {
  const out: Record<string, TavernJsonValue> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    const prev = Object.hasOwn(out, key) ? out[key] : undefined
    out[key] = isPlainObject(prev) && isPlainObject(value)
      ? deepMergeVarMap(prev, value)
      : value
  }
  return out
}

// 返回配对分隔符的位置，字符串内的括号只作为数据处理。
function findClosingDelimiter(source: string, start: number): number {
  const open = source[start]
  const close = open === '(' ? ')' : open === '[' ? ']' : '}'
  let depth = 1
  let quote: string | null = null
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i]
    if (quote !== null) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
    } else if (ch === '"' || (open === '(' && ch === "'")) {
      quote = ch
    } else if (ch === open) {
      depth++
    } else if (ch === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function extractFirstJsonObject(source: string): string | null {
  const start = source.indexOf('{')
  if (start < 0) return null
  const end = findClosingDelimiter(source, start)
  return end < 0 ? null : source.slice(start, end + 1)
}

function hasHeaderTag(entry: TavernWorldInfoEntry, pattern: RegExp): boolean {
  if (pattern.test(entry.comment)) return true
  const head = entry.content.split(/\r?\n/u, 3).join('\n')
  return pattern.test(head)
}

function stripMvuMetaKey(map: TavernVarMap): TavernVarMap {
  if (!Object.hasOwn(map, '$meta')) return map
  const next: Record<string, TavernJsonValue> = {}
  for (const [k, v] of Object.entries(map)) {
    if (k === '$meta') continue
    next[k] = v
  }
  return next
}

/**
 * Extract initial MVU variables from inline `<initvar>{...}</initvar>` tags
 * embedded inside a character card's greeting or message text.
 * Internal `$meta` directives (e.g. `{"$meta":{"strictSet":true}}`) are stripped.
 */
export function extractInlineInitVar(text: string): TavernVarMap | null {
  if (typeof text !== 'string' || !/<initvar\b/iu.test(text)) return null
  let merged: TavernVarMap | null = null
  const re = /<\s*initvar\b[^>]*>([\s\S]*?)<\/\s*initvar\s*>/giu
  for (const match of text.matchAll(re)) {
    const body = (match[1] ?? '').trim()
    if (!body) continue
    try {
      const cleaned = body.replace(/^```(?:json)?\s*/iu, '').replace(/```\s*$/iu, '').trim()
      let parsed: unknown
      try {
        parsed = JSON.parse(cleaned)
      } catch {
        const candidate = cleaned.startsWith('[') || cleaned.startsWith('"')
          ? null
          : extractFirstJsonObject(cleaned)
        if (candidate === null) continue
        parsed = JSON.parse(candidate)
      }
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const cleanParsed = stripMvuMetaKey(toTavernVarMap(parsed))
        merged = deepMergeVarMap(merged ?? {}, cleanParsed)
      }
    } catch {
      // Skip malformed inline initvar block cleanly.
    }
  }
  return merged
}

export function extractInitVar(entries: readonly TavernWorldInfoEntry[] = []): TavernVarMap | null {
  let merged: TavernVarMap | null = null
  for (const entry of entries) {
    if (!hasHeaderTag(entry, /\[initvar\]/iu)) continue
    const content = entry.content.trim()
    if (!content) continue
    try {
      const strippedFence = content.replace(/^```(?:json)?\s*/iu, '').replace(/```\s*$/iu, '').trim()
      const cleaned = strippedFence
        .replace(/^[^\n]*\[initvar\][^\n]*(?:\r?\n|$)/iu, '')
        .replace(/^```(?:json)?\s*/iu, '')
        .replace(/```\s*$/iu, '')
        .trim()
      let parsed: unknown
      try {
        parsed = JSON.parse(cleaned)
      } catch {
        // Fallback when the author/LLM includes prose notes before or after the JSON object.
        // Guard against non-object JSON literals (`[1,2]`, `"text"`) so they stay rejected.
        const candidate = cleaned.startsWith('[') || cleaned.startsWith('"')
          ? null
          : extractFirstJsonObject(cleaned)
        if (candidate === null) continue
        parsed = JSON.parse(candidate)
      }
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const cleanParsed = stripMvuMetaKey(toTavernVarMap(parsed))
        const base: TavernVarMap = merged ?? {}
        merged = deepMergeVarMap(base, cleanParsed)
      }
    } catch {
      // Skip malformed initvar entry cleanly.
    }
  }
  return merged
}

/**
 * Extract all `[mvu_update]` rules across both global World Info books and card books.
 * @param entries - Merged global and card-bound World Info entries.
 * @returns Combined MVU rule prompt text.
 */
export function extractMvuUpdateRules(entries: readonly TavernWorldInfoEntry[] = []): string {
  const rules: string[] = []
  for (const entry of entries) {
    if (!hasHeaderTag(entry, /\[mvu_update\]/iu)) continue
    const content = entry.content.replace(/^\s*\[mvu_update\]\s*/iu, '').trim()
    if (content) rules.push(content)
  }
  return rules.join('\n\n')
}

/**
 * Parse one MVU command operand.
 *
 * Model-written commands use JavaScript object literals with bare keys
 * (`{sword: 1}`), which `JSON.parse` rejects; those keys are quoted before the
 * parse so an inventory assignment lands as an object rather than as its source
 * text. Single-quoted strings are already handled by the fallback below.
 * @param raw - Raw operand text.
 * @returns The parsed value, or the trimmed text when it is not a literal.
 */
function parseJsLiteral(raw: string): unknown {
  const s = raw.trim()
  // The argument splitter drops blank pieces, so a value argument is never blank.
  /* v8 ignore next -- a blank argument is dropped before this point */
  if (!s) return undefined
  try {
    return JSON.parse(s)
  } catch {
    const cleaned = s.replace(/;$/u, '').trim()
    if ((cleaned.startsWith("'") && cleaned.endsWith("'")) || (cleaned.startsWith('"') && cleaned.endsWith('"'))) {
      return cleaned.slice(1, -1).replaceAll("\\'", "'").replaceAll('\\"', '"')
    }
    if (cleaned === 'true') return true
    if (cleaned === 'false') return false
    if (cleaned === 'null') return null
    if (/^-?\d+(?:\.\d+)?$/u.test(cleaned)) return Number(cleaned)
    // A bare-key object literal: quote each identifier key and retry. The scan
    // skips string contents, because a value such as "hello, world: ok" holds
    // the same shape as a key and quoting inside it broke the parse.
    if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
      try {
        return JSON.parse(quoteBareObjectKeys(cleaned))
      } catch {
        return cleaned
      }
    }
    return cleaned
  }
}

/**
 * Quote the bare identifier keys of a JavaScript object literal.
 *
 * A model writes `{sword: 1}` rather than `{"sword": 1}`, which `JSON.parse`
 * rejects. Only text outside string literals is rewritten: a value such as
 * `"hello, world: ok"` holds the same `word:` shape as a key, and quoting inside
 * it would break an otherwise valid literal.
 * @param source - Object literal text, braces included.
 * @returns The literal with every bare key quoted.
 */
function quoteBareObjectKeys(source: string): string {
  let out = ''
  let i = 0
  let expectKey = false
  while (i < source.length) {
    // The loop condition bounds `i` below the string length.
    /* v8 ignore next -- in-range index always yields a character */
    const ch = source[i] ?? ''
    if (ch === '"' || ch === "'") {
      // Copy the string, re-quoting a single-quoted literal as JSON and honoring
      // backslash escapes. A model writes `{a: 'x'}` as readily as `{a: "x"}`.
      const quote = ch
      let body = ''
      i++
      while (i < source.length) {
        /* v8 ignore next -- in-range index always yields a character */
        const inner = source[i] ?? ''
        i++
        if (inner === '\\') {
          /* v8 ignore next -- a trailing backslash has no next character */
          const next = source[i] ?? ''
          i++
          // `\'` is not a JSON escape; the quote needs no escaping once re-quoted.
          body += next === "'" ? "'" : `\\${next}`
          continue
        }
        if (inner === quote) break
        body += inner === '"' && quote === "'" ? '\\"' : inner
      }
      out += `"${body}"`
      expectKey = false
      continue
    }
    if (ch === '{' || ch === ',') {
      out += ch
      expectKey = true
      i++
      continue
    }
    if (expectKey && /[A-Za-z_$]/u.test(ch)) {
      let end = i
      /* v8 ignore next -- in-range index always yields a character */
      while (end < source.length && /[\w$]/u.test(source[end] ?? '')) end++
      let after = end
      /* v8 ignore next -- in-range index always yields a character */
      while (after < source.length && /\s/u.test(source[after] ?? '')) after++
      if (source[after] === ':') {
        out += `"${source.slice(i, end)}"`
        i = end
        expectKey = false
        continue
      }
    }
    out += ch
    i++
    if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') expectKey = false
  }
  return out
}

function splitTopLevelArgs(argStr: string): string[] {
  const args: string[] = []
  let cur = ''
  let quote: string | null = null
  let depth = 0
  for (let i = 0; i < argStr.length; i++) {
    /* v8 ignore next -- in-range index always yields a character */
    const ch = argStr[i] ?? ''
    if (quote !== null) {
      cur += ch
      if (ch === '\\') cur += argStr.charAt(++i)
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++
    else if (ch === '}' || ch === ']' || ch === ')') depth = Math.max(0, depth - 1)
    if (ch === ',' && depth === 0) {
      args.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim()) args.push(cur.trim())
  return args
}

function normalizeOp(rawOp: unknown): MvuCommand | null {
  if (rawOp === null || typeof rawOp !== 'object') return null
  const obj = rawOp as Record<string, unknown>
  if (typeof obj['path'] !== 'string') return null
  const rawKind = (typeof obj['op'] === 'string' ? obj['op'] : 'set').toLowerCase()
  const op: MvuCommand['op'] = rawKind === 'add'
    ? 'add'
    : rawKind === 'assign'
      ? 'assign'
      : rawKind === 'insert'
        ? 'insert'
        : (rawKind === 'remove' || rawKind === 'unset')
          ? 'remove'
          : 'set'
  if (op === 'remove') return { op, path: obj['path'] }
  if (!Object.hasOwn(obj, 'value') || obj['value'] === undefined) return null
  return { op, path: obj['path'], value: obj['value'] }
}

function parseMvuCall(op: string, inner: string): MvuCommand | null {
  const args = splitTopLevelArgs(inner)
  if (args[0] === undefined) return null
  const pathVal = parseJsLiteral(args[0])
  const path = typeof pathVal === 'string' || typeof pathVal === 'number' ? String(pathVal) : ''
  if (!path) return null
  if (op === 'remove' || op === 'unset') return { op: 'remove', path }
  const rawValue = op === 'set' && args.length >= 3 ? args[2] : args[1]
  if (!rawValue) return null
  return normalizeOp({ op, path, value: parseJsLiteral(rawValue) })
}

function appendJsonCommands(source: string, ops: MvuCommand[]): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    // 非 JSON 片段仍可能含有可识别的函数调用。
    if (error instanceof SyntaxError) return false
    throw error
  }
  const operations = isPlainObject(parsed) ? parsed['operations'] : undefined
  const list = Array.isArray(parsed) ? parsed : Array.isArray(operations) ? operations : [parsed]
  for (const candidate of list) {
    const command = normalizeOp(candidate)
    if (command !== null) ops.push(command)
  }
  return true
}

function appendMvuCommands(source: string, ops: MvuCommand[], allowJson: boolean): void {
  const token = /_\.(set|add|assign|insert|remove|unset)\s*\(|[[{]/gu
  let match: RegExpExecArray | null
  while ((match = token.exec(source)) !== null) {
    const op = match[1]
    if (op === undefined && !allowJson) continue
    const start = token.lastIndex - 1
    const end = findClosingDelimiter(source, start)
    if (end < 0) {
      if (op !== undefined) break
      // 未闭合的 JSON 只回退到函数扫描，避免反复扫描同一段残缺文本。
      allowJson = false
      continue
    }
    if (op === undefined) {
      const json = source.slice(start, end + 1)
      if (!appendJsonCommands(json, ops)) appendMvuCommands(json, ops, false)
    } else {
      const command = parseMvuCall(op, source.slice(start + 1, end))
      if (command !== null) ops.push(command)
    }
    // 整条语句只解析一次，避免把值中的命令示例当成独立操作。
    token.lastIndex = end + 1
  }
}

/**
 * 按原文顺序解析更新块内的 JSON 与函数命令。没有协议块时只识别裸函数调用。
 * @param text - 包含 MVU 命令的助手输出。
 * @returns 按执行顺序排列的有效命令。
 */
export function parseInlineMvuCommands(text: string): MvuCommand[] {
  if (typeof text !== 'string' || !text) return []
  const ops: MvuCommand[] = []
  // 方括号标题允许省略结束标记，遇到下一个协议块时停止。
  const tags =
    /<(UpdateVariable|mvu)(?=[\s>])[^>]*>([\s\S]*?)<\/\1\s*>|\[mvu_update\]([\s\S]*?)(?=\[\/?mvu_update\]|<(?:UpdateVariable|mvu)\b|$)/giu
  let hasBlock = false
  for (const match of text.matchAll(tags)) {
    hasBlock = true
    appendMvuCommands(match[2] ?? match[3] ?? '', ops, true)
  }
  if (!hasBlock) appendMvuCommands(text, ops, false)
  return ops
}

/** One MVU command the engine could not apply, with the reason it was refused. */
export interface MvuRejectedCommand {
  readonly op: MvuCommand['op']
  readonly path: string
  readonly reason: string
}

/**
 * 依次在副本上应用命令。除删除外，缺少自身 value 字段或值为 undefined 的命令均被拒绝。
 * @param baseState - 应用前的变量树。
 * @param commands - 按执行顺序排列的命令。
 * @returns 更新后的变量树、实际变更与逐条拒绝原因。
 */
export function applyMvuCommands(
  baseState: TavernVarMap,
  commands: readonly MvuCommand[],
): {
  readonly nextState: TavernVarMap
  readonly changes: readonly MvuDiffEntry[]
  readonly rejected: readonly MvuRejectedCommand[]
} {
  // `toTavernVarMap` returns a deep-cloned JSON tree, so `baseState` is never mutated.
  const nextState: TavernVarMap = toTavernVarMap(baseState)
  const changes: MvuDiffEntry[] = []
  const rejected: MvuRejectedCommand[] = []

  for (const cmd of commands) {
    if (!isSafeMvuPath(cmd.path)) {
      rejected.push({ op: cmd.op, path: cmd.path, reason: 'unsafe path' })
      continue
    }
    const before = getByPath(nextState, cmd.path)
    if (cmd.op === 'remove') {
      if (removeByPath(nextState, cmd.path)) {
        changes.push({ kind: 'remove', path: cmd.path, before })
      } else {
        rejected.push({ op: cmd.op, path: cmd.path, reason: 'nothing to remove' })
      }
      continue
    }
    if (!Object.hasOwn(cmd, 'value') || cmd.value === undefined) {
      rejected.push({ op: cmd.op, path: cmd.path, reason: '缺少操作值' })
      continue
    }
    if (cmd.op === 'add') {
      const prevNum = typeof before === 'number' ? before : Number(before ?? 0)
      const delta = typeof cmd.value === 'number' ? cmd.value : Number(cmd.value ?? 0)
      const after = (Number.isFinite(prevNum) ? prevNum : 0) + (Number.isFinite(delta) ? delta : 0)
      if (setByPath(nextState, cmd.path, after)) {
        changes.push({ kind: 'add', path: cmd.path, before, after })
      } else {
        rejected.push({ op: cmd.op, path: cmd.path, reason: 'path not writable' })
      }
      continue
    }
    if (cmd.op === 'assign') {
      const baseObj = before !== null && typeof before === 'object' && !Array.isArray(before)
        ? (before as Record<string, unknown>)
        : {}
      const patchObj = cmd.value !== null && typeof cmd.value === 'object' && !Array.isArray(cmd.value)
        ? (cmd.value as Record<string, unknown>)
        : {}
      const after: Record<string, unknown> = { ...baseObj }
      for (const [k, v] of Object.entries(patchObj)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        after[k] = v
      }
      if (setByPath(nextState, cmd.path, after)) {
        changes.push({ kind: 'change', path: cmd.path, before, after })
      } else {
        rejected.push({ op: cmd.op, path: cmd.path, reason: 'path not writable' })
      }
      continue
    }
    if (cmd.op === 'insert') {
      const arr = Array.isArray(before) ? (before as readonly unknown[]).slice() : []
      arr.push(cmd.value)
      if (setByPath(nextState, cmd.path, arr)) {
        changes.push({ kind: 'add', path: cmd.path, before, after: arr })
      } else {
        rejected.push({ op: cmd.op, path: cmd.path, reason: 'path not writable' })
      }
      continue
    }
    if (setByPath(nextState, cmd.path, cmd.value)) {
      changes.push({ kind: before === undefined ? 'add' : 'set', path: cmd.path, before, after: cmd.value })
    } else {
      rejected.push({ op: cmd.op, path: cmd.path, reason: 'path not writable' })
    }
  }

  return { nextState, changes, rejected }
}

/** Remove `<UpdateVariable>`, `<mvu>`, `<initvar>`, and `<mvu-status/>` protocol blocks from visible prose. */
export function stripMvuProtocolBlocks(text: string): string {
  if (typeof text !== 'string' || !text) return ''
  return text
    .replace(/<(?:UpdateVariable|mvu|initvar)(?=[\s>])[^>]*>[\s\S]*?<\/(?:UpdateVariable|mvu|initvar)\s*>/giu, '')
    .replace(/<(?:UpdateVariable|mvu|initvar)(?=[\s>])[^>]*>[\s\S]*$/giu, '')
    .replace(/<\s*mvu-status(?:\s[^>]*)?\/\s*>/giu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/** Summarize flattened variable changes into a human-readable line. */
export function summarizeMvuChanges(changes: readonly MvuDiffEntry[]): string {
  if (changes.length === 0) return ''
  return changes
    .slice(0, 6)
    .map(c => c.kind === 'remove' ? `-${c.path}` : `${c.path}=${JSON.stringify(c.after)}`)
    .join(', ')
}

/**
 * Serialize MVU diff entries into the durable `tavern/state-committed` event shape.
 * @param changes - Applied MVU diff entries to serialize.
 * @returns Event-safe change records with non-JSON values normalized.
 */
export function formatMvuChangesForEvent(changes: readonly MvuDiffEntry[]): Array<{
  readonly kind: MvuDiffEntry['kind']
  readonly path: string
  readonly before?: TavernJsonValue
  readonly after?: TavernJsonValue
}> {
  return changes.map(c => ({
    kind: c.kind,
    path: c.path,
    ...(c.before !== undefined ? { before: c.before as TavernJsonValue } : {}),
    ...(c.after !== undefined ? { after: c.after as TavernJsonValue } : {}),
  }))
}
