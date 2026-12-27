/**
 * Lossless card export across SillyTavern V2/V3 PNG and JSON containers.
 * Every round-trip assertion parses the exported bytes with Pure Tavern's own
 * `parseCharacterCardBuffer`, so the exporter stays bound to the parser's field
 * names and normalization rules.
 */
import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { parseCharacterCardBuffer } from '../src/card-parser.ts'
import {
  buildCardV2Json,
  buildCardV3Json,
  createPlaceholderAvatarPng,
  exportCardToJsonString,
  exportCardToPng,
  sanitizeCardFilename,
} from '../src/card-exporter.ts'
import {
  TAVERN_PROMPT_PLACEMENT,
  TAVERN_REGEX_PLACEMENT,
  type TavernCardRecord,
  type TavernRegexRule,
  type TavernWorldInfoEntry,
} from '../src/types.ts'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

/**
 * Compute the CRC32 of a PNG chunk's type and payload.
 * @param bytes - Type plus payload bytes.
 * @returns Unsigned CRC32 value.
 */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Build one PNG chunk.
 * @param type - Four-character chunk type.
 * @param data - Chunk payload.
 * @returns Complete chunk bytes.
 */
function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBytes.copy(out, 4)
  out.set(data, 8)
  out.writeUInt32BE(crc32(Buffer.concat([typeBytes, Buffer.from(data)])), 8 + data.length)
  return out
}

/** Build a custom avatar PNG carrying an extra `pHYs` chunk. */
function customAvatarPng(): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(2, 0)
  ihdr.writeUInt32BE(2, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const phys = Buffer.alloc(9)
  phys.writeUInt32BE(2835, 0)
  phys.writeUInt32BE(2835, 4)
  phys[8] = 1
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('pHYs', phys),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 0, 255, 0, 255, 0]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Rich World Info entry exercising every optional field. */
const WORLD_INFO_ENTRY: TavernWorldInfoEntry = {
  id: 'wi-42',
  comment: 'The Lantern Archives',
  keys: ['lantern', 'archive'],
  secondaryKeys: ['secret', 'cipher'],
  content: 'The lantern burns only when a name is spoken.',
  enabled: true,
  constant: false,
  selective: true,
  selectiveLogic: 1,
  order: 27,
  depth: 3,
  position: 'at_depth',
  role: 'system',
  probability: 75,
  sticky: 2,
  cooldown: 4,
  delay: 1,
  scanDepth: 6,
  preventRecursion: true,
  excludeRecursion: true,
  caseSensitive: true,
  matchWholeWords: true,
}

/** Regex rule with both a SillyTavern placement and the internal prompt stage. */
const REGEX_RULE: TavernRegexRule = {
  id: 'rx-7',
  scriptName: 'Normalize Em Dash',
  findRegex: '——',
  replaceString: '—',
  trimStrings: [' ', '\n'],
  placement: [TAVERN_REGEX_PLACEMENT.AI_OUTPUT, TAVERN_PROMPT_PLACEMENT],
  disabled: false,
  markdownOnly: false,
  promptOnly: false,
  runOnEdit: true,
  substituteRegex: 1,
  minDepth: 1,
  maxDepth: 8,
}

