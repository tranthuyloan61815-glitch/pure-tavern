import { crc32 } from 'node:zlib'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  TavernAssetStore,
  exportSillyTavernJsonl,
  isPngBuffer,
  parseCharacterCardBuffer,
  parseSillyTavernChat,
  stripTavernPreviewMarkup,
} from '../src/index.ts'

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = Buffer.from(type, 'ascii')
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBytes.copy(out, 4)
  Buffer.from(data).copy(out, 8)
  const crcInput = Buffer.concat([typeBytes, Buffer.from(data)])
  out.writeUInt32BE(crc32(crcInput) >>> 0, 8 + data.length)
  return out
}

function makeFakeCardPng(cardPayload: object, keyword = 'chara'): Uint8Array {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const encoded = Buffer.from(JSON.stringify(cardPayload), 'utf8').toString('base64')
  const textChunkData = Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(encoded, 'latin1')])
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('tEXt', textChunkData),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

function makeCharxZip(files: Array<{ name: string; content: Uint8Array }>): Uint8Array {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8')
    const dataBuf = Buffer.from(file.content)
    const crc = crc32(dataBuf) >>> 0

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 8) // STORE
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)

    locals.push(local, dataBuf)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 10) // STORE
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centrals.push(central)

    offset += local.length + dataBuf.length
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

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('@deepseek-ai/dsh-tavern-asset-library', () => {
  it('parses PNG tEXt cards, computes deterministic cardRevisionId, and preserves lorebook + regex', () => {
    const payload = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Lyra Nocturne',
        description: 'Archivist of the sunken lantern tower.',
        first_mes: 'Rain taps on the stained glass.',
        alternate_greetings: ['You arrive past midnight.'],
        character_book: {
          name: 'Lantern Lore',
          entries: [
            { uid: 1, keys: ['lantern', 'ember'], content: 'The ember burns blue.', enabled: true, position: 1, depth: 3 },
          ],
        },
        extensions: {
          regex_scripts: [
            { id: 'r1', scriptName: 'Strip OOC', findRegex: '\\(OOC:.*?\\)', replaceString: '', placement: [2] },
          ],
        },
      },
    }
    const png = makeFakeCardPng(payload)
    expect(isPngBuffer(png)).toBe(true)

    const parsed1 = parseCharacterCardBuffer(png, 'lyra.png')
    const parsed2 = parseCharacterCardBuffer(png, 'lyra-copy.png')
    expect(parsed1.card.name).toBe('Lyra Nocturne')
    expect(parsed1.card.greetings).toEqual(['Rain taps on the stained glass.', 'You arrive past midnight.'])
    expect(parsed1.card.worldInfoEntries).toHaveLength(1)
    expect(parsed1.card.worldInfoEntries[0]!.position).toBe('after_char')
    expect(parsed1.card.embeddedRegex).toHaveLength(1)
    expect(parsed1.card.cardRevisionId).toBe(parsed2.card.cardRevisionId)
  })

  it('parses CHARX zip containers including card.json and main icon PNG', () => {
    const json = Buffer.from(JSON.stringify({
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: { name: 'Vesper', first_mes: 'Tea or storm?' },
    }))
    const icon = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])
    const charx = makeCharxZip([
      { name: 'card.json', content: json },
      { name: 'assets/icon/images/main.png', content: icon },
    ])
    const parsed = parseCharacterCardBuffer(charx, 'vesper.charx')
    expect(parsed.card.spec).toBe('chara_card_v3')
    expect(parsed.card.name).toBe('Vesper')
    expect(parsed.card.hasAvatar).toBe(true)
    expect(parsed.avatarBuffer?.length).toBe(icon.length)
  })

  it('round-trips SillyTavern JSONL transcripts preserving multi-swipe selection', () => {
    const raw = exportSillyTavernJsonl({
      characterName: 'Lyra',
      userName: 'Traveler',
      messages: [
        { name: 'Lyra', isUser: false, isSystem: false, swipes: ['Hello v1', 'Hello v2'], activeSwipe: 1 },
        { name: 'Traveler', isUser: true, isSystem: false, swipes: ['Show me the map'], activeSwipe: 0 },
      ],
    })
    const parsed = parseSillyTavernChat(raw)
    expect(parsed.characterName).toBe('Lyra')
    expect(parsed.userName).toBe('Traveler')
    expect(parsed.messages).toHaveLength(2)
    expect(parsed.messages[0]!.activeSwipe).toBe(1)
    expect(parsed.messages[0]!.swipes).toEqual(['Hello v1', 'Hello v2'])
  })

  it('stores cards, presets, global world books, scripts, and freezes user profile per session safely', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tavern-assets-'))
    tempDirs.push(dir)
    const store = new TavernAssetStore(dir)
    await store.ensureReady()

    const presets = await store.listPresets()
    expect(presets.length).toBeGreaterThanOrEqual(1)

    const imported = await store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: '../../etc/Evil Name', first_mes: 'Hi!' })),
      '../evil.json',
    )
    expect(imported.cardId).not.toContain('..')
    expect((await store.listCards()).some(c => c.cardId === imported.cardId)).toBe(true)

    await store.upsertWorldBook({
      id: 'global-lore',
      name: 'Global Lore',
      enabled: true,
      entries: [
        {
          id: 'g1',
          comment: '[mvu_update]',
          keys: [],
          secondaryKeys: [],
          content: 'Update hp when wounded.',
          enabled: true,
          constant: false,
          selective: false,
          selectiveLogic: 0,
          order: 100,
          depth: 4,
          position: 'before_char',
          role: 'system',
          probability: 100,
        },
      ],
    })
    expect(await store.listEnabledGlobalWorldEntries()).toHaveLength(1)

    await store.updateUserProfile({ draftText: 'Prefer noir prose', confirm: true, defaultEnabledNewGames: true })
    const frozen = await store.freezeUserProfileForSession('sess-1')
    expect(frozen.enabled).toBe(true)
    expect(frozen.frozenText).toBe('Prefer noir prose')

    await store.updateUserProfile({ draftText: 'Prefer comedy', confirm: true })
    const stillFrozen = await store.getSessionUserProfile('sess-1')
    expect(stillFrozen?.frozenText).toBe('Prefer noir prose')
  })

  it('strips style, handlebars #when, and mvu protocol markup from card preview text', () => {
    const raw = [
      '<style>.box{color:red}</style>',
      '{{#when::{{getvar::mood}}::is::happy}}',
      '推开木门，风铃轻响。',
      '{{/when}}',
      '<initvar>{"hp":100}</initvar>',
      '<mvu-status/>',
    ].join('\n')
    expect(stripTavernPreviewMarkup(raw)).toBe('推开木门，风铃轻响。')
  })
})
