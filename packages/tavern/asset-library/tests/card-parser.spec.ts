/**
 * Character card parsing across the three containers SillyTavern writes: PNG
 * text chunks, raw JSON, and CHARX ZIP archives. Every branch here decides what
 * a card contributes to a session, so each input form and each refusal is pinned
 * against bytes built by hand rather than a fixture file.
 */
import { crc32, deflateRawSync, deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { isPngBuffer, MAX_CARD_JSON_BYTES, normalizeWorldInfoEntry, parseCharacterCardBuffer } from '../src/card-parser.ts'

/**
 * Build one PNG chunk with a correct CRC.
 * @param type - Four-character chunk type.
 * @param data - Chunk payload.
 * @returns The chunk bytes.
 */
function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBytes.copy(out, 4)
  Buffer.from(data).copy(out, 8)
  out.writeUInt32BE(crc32(Buffer.concat([typeBytes, Buffer.from(data)])) >>> 0, 8 + data.length)
  return out
}

/** The eight-byte PNG signature. */
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

/** A one-pixel IHDR payload. */
const IHDR = (() => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return ihdr
})()

/**
 * Wrap chunks into a PNG file.
 * @param chunks - Chunks to append after the signature and IHDR.
 * @returns The PNG bytes.
 */
function pngOf(chunks: readonly Buffer[]): Buffer {
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', IHDR), ...chunks, pngChunk('IEND', Buffer.alloc(0))])
}

/** A minimal V2 card payload. */
const CARD = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Lyra', first_mes: '你好' } }

/**
 * Build a tEXt chunk carrying a keyword and its text.
 * @param keyword - Chunk keyword.
 * @param text - Chunk text.
 * @returns The chunk payload.
 */
function textChunkData(keyword: string, text: string): Buffer {
  return Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(text, 'latin1')])
}

/**
 * Build an iTXt chunk payload.
 * @param keyword - Chunk keyword.
 * @param text - Chunk text.
 * @param compressed - Whether the text is deflate-compressed.
 * @returns The chunk payload.
 */
function itxtChunkData(keyword: string, text: string, compressed: boolean): Buffer {
  const body = Buffer.from(text, 'utf8')
  const payload = compressed ? deflateSync(body) : body
  return Buffer.concat([
    Buffer.from(keyword, 'utf8'),
    Buffer.from([0, compressed ? 1 : 0, 0]),
    Buffer.from([0]), // language tag
    Buffer.from([0]), // translated keyword
    payload,
  ])
}

/**
 * Build a ZIP archive.
 * @param files - Entry names and their stored bytes.
 * @param deflate - Whether to deflate entry bodies.
 * @returns The archive bytes.
 */
