/**
 * Zero-external-dependency parser for SillyTavern V1/V2/V3 Character Cards in
 * PNG (`tEXt`/`iTXt`/`zTXt`), JSON, and CHARX ZIP containers.
 *
 * Computes deterministic SHA-256 `cardRevisionId` values so bound sessions detect
 * exact card revisions without leaking full raw assets into every session log.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/card-parser
 */

import { createHash } from 'node:crypto'
import { inflateRawSync, inflateSync } from 'node:zlib'
import {
  TAVERN_REGEX_PLACEMENT,
  isSillyTavernPlacement,
  type TavernCardData,
  type TavernParsedCard,
  type TavernRegexRule,
  type TavernWorldInfoEntry,
  type TavernWorldInfoSelectiveLogic,
} from './types.ts'

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

/** Maximum allowed uncompressed size for character card metadata/JSON payloads (16 MiB). */
export const MAX_CARD_JSON_BYTES = 16 * 1024 * 1024
/** Maximum allowed uncompressed size for extracted CHARX avatar images (12 MiB). */
export const MAX_CARD_AVATAR_BYTES = 12 * 1024 * 1024

function safeInflate(data: Uint8Array, maxOutputLength: number, raw: boolean, label: string): Uint8Array {
  try {
    return raw
      ? inflateRawSync(data, { maxOutputLength })
      : inflateSync(data, { maxOutputLength })
  } catch (error: unknown) {
    const code = error !== null && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(`card-parser: decompressed ${label} exceeds ${maxOutputLength} bytes limit`, { cause: error })
    }
    throw error
  }
}

/**
 * Determine whether `buf` begins with the standard 8-byte PNG magic header.
 * @param buf - Candidate byte buffer.
 * @returns True if the bytes carry the PNG signature.
 */
export function isPngBuffer(buf: Uint8Array): boolean {
  if (buf.length < PNG_SIGNATURE.length) return false
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return false
  }
  return true
}

function isZipBuffer(buf: Uint8Array): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)
}

/**
 * Locate the ZIP payload inside a buffer that may carry a prefix.
 *
 * A self-extracting CHARX archive prepends an executable stub, so the local file
 * header is not at offset 0. SillyTavern searches for the signature rather than
 * requiring it at the start.
 * @param buf - Candidate archive bytes.
 * @returns The buffer from the ZIP signature onward, or `null` when none is present.
 */
function findZipStart(buf: Uint8Array): Uint8Array | null {
  if (buf.length < 4) return null
  if (isZipBuffer(buf)) return buf
  for (let i = 1; i + 4 <= buf.length; i++) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x03 && buf[i + 3] === 0x04) {
      return buf.subarray(i)
    }
  }
  return null
}

function byteAt(buf: Uint8Array, offset: number): number {
  // Every caller bounds-checks its window before reading, so the fallback is a
  // guard for a future call site rather than a reachable read.
  /* v8 ignore next -- typed-array read past the end, which no caller produces */
  return buf[offset] ?? 0
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((byteAt(buf, offset) << 24) >>> 0)
    + (byteAt(buf, offset + 1) << 16)
    + (byteAt(buf, offset + 2) << 8)
    + byteAt(buf, offset + 3)
  ) >>> 0
}

function readUint16LE(buf: Uint8Array, offset: number): number {
  return byteAt(buf, offset) | (byteAt(buf, offset + 1) << 8)
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    byteAt(buf, offset)
    | (byteAt(buf, offset + 1) << 8)
    | (byteAt(buf, offset + 2) << 16)
    | (byteAt(buf, offset + 3) << 24)
  ) >>> 0
}

