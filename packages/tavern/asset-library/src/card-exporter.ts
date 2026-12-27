/**
 * Zero-external-dependency exporter for SillyTavern V2/V3 Character Cards as
 * PNG (`tEXt` chunks) or pretty-printed JSON, mirroring `card-parser.ts` so
 * exported cards round-trip through `parseCharacterCardBuffer` losslessly.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/card-exporter
 */

import { deflateSync } from 'node:zlib'
import { MAX_CARD_JSON_BYTES } from './card-parser.ts'
import {
  TAVERN_PROMPT_PLACEMENT,
  TAVERN_REGEX_PLACEMENT,
  isSillyTavernPlacement,
  type TavernCardRecord,
  type TavernRegexRule,
  type TavernWorldInfoEntry,
} from './types.ts'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CARD_TEXT_KEYWORDS: ReadonlySet<string> = new Set(['chara', 'ccv3'])
/** Maximum chunk payload length permitted by the PNG 31-bit length field. */
const MAX_PNG_CHUNK_BYTES = 0x7fff_ffff

/** IEEE 802.3 CRC32 lookup table (reflected polynomial 0xEDB88320). */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

/**
 * Feed bytes into a running CRC32 state.
 * @param crc - Current CRC32 state (start at `0xffffffff`).
 * @param bytes - Bytes to absorb.
 * @returns The updated CRC32 state.
 */
function updateCrc32(crc: number, bytes: Uint8Array): number {
  let state = crc
  for (const byte of bytes) {
    state = (CRC32_TABLE[(state ^ byte) & 0xff] ?? 0) ^ (state >>> 8)
  }
  return state
}

/**
 * Compute the standard IEEE 802.3 CRC32 checksum of `bytes`.
 * @param bytes - Payload to checksum (chunk type plus chunk data for PNG).
 * @returns Unsigned 32-bit CRC32 value.
 */
function crc32(bytes: Uint8Array): number {
  return (updateCrc32(0xffffffff, bytes) ^ 0xffffffff) >>> 0
}

/**
 * Build one PNG chunk with length, type, payload, and CRC32.
 * @param type - Four-character chunk type.
 * @param data - Chunk payload bytes.
 * @returns Complete chunk bytes.
 */
function pngChunk(type: string, data: Uint8Array): Buffer {
  if (data.length > MAX_PNG_CHUNK_BYTES) {
    throw new Error(`card-exporter: PNG ${type} chunk exceeds ${MAX_PNG_CHUNK_BYTES} bytes limit`)
  }
  const typeBytes = Buffer.from(type, 'ascii')
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBytes.copy(out, 4)
  out.set(data, 8)
  out.writeUInt32BE(crc32(Buffer.concat([typeBytes, Buffer.from(data)])), 8 + data.length)
  return out
}

/**
 * Check the standard 8-byte PNG magic signature.
 * @param buf - Candidate byte buffer.
 * @returns True if `buf` begins with the PNG signature.
 */
function isPngSignature(buf: Uint8Array): boolean {
  if (buf.length < PNG_SIGNATURE.length) return false
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return false
  }
  return true
}

/**
 * Build a `tEXt` chunk holding a base64-encoded SillyTavern card payload.
 * @param keyword - Text chunk keyword (`chara` or `ccv3`).
 * @param json - Card JSON object to encode.
 * @returns Complete `tEXt` chunk bytes.
 */
function buildCardTextChunk(keyword: string, json: Record<string, unknown>): Buffer {
  const encoded = Buffer.from(JSON.stringify(json), 'utf8').toString('base64')
  if (encoded.length > MAX_CARD_JSON_BYTES) {
    throw new Error(`card-exporter: ${keyword} card payload exceeds ${MAX_CARD_JSON_BYTES} bytes limit`)
  }
  const payload = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0]),
    Buffer.from(encoded, 'latin1'),
  ])
  return pngChunk('tEXt', payload)
}

/**
 * Whether a PNG text chunk carries a SillyTavern card keyword.
 * @param type - Four-character PNG chunk type.
 * @param data - Chunk payload starting with the keyword and a NUL separator.
 * @returns True when the chunk is an obsolete card metadata chunk.
 */
function isCardTextChunk(type: string, data: Uint8Array): boolean {
  if (type !== 'tEXt' && type !== 'iTXt' && type !== 'zTXt') return false
  const zero = data.indexOf(0)
  if (zero <= 0) return false
  const keyword = Buffer.from(data.subarray(0, zero)).toString('latin1').toLowerCase()
  return CARD_TEXT_KEYWORDS.has(keyword)
}