/** Complete card record used as the export fixture. */
function makeCardRecord(overrides: Partial<TavernCardRecord> = {}): TavernCardRecord {
  const greetings = [
    '*Lyra sets the lantern down.* "You found the archive."',
    '"Careful — the pages remember."',
    '"Stay until the bell rings."',
  ]
  return {
    cardId: 'lyra-archive',
    cardRevisionId: 'rev-0123456789abcdef',
    name: 'Lyra of the Lantern Archive',
    creator: 'A. Writer',
    tags: ['mystery', 'archive', 'slow-burn'],
    greetings,
    data: {
      name: 'Lyra of the Lantern Archive',
      description: 'Keeper of a lantern that reveals forgotten names.',
      personality: 'Measured, curious, quietly protective.',
      scenario: 'A rain-soaked archive at the edge of the old city.',
      first_mes: greetings[0] ?? '',
      mes_example: '{{user}}: What does the light show?\n{{char}}: Only what you are ready to lose.',
      creator_notes: 'Built for slow-burn mystery campaigns.',
      system_prompt: 'Speak in restrained literary prose.',
      post_history_instructions: 'Never reveal the archive origin unprompted.',
      alternate_greetings: greetings.slice(1),
      tags: ['mystery', 'archive', 'slow-burn'],
      creator: 'A. Writer',
      character_version: '3.2',
      character_book: { name: 'Lyra Lorebook', entries: [WORLD_INFO_ENTRY] },
      extensions: { custom_flag: 'keep-me' },
    },
    worldInfoEntries: [WORLD_INFO_ENTRY],
    embeddedRegex: [REGEX_RULE],
    hasAvatar: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    ...overrides,
  }
}

/**
 * Collect all PNG chunk types and payloads in order.
 * @param png - PNG bytes to scan.
 * @returns Chunk type and payload pairs.
 */
function readPngChunks(png: Buffer): { type: string; data: Buffer }[] {
  const chunks: { type: string; data: Buffer }[] = []
  let offset = PNG_SIGNATURE.length
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.toString('ascii', offset + 4, offset + 8)
    const data = png.subarray(offset + 8, offset + 8 + length)
    chunks.push({ type, data })
    offset += 12 + length
  }
  return chunks
}

/**
 * Build a `tEXt` chunk payload with an arbitrary keyword and text.
 * @param keyword - Chunk keyword.
 * @param text - Chunk text.
 * @returns Chunk payload.
 */
function textPayload(keyword: string, text: string): Buffer {
  return Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(text, 'latin1')])
}

describe('createPlaceholderAvatarPng', () => {
  it('produces a valid 1x1 PNG with correct CRCs on every chunk', () => {
    const png = createPlaceholderAvatarPng()
    expect(png.subarray(0, 8)).toEqual(PNG_SIGNATURE)
    const chunks = readPngChunks(png)
    expect(chunks.map(c => c.type)).toEqual(['IHDR', 'IDAT', 'IEND'])
    expect(chunks[0]?.data.readUInt32BE(0)).toBe(1)
    expect(chunks[0]?.data.readUInt32BE(4)).toBe(1)
    for (let offset = PNG_SIGNATURE.length; offset < png.length;) {
      const length = png.readUInt32BE(offset)
      const typeBytes = png.subarray(offset + 4, offset + 8)
      const payload = png.subarray(offset + 8, offset + 8 + length)
      const stored = png.readUInt32BE(offset + 8 + length)
      expect(stored).toBe(crc32(Buffer.concat([typeBytes, payload])))
      offset += 12 + length
    }
  })
})