/** Extract `chara` / `ccv3` JSON metadata payload embedded in PNG text chunks. */
function extractPngCharaText(buf: Uint8Array): string {
  // The only caller has already established the PNG signature.
  /* v8 ignore next -- defensive re-check of a signature the caller verified */
  if (!isPngBuffer(buf)) throw new Error('card-parser: buffer is not a valid PNG file')
  const candidates = new Map<string, string>()
  let offset = 8
  while (offset + 12 <= buf.length) {
    const length = readUint32BE(buf, offset)
    const type = String.fromCharCode(byteAt(buf, offset + 4), byteAt(buf, offset + 5), byteAt(buf, offset + 6), byteAt(buf, offset + 7))
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > buf.length) break
    const chunk = buf.subarray(dataStart, dataEnd)

    if (type === 'tEXt') {
      const zero = chunk.indexOf(0)
      if (zero > 0) {
        const keyword = Buffer.from(chunk.subarray(0, zero)).toString('latin1').toLowerCase()
        if (keyword === 'chara' || keyword === 'ccv3') {
          candidates.set(keyword, Buffer.from(chunk.subarray(zero + 1)).toString('latin1'))
        }
      }
    } else if (type === 'zTXt') {
      const zero = chunk.indexOf(0)
      if (zero > 0 && zero + 2 < chunk.length && chunk[zero + 1] === 0) {
        const keyword = Buffer.from(chunk.subarray(0, zero)).toString('latin1').toLowerCase()
        if (keyword === 'chara' || keyword === 'ccv3') {
          candidates.set(keyword, Buffer.from(safeInflate(chunk.subarray(zero + 2), MAX_CARD_JSON_BYTES, false, 'PNG zTXt chunk')).toString('utf8'))
        }
      }
    } else if (type === 'iTXt') {
      const zero = chunk.indexOf(0)
      if (zero > 0 && zero + 3 <= chunk.length) {
        const keyword = Buffer.from(chunk.subarray(0, zero)).toString('utf8').toLowerCase()
        const compFlag = chunk[zero + 1]
        const compMethod = chunk[zero + 2]
        let cursor = zero + 3
        const langEnd = chunk.indexOf(0, cursor)
        if (langEnd >= 0) {
          cursor = langEnd + 1
          const transEnd = chunk.indexOf(0, cursor)
          if (transEnd >= 0) {
            cursor = transEnd + 1
            if (keyword === 'chara' || keyword === 'ccv3') {
              const rawBytes = chunk.subarray(cursor)
              const text = compFlag === 1 && compMethod === 0
                ? Buffer.from(safeInflate(rawBytes, MAX_CARD_JSON_BYTES, false, 'PNG iTXt chunk')).toString('utf8')
                : Buffer.from(rawBytes).toString('utf8')
              candidates.set(keyword, text)
            }
          }
        }
      }
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }

  const picked = candidates.get('ccv3') ?? candidates.get('chara')
  if (picked === undefined || picked.trim() === '') {
    throw new Error('card-parser: PNG contains no SillyTavern "chara" or "ccv3" metadata chunk')
  }
  const trimmed = picked.trim()
  if (trimmed.startsWith('{')) return trimmed
  return Buffer.from(trimmed, 'base64').toString('utf8')
}

/** Minimal spec-compliant Central Directory ZIP extractor for CHARX `.zip`/`.charx` archives. */
/** URI prefixes SillyTavern accepts for an asset embedded in a CHARX archive. */
const CHARX_EMBEDDED_URI_PREFIXES = ['embeded://', 'embedded://', '__asset:'] as const
/** Extensions SillyTavern treats as an image when picking a CHARX icon. */
const CHARX_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'apng', 'avif', 'bmp', 'jfif',
])

/**
 * Reduce a CHARX asset URI to its path inside the archive.
 *
 * SillyTavern accepts three prefixes, one of them misspelled in the wild, and
 * normalizes the remainder before matching an entry name.
 * @param uri - `uri` field of one `data.assets` entry.
 * @returns The archive path, or `null` when the URI is not an embedded reference.
 */
function charxEmbeddedZipPath(uri: unknown): string | null {
  if (typeof uri !== 'string') return null
  const trimmed = uri.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  for (const prefix of CHARX_EMBEDDED_URI_PREFIXES) {
    if (!lower.startsWith(prefix)) continue
    const raw = trimmed.slice(prefix.length).replaceAll('\\', '/').trim()
    if (raw === '') return null
    const normalized = raw.replace(/^\.\/+/u, '').replace(/^\/+/u, '')
    // A traversal segment would address nothing in the archive.
    if (normalized === '' || normalized === '.' || normalized.startsWith('..') || normalized.includes('/../')) {
      return null
    }
    return normalized
  }
  return null
}