/**
 * Resolve greetings from the record's editable `greetings` list or its data payload.
 * @param card - Stored card record.
 * @returns First greeting and subsequent alternate greetings.
 */
function resolveGreetings(card: TavernCardRecord): { first_mes: string; alternate_greetings: string[] } {
  if (card.greetings.length > 0) {
    return {
      first_mes: card.greetings[0] ?? '',
      alternate_greetings: card.greetings.slice(1),
    }
  }
  return {
    first_mes: card.data.first_mes,
    alternate_greetings: [...card.data.alternate_greetings],
  }
}

/**
 * Serialize one World Info entry into SillyTavern Character Book field names.
 *
 * `case_sensitive` and `match_whole_words` appear both at the entry root and in
 * `extensions`: `normalizeWorldInfoEntry` reads the root booleans, while
 * SillyTavern card consumers look in `extensions`.
 * @param entry - Normalized World Info entry.
 * @returns SillyTavern Character Book entry object.
 */
function serializeWorldInfoEntry(entry: TavernWorldInfoEntry): Record<string, unknown> {
  return {
    id: entry.id,
    comment: entry.comment,
    keys: [...entry.keys],
    secondary_keys: [...entry.secondaryKeys],
    content: entry.content,
    enabled: entry.enabled,
    constant: entry.constant,
    selective: entry.selective,
    selectiveLogic: entry.selectiveLogic,
    insertion_order: entry.order,
    case_sensitive: entry.caseSensitive === true,
    match_whole_words: entry.matchWholeWords === true,
    extensions: {
      depth: entry.depth,
      position: entry.position,
      role: entry.role,
      probability: entry.probability,
      ...(entry.sticky !== undefined ? { sticky: entry.sticky } : {}),
      ...(entry.cooldown !== undefined ? { cooldown: entry.cooldown } : {}),
      ...(entry.delay !== undefined ? { delay: entry.delay } : {}),
      ...(entry.scanDepth !== undefined ? { scan_depth: entry.scanDepth } : {}),
      ...(entry.preventRecursion !== undefined ? { prevent_recursion: entry.preventRecursion } : {}),
      ...(entry.excludeRecursion !== undefined ? { exclude_recursion: entry.excludeRecursion } : {}),
      case_sensitive: entry.caseSensitive === true,
      match_whole_words: entry.matchWholeWords === true,
    },
  }
}

/**
 * Serialize one regex rule into SillyTavern `regex_scripts` field names.
 *
 * `TAVERN_PROMPT_PLACEMENT` is Pure Tavern's internal prompt-stage marker and
 * `isSillyTavernPlacement` rejects it, so it never leaks into an exported card.
 * @param rule - Normalized regex rule.
 * @returns SillyTavern regex script object.
 */
function serializeRegexRule(rule: TavernRegexRule): Record<string, unknown> {
  const placement = rule.placement
    .filter(n => Number.isInteger(n) && n !== TAVERN_PROMPT_PLACEMENT && isSillyTavernPlacement(n))
  return {
    id: rule.id,
    scriptName: rule.scriptName,
    findRegex: rule.findRegex,
    replaceString: rule.replaceString,
    trimStrings: [...rule.trimStrings],
    placement: placement.length > 0 ? placement : [TAVERN_REGEX_PLACEMENT.AI_OUTPUT],
    disabled: rule.disabled,
    markdownOnly: rule.markdownOnly,
    promptOnly: rule.promptOnly,
    runOnEdit: rule.runOnEdit,
    substituteRegex: rule.substituteRegex ?? 0,
    minDepth: rule.minDepth ?? null,
    maxDepth: rule.maxDepth ?? null,
  }
}

/**
 * Assemble the shared `data` payload for V2 and V3 card JSON.
 * @param card - Stored card record.
 * @returns SillyTavern card `data` object.
 */