describe('exportCardToPng round-trip', () => {
  it('recovers every card field, world info entry, and regex rule through the parser', () => {
    const avatar = customAvatarPng()
    const card = makeCardRecord()
    const exported = exportCardToPng(card, avatar)
    const { card: parsed, avatarBuffer } = parseCharacterCardBuffer(exported, 'test.png')

    expect(parsed.hasAvatar).toBe(true)
    expect(avatarBuffer).not.toBeUndefined()
    expect(readPngChunks(exported).some(c => c.type === 'pHYs')).toBe(true)
    expect(parsed.name).toBe(card.name)
    expect(parsed.data.description).toBe(card.data.description)
    expect(parsed.data.personality).toBe(card.data.personality)
    expect(parsed.data.scenario).toBe(card.data.scenario)
    expect(parsed.data.mes_example).toBe(card.data.mes_example)
    expect(parsed.data.creator_notes).toBe(card.data.creator_notes)
    expect(parsed.data.system_prompt).toBe(card.data.system_prompt)
    expect(parsed.data.post_history_instructions).toBe(card.data.post_history_instructions)
    expect(parsed.data.tags).toEqual(card.tags)
    expect(parsed.data.creator).toBe('A. Writer')
    expect(parsed.data.character_version).toBe('3.2')
    expect(parsed.greetings).toEqual(card.greetings)
    expect(parsed.data.first_mes).toBe(card.greetings[0])
    expect(parsed.data.alternate_greetings).toEqual(card.greetings.slice(1))

    expect(parsed.worldInfoEntries).toHaveLength(1)
    const wi = parsed.worldInfoEntries[0]
    expect(wi?.id).toBe('wi-42')
    expect(wi?.comment).toBe('The Lantern Archives')
    expect(wi?.keys).toEqual(['lantern', 'archive'])
    expect(wi?.secondaryKeys).toEqual(['secret', 'cipher'])
    expect(wi?.content).toBe(WORLD_INFO_ENTRY.content)
    expect(wi?.depth).toBe(3)
    expect(wi?.sticky).toBe(2)
    expect(wi?.cooldown).toBe(4)
    expect(wi?.delay).toBe(1)
    expect(wi?.scanDepth).toBe(6)
    expect(wi?.selectiveLogic).toBe(1)
    expect(wi?.constant).toBe(false)
    expect(wi?.selective).toBe(true)
    expect(wi?.enabled).toBe(true)
    expect(wi?.preventRecursion).toBe(true)
    expect(wi?.excludeRecursion).toBe(true)
    expect(wi?.caseSensitive).toBe(true)
    expect(wi?.matchWholeWords).toBe(true)

    expect(parsed.embeddedRegex).toHaveLength(1)
    const rx = parsed.embeddedRegex[0]
    expect(rx?.id).toBe('rx-7')
    expect(rx?.scriptName).toBe('Normalize Em Dash')
    expect(rx?.findRegex).toBe('——')
    expect(rx?.replaceString).toBe('—')
    expect(rx?.trimStrings).toEqual([' ', '\n'])
    expect(rx?.placement).toEqual([TAVERN_REGEX_PLACEMENT.AI_OUTPUT])
    expect(rx?.substituteRegex).toBe(1)
    expect(rx?.minDepth).toBe(1)
    expect(rx?.maxDepth).toBe(8)
    expect(rx?.runOnEdit).toBe(true)
  })

  it('falls back to a valid placeholder PNG when avatarPng is null or undefined', () => {
    const card = makeCardRecord({ name: 'No Avatar Character' })
    for (const avatar of [undefined, null]) {
      const exported = exportCardToPng(card, avatar)
      expect(exported.subarray(0, 8)).toEqual(PNG_SIGNATURE)
      const parsed = parseCharacterCardBuffer(exported, 'placeholder.png')
      expect(parsed.card.hasAvatar).toBe(true)
      expect(parsed.card.name).toBe('No Avatar Character')
      expect(parsed.card.greetings).toEqual(card.greetings)
    }
  })

  it('falls back to the placeholder when avatarPng lacks the PNG signature', () => {
    const exported = exportCardToPng(makeCardRecord(), Buffer.from('not a png at all'))
    expect(exported.subarray(0, 8)).toEqual(PNG_SIGNATURE)
    expect(parseCharacterCardBuffer(exported, 'fallback.png').card.name).toBe(
      'Lyra of the Lantern Archive',
    )
  })

  it('replaces pre-existing chara and ccv3 chunks without stale duplicates', () => {
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(1, 0)
    ihdr.writeUInt32BE(1, 4)
    ihdr[8] = 8
    ihdr[9] = 6
    const oldChara = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'STALE V2' },
    }))
    const stale = Buffer.concat([
      PNG_SIGNATURE,
      pngChunk('IHDR', ihdr),
      pngChunk('tEXt', textPayload('CHARA', oldChara.toString('base64'))),
      pngChunk('tEXt', textPayload('comment', 'keep this')),
      pngChunk('zTXt', Buffer.concat([Buffer.from('ccv3', 'latin1'), Buffer.from([0, 0]), deflateSync(oldChara)])),
      pngChunk('IEND', Buffer.alloc(0)),
    ])
    const card = makeCardRecord({ name: 'Updated Lyra' })
    const exported = exportCardToPng(card, stale)
    const chunks = readPngChunks(exported)
    const keywords = chunks
      .filter(c => c.type === 'tEXt' || c.type === 'zTXt' || c.type === 'iTXt')
      .map(c => c.data.subarray(0, c.data.indexOf(0)).toString('latin1').toLowerCase())
    expect(keywords).toEqual(['comment', 'chara', 'ccv3'])
    expect(chunks.at(-1)?.type).toBe('IEND')
    const parsed = parseCharacterCardBuffer(exported, 'updated.png')
    expect(parsed.card.name).toBe('Updated Lyra')
    expect(parsed.card.data.description).toBe(card.data.description)
    expect(exported.includes(Buffer.from('STALE V2'))).toBe(false)
  })

  it('appends card chunks even when a PNG has no IEND terminator', () => {
    const truncated = customAvatarPng().subarray(0, customAvatarPng().length - 12)
    const exported = exportCardToPng(makeCardRecord(), truncated)
    const chunks = readPngChunks(exported)
    expect(chunks.map(c => c.type)).toEqual(['IHDR', 'pHYs', 'IDAT', 'tEXt', 'tEXt', 'IEND'])
    expect(chunks.at(-1)?.data.length).toBe(0)
    expect(parseCharacterCardBuffer(exported, 'no-iend.png').card.name).toBe(
      'Lyra of the Lantern Archive',
    )
  })

  it('replaces a truncated IEND CRC with a valid IEND terminator', () => {
    const avatar = customAvatarPng()
    const truncated = avatar.subarray(0, avatar.length - 4)
    const exported = exportCardToPng(makeCardRecord(), truncated)
    const chunks = readPngChunks(exported)
    expect(chunks.map(c => c.type)).toEqual(['IHDR', 'pHYs', 'IDAT', 'tEXt', 'tEXt', 'IEND'])
    const last = chunks.at(-1)!
    expect(last.data.length).toBe(0)
    const iendStart = exported.length - 12
    expect(exported.readUInt32BE(iendStart)).toBe(0)
    expect(exported.readUInt32BE(iendStart + 8)).toBe(
      crc32(Buffer.from('IEND', 'ascii')),
    )
    expect(parseCharacterCardBuffer(exported, 'truncated-iend.png').card.name).toBe(
      'Lyra of the Lantern Archive',
    )
  })
})