/** Normalize an extension field to a bare lowercase extension. */
function charxExtension(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/^\.+/u, '').toLowerCase()
}

/**
 * Pick the avatar path a CHARX card declares.
 *
 * SillyTavern reads `data.assets` and takes the first `icon` entry with an image
 * extension, preferring one named `main`; guessing fixed paths instead missed any
 * card whose icon lives elsewhere.
 * @param cardJson - Parsed `card.json` payload.
 * @returns The archive path of the declared icon, or `null` when none qualifies.
 */
function pickCharxIconPath(cardJson: unknown): string | null {
  if (cardJson === null || typeof cardJson !== 'object') return null
  const data = (cardJson as Record<string, unknown>)['data']
  if (data === null || typeof data !== 'object') return null
  const assets = (data as Record<string, unknown>)['assets']
  if (!Array.isArray(assets)) return null

  const candidates: { name: string; zipPath: string }[] = []
  for (const raw of assets) {
    if (raw === null || typeof raw !== 'object') continue
    const asset = raw as Record<string, unknown>
    if (typeof asset['type'] !== 'string' || asset['type'].toLowerCase() !== 'icon') continue
    const zipPath = charxEmbeddedZipPath(asset['uri'])
    if (zipPath === null) continue
    const ext = charxExtension(asset['ext']) || charxExtension(zipPath.split('.').pop())
    if (!CHARX_IMAGE_EXTENSIONS.has(ext)) continue
    candidates.push({
      name: typeof asset['name'] === 'string' ? asset['name'].toLowerCase() : '',
      zipPath,
    })
  }
  if (candidates.length === 0) return null
  // A non-empty candidate list always yields a first entry with a zipPath.
  /* v8 ignore next -- the early return above guarantees a candidate exists */
  return (candidates.find(c => c.name === 'main') ?? candidates[0])?.zipPath ?? null
}