function zipOf(files: readonly { readonly name: string; readonly content: Uint8Array }[], deflate = false): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8')
    const body = Buffer.from(file.content)
    const stored = deflate ? deflateRawSync(body) : body
    const sum = crc32(body) >>> 0

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(deflate ? 8 : 0, 8)
    local.writeUInt32LE(sum, 14)
    local.writeUInt32LE(stored.length, 18)
    local.writeUInt32LE(body.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    locals.push(local, stored)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(deflate ? 8 : 0, 10)
    central.writeUInt32LE(sum, 16)
    central.writeUInt32LE(stored.length, 20)
    central.writeUInt32LE(body.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centrals.push(central)

    offset += local.length + stored.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

describe('isPngBuffer', () => {
  it('recognises the signature and refuses anything else', () => {
    expect(isPngBuffer(PNG_SIG)).toBe(true)
    expect(isPngBuffer(pngOf([]))).toBe(true)
    expect(isPngBuffer(Buffer.from('short'))).toBe(false)
    expect(isPngBuffer(Buffer.from([137, 80, 78, 71, 13, 10, 26, 11]))).toBe(false)
  })
})

describe('PNG text chunks', () => {
  it('reads a base64 tEXt chara chunk', () => {
    const encoded = Buffer.from(JSON.stringify(CARD), 'utf8').toString('base64')
    const parsed = parseCharacterCardBuffer(pngOf([pngChunk('tEXt', textChunkData('chara', encoded))]), 'lyra.png')
    expect(parsed.card.name).toBe('Lyra')
    expect(parsed.card.hasAvatar).toBe(true)
    expect(parsed.avatarBuffer).toBeDefined()
  })

  it('reads a plain-JSON tEXt chunk and prefers ccv3 over chara', () => {
    const plain = pngOf([
      pngChunk('tEXt', textChunkData('chara', JSON.stringify(CARD))),
      pngChunk('tEXt', textChunkData('ccv3', JSON.stringify({ ...CARD, data: { name: 'V3', first_mes: '嗨' } }))),
    ])
    expect(parseCharacterCardBuffer(plain, 'x.png').card.name).toBe('V3')
  })

  it('matches the keyword case-insensitively and ignores other keywords', () => {
    const upper = pngOf([pngChunk('tEXt', textChunkData('CHARA', JSON.stringify(CARD)))])
    expect(parseCharacterCardBuffer(upper, 'x.png').card.name).toBe('Lyra')

    const other = pngOf([
      pngChunk('tEXt', textChunkData('comment', 'irrelevant')),
      pngChunk('tEXt', textChunkData('chara', JSON.stringify(CARD))),
    ])
    expect(parseCharacterCardBuffer(other, 'x.png').card.name).toBe('Lyra')
  })

  it('reads a zTXt chunk', () => {
    const keyword = Buffer.from('chara', 'latin1')
    const payload = Buffer.concat([keyword, Buffer.from([0, 0]), deflateSync(Buffer.from(JSON.stringify(CARD), 'utf8'))])
    expect(parseCharacterCardBuffer(pngOf([pngChunk('zTXt', payload)]), 'x.png').card.name).toBe('Lyra')
  })

  it('skips a zTXt chunk whose compression method is not deflate', () => {
    const payload = Buffer.concat([
      Buffer.from('chara', 'latin1'),
      Buffer.from([0, 1]),
      Buffer.from(JSON.stringify(CARD), 'utf8'),
    ])
    expect(() => parseCharacterCardBuffer(pngOf([pngChunk('zTXt', payload)]), 'x.png')).toThrow(/no SillyTavern/)
  })

  it('reads an uncompressed iTXt chunk', () => {
    const chunk = pngChunk('iTXt', itxtChunkData('chara', JSON.stringify(CARD), false))
    expect(parseCharacterCardBuffer(pngOf([chunk]), 'x.png').card.name).toBe('Lyra')
  })

  it('reads a compressed iTXt chunk', () => {
    const chunk = pngChunk('iTXt', itxtChunkData('ccv3', JSON.stringify(CARD), true))
    expect(parseCharacterCardBuffer(pngOf([chunk]), 'x.png').card.name).toBe('Lyra')
  })

  it('stops reading at an IEND chunk before a later chara chunk', () => {
    const png = Buffer.concat([
      PNG_SIG,
      pngChunk('IHDR', IHDR),
      pngChunk('IEND', Buffer.alloc(0)),
      pngChunk('tEXt', textChunkData('chara', JSON.stringify(CARD))),
    ])
    expect(() => parseCharacterCardBuffer(png, 'x.png')).toThrow(/no SillyTavern/)
  })

  it('stops at a chunk whose declared length runs past the buffer', () => {
    const truncated = Buffer.concat([PNG_SIG, pngChunk('IHDR', IHDR)])
    // Corrupt the first chunk's declared length so the reader cannot trust it.
    truncated.writeUInt32BE(1_000_000, 8)
    expect(() => parseCharacterCardBuffer(truncated, 'x.png')).toThrow(/no SillyTavern/)
  })

  it('refuses a PNG with no chara metadata and one whose payload is blank', () => {
    expect(() => parseCharacterCardBuffer(pngOf([]), 'x.png')).toThrow(/no SillyTavern/)
    const blank = pngOf([pngChunk('tEXt', textChunkData('chara', '   '))])
    expect(() => parseCharacterCardBuffer(blank, 'x.png')).toThrow(/no SillyTavern/)
  })

  it('skips a text chunk whose keyword has no separator or an empty one', () => {
    // A chunk with no NUL separator carries no keyword, so it is skipped.
    const noSeparator = pngOf([pngChunk('tEXt', Buffer.from('chara', 'latin1'))])
    expect(() => parseCharacterCardBuffer(noSeparator, 'x.png')).toThrow(/no SillyTavern/)

    // A keyword that starts at offset 0 with the separator first is empty.
    const emptyKeyword = pngOf([pngChunk('tEXt', Buffer.concat([Buffer.from([0]), Buffer.from('x')]))])
    expect(() => parseCharacterCardBuffer(emptyKeyword, 'x.png')).toThrow(/no SillyTavern/)
  })

  it('skips a zTXt chunk with no room for its compression method', () => {
    // Keyword plus separator, but nothing after it for the method byte.
    const short = pngOf([pngChunk('zTXt', Buffer.concat([Buffer.from('chara', 'latin1'), Buffer.from([0])]))])
    expect(() => parseCharacterCardBuffer(short, 'x.png')).toThrow(/no SillyTavern/)
  })

  it('skips an iTXt chunk with no room for its flags or with no language tag', () => {
    const noFlags = pngOf([pngChunk('iTXt', Buffer.concat([Buffer.from('chara', 'utf8'), Buffer.from([0, 0])]))])
    expect(() => parseCharacterCardBuffer(noFlags, 'x.png')).toThrow(/no SillyTavern/)

    // Flags present but the language tag never terminates.
    const noLang = pngOf([
      pngChunk('iTXt', Buffer.concat([Buffer.from('chara', 'utf8'), Buffer.from([0, 0, 0]), Buffer.from('en')])),
    ])
    expect(() => parseCharacterCardBuffer(noLang, 'x.png')).toThrow(/no SillyTavern/)

    // Language tag present but the translated keyword never terminates.
    const noTrans = pngOf([
      pngChunk('iTXt', Buffer.concat([Buffer.from('chara', 'utf8'), Buffer.from([0, 0, 0]), Buffer.from([0]), Buffer.from('zh')])),
    ])
    expect(() => parseCharacterCardBuffer(noTrans, 'x.png')).toThrow(/no SillyTavern/)
  })

  it('skips an iTXt chunk whose keyword is not a card keyword', () => {
    const other = pngOf([pngChunk('iTXt', itxtChunkData('comment', JSON.stringify(CARD), false))])
    expect(() => parseCharacterCardBuffer(other, 'x.png')).toThrow(/no SillyTavern/)
  })

  it('skips a zTXt chunk whose keyword is not a card keyword', () => {
    const payload = Buffer.concat([
      Buffer.from('comment', 'latin1'),
      Buffer.from([0, 0]),
      deflateSync(Buffer.from(JSON.stringify(CARD), 'utf8')),
    ])
    expect(() => parseCharacterCardBuffer(pngOf([pngChunk('zTXt', payload)]), 'x.png')).toThrow(/no SillyTavern/)
  })

  it('reads a tEXt chunk that runs to the end of the buffer', () => {
    // The chunk's declared length exceeds what remains, so the reader stops
    // before it; a chunk sized exactly to the remaining bytes still parses.
    const chunk = pngChunk('tEXt', textChunkData('chara', JSON.stringify(CARD)))
    const png = Buffer.concat([PNG_SIG, pngChunk('IHDR', IHDR), chunk])
    expect(parseCharacterCardBuffer(png, 'x.png').card.name).toBe('Lyra')
  })
})

describe('CHARX archives', () => {
  it('reads card.json from a stored archive', () => {
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(CARD), 'utf8') }])
    const parsed = parseCharacterCardBuffer(zip, 'lyra.charx')
    expect(parsed.card.name).toBe('Lyra')
    expect(parsed.card.hasAvatar).toBe(false)
    expect(parsed.avatarBuffer).toBeUndefined()
  })

  it('reads card.json from a deflated archive', () => {
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(CARD), 'utf8') }], true)
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.name).toBe('Lyra')
  })

  it('reads a card.json nested under a directory', () => {
    const zip = zipOf([{ name: 'inner/card.json', content: Buffer.from(JSON.stringify(CARD), 'utf8') }])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.name).toBe('Lyra')
  })

  it('finds a ZIP that carries a self-extracting prefix', () => {
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(CARD), 'utf8') }])
    const prefixed = Buffer.concat([Buffer.from('STUB EXECUTABLE PREFIX'), zip])
    expect(parseCharacterCardBuffer(prefixed, 'x.charx').card.name).toBe('Lyra')
  })

  it('refuses an archive with no card.json', () => {
    const zip = zipOf([{ name: 'readme.txt', content: Buffer.from('x') }])
    expect(() => parseCharacterCardBuffer(zip, 'x.charx')).toThrow(/no card\.json/)
  })

  it('refuses bytes with no central directory', () => {
    // A local file header with no end-of-central-directory record behind it.
    const stub = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(60)])
    expect(() => parseCharacterCardBuffer(stub, 'x.charx')).toThrow(/central directory/)
  })

  it('takes the declared icon when the assets manifest names one', () => {
    const card = {
      ...CARD,
      data: {
        ...CARD.data,
        assets: [{ type: 'icon', name: 'main', uri: 'embeded://art/hero.png', ext: 'png' }],
      },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/hero.png', content: pngOf([]) },
    ])
    const parsed = parseCharacterCardBuffer(zip, 'x.charx')
    expect(parsed.card.hasAvatar).toBe(true)
    expect(parsed.avatarBuffer).toBeDefined()
  })

  it('prefers an icon named main over an earlier candidate', () => {
    const card = {
      ...CARD,
      data: {
        ...CARD.data,
        assets: [
          { type: 'icon', name: 'alt', uri: 'embedded://art/alt.png', ext: 'png' },
          { type: 'icon', name: 'Main', uri: 'embedded://art/main.png', ext: 'png' },
        ],
      },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/alt.png', content: pngOf([pngChunk('tEXt', textChunkData('x', 'alt'))]) },
      { name: 'art/main.png', content: pngOf([pngChunk('tEXt', textChunkData('x', 'main'))]) },
    ])
    const parsed = parseCharacterCardBuffer(zip, 'x.charx')
    // The two icons differ, so the one chosen is identifiable by its chunk text.
    const text = Buffer.from(parsed.avatarBuffer!).toString('latin1')
    expect(text).toContain('main')
  })

  it('falls back to a fixed icon path when no manifest entry qualifies', () => {
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(CARD), 'utf8') },
      { name: 'icon.png', content: pngOf([]) },
    ])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(true)
  })

  it('ignores a declared icon that is not in the archive', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: 'embeded://missing.png', ext: 'png' }] },
    }
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') }])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(false)
  })

  it('ignores an icon entry with a non-image extension or a foreign URI', () => {
    const card = {
      ...CARD,
      data: {
        ...CARD.data,
        assets: [
          { type: 'icon', name: 'main', uri: 'embeded://art/hero.txt', ext: 'txt' },
          { type: 'icon', name: 'alt', uri: 'https://example.com/x.png', ext: 'png' },
        ],
      },
    }
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') }])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(false)
  })

  it('rejects a traversal segment in a declared asset URI', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: 'embeded://../secret.png', ext: 'png' }] },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'icon.png', content: pngOf([]) },
    ])
    // The traversal URI yields no candidate, so the fixed-path fallback applies.
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(true)
  })

  it('reads an icon entry whose extension comes from the path rather than ext', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: '__asset:art/hero.JPG' }] },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/hero.jpg', content: pngOf([]) },
    ])
    // The path extension qualifies the entry as an image, and the entry is found
    // case-insensitively; whether the bytes are kept depends on the PNG check.
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(true)
  })

  it('ignores a non-icon asset entry and a non-object entry', () => {
    const card = {
      ...CARD,
      data: {
        ...CARD.data,
        assets: [null, 'bare', { type: 'background', uri: 'embeded://art/bg.png', ext: 'png' }],
      },
    }
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') }])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(false)
  })

  it('ignores a card with no data object or no assets array', () => {
    for (const cardJson of [
      JSON.stringify({ ...CARD, data: null }),
      JSON.stringify({ ...CARD, data: { ...CARD.data, assets: 'not an array' } }),
      JSON.stringify({ ...CARD, data: { ...CARD.data, assets: null } }),
    ]) {
      const zip = zipOf([{ name: 'card.json', content: Buffer.from(cardJson, 'utf8') }])
      expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(false)
    }
  })

  it('ignores an asset entry whose name is not a string', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', uri: 'embeded://art/hero.png', ext: 'png', name: 7 }] },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/hero.png', content: pngOf([]) },
    ])
    // A non-string name lowers to the empty string, so the first candidate wins.
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(true)
  })

  it('ignores an asset URI that is not a string or is blank', () => {
    const card = {
      ...CARD,
      data: {
        ...CARD.data,
        assets: [
          { type: 'icon', name: 'main', uri: 7, ext: 'png' },
          { type: 'icon', name: 'main', uri: '   ', ext: 'png' },
          { type: 'icon', name: 'main', uri: 'embeded://', ext: 'png' },
        ],
      },
    }
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') }])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(false)
  })

  it('normalizes a declared asset URI with backslashes and leading segments', () => {
    const card = {
      ...CARD,
      data: {
        ...CARD.data,
        assets: [{ type: 'icon', name: 'main', uri: 'embeded://./art\\hero.png', ext: 'png' }],
      },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/hero.png', content: pngOf([]) },
    ])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(true)
  })

  it('rejects a declared asset URI that reduces to a bare dot', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: 'embeded://.', ext: 'png' }] },
    }
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') }])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(false)
  })

  it('rejects a declared asset URI with an embedded traversal segment', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: 'embeded://art/../secret.png', ext: 'png' }] },
    }
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') }])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(false)
  })

  it('normalizes an extension field with leading dots and case', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: 'embeded://art/hero', ext: '..PNG' }] },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/hero', content: pngOf([]) },
    ])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(true)
  })

  it('ignores a card.json whose payload does not parse when picking the icon', () => {
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from('{ broken', 'utf8') },
      { name: 'icon.png', content: pngOf([]) },
    ])
    // The icon pass still runs; the JSON refusal comes from the caller's own parse.
    expect(() => parseCharacterCardBuffer(zip, 'x.charx')).toThrow(/invalid JSON payload/)
  })

  it('reads a deflated icon entry', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: 'embeded://art/hero.png', ext: 'png' }] },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/hero.png', content: pngOf([]) },
    ], true)
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(true)
  })

  it('skips an entry using an unsupported compression method', () => {
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(CARD), 'utf8') }])
    // Rewrite the central-directory method field to an unsupported value.
    const marker = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    zip.writeUInt16LE(99, marker + 10)
    expect(() => parseCharacterCardBuffer(zip, 'x.charx')).toThrow(/no card\.json/)
  })

  it('reads an archive whose central directory declares more entries than it holds', () => {
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(CARD), 'utf8') }])
    // Claim two entries and pad past the end-of-central-directory record, so the
    // second read finds a record that is not a central-directory signature.
    const eocd = zip.length - 22
    zip.writeUInt16LE(2, eocd + 8)
    zip.writeUInt16LE(2, eocd + 10)
    const padded = Buffer.concat([zip, Buffer.alloc(64)])
    expect(parseCharacterCardBuffer(padded, 'x.charx').card.name).toBe('Lyra')
  })

  it('stops the icon pass at a record that is not a central-directory signature', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: 'embeded://art/hero.png', ext: 'png' }] },
    }
    // The declared icon is the second entry, so its central-directory record is
    // the last one; corrupting that signature stops the icon pass before it.
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/hero.png', content: pngOf([]) },
    ])
    const marker = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    zip.writeUInt32LE(0xdeadbeef, marker)
    // The first pass already read card.json, so the card still parses.
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(false)
  })

  it('ignores an entry whose local header offset points outside the archive', () => {
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(CARD), 'utf8') }])
    const marker = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    zip.writeUInt32LE(0x00ff_ffff, marker + 42)
    expect(() => parseCharacterCardBuffer(zip, 'x.charx')).toThrow(/no card\.json/)
  })

  it('ignores an entry whose local header carries the wrong signature', () => {
    const zip = zipOf([{ name: 'card.json', content: Buffer.from(JSON.stringify(CARD), 'utf8') }])
    zip.writeUInt32LE(0xdeadbeef, 0)
    // The card.json read is refused, so the buffer falls through to raw JSON.
    expect(() => parseCharacterCardBuffer(zip, 'x.charx')).toThrow(/invalid JSON payload/)
  })

  it('keeps the first card.json when an archive holds two', () => {
    const second = { ...CARD, data: { name: 'Second', first_mes: '二' } }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(CARD), 'utf8') },
      { name: 'nested/card.json', content: Buffer.from(JSON.stringify(second), 'utf8') },
    ])
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.name).toBe('Lyra')
  })

  it('recognises an empty-archive signature as a ZIP start', () => {
    // `PK\x05\x06` is an end-of-central-directory record with no entries.
    const empty = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)])
    expect(() => parseCharacterCardBuffer(empty, 'x.charx')).toThrow(/no card\.json/)
  })

  it('ignores an icon whose central-directory record is unreadable', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: 'embeded://art/hero.png', ext: 'png' }] },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/hero.png', content: pngOf([]) },
    ])
    // Point the icon's local header outside the archive.
    const marker = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    zip.writeUInt32LE(0x00ff_ffff, marker + 42)
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(false)
  })

  it('reads a deflated icon whose central-directory record is intact', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: 'embeded://art/hero.png', ext: 'png' }] },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/hero.png', content: pngOf([pngChunk('tEXt', textChunkData('x', 'deflated'))]) },
    ], true)
    const parsed = parseCharacterCardBuffer(zip, 'x.charx')
    expect(parsed.card.hasAvatar).toBe(true)
    expect(Buffer.from(parsed.avatarBuffer!).toString('latin1')).toContain('deflated')
  })

  it('ignores an icon entry using an unsupported compression method', () => {
    const card = {
      ...CARD,
      data: { ...CARD.data, assets: [{ type: 'icon', name: 'main', uri: 'embeded://art/hero.png', ext: 'png' }] },
    }
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify(card), 'utf8') },
      { name: 'art/hero.png', content: pngOf([]) },
    ])
    // Only the icon's central-directory record is rewritten to an unknown method.
    const marker = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    zip.writeUInt16LE(99, marker + 10)
    expect(parseCharacterCardBuffer(zip, 'x.charx').card.hasAvatar).toBe(false)
  })

  it('ignores a card.json payload that is not an object when picking the icon', () => {
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from('"a string"', 'utf8') },
      { name: 'icon.png', content: pngOf([]) },
    ])
    // The fixed-path fallback still supplies an icon; the payload itself then
    // fails the caller's own object check.
    expect(() => parseCharacterCardBuffer(zip, 'x.charx')).toThrow(/must be an object/)
  })

  it('ignores a card.json payload that is null when picking the icon', () => {
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from('null', 'utf8') },
      { name: 'icon.png', content: pngOf([]) },
    ])
    expect(() => parseCharacterCardBuffer(zip, 'x.charx')).toThrow(/must be an object/)
  })

  it('ignores a card.json that is a JSON array when picking the icon', () => {
    const zip = zipOf([
      { name: 'card.json', content: Buffer.from(JSON.stringify([CARD]), 'utf8') },
      { name: 'icon.png', content: pngOf([]) },
    ])
    // The array carries no `data.assets`, so the fixed-path fallback supplies
    // the icon and the array payload itself parses as an object-shaped card.
    const parsed = parseCharacterCardBuffer(zip, 'x.charx')
    expect(parsed.card.hasAvatar).toBe(true)
  })
})