describe('JSON and spec builders', () => {
  it('builds V2 and V3 JSON with their spec identifiers and full data fields', () => {
    const card = makeCardRecord()
    const v2 = buildCardV2Json(card)
    const v3 = buildCardV3Json(card)
    expect(v2['spec']).toBe('chara_card_v2')
    expect(v2['spec_version']).toBe('2.0')
    expect(v3['spec']).toBe('chara_card_v3')
    expect(v3['spec_version']).toBe('3.0')
    const data = v3['data'] as Record<string, unknown>
    expect(data['character_version']).toBe('3.2')
    expect(data['creator_notes']).toBe('Built for slow-burn mystery campaigns.')
    expect((data['extensions'] as Record<string, unknown>)['custom_flag']).toBe('keep-me')
    const book = data['character_book'] as Record<string, unknown>
    const entry = (book['entries'] as Record<string, unknown>[])[0]
    expect(entry?.['insertion_order']).toBe(27)
    expect(entry?.['selectiveLogic']).toBe(1)
    expect(entry?.['case_sensitive']).toBe(true)
    const ext = entry?.['extensions'] as Record<string, unknown>
    expect(ext['scan_depth']).toBe(6)
    expect(ext['prevent_recursion']).toBe(true)
    expect(ext['exclude_recursion']).toBe(true)
    expect(ext['case_sensitive']).toBe(true)
    expect(ext['match_whole_words']).toBe(true)
  })

  it('round-trips V2 and V3 JSON through parseCharacterCardBuffer', () => {
    const card = makeCardRecord()
    for (const spec of ['v2', 'v3'] as const) {
      const json = exportCardToJsonString(card, spec)
      expect(json).toContain('\n  "spec":')
      const parsed = parseCharacterCardBuffer(Buffer.from(json, 'utf8'), 'card.json')
      expect(parsed.card.spec).toBe(spec === 'v2' ? 'chara_card_v2' : 'chara_card_v3')
      expect(parsed.card.specVersion).toBe(spec === 'v2' ? '2.0' : '3.0')
      expect(parsed.card.name).toBe(card.name)
      expect(parsed.card.greetings).toEqual(card.greetings)
      expect(parsed.card.data.tags).toEqual(card.tags)
      expect(parsed.card.worldInfoEntries[0]?.sticky).toBe(2)
      expect(parsed.card.embeddedRegex[0]?.placement).toEqual([TAVERN_REGEX_PLACEMENT.AI_OUTPUT])
      expect(parsed.card.hasAvatar).toBe(false)
    }
  })

  it('defaults to pretty-printed V3 JSON', () => {
    const json = exportCardToJsonString(makeCardRecord())
    expect(json.startsWith('{\n  "spec": "chara_card_v3"')).toBe(true)
    expect(parseCharacterCardBuffer(Buffer.from(json, 'utf8'), 'default.json').card.spec).toBe(
      'chara_card_v3',
    )
  })

  it('filters out TAVERN_PROMPT_PLACEMENT and defaults to AI_OUTPUT when none remain', () => {
    const card = makeCardRecord({
      embeddedRegex: [
        { ...REGEX_RULE, placement: [TAVERN_PROMPT_PLACEMENT, TAVERN_REGEX_PLACEMENT.WORLD_INFO] },
        { ...REGEX_RULE, id: 'rx-only-prompt', placement: [TAVERN_PROMPT_PLACEMENT] },
      ],
    })
    const scripts = (buildCardV3Json(card)['data'] as Record<string, unknown>)['extensions']
    const regexScripts = (scripts as Record<string, unknown>)['regex_scripts'] as Record<string, unknown>[]
    expect(regexScripts[0]?.['placement']).toEqual([TAVERN_REGEX_PLACEMENT.WORLD_INFO])
    expect(regexScripts[1]?.['placement']).toEqual([TAVERN_REGEX_PLACEMENT.AI_OUTPUT])
    expect(JSON.stringify(regexScripts)).not.toContain('100')
  })

  it('uses data greeting fields when the record greetings list is empty', () => {
    const card = makeCardRecord({ greetings: [] })
    const data = buildCardV2Json(card)['data'] as Record<string, unknown>
    expect(data['first_mes']).toBe(card.data.first_mes)
    expect(data['alternate_greetings']).toEqual(card.data.alternate_greetings)
  })
})

describe('sanitizeCardFilename', () => {
  it('strips unsafe path characters and keeps the requested extension', () => {
    expect(sanitizeCardFilename('../../etc/passwd', 'png')).toBe('etc-passwd.png')
    expect(sanitizeCardFilename('A: B / C \\ D ? E * F | G < H > I " J', 'json')).toBe(
      'A-B-C-D-E-F-G-H-I-J.json',
    )
  })

  it('falls back to card for empty or punctuation-only names', () => {
    expect(sanitizeCardFilename('', 'png')).toBe('card.png')
    expect(sanitizeCardFilename('  ...///  ', 'json')).toBe('card.json')
  })

  it('caps filename length', () => {
    const name = sanitizeCardFilename('x'.repeat(200), 'png')
    expect(name).toBe(`${'x'.repeat(96)}.png`)
  })
})