function extractCharxCardJson(buf: Uint8Array): { cardJson: string; avatarBytes?: Uint8Array } {
  let eocdOffset = -1
  const minOffset = Math.max(0, buf.length - 65_557)
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('card-parser: CHARX zip central directory not found')

  const totalEntries = readUint16LE(buf, eocdOffset + 10)
  const cdOffset = readUint32LE(buf, eocdOffset + 16)
  let ptr = cdOffset
  let cardJson: string | undefined
  let declaredIconPath: string | undefined
  const entryNames: string[] = []

  for (let entry = 0; entry < totalEntries && ptr + 46 <= buf.length; entry++) {
    if (readUint32LE(buf, ptr) !== 0x02014b50) break
    const method = readUint16LE(buf, ptr + 10)
    const compSize = readUint32LE(buf, ptr + 20)
    const nameLen = readUint16LE(buf, ptr + 28)
    const extraLen = readUint16LE(buf, ptr + 30)
    const commentLen = readUint16LE(buf, ptr + 32)
    const localHeaderOffset = readUint32LE(buf, ptr + 42)
    const name = Buffer.from(buf.subarray(ptr + 46, ptr + 46 + nameLen)).toString('utf8')
    ptr += 46 + nameLen + extraLen + commentLen

    const lower = name.toLowerCase()
    const isCardJson = lower === 'card.json' || lower.endsWith('/card.json')
    entryNames.push(lower)
    if (!isCardJson) continue
    if (localHeaderOffset + 30 > buf.length || readUint32LE(buf, localHeaderOffset) !== 0x04034b50) continue

    const localNameLen = readUint16LE(buf, localHeaderOffset + 26)
    const localExtraLen = readUint16LE(buf, localHeaderOffset + 28)
    const payloadStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const compressed = buf.subarray(payloadStart, payloadStart + compSize)
    let raw: Uint8Array
    if (method === 0) {
      if (compressed.byteLength > MAX_CARD_JSON_BYTES) {
        throw new Error(`card-parser: CHARX card.json exceeds ${MAX_CARD_JSON_BYTES} bytes limit`)
      }
      raw = compressed
    } else if (method === 8) {
      raw = safeInflate(compressed, MAX_CARD_JSON_BYTES, true, 'CHARX card.json')
    } else continue

    if (cardJson === undefined) {
      cardJson = Buffer.from(raw).toString('utf8')
      try {
        declaredIconPath = pickCharxIconPath(JSON.parse(cardJson))?.toLowerCase()
      } catch {
        // A card.json that does not parse is reported by the caller's own parse.
      }
    }
  }

  if (cardJson === undefined) {
    throw new Error('card-parser: CHARX archive contains no card.json')
  }

  // The declared icon wins; the fixed paths remain as a fallback for archives
  // that predate the assets manifest.
  const fallbackPath = ['assets/icon/images/main.png', 'icon.png', 'avatar.png']
    .find(candidate => entryNames.includes(candidate))
  const iconPath = declaredIconPath !== undefined && entryNames.includes(declaredIconPath)
    ? declaredIconPath
    : fallbackPath
  if (iconPath === undefined) return { cardJson }

  // A second pass over the central directory now that the wanted path is known.
  let avatarBytes: Uint8Array | undefined
  ptr = cdOffset
  for (let entry = 0; entry < totalEntries && ptr + 46 <= buf.length; entry++) {
    // This pass re-reads the same central directory the first one walked, so a
    // record the first pass accepted has the same signature here.
    /* v8 ignore next -- a signature the first pass already validated */
    if (readUint32LE(buf, ptr) !== 0x02014b50) break
    const method = readUint16LE(buf, ptr + 10)
    const compSize = readUint32LE(buf, ptr + 20)
    const nameLen = readUint16LE(buf, ptr + 28)
    const extraLen = readUint16LE(buf, ptr + 30)
    const commentLen = readUint16LE(buf, ptr + 32)
    const localHeaderOffset = readUint32LE(buf, ptr + 42)
    const name = Buffer.from(buf.subarray(ptr + 46, ptr + 46 + nameLen)).toString('utf8').toLowerCase()
    ptr += 46 + nameLen + extraLen + commentLen
    if (name !== iconPath) continue
    if (localHeaderOffset + 30 > buf.length || readUint32LE(buf, localHeaderOffset) !== 0x04034b50) continue

    const localNameLen = readUint16LE(buf, localHeaderOffset + 26)
    const localExtraLen = readUint16LE(buf, localHeaderOffset + 28)
    const payloadStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const compressed = buf.subarray(payloadStart, payloadStart + compSize)
    if (method === 0) {
      if (compressed.byteLength > MAX_CARD_AVATAR_BYTES) {
        throw new Error(`card-parser: CHARX avatar exceeds ${MAX_CARD_AVATAR_BYTES} bytes limit`)
      }
      avatarBytes = compressed
    } else if (method === 8) {
      avatarBytes = safeInflate(compressed, MAX_CARD_AVATAR_BYTES, true, 'CHARX avatar')
    }
    break
  }

  return avatarBytes === undefined ? { cardJson } : { cardJson, avatarBytes }
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

/**
 * Normalize a World Info / Regex entry identifier.
 *
 * SillyTavern writes lorebook entry `uid` as a **number**, so `asString` would
 * discard it and force every entry onto the positional fallback, which collides
 * across independently authored books. Accept finite numbers as their decimal
 * text and keep any non-blank string verbatim.
 * @param value - Untyped raw identifier (`uid` or `id`).
 * @param fallback - Identifier used when the raw value carries no usable id.
 * @returns The normalized identifier.
 */
function asId(value: unknown, fallback: string): string {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed !== '') return trimmed
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return fallback
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(item => (typeof item === 'string' ? item : String(item ?? ''))).filter(Boolean)
}

function normalizeSelectiveLogic(value: unknown): TavernWorldInfoSelectiveLogic {
  return value === 1 || value === 2 || value === 3 ? value : 0
}

function normalizeRole(value: unknown): 'system' | 'user' | 'assistant' {
  if (value === 'user' || value === 1) return 'user'
  if (value === 'assistant' || value === 'model' || value === 2) return 'assistant'
  return 'system'
}