describe('raw JSON cards', () => {
  it('parses a V2 card and derives its name from the filename when absent', () => {
    const parsed = parseCharacterCardBuffer(Buffer.from(JSON.stringify(CARD), 'utf8'), 'lyra.json')
    expect(parsed.card.spec).toBe('chara_card_v2')
    expect(parsed.card.specVersion).toBe('2.0')
    expect(parsed.card.name).toBe('Lyra')
    expect(parsed.card.cardRevisionId).toMatch(/^rev-[0-9a-f]{16}$/)
  })

  it('parses a V3 card with its own default spec version', () => {
    const v3 = { spec: 'chara_card_v3', data: { name: 'V3' } }
    const parsed = parseCharacterCardBuffer(Buffer.from(JSON.stringify(v3), 'utf8'))
    expect(parsed.card.spec).toBe('chara_card_v3')
    expect(parsed.card.specVersion).toBe('3.0')
  })

  it('reads a flat card with no data wrapper', () => {
    const flat = { name: 'Flat', first_mes: '开场' }
    const parsed = parseCharacterCardBuffer(Buffer.from(JSON.stringify(flat), 'utf8'))
    expect(parsed.card.name).toBe('Flat')
    expect(parsed.card.greetings).toEqual(['开场'])
  })

  it('derives a fallback name from the filename and replaces an empty one', () => {
    const empty = parseCharacterCardBuffer(Buffer.from(JSON.stringify({ data: { name: '   ' } })), 'my-card.png')
    expect(empty.card.name).toBe('my-card')

    const unnamed = parseCharacterCardBuffer(Buffer.from(JSON.stringify({})), '')
    expect(unnamed.card.name).toBe('Unnamed Character')
  })

  it('collects alternate greetings and supplies a default when none exist', () => {
    const withAlts = { data: { name: 'A', first_mes: '一', alternate_greetings: ['二', '', '三'] } }
    expect(parseCharacterCardBuffer(Buffer.from(JSON.stringify(withAlts))).card.greetings).toEqual(['一', '二', '三'])

    const bare = { data: { name: 'B' } }
    expect(parseCharacterCardBuffer(Buffer.from(JSON.stringify(bare))).card.greetings).toEqual(['*B looks at you quietly.*'])
  })

  it('reads firstMessage as an alias for first_mes', () => {
    const alias = { data: { name: 'A', firstMessage: '别名开场' } }
    expect(parseCharacterCardBuffer(Buffer.from(JSON.stringify(alias))).card.greetings).toEqual(['别名开场'])
  })

  it('refuses invalid JSON and a non-object payload', () => {
    expect(() => parseCharacterCardBuffer(Buffer.from('{ broken'))).toThrow(/invalid JSON payload/)
    expect(() => parseCharacterCardBuffer(Buffer.from('"a string"'))).toThrow(/must be an object/)
    expect(() => parseCharacterCardBuffer(Buffer.from('null'))).toThrow(/must be an object/)
  })

  it('reads a character_book whose entries are a direct array', () => {
    const direct = { data: { name: 'A', character_book: [{ keys: ['k'], content: '正文' }] } }
    const parsed = parseCharacterCardBuffer(Buffer.from(JSON.stringify(direct)))
    expect(parsed.card.worldInfoEntries).toHaveLength(1)
    expect(parsed.card.worldInfoEntries[0]!.content).toBe('正文')
  })

  it('reads a character_book with a named entries array and a default book name', () => {
    const named = { data: { name: 'A', character_book: { entries: [{ keys: ['k'], content: '正文' }] } } }
    const parsed = parseCharacterCardBuffer(Buffer.from(JSON.stringify(named)))
    expect(parsed.card.data.character_book?.name).toBe('A Lorebook')
    expect(parsed.card.worldInfoEntries).toHaveLength(1)
  })

  it('omits character_book entirely when the card declares none', () => {
    const parsed = parseCharacterCardBuffer(Buffer.from(JSON.stringify(CARD)))
    expect(parsed.card.data.character_book).toBeUndefined()
    expect(parsed.card.worldInfoEntries).toEqual([])
  })

  it('keeps a card revision stable for identical input and distinct for different input', () => {
    const a = parseCharacterCardBuffer(Buffer.from(JSON.stringify(CARD))).card.cardRevisionId
    const b = parseCharacterCardBuffer(Buffer.from(JSON.stringify(CARD))).card.cardRevisionId
    expect(a).toBe(b)
    const changed = parseCharacterCardBuffer(Buffer.from(JSON.stringify({ ...CARD, data: { ...CARD.data, name: 'Other' } })))
    expect(changed.card.cardRevisionId).not.toBe(a)
  })

  it('reads embedded regex scripts and drops the ones with no pattern', () => {
    const card = {
      data: {
        name: 'A',
        extensions: {
          regex_scripts: [
            { scriptName: 'Keep', findRegex: '/x/g' },
            { scriptName: 'Drop', findRegex: '' },
            'not an object',
          ],
        },
      },
    }
    const parsed = parseCharacterCardBuffer(Buffer.from(JSON.stringify(card)))
    expect(parsed.card.embeddedRegex.map(r => r.scriptName)).toEqual(['Keep'])
  })
})

