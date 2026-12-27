/**
 * Import and export utilities for SillyTavern `.jsonl` and `.json` chat transcripts,
 * preserving multi-swipe arrays (`swipes`, `swipe_id`) and role metadata.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/jsonl
 */

import type {
  TavernClassicChat,
  TavernClassicChatExport,
  TavernClassicMessage,
} from './types.ts'

function normalizeMessage(raw: unknown): TavernClassicMessage | null {
  if (raw === null || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record['mes'] !== 'string' && !Array.isArray(record['swipes'])) return null

  const rawSwipes = Array.isArray(record['swipes'])
    ? record['swipes'].map(item => (typeof item === 'string' ? item : String(item ?? '')))
    : []
  const mes = typeof record['mes'] === 'string' ? record['mes'] : (rawSwipes[0] ?? '')
  const swipes = rawSwipes.length > 0 ? rawSwipes : [mes]
  const rawSwipeId = typeof record['swipe_id'] === 'number' && Number.isInteger(record['swipe_id'])
    ? record['swipe_id']
    : 0
  const activeSwipe = Math.min(Math.max(0, rawSwipeId), swipes.length - 1)
  return {
    name: typeof record['name'] === 'string' ? record['name'] : 'Character',
    isUser: Boolean(record['is_user']),
    isSystem: Boolean(record['is_system']),
    swipes,
    activeSwipe,
    ...(typeof record['send_date'] === 'string' ? { sendDate: record['send_date'] } : {}),
  }
}

/**
 * Parse a SillyTavern `.jsonl` or `.json` chat export string into normalized messages.
 * @param raw - UTF-8 contents of an exported chat file.
 * @returns Character/user metadata plus ordered classic messages with swipes.
 * @throws When the payload is neither valid JSON nor valid JSONL.
 */
export function parseSillyTavernChat(raw: string): TavernClassicChat {
  const trimmed = raw.trim()
  if (trimmed === '') return { messages: [] }

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        const header = parsed[0] !== null && typeof parsed[0] === 'object' ? (parsed[0] as Record<string, unknown>) : null
        const isHeader = header !== null && 'chat_metadata' in header && !('mes' in header)
        const rows = isHeader ? parsed.slice(1) : parsed
        return {
          ...(typeof header?.['character_name'] === 'string' ? { characterName: header['character_name'] } : {}),
          ...(typeof header?.['user_name'] === 'string' ? { userName: header['user_name'] } : {}),
          messages: rows.map(normalizeMessage).filter((m): m is TavernClassicMessage => m !== null),
        }
      }
      // JSON that begins with `{` or `[` parses to an object or an array, so
      // the false path here is unreachable; the JSONL fall-through below owns
      // the case where the whole payload failed to parse.
      /* v8 ignore next -- defensive arm: a parsed value this branch reaches is always an object */
      if (parsed !== null && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>
        if (Array.isArray(obj['messages'])) {
          return {
            ...(typeof obj['character_name'] === 'string' ? { characterName: obj['character_name'] } : {}),
            ...(typeof obj['user_name'] === 'string' ? { userName: obj['user_name'] } : {}),
            messages: obj['messages'].map(normalizeMessage).filter((m): m is TavernClassicMessage => m !== null),
          }
        }
        const single = normalizeMessage(obj)
        if (single !== null) return { messages: [single] }
        return {
          ...(typeof obj['character_name'] === 'string' ? { characterName: obj['character_name'] } : {}),
          ...(typeof obj['user_name'] === 'string' ? { userName: obj['user_name'] } : {}),
          messages: [],
        }
      }
    } catch {
      // Fall through to JSONL line-by-line parsing when multiple lines begin with `{`.
    }
  }

  let characterName: string | undefined
  let userName: string | undefined
  const messages: TavernClassicMessage[] = []
  for (const line of trimmed.split(/\r?\n/u)) {
    const clean = line.trim()
    if (!clean) continue
    const parsed: unknown = JSON.parse(clean)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const record: Record<string, unknown> = { ...parsed }
    if (messages.length === 0 && !('mes' in record) && !('swipes' in record)) {
      if (typeof record['character_name'] === 'string') characterName = record['character_name']
      if (typeof record['user_name'] === 'string') userName = record['user_name']
      continue
    }
    const msg = normalizeMessage(record)
    if (msg !== null) messages.push(msg)
  }

  return {
    ...(characterName !== undefined ? { characterName } : {}),
    ...(userName !== undefined ? { userName } : {}),
    messages,
  }
}

/**
 * Serialize a normalized chat transcript back into standard SillyTavern `.jsonl`.
 * @param input - Character/user header and ordered messages.
 * @returns Trailing-newline `.jsonl` payload.
 */
export function exportSillyTavernJsonl(input: TavernClassicChatExport): string {
  const header = {
    user_name: input.userName || 'You',
    character_name: input.characterName || 'Character',
    create_date: new Date().toISOString(),
    chat_metadata: {
      ...(input.chatName !== undefined ? { chat_name: input.chatName } : {}),
    },
  }
  const lines = [JSON.stringify(header)]
  for (const msg of input.messages) {
    const swipes = msg.swipes.length > 0 ? msg.swipes : ['']
    const active = Math.min(Math.max(0, msg.activeSwipe), swipes.length - 1)
    lines.push(JSON.stringify({
      name: msg.name,
      is_user: msg.isUser,
      is_system: msg.isSystem,
      send_date: msg.sendDate ?? new Date().toISOString(),
      // `active` is clamped into the non-empty `swipes`, so the fallback exists
      // only because the indexed access is `T | undefined` under strict mode.
      /* v8 ignore next -- index is clamped into a non-empty array above */
      mes: swipes[active] ?? '',
      swipes,
      swipe_id: active,
    }))
  }
  return `${lines.join('\n')}\n`
}