/**
 * Normalize a heterogeneous World Info entry record from V2/V3/SillyTavern lorebooks.
 * @param raw - Untyped raw entry object.
 * @param index - Zero-based fallback ordinal used for deterministic ids.
 * @returns Normalized World Info entry.
 */
export function normalizeWorldInfoEntry(raw: unknown, index: number = 0): TavernWorldInfoEntry {
  const obj = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const extensions = (obj['extensions'] !== null && typeof obj['extensions'] === 'object'
    ? obj['extensions']
    : {}) as Record<string, unknown>
  const keys = Array.isArray(obj['keys'])
    ? asStringArray(obj['keys'])
    : Array.isArray(obj['key'])
      ? asStringArray(obj['key'])
      : typeof obj['keys'] === 'string'
        ? obj['keys'].split(',').map(s => s.trim()).filter(Boolean)
        : []
  const rawSecondary = obj['secondary_keys'] ?? obj['secondaryKeys'] ?? obj['keysecondary']
  const secondaryKeys = Array.isArray(rawSecondary)
    ? asStringArray(rawSecondary)
    : typeof rawSecondary === 'string'
      ? rawSecondary.split(',').map(s => s.trim()).filter(Boolean)
      : []

  const rawPos = obj['position'] ?? extensions['position']
  let position: TavernWorldInfoEntry['position'] = 'before_char'
  if (typeof rawPos === 'string') {
    if (rawPos === 'after_char' || rawPos === 'before_an' || rawPos === 'after_an' || rawPos === 'at_depth') {
      position = rawPos
    } else {
      position = 'before_char'
    }
  } else if (typeof rawPos === 'number' && Number.isFinite(rawPos)) {
    const map: Record<number, TavernWorldInfoEntry['position']> = {
      0: 'before_char',
      1: 'after_char',
      2: 'before_an',
      3: 'after_an',
      4: 'at_depth',
    }
    position = map[rawPos] ?? rawPos
  }

  const numOr = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined

  return {
    id: asId(obj['uid'] ?? obj['id'], `wi-card-${index}`),
    comment: asString(obj['comment'] ?? obj['name']),
    keys,
    secondaryKeys,
    content: asString(obj['content']),
    enabled: obj['enabled'] !== undefined ? Boolean(obj['enabled']) : obj['disable'] !== true,
    constant: Boolean(obj['constant']),
    selective: obj['selective'] !== undefined ? Boolean(obj['selective']) : secondaryKeys.length > 0,
    selectiveLogic: normalizeSelectiveLogic(obj['selectiveLogic'] ?? extensions['selectiveLogic']),
    order: numOr(obj['insertion_order'] ?? obj['order']) ?? 100,
    depth: numOr(obj['depth'] ?? extensions['depth']) ?? 4,
    position,
    role: normalizeRole(obj['role'] ?? extensions['role']),
    probability: numOr(obj['probability'] ?? extensions['probability']) ?? 100,
    sticky: numOr(obj['sticky'] ?? extensions['sticky']),
    cooldown: numOr(obj['cooldown'] ?? extensions['cooldown']),
    delay: numOr(obj['delay'] ?? extensions['delay']),
    scanDepth: numOr(obj['scanDepth'] ?? extensions['scan_depth']),
    preventRecursion: Boolean(obj['prevent_recursion'] ?? obj['preventRecursion'] ?? extensions['prevent_recursion']),
    excludeRecursion: Boolean(obj['exclude_recursion'] ?? obj['excludeRecursion'] ?? extensions['exclude_recursion']),
    caseSensitive: obj['case_sensitive'] === true || obj['caseSensitive'] === true,
    matchWholeWords: obj['match_whole_words'] === true || obj['matchWholeWords'] === true,
  }
}