describe('normalizeRegexRule placement migration', () => {
  /**
   * Parse one embedded regex rule.
   * @param rule - The raw rule object.
   * @returns The normalized rule.
   */
  function ruleOf(rule: Record<string, unknown>) {
    const card = { data: { name: 'A', extensions: { regex_scripts: [rule] } } }
    const parsed = parseCharacterCardBuffer(Buffer.from(JSON.stringify(card)))
    return parsed.card.embeddedRegex[0]!
  }

  it('drops a retired MD_DISPLAY placement and widens to every live target', () => {
    const rule = ruleOf({ findRegex: '/x/', placement: [0] })
    expect(rule.placement).not.toContain(0)
    expect(rule.placement).toEqual([1, 2, 3, 5, 6])
    // MD_DISPLAY is a SillyTavern placement, so it is migrated rather than dropped.
    expect(rule.droppedPlacements).toBeUndefined()
    // The channel flags stay as the card wrote them, not as SillyTavern's migration sets them.
    expect(rule.markdownOnly).toBe(false)
    expect(rule.promptOnly).toBe(false)
  })

  it('migrates a retired sendAs placement to SLASH_COMMAND', () => {
    const rule = ruleOf({ findRegex: '/x/', placement: [4] })
    expect(rule.placement).toEqual([3])
    // sendAs is retired rather than unknown, so it is migrated without being dropped.
    expect(rule.droppedPlacements).toBeUndefined()
  })

  it('keeps the live placements a rule also declares', () => {
    const rule = ruleOf({ findRegex: '/x/', placement: [0, 2] })
    expect(rule.placement).toEqual([2])
  })

  it('drops a non-integer and an unknown placement', () => {
    const rule = ruleOf({ findRegex: '/x/', placement: [1.5, 99, 2] })
    expect(rule.placement).toEqual([2])
    expect(rule.droppedPlacements).toEqual([1.5, 99])
  })

  it('defaults to AI_OUTPUT when no placement is declared', () => {
    expect(ruleOf({ findRegex: '/x/' }).placement).toEqual([2])
    expect(ruleOf({ findRegex: '/x/', placement: 'not an array' }).placement).toEqual([2])
  })

  it('defaults to AI_OUTPUT when every declared placement is unknown', () => {
    // Nothing migrates, and neither retired placement is present, so the rule
    // falls back to AI_OUTPUT rather than becoming a no-op.
    const rule = ruleOf({ findRegex: '/x/', placement: [99] })
    expect(rule.placement).toEqual([2])
    expect(rule.droppedPlacements).toEqual([99])
  })

  it('reads the remaining rule fields with their defaults', () => {
    const rule = ruleOf({
      id: 'rx-1',
      findRegex: '/x/',
      replaceString: 'y',
      trimStrings: ['a', 1],
      disabled: true,
      markdownOnly: true,
      promptOnly: true,
      runOnEdit: false,
      substituteRegex: 2,
      minDepth: 1,
      maxDepth: 9,
    })
    expect(rule.id).toBe('rx-1')
    expect(rule.replaceString).toBe('y')
    expect(rule.trimStrings).toEqual(['a', '1'])
    expect(rule.disabled).toBe(true)
    expect(rule.markdownOnly).toBe(true)
    expect(rule.promptOnly).toBe(true)
    expect(rule.runOnEdit).toBe(false)
    expect(rule.substituteRegex).toBe(2)
    expect(rule.minDepth).toBe(1)
    expect(rule.maxDepth).toBe(9)
  })

  it('defaults the id, script name, depth bounds, and substitution mode', () => {
    const rule = ruleOf({ findRegex: '/x/', substituteRegex: 5 })
    expect(rule.id).toBe('rx-card-0')
    expect(rule.scriptName).toBe('Rule 1')
    expect(rule.runOnEdit).toBe(true)
    expect(rule.substituteRegex).toBe(0)
    expect(rule.minDepth).toBeNull()
    expect(rule.maxDepth).toBeNull()
  })
})