function buildCardData(card: TavernCardRecord): Record<string, unknown> {
  const name = card.name || card.data.name
  const greetings = resolveGreetings(card)
  return {
    name,
    description: card.data.description,
    personality: card.data.personality,
    scenario: card.data.scenario,
    ...greetings,
    mes_example: card.data.mes_example,
    creator_notes: card.data.creator_notes,
    system_prompt: card.data.system_prompt,
    post_history_instructions: card.data.post_history_instructions,
    tags: [...(card.data.tags.length > 0 ? card.data.tags : card.tags)],
    creator: card.data.creator || card.creator,
    character_version: card.data.character_version,
    character_book: {
      name: card.data.character_book?.name ?? `${name} Lorebook`,
      entries: card.worldInfoEntries.map(serializeWorldInfoEntry),
    },
    extensions: {
      ...card.data.extensions,
      regex_scripts: card.embeddedRegex.map(serializeRegexRule),
    },
  }
}

/**
 * Build a SillyTavern V2 (`chara_card_v2`) card JSON object.
 * @param card - Stored card record to serialize.
 * @returns V2 card JSON ready for `JSON.stringify`.
 */
export function buildCardV2Json(card: TavernCardRecord): Record<string, unknown> {
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: buildCardData(card),
  }
}

/**
 * Build a SillyTavern V3 (`chara_card_v3`) card JSON object.
 * @param card - Stored card record to serialize.
 * @returns V3 card JSON ready for `JSON.stringify`.
 */
export function buildCardV3Json(card: TavernCardRecord): Record<string, unknown> {
  return {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: buildCardData(card),
  }
}

/**
 * Generate a valid minimal 1x1 RGBA placeholder avatar PNG.
 * @returns Complete PNG buffer with IHDR, deflate-compressed IDAT, and IEND chunks.
 */
export function createPlaceholderAvatarPng(): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8 // 8-bit channels
  ihdr[9] = 6 // truecolor with alpha
  const scanline = Buffer.from([0, 0, 0, 0, 255]) // no filter, opaque black pixel
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(scanline)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Export a card as a valid PNG with `chara` (V2) and `ccv3` (V3) `tEXt` chunks.
 *
 * Any pre-existing `chara`/`ccv3` text chunks in the avatar PNG are removed, and
 * the fresh chunks are inserted immediately before `IEND`. Invalid or missing
 * avatar bytes fall back to `createPlaceholderAvatarPng()`.
 * @param card - Stored card record to export.
 * @param avatarPng - Optional avatar PNG bytes.
 * @returns A valid PNG carrying the card metadata.
 */
export function exportCardToPng(card: TavernCardRecord, avatarPng?: Buffer | null): Buffer {
  const source = avatarPng !== null && avatarPng !== undefined && isPngSignature(avatarPng)
    ? avatarPng
    : createPlaceholderAvatarPng()
  const freshChunks = [
    buildCardTextChunk('chara', buildCardV2Json(card)),
    buildCardTextChunk('ccv3', buildCardV3Json(card)),
  ]
  const out: Buffer[] = [PNG_SIGNATURE]
  let offset = PNG_SIGNATURE.length
  let inserted = false
  while (offset + 12 <= source.length) {
    const length = source.readUInt32BE(offset)
    const type = source.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    // A truncated IEND CRC still identifies the terminator: synthesize a valid
    // IEND after the fresh chunks so the exported PNG is complete.
    if (type === 'IEND' && dataEnd <= source.length) {
      out.push(...freshChunks, pngChunk('IEND', Buffer.alloc(0)))
      inserted = true
      break
    }
    if (dataEnd + 4 > source.length) break
    if (!isCardTextChunk(type, source.subarray(dataStart, dataEnd))) {
      out.push(source.subarray(offset, dataEnd + 4))
    }
    offset = dataEnd + 4
  }
  if (!inserted) out.push(...freshChunks, pngChunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(out)
}

/**
 * Export a card as pretty-printed V2 or V3 JSON (defaults to V3).
 * @param card - Stored card record to export.
 * @param spec - Card specification version (`'v2'` or `'v3'`).
 * @returns Indented JSON string.
 */
export function exportCardToJsonString(card: TavernCardRecord, spec: 'v2' | 'v3' = 'v3'): string {
  const json = spec === 'v2' ? buildCardV2Json(card) : buildCardV3Json(card)
  return JSON.stringify(json, null, 2)
}

/**
 * Derive a filesystem-safe download filename for a card.
 * @param name - Raw character name.
 * @param ext - Output extension (`'png'` or `'json'`).
 * @returns Sanitized filename with the requested extension.
 */
export function sanitizeCardFilename(name: string, ext: 'png' | 'json'): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*.\u0000-\u001f\u007f]+/g, '-')
    .replace(/[\s-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96)
  return `${cleaned || 'card'}.${ext}`
}
