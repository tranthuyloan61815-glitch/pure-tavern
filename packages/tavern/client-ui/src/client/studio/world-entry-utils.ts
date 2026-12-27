import type {
  TavernWorldInfoEntry,
  TavernWorldInfoPosition,
} from '@deepseek-ai/dsh-tavern-asset-library/types'

/** The world-entry form fields the user can set. */
export interface WorldEntryForm {
  readonly comment: string
  readonly keys: string
  readonly secondaryKeys: string
  readonly content: string
  readonly enabled: boolean
  /** null = derive from the keys (constant only when there are none). */
  readonly constant: boolean | null
  readonly selective: boolean
  readonly order: string
  readonly depth: string
  readonly position: TavernWorldInfoPosition
  readonly role: 'system' | 'user' | 'assistant'
  readonly probability: string
  readonly caseSensitive: boolean
  readonly matchWholeWords: boolean
  readonly preventRecursion: boolean
  readonly excludeRecursion: boolean
}

/** The positions the entry form offers. */
export const POSITIONS: readonly TavernWorldInfoPosition[] = ['before_char', 'after_char', 'before_an', 'after_an', 'at_depth']

/** SillyTavern `world_info_position` numeric codes mapped onto Pure Tavern placement names. */
const ST_NUMERIC_POSITIONS: Readonly<Record<number, TavernWorldInfoPosition>> = {
  0: 'before_char',
  1: 'after_char',
  2: 'before_an',
  3: 'after_an',
  4: 'at_depth',
  // Example messages top/bottom (5/6) have no dedicated bucket; nearest stable anchors.
  5: 'before_char',
  6: 'after_char',
}