function normalizeRegexRule(raw: unknown, index: number): TavernRegexRule | null {
  if (raw === null || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const findRegex = asString(obj['findRegex'])
  if (!findRegex) return null
  const rawPlacement = Array.isArray(obj['placement']) ? obj['placement'] : [TAVERN_REGEX_PLACEMENT.AI_OUTPUT]
  const numeric = rawPlacement.map(Number)
  // SillyTavern migrates two retired placements on load; its own migration in
  // extensions/regex/index.js is reproduced here so an imported card behaves the
  // same way it does there.
  //   MD_DISPLAY (0) — no prompt-side target exists for it, so the placement is
  //     dropped and the rule widens to the live targets.
  //   4 (sendAs)     — retired in favour of SLASH_COMMAND.
  // SillyTavern also sets markdownOnly + promptOnly on a display rule, because it
  // has a display channel that runs it. Pure Tavern has only the prompt channel,
  // and its executor skips a markdownOnly rule whenever the caller is assembling
  // a prompt — which is every caller — so carrying that flag over turned every
  // display rule into a no-op. The flags are left as the card wrote them.
  const hadMdDisplay = numeric.includes(TAVERN_REGEX_PLACEMENT.MD_DISPLAY)
  const hadSendAs = numeric.includes(4)
  const migrated = numeric
    .filter(n => n !== TAVERN_REGEX_PLACEMENT.MD_DISPLAY && n !== 4)
    .filter(n => Number.isInteger(n) && isSillyTavernPlacement(n))
  // A rule whose only placement was a retired one widens to every live target,
  // matching SillyTavern, rather than silently becoming a no-op.
  const liveTargets = Object.values(TAVERN_REGEX_PLACEMENT)
    .filter(n => n !== TAVERN_REGEX_PLACEMENT.MD_DISPLAY)
  const placement = migrated.length > 0
    ? migrated
    : hadMdDisplay
      ? liveTargets
      : hadSendAs
        ? [TAVERN_REGEX_PLACEMENT.SLASH_COMMAND]
        : [TAVERN_REGEX_PLACEMENT.AI_OUTPUT]
  const droppedPlacements = numeric.filter(
    n => !Number.isInteger(n) || (!isSillyTavernPlacement(n) && n !== 4),
  )
  return {
    id: asId(obj['id'], `rx-card-${index}`),
    scriptName: asString(obj['scriptName'], `Rule ${index + 1}`),
    findRegex,
    replaceString: asString(obj['replaceString']),
    trimStrings: asStringArray(obj['trimStrings']),
    placement,
    ...(droppedPlacements.length > 0 ? { droppedPlacements } : {}),
    disabled: Boolean(obj['disabled']),
    markdownOnly: Boolean(obj['markdownOnly']),
    promptOnly: Boolean(obj['promptOnly']),
    runOnEdit: obj['runOnEdit'] !== false,
    substituteRegex: obj['substituteRegex'] === 1 || obj['substituteRegex'] === 2 ? obj['substituteRegex'] : 0,
    minDepth: typeof obj['minDepth'] === 'number' ? obj['minDepth'] : null,
    maxDepth: typeof obj['maxDepth'] === 'number' ? obj['maxDepth'] : null,
  }
}

/**
 * Parse a raw Character Card byte buffer (PNG with embedded chunk, raw JSON, or CHARX ZIP).
 * @param buf - Uploaded bytes of `.png`, `.json`, or `.charx`.
 * @param filename - Original filename for fallback card naming.
 * @returns Normalized parsed card plus an optional extracted PNG avatar buffer for CHARX files.
 */
export function parseCharacterCardBuffer(
  buf: Uint8Array,
  filename: string = 'character.json',
): { readonly card: TavernParsedCard; readonly avatarBuffer?: Uint8Array } {
  let rawJson: string
  let hasAvatar = false
  let avatarBuffer: Uint8Array | undefined

  const zipStart = isPngBuffer(buf) ? null : findZipStart(buf)
  if (isPngBuffer(buf)) {
    rawJson = extractPngCharaText(buf)
    hasAvatar = true
    avatarBuffer = buf
  } else if (zipStart !== null) {
    const extracted = extractCharxCardJson(zipStart)
    rawJson = extracted.cardJson
    if (extracted.avatarBytes !== undefined && isPngBuffer(extracted.avatarBytes)) {
      hasAvatar = true
      avatarBuffer = extracted.avatarBytes
    }
  } else {
    rawJson = Buffer.from(buf).toString('utf8')
  }

  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(rawJson)
  } catch (error: unknown) {
    // JSON.parse always throws a SyntaxError, never a non-Error value.
    /* v8 ignore next -- the thrown value is always an Error */
    throw new Error(`card-parser: invalid JSON payload (${error instanceof Error ? error.message : String(error)})`, {
      cause: error,
    })
  }
  if (parsedRaw === null || typeof parsedRaw !== 'object') {
    throw new Error('card-parser: card JSON must be an object')
  }
  const root = parsedRaw as Record<string, unknown>
  const specRaw = asString(root['spec'])
  const spec: TavernParsedCard['spec'] = specRaw === 'chara_card_v3' ? 'chara_card_v3' : 'chara_card_v2'
  const specVersion = asString(root['spec_version'], spec === 'chara_card_v3' ? '3.0' : '2.0')
  const rawData = (root['data'] !== null && typeof root['data'] === 'object'
    ? root['data']
    : root) as Record<string, unknown>

  const fallbackName = filename.replace(/\.(png|json|charx|zip)$/i, '') || 'Unnamed Character'
  const name = asString(rawData['name'], fallbackName).trim() || fallbackName
  const firstMes = asString(rawData['first_mes'] ?? rawData['firstMessage'])
  const altRaw = Array.isArray(rawData['alternate_greetings']) ? rawData['alternate_greetings'] : []
  const alternateGreetings = altRaw.map(item => asString(item)).filter(Boolean)
  const greetings = [
    ...(firstMes !== '' ? [firstMes] : []),
    ...alternateGreetings,
  ]
  if (greetings.length === 0) {
    greetings.push(`*${name} looks at you quietly.*`)
  }

  const rawBook = rawData['character_book']
  const bookObj = rawBook !== null && typeof rawBook === 'object' ? (rawBook as Record<string, unknown>) : null
  const rawBookEntries = bookObj && Array.isArray(bookObj['entries'])
    ? bookObj['entries']
    : Array.isArray(bookObj)
      ? bookObj
      : []
  const worldInfoEntries = rawBookEntries.map((entry, idx) => normalizeWorldInfoEntry(entry, idx))

  const extensions = (rawData['extensions'] !== null && typeof rawData['extensions'] === 'object'
    ? rawData['extensions']
    : {}) as Record<string, unknown>
  const rawRegexList = Array.isArray(extensions['regex_scripts']) ? extensions['regex_scripts'] : []
  const embeddedRegex = rawRegexList
    .map((entry, idx) => normalizeRegexRule(entry, idx))
    .filter((entry): entry is TavernRegexRule => entry !== null)

  const data: TavernCardData = {
    name,
    description: asString(rawData['description']),
    personality: asString(rawData['personality']),
    scenario: asString(rawData['scenario']),
    first_mes: firstMes,
    mes_example: asString(rawData['mes_example']),
    creator_notes: asString(rawData['creator_notes']),
    system_prompt: asString(rawData['system_prompt']),
    post_history_instructions: asString(rawData['post_history_instructions']),
    alternate_greetings: alternateGreetings,
    tags: asStringArray(rawData['tags']),
    creator: asString(rawData['creator']),
    character_version: asString(rawData['character_version']),
    ...(bookObj !== null ? {
      character_book: {
        name: asString(bookObj['name'], `${name} Lorebook`),
        entries: worldInfoEntries,
      },
    } : {}),
    extensions,
  }

  const hash = createHash('sha256')
  hash.update(JSON.stringify({ spec, specVersion, data }))
  if (avatarBuffer !== undefined) {
    hash.update(avatarBuffer)
  }
  const cardRevisionId = `rev-${hash.digest('hex').slice(0, 16)}`

  return {
    card: {
      spec,
      specVersion,
      name,
      cardRevisionId,
      greetings,
      data,
      worldInfoEntries,
      embeddedRegex,
      hasAvatar,
    },
    ...(avatarBuffer !== undefined ? { avatarBuffer } : {}),
  }
}