describe('normalizeWorldInfoEntry', () => {
  it('reads a numeric uid as decimal text rather than discarding it', () => {
    expect(normalizeWorldInfoEntry({ uid: 7, content: 'x' }).id).toBe('7')
    expect(normalizeWorldInfoEntry({ id: 'abc', content: 'x' }).id).toBe('abc')
    expect(normalizeWorldInfoEntry({ id: '  ', content: 'x' }, 3).id).toBe('wi-card-3')
    expect(normalizeWorldInfoEntry({ uid: Number.NaN, content: 'x' }, 2).id).toBe('wi-card-2')
  })

  it('reads keys from either field name and from a comma string', () => {
    expect(normalizeWorldInfoEntry({ keys: ['a', 'b'], content: 'x' }).keys).toEqual(['a', 'b'])
    expect(normalizeWorldInfoEntry({ key: ['c'], content: 'x' }).keys).toEqual(['c'])
    expect(normalizeWorldInfoEntry({ keys: 'a, b ,, c', content: 'x' }).keys).toEqual(['a', 'b', 'c'])
    expect(normalizeWorldInfoEntry({ content: 'x' }).keys).toEqual([])
  })

  it('reads secondary keys from any of the three field names', () => {
    expect(normalizeWorldInfoEntry({ secondary_keys: ['a'], content: 'x' }).secondaryKeys).toEqual(['a'])
    expect(normalizeWorldInfoEntry({ secondaryKeys: ['b'], content: 'x' }).secondaryKeys).toEqual(['b'])
    expect(normalizeWorldInfoEntry({ keysecondary: ['c'], content: 'x' }).secondaryKeys).toEqual(['c'])
    expect(normalizeWorldInfoEntry({ keysecondary: 'a, b', content: 'x' }).secondaryKeys).toEqual(['a', 'b'])
  })

  it('maps every named and numeric position', () => {
    for (const pos of ['before_char', 'after_char', 'before_an', 'after_an', 'at_depth'] as const) {
      expect(normalizeWorldInfoEntry({ position: pos, content: 'x' }).position).toBe(pos)
    }
    expect(normalizeWorldInfoEntry({ position: 'unknown', content: 'x' }).position).toBe('before_char')
    const numeric: Array<[number, string]> = [[0, 'before_char'], [1, 'after_char'], [2, 'before_an'], [3, 'after_an'], [4, 'at_depth']]
    for (const [value, expected] of numeric) {
      expect(normalizeWorldInfoEntry({ position: value, content: 'x' }).position).toBe(expected)
    }
    // An out-of-table number passes through rather than collapsing to the default.
    expect(normalizeWorldInfoEntry({ position: 9, content: 'x' }).position).toBe(9)
    expect(normalizeWorldInfoEntry({ extensions: { position: 'after_char' }, content: 'x' }).position).toBe('after_char')
  })

  it('normalizes the role from its named and numeric forms', () => {
    expect(normalizeWorldInfoEntry({ role: 'user', content: 'x' }).role).toBe('user')
    expect(normalizeWorldInfoEntry({ role: 1, content: 'x' }).role).toBe('user')
    expect(normalizeWorldInfoEntry({ role: 'assistant', content: 'x' }).role).toBe('assistant')
    expect(normalizeWorldInfoEntry({ role: 'model', content: 'x' }).role).toBe('assistant')
    expect(normalizeWorldInfoEntry({ role: 2, content: 'x' }).role).toBe('assistant')
    expect(normalizeWorldInfoEntry({ role: 'other', content: 'x' }).role).toBe('system')
  })

  it('normalizes selectiveLogic to the closed set', () => {
    for (const value of [0, 1, 2, 3]) {
      expect(normalizeWorldInfoEntry({ selectiveLogic: value, content: 'x' }).selectiveLogic).toBe(value)
    }
    expect(normalizeWorldInfoEntry({ selectiveLogic: 7, content: 'x' }).selectiveLogic).toBe(0)
    expect(normalizeWorldInfoEntry({ extensions: { selectiveLogic: 2 }, content: 'x' }).selectiveLogic).toBe(2)
  })

  it('derives enabled and selective from the legacy field names', () => {
    expect(normalizeWorldInfoEntry({ enabled: true, content: 'x' }).enabled).toBe(true)
    expect(normalizeWorldInfoEntry({ disable: true, content: 'x' }).enabled).toBe(false)
    expect(normalizeWorldInfoEntry({ content: 'x' }).enabled).toBe(true)
    expect(normalizeWorldInfoEntry({ selective: true, content: 'x' }).selective).toBe(true)
    // Without an explicit flag, having secondary keys makes the entry selective.
    expect(normalizeWorldInfoEntry({ secondary_keys: ['a'], content: 'x' }).selective).toBe(true)
    expect(normalizeWorldInfoEntry({ content: 'x' }).selective).toBe(false)
  })

  it('reads the numeric fields with their defaults and from extensions', () => {
    const plain = normalizeWorldInfoEntry({ content: 'x' })
    expect(plain.order).toBe(100)
    expect(plain.depth).toBe(4)
    expect(plain.probability).toBe(100)
    expect(plain.sticky).toBeUndefined()

    const full = normalizeWorldInfoEntry({
      content: 'x',
      insertion_order: 5,
      depth: 2,
      probability: 50,
      sticky: 3,
      cooldown: 4,
      delay: 1,
      scanDepth: 6,
    })
    expect(full).toMatchObject({ order: 5, depth: 2, probability: 50, sticky: 3, cooldown: 4, delay: 1, scanDepth: 6 })

    const ext = normalizeWorldInfoEntry({
      content: 'x',
      extensions: { depth: 8, probability: 20, sticky: 1, cooldown: 2, delay: 3, scan_depth: 9 },
    })
    expect(ext).toMatchObject({ depth: 8, probability: 20, sticky: 1, cooldown: 2, delay: 3, scanDepth: 9 })
  })

  it('reads the recursion and matching flags from both spellings', () => {
    const snake = normalizeWorldInfoEntry({
      content: 'x',
      prevent_recursion: true,
      exclude_recursion: true,
      case_sensitive: true,
      match_whole_words: true,
    })
    expect(snake).toMatchObject({
      preventRecursion: true, excludeRecursion: true, caseSensitive: true, matchWholeWords: true,
    })

    const camel = normalizeWorldInfoEntry({
      content: 'x',
      preventRecursion: true,
      excludeRecursion: true,
      caseSensitive: true,
      matchWholeWords: true,
    })
    expect(camel).toMatchObject({
      preventRecursion: true, excludeRecursion: true, caseSensitive: true, matchWholeWords: true,
    })

    const ext = normalizeWorldInfoEntry({
      content: 'x',
      extensions: { prevent_recursion: true, exclude_recursion: true },
    })
    expect(ext).toMatchObject({ preventRecursion: true, excludeRecursion: true })
  })

  it('accepts a non-object raw value as an empty entry', () => {
    for (const raw of [null, 'text', 42, undefined]) {
      const entry = normalizeWorldInfoEntry(raw, 4)
      expect(entry.id).toBe('wi-card-4')
      expect(entry.keys).toEqual([])
      expect(entry.content).toBe('')
    }
  })

  it('coerces non-string array items and drops the empty ones', () => {
    const entry = normalizeWorldInfoEntry({ keys: ['a', 1, null, ''], content: 'x' })
    expect(entry.keys).toEqual(['a', '1'])
  })

  it('reads comment from name when comment is absent', () => {
    expect(normalizeWorldInfoEntry({ name: 'Named', content: 'x' }).comment).toBe('Named')
    expect(normalizeWorldInfoEntry({ comment: 'C', name: 'Named', content: 'x' }).comment).toBe('C')
  })

  it('reads a plain-UTF-8 tEXt JSON chunk without CJK mojibake', () => {
    const card = { ...CARD, data: { name: '角色', first_mes: '你好，世界' } }
    const plain = Buffer.from(JSON.stringify(card), 'utf8')
    const png = pngOf([pngChunk('tEXt', textChunkData('chara', plain.toString('latin1')))])
    const parsed = parseCharacterCardBuffer(png, 'cjk.png')
    expect(parsed.card.name).toBe('角色')
    expect(parsed.card.data.first_mes).toBe('你好，世界')
  })

  it('rejects an uncompressed PNG tEXt chunk that exceeds MAX_CARD_JSON_BYTES', () => {
    const oversized = Buffer.alloc(MAX_CARD_JSON_BYTES + 1024, 0x41)
    const payload = Buffer.concat([Buffer.from('chara', 'latin1'), Buffer.from([0]), oversized])
    const png = Buffer.concat([PNG_SIG, pngChunk('IHDR', IHDR), pngChunk('tEXt', payload), pngChunk('IEND', Buffer.alloc(0))])
    expect(() => parseCharacterCardBuffer(png, 'bomb.png')).toThrow(/exceeds .* bytes limit/)
  })

  it('rejects a compressed PNG zTXt chunk that exceeds MAX_CARD_JSON_BYTES', () => {
    const oversized = deflateSync(Buffer.alloc(MAX_CARD_JSON_BYTES + 1024, 0x41))
    const payload = Buffer.concat([Buffer.from('chara', 'latin1'), Buffer.from([0, 0]), oversized])
    const png = Buffer.concat([PNG_SIG, pngChunk('IHDR', IHDR), pngChunk('zTXt', payload), pngChunk('IEND', Buffer.alloc(0))])
    expect(() => parseCharacterCardBuffer(png, 'bomb.png')).toThrow(/exceeds .* bytes limit/)
  })
})