/** Trigger a client-side JSON file download. */
export function downloadJsonFile(filename: string, data: unknown): void {
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

/**
 * Map a Pure Tavern position name or SillyTavern numeric `position` code to a supported position.
 * @param posRaw - Raw `position` value from an imported entry.
 * @returns Resolved placement; unknown values fall back to `before_char`.
 */
export function normalizeImportedPosition(posRaw: unknown): TavernWorldInfoPosition {
  if (typeof posRaw === 'number' && Number.isInteger(posRaw)) {
    return ST_NUMERIC_POSITIONS[posRaw] ?? 'before_char'
  }
  if (typeof posRaw === 'string') {
    const numeric = Number(posRaw)
    if (posRaw.trim() !== '' && Number.isInteger(numeric) && ST_NUMERIC_POSITIONS[numeric] !== undefined) {
      return ST_NUMERIC_POSITIONS[numeric]
    }
  }
  return typeof posRaw === 'string' && (POSITIONS as readonly string[]).includes(posRaw)
    ? posRaw as TavernWorldInfoPosition
    : 'before_char'
}

function normalizeImportedRole(item: Record<string, unknown>): TavernWorldInfoEntry['role'] {
  const rawRole = item['role']
  if (rawRole === 'user' || rawRole === 1) return 'user'
  if (rawRole === 'assistant' || rawRole === 2) return 'assistant'
  return 'system'
}

/**
 * Parse either Pure Tavern or SillyTavern worldbook JSON into normalized entries.
 * @param raw - Parsed JSON object of an exported worldbook or SillyTavern lorebook.
 * @param fallbackComment - Localized default comment prefix for unnamed entries.
 * @returns Normalized entries with fresh unique ids when missing or duplicated.
 */
export function parseImportedWorldEntries(raw: Record<string, unknown>, fallbackComment: string): TavernWorldInfoEntry[] {
  const rawEntries = raw['entries']
  const list: unknown[] = Array.isArray(rawEntries)
    ? rawEntries
    : (rawEntries !== null && typeof rawEntries === 'object' ? Object.values(rawEntries as Record<string, unknown>) : [])
  const seenIds = new Set<string>()
  const batchStamp = Date.now().toString(36)
  return list
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
    .map((item, idx): TavernWorldInfoEntry => {
      const rawKeys = Array.isArray(item['keys']) ? item['keys'] : Array.isArray(item['key']) ? item['key'] : []
      const keys = rawKeys.filter((k): k is string => typeof k === 'string' && k.trim() !== '')
      const rawSec = Array.isArray(item['secondaryKeys'])
        ? item['secondaryKeys']
        : Array.isArray(item['keysecondary'])
          ? item['keysecondary']
          : []
      const secondaryKeys = rawSec.filter((k): k is string => typeof k === 'string' && k.trim() !== '')
      const content = typeof item['content'] === 'string' ? item['content'] : ''
      const comment = typeof item['comment'] === 'string' && item['comment'].trim() !== ''
        ? item['comment'].trim()
        : (keys[0] ?? `${fallbackComment} ${idx + 1}`)
      const position = normalizeImportedPosition(item['position'])
      const role = normalizeImportedRole(item)
      const candidateId = typeof item['id'] === 'string' && item['id'].trim() !== ''
        ? item['id']
        : `wi-imp-${batchStamp}-${idx}`
      const id = seenIds.has(candidateId) ? `wi-imp-${batchStamp}-${idx}` : candidateId
      seenIds.add(id)
      return {
        id,
        comment,
        keys,
        secondaryKeys,
        content,
        enabled: item['enabled'] !== false && item['disable'] !== true,
        constant: item['constant'] === true || keys.length === 0,
        selective: item['selective'] === true,
        selectiveLogic: item['selectiveLogic'] === 1 || item['selectiveLogic'] === 2 || item['selectiveLogic'] === 3
          ? item['selectiveLogic']
          : 0,
        order: typeof item['order'] === 'number' ? item['order'] : 100,
        depth: typeof item['depth'] === 'number' ? item['depth'] : 4,
        position,
        role,
        probability: typeof item['probability'] === 'number' ? item['probability'] : 100,
        caseSensitive: item['caseSensitive'] === true,
        matchWholeWords: item['matchWholeWords'] === true,
        preventRecursion: item['preventRecursion'] === true,
        excludeRecursion: item['excludeRecursion'] === true,
      }
    })
}

/** A brand-new entry form. */
export function emptyEntryForm(): WorldEntryForm {
  return {
    comment: '', keys: '', secondaryKeys: '', content: '', enabled: true, constant: null,
    selective: false, order: '100', depth: '4', position: 'before_char', role: 'system', probability: '100',
    caseSensitive: false, matchWholeWords: false, preventRecursion: false, excludeRecursion: false,
  }
}

/** Fill the entry form from a stored entry, keeping fields the form does not show. */
export function entryToForm(entry: TavernWorldInfoEntry): WorldEntryForm {
  return {
    comment: entry.comment, keys: entry.keys.join(', '), secondaryKeys: entry.secondaryKeys.join(', '),
    content: entry.content, enabled: entry.enabled, constant: entry.constant, selective: entry.selective,
    order: String(entry.order), depth: String(entry.depth), position: entry.position, role: entry.role,
    probability: String(entry.probability), caseSensitive: entry.caseSensitive === true,
    matchWholeWords: entry.matchWholeWords === true, preventRecursion: entry.preventRecursion === true,
    excludeRecursion: entry.excludeRecursion === true,
  }
}

/** The numeric value of a form field, or the fallback when it is not a usable number. */
export function formNumber(text: string, fallback: number): number {
  const n = Number(text)
  return Number.isFinite(n) && text.trim() !== '' ? n : fallback
}

/** The comma-separated list in a form field. */
export function formList(text: string): string[] {
  return text.split(',').map(s => s.trim()).filter(Boolean)
}

/** Add or remove one placement number from the rule's placement list. */
export function togglePlacement(current: readonly number[], value: number, on: boolean): number[] {
  // The checkbox carries the requested state, so an "on" toggle is the only way
  // a value that is not already present can arrive.
  return on ? [...current, value] : current.filter(p => p !== value)
}

/** Build the entry to persist from the form and, when editing, the stored entry it keeps around. */
export function buildEntry(form: WorldEntryForm, stored: TavernWorldInfoEntry | undefined, fallbackComment: string): TavernWorldInfoEntry {
  const keys = formList(form.keys)
  return {
    ...(stored ?? {}),
    id: stored?.id ?? `wi-${Date.now()}`,
    comment: form.comment.trim() || keys[0] || fallbackComment,
    keys,
    secondaryKeys: formList(form.secondaryKeys),
    content: form.content,
    enabled: form.enabled,
    constant: form.constant ?? keys.length === 0,
    selective: form.selective,
    order: formNumber(form.order, 100),
    depth: formNumber(form.depth, 4),
    position: form.position,
    role: form.role,
    probability: formNumber(form.probability, 100),
    caseSensitive: form.caseSensitive,
    matchWholeWords: form.matchWholeWords,
    preventRecursion: form.preventRecursion,
    excludeRecursion: form.excludeRecursion,
    selectiveLogic: stored?.selectiveLogic ?? 0,
  }
}
