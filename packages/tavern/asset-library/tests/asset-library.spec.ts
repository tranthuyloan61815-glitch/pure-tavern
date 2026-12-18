import { crc32, deflateRawSync } from 'node:zlib'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isPngBuffer, parseCharacterCardBuffer } from '../src/card-parser.ts'
import { exportSillyTavernJsonl, parseSillyTavernChat } from '../src/jsonl.ts'
import { TavernAssetStore } from '../src/library-store.ts'
import {
  TAVERN_PROMPT_PLACEMENT,
  TAVERN_REGEX_PLACEMENT,
  isSillyTavernPlacement,
  stripTavernPreviewMarkup,
  type TavernCardRecord,
} from '../src/types.ts'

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

/** Build a store-and-deflate ZIP so a CHARX fixture exercises real extraction. */
function makeZip(files: readonly (readonly [string, Uint8Array])[]): Uint8Array {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [name, data] of files) {
    const nameBuf = Buffer.from(name, 'utf8')
    const body = Buffer.from(data)
    const comp = deflateRawSync(body)
    const sum = crc32(body) >>> 0
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(8, 8)
    lh.writeUInt32LE(sum, 14)
    lh.writeUInt32LE(comp.length, 18)
    lh.writeUInt32LE(body.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    locals.push(lh, nameBuf, comp)

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(8, 10)
    ch.writeUInt32LE(sum, 16)
    ch.writeUInt32LE(comp.length, 20)
    ch.writeUInt32LE(body.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt32LE(offset, 42)
    central.push(ch, nameBuf)
    offset += lh.length + nameBuf.length + comp.length
  }
  const localPart = Buffer.concat(locals)
  const centralPart = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralPart.length, 12)
  eocd.writeUInt32LE(localPart.length, 16)
  return Buffer.concat([localPart, centralPart, eocd])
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

  it('keeps numeric SillyTavern lorebook uid as the entry id instead of a positional fallback', () => {
    const payload = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Lyra Nocturne',
        first_mes: 'Rain taps on the stained glass.',
        character_book: {
          name: 'Lantern Lore',
          entries: [
            { uid: 7, keys: ['lantern'], content: 'The ember burns blue.' },
            { uid: 9, keys: ['ember'], content: 'Embers never lie.' },
          ],
        },
      },
    }
    const parsed = parseCharacterCardBuffer(makeFakeCardPng(payload), 'lyra.png')
    expect(parsed.card.worldInfoEntries.map(e => e.id)).toEqual(['7', '9'])
  })

  it('falls back to a card-scoped id so a card book cannot collide with a global book', () => {
    const payload = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'No Uid',
        first_mes: 'Hello.',
        character_book: { name: 'No Uid Lore', entries: [{ keys: ['a'], content: 'A.' }] },
      },
    }
    const parsed = parseCharacterCardBuffer(makeFakeCardPng(payload), 'no-uid.png')
    expect(parsed.card.worldInfoEntries[0]!.id).toBe('wi-card-0')
  })

  it('migrates SillyTavern regex placements by their real enum values', () => {
    const payload = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Placements',
        first_mes: 'Hello.',
        extensions: {
          regex_scripts: [
            { id: 'wi', scriptName: 'World Info', findRegex: '/a/g', replaceString: '', placement: [5] },
            { id: 'reason', scriptName: 'Reasoning', findRegex: '/b/g', replaceString: '', placement: [6] },
            { id: 'md', scriptName: 'Markdown', findRegex: '/c/g', replaceString: '', placement: [0] },
            { id: 'legacy', scriptName: 'Legacy sendAs', findRegex: '/d/g', replaceString: '', placement: [4] },
            { id: 'mixed', scriptName: 'Markdown and output', findRegex: '/e/g', replaceString: '', placement: [0, 2] },
          ],
        },
      },
    }
    const parsed = parseCharacterCardBuffer(makeFakeCardPng(payload), 'placements.png')
    const byId = new Map(parsed.card.embeddedRegex.map(r => [r.id, r]))
    expect(byId.get('wi')?.placement).toEqual([5])
    expect(byId.get('reason')?.placement).toEqual([6])
    // SillyTavern migrates the two retired placements on load, and Pure Tavern
    // does the same so an imported card behaves as it does there. MD_DISPLAY has
    // no prompt-side target, so it widens to every live one; sendAs becomes
    // SLASH_COMMAND.
    expect(byId.get('md')?.placement).toEqual([1, 2, 3, 5, 6])
    // SillyTavern marks a display rule markdownOnly + promptOnly because it has a
    // display channel that runs it. Pure Tavern has only the prompt channel, whose
    // executor skips a markdownOnly rule, so carrying the flags over would make
    // every display rule a no-op.
    expect(byId.get('md')?.markdownOnly).toBe(false)
    expect(byId.get('md')?.promptOnly).toBe(false)
    expect(byId.get('legacy')?.placement).toEqual([TAVERN_REGEX_PLACEMENT.SLASH_COMMAND])
    expect(byId.get('legacy')?.droppedPlacements).toBeUndefined()
    // A rule that names a live target alongside a retired one keeps only the live.
    expect(byId.get('mixed')?.placement).toEqual([2])
  })

  it('never lets a SillyTavern placement claim the Pure Tavern prompt stage', () => {
    expect(isSillyTavernPlacement(TAVERN_PROMPT_PLACEMENT)).toBe(false)
    expect(isSillyTavernPlacement(TAVERN_REGEX_PLACEMENT.WORLD_INFO)).toBe(true)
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

  it('backs up the original card on every import path and drops the backup on delete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tavern-backup-'))
    tempDirs.push(dir)
    const store = new TavernAssetStore(dir)
    await store.ensureReady()

    const first = await store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Explicit', first_mes: 'Original opening.' })),
      'explicit.json',
      'chosen-id',
    )
    expect(first.cardId).toBe('chosen-id')
    const restored = await store.restoreCardOriginal('chosen-id')
    expect(restored?.greetings).toEqual(['Original opening.'])

    // Re-importing over the same id must not overwrite the first backup.
    await store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Explicit', first_mes: 'Rewritten opening.' })),
      'explicit.json',
      'chosen-id',
    )
    expect((await store.restoreCardOriginal('chosen-id'))?.greetings).toEqual(['Original opening.'])

    // After deletion the backup is gone, so a later import starts a fresh backup.
    expect(await store.deleteCard('chosen-id')).toBe(true)
    expect(await store.restoreCardOriginal('chosen-id')).toBeNull()
    await store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Explicit', first_mes: 'Brand new opening.' })),
      'explicit.json',
      'chosen-id',
    )
    expect((await store.restoreCardOriginal('chosen-id'))?.greetings).toEqual(['Brand new opening.'])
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
    // A conditional block is removed whole: preview text cannot evaluate it, and
    // keeping only the body would present an untaken branch as if it were prose.
    expect(stripTavernPreviewMarkup(raw)).toBe('')
    expect(stripTavernPreviewMarkup('推开木门，风铃轻响。')).toBe('推开木门，风铃轻响。')
  })

  it('strips every scoped block form and nesting from card preview text', () => {
    expect(stripTavernPreviewMarkup('{{#if .flag}}shown{{/if}}')).toBe('')
    expect(stripTavernPreviewMarkup('{{#unless .flag}}hidden{{/unless}}')).toBe('')
    expect(stripTavernPreviewMarkup('{{#each items}}row{{/each}}')).toBe('')
    expect(stripTavernPreviewMarkup('{{#with obj}}field{{/with}}')).toBe('')
    expect(stripTavernPreviewMarkup('{{#if .a}}yes{{else}}no{{/if}}')).toBe('')
    expect(stripTavernPreviewMarkup('{{#if .a}}outer{{#if .b}}inner{{/if}}tail{{/if}}')).toBe('')
    expect(stripTavernPreviewMarkup('before{{#if .a}}x{{/if}}after')).toBe('beforeafter')
    // An unbalanced block is left as written rather than half-stripped.
    expect(stripTavernPreviewMarkup('{{#if .a}}unclosed')).toBe('{{#if .a}}unclosed')
    expect(stripTavernPreviewMarkup('prose {{/if}} more')).toBe('prose {{/if}} more')
  })

  it('backfills missing cards-original baseline backups on ensureReady for legacy cards', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-backfill-'))
    try {
      const store1 = new TavernAssetStore(dir)
      const saved = await store1.importCardBuffer(
        Buffer.from(JSON.stringify({
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: { name: 'LegacyCard', first_mes: 'Hello legacy' },
        })),
        'legacy.json',
      )
      // An import-time baseline records that it came from the import bytes.
      expect((await store1.listCards()).find(c => c.cardId === saved.cardId)?.baselineKind).toBe('imported')

      // Drop the baseline and edit the working copy, standing in for a card imported
      // before backups existed and then modified.
      await rm(join(dir, 'cards-original'), { recursive: true, force: true })
      const edited = { ...saved, first_mes: 'Edited after import' }
      await store1.importCardBuffer(
        Buffer.from(JSON.stringify({
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: { name: 'LegacyCard', first_mes: 'Edited after import' },
        })),
        'legacy.json',
        saved.cardId,
      )
      expect(edited.name).toBe('LegacyCard')

      const store2 = new TavernAssetStore(dir)
      const restored = await store2.restoreCardOriginal(saved.cardId)
      expect(restored?.name).toBe('LegacyCard')
      // The seed is the working copy, not the import bytes, and says so.
      expect(restored?.baselineKind).toBe('backfilled')
      expect(restored?.greetings).toEqual(['Edited after import'])
      expect((await store2.listCards()).find(c => c.cardId === saved.cardId)?.baselineKind).toBe('backfilled')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('loads the library when one stored asset file is corrupt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-corrupt-'))
    try {
      const store = new TavernAssetStore(dir)
      const card = await store.importCardBuffer(
        Buffer.from(JSON.stringify({
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: { name: 'Intact', first_mes: 'Hello' },
        })),
        'intact.json',
      )
      // A truncated file in the card directory and in the baseline directory must
      // not stop the service from starting: one bad asset cannot take the whole
      // roleplay product offline.
      await writeFile(join(dir, 'cards', 'broken.json'), '{"cardId":"broken","gre', 'utf8')
      await writeFile(join(dir, 'cards-original', 'broken.json'), '{"cardId":"broken",', 'utf8')

      const reopened = new TavernAssetStore(dir)
      const cards = await reopened.listCards()
      expect(cards.map(c => c.cardId)).toEqual([card.cardId])
      expect(await reopened.getCard(card.cardId)).not.toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('strips mixed-name scoped blocks from card preview text', async () => {
    // The closing tag of an inner block names a different helper than the outer
    // one, so pairing by depth alone read it as a new opener and left the whole
    // template in the preview.
    expect(stripTavernPreviewMarkup('A {{#when x}}B {{#if y}}C{{/if}} D{{/when}} E')).toBe('A  E')
    expect(stripTavernPreviewMarkup('{{#if a}}{{#unless b}}X{{/unless}}{{/if}}')).toBe('')
    expect(stripTavernPreviewMarkup('{{#each i}}{{#with o}}r{{/with}}{{/each}}')).toBe('')
  })

  it('keeps the text around a block whose argument holds a nested tag', () => {
    // The tag scan stopped at the first `}}`, so an argument carrying a complete
    // block ended the tag early and the text after it was dropped.
    expect(stripTavernPreviewMarkup('A{{#when::{{#when a}}x{{/when}}::y}}body{{/when}}B')).toBe('AB')
    expect(stripTavernPreviewMarkup('A{{#when::x{{/when}}y}}body{{/when}}B')).toBe('AB')
    expect(stripTavernPreviewMarkup('A{{#when::{{x}}::y}}body{{/when}}B')).toBe('AB')
    expect(stripTavernPreviewMarkup('A{{#when::{{#if a}}x{{/if}}::y}}b1{{/when}}M{{#if c}}b2{{/if}}B'))
      .toBe('AMB')
  })

  it('gives concurrent scenario allocations distinct directories', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-alloc-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      const root = join(dir, 'scenarios-root')
      // A stat-then-mkdir pair let every caller see the name as free and then
      // create the same directory; a non-recursive mkdir claims it atomically.
      const results = await Promise.all(
        Array.from({ length: 10 }, () => store.allocateScenarioDirectory(root, 'Neon Rain')),
      )
      expect(new Set(results).size).toBe(results.length)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses to overwrite another record whose stem its id derives', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-stem-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      // safeId is lossy: "A B" and "A-B" share one file.
      await store.upsertQuickReply({ id: 'A B', label: 'first', message: 'm1' })
      await expect(store.upsertQuickReply({ id: 'A-B', label: 'second', message: 'm2' }))
        .rejects.toThrow(/already owned by "A B"/)
      // The original record survives, and updating it still works.
      expect((await store.listQuickReplies()).map(q => q.label)).toEqual(['first'])
      await store.upsertQuickReply({ id: 'A B', label: 'updated', message: 'm3' })
      expect((await store.listQuickReplies()).map(q => q.label)).toEqual(['updated'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reads the CHARX icon a card declares, not only the fixed paths', () => {
    const png = (tail: readonly number[]): Buffer =>
      Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from(tail)])
    const cardJson = (assets: unknown): string => JSON.stringify({
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: { name: 'C', first_mes: 'hi', assets },
    })

    // SillyTavern takes the first `icon` asset with an image extension, preferring
    // one named `main`; guessing fixed paths missed any card whose icon is elsewhere.
    const declared = parseCharacterCardBuffer(makeZip([
      ['card.json', Buffer.from(cardJson([{ type: 'icon', name: 'main', ext: 'png', uri: 'embeded://art/face.png' }]))],
      ['art/face.png', png([1, 2, 3])],
    ]), 'declared.charx')
    expect(declared.card.hasAvatar).toBe(true)
    expect(Array.from(declared.avatarBuffer?.subarray(8) ?? [])).toEqual([1, 2, 3])

    const mainWins = parseCharacterCardBuffer(makeZip([
      ['card.json', Buffer.from(cardJson([
        { type: 'icon', name: 'alt', ext: 'png', uri: 'embedded://a.png' },
        { type: 'icon', name: 'main', ext: 'png', uri: 'embedded://b.png' },
      ]))],
      ['a.png', png([1, 2, 3])],
      ['b.png', png([9, 9, 9])],
    ]), 'main.charx')
    expect(Array.from(mainWins.avatarBuffer?.subarray(8) ?? [])).toEqual([9, 9, 9])

    // An archive that predates the assets manifest still resolves its fixed path.
    const legacy = parseCharacterCardBuffer(makeZip([
      ['card.json', Buffer.from(cardJson(undefined))],
      ['assets/icon/images/main.png', png([4, 5, 6])],
    ]), 'legacy.charx')
    expect(legacy.card.hasAvatar).toBe(true)

    // A traversal URI addresses nothing and is ignored rather than read.
    const traversal = parseCharacterCardBuffer(makeZip([
      ['card.json', Buffer.from(cardJson([{ type: 'icon', name: 'main', ext: 'png', uri: 'embeded://../outside.png' }]))],
      ['inside.png', png([7, 7, 7])],
    ]), 'traversal.charx')
    expect(traversal.card.hasAvatar).toBe(false)

    // A self-extracting archive prepends an executable stub, so the ZIP payload
    // does not start at offset 0.
    const sfx = parseCharacterCardBuffer(
      Buffer.concat([Buffer.from(`MZ${'\0'.repeat(400)}`), makeZip([
        ['card.json', Buffer.from(cardJson(undefined))],
        ['assets/icon/images/main.png', png([2, 4, 6])],
      ])]),
      'sfx.charx',
    )
    expect(sfx.card.name).toBe('C')
    expect(sfx.card.hasAvatar).toBe(true)
  })

  it('keeps the reading cursor when a script is re-imported under the same id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-script-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      const text = Array.from({ length: 12 }, (_, i) => `chunk ${i} ${'x'.repeat(500)}`).join('\n\n')
      const first = await store.importScript({ title: 'My Story', rawText: text })
      expect(first.chunkCount).toBeGreaterThan(3)
      await store.updateScript(first.id, { cursorIndex: 3 })

      // Re-importing a corrected script must not lose the reader's place.
      const again = await store.importScript({ title: 'My Story', rawText: text })
      expect(again.cursorIndex).toBe(3)
      expect(again.createdAt).toBe(first.createdAt)

      // A shorter replacement leaves the old cursor addressing nothing, so it resets.
      const shorter = await store.importScript({ title: 'My Story', rawText: 'one short chunk' })
      expect(shorter.cursorIndex).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('restores a baseline under the requested id even when its content disagrees', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-restore-id-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      const record = (cardId: string): TavernCardRecord => ({
        cardId,
        cardRevisionId: 'r',
        name: 'N',
        creator: '',
        tags: [],
        greetings: ['g'],
        data: {
          name: 'N',
          description: '',
          personality: '',
          scenario: '',
          first_mes: 'g',
          mes_example: '',
          creator_notes: '',
          system_prompt: '',
          post_history_instructions: '',
          alternate_greetings: [],
          character_book: undefined,
          tags: [],
          creator: '',
          character_version: '',
          extensions: {},
        },
        worldInfoEntries: [],
        embeddedRegex: [],
        hasAvatar: false,
        createdAt: 1,
        updatedAt: 1,
      })
      // A hand-edited or legacy baseline whose content carries a different cardId
      // than the file it occupies.
      await writeFile(join(dir, 'cards', 'a-b.json'), JSON.stringify(record('a-b')), 'utf8')
      await mkdir(join(dir, 'cards-original'), { recursive: true })
      await writeFile(
        join(dir, 'cards-original', 'a-b.json'),
        JSON.stringify({ ...record('OTHER'), baselineKind: 'imported' }),
        'utf8',
      )

      const restored = await store.restoreCardOriginal('a-b')
      expect(restored?.cardId).toBe('a-b')
      // The old code wrote it under the baseline's own cardId, which created a
      // second card and left the requested one untouched with no provenance.
      expect((await readdir(join(dir, 'cards'))).sort()).toEqual(['a-b.json'])
      const listed = await store.listCards()
      expect(listed.map(c => [c.cardId, c.baselineKind])).toEqual([['a-b', 'imported']])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps every entry when one store writes memories concurrently', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-mem-two-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      // The queue is per store instance: production builds one store per asset
      // root, so two instances writing the same file is not a supported shape. A
      // lock directory on disk was tried for it and lost writes under the full
      // suite's parallel load, so the instance queue is what stands.
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          store.upsertMemory('s1', { kind: 'note', title: `A${i}`, content: 'c', pinned: false })),
      )
      expect(await store.listMemories('s1')).toHaveLength(20)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps every entry when memory and cast writes run concurrently', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-mem-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      // A whole-array rewrite read the file, changed it, and wrote it back, so
      // concurrent callers each read the same array and the later write dropped
      // the earlier change; a timestamp-only id also collided within a millisecond.
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          store.upsertMemory('s1', { kind: 'note', title: `T${i}`, content: 'c', pinned: false })),
      )
      expect(await store.listMemories('s1')).toHaveLength(10)

      const first = (await store.listMemories('s1'))[0]
      await Promise.all([
        store.upsertMemory('s1', { kind: 'note', title: 'NEW', content: 'n', pinned: false }),
        store.deleteMemory('s1', first?.id ?? ''),
      ])
      const after = await store.listMemories('s1')
      expect(after).toHaveLength(10)
      expect(after.some(e => e.title === 'NEW')).toBe(true)
      expect(after.some(e => e.id === first?.id)).toBe(false)

      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          store.upsertCastMember('s1', {
            name: `NPC${i}`,
            aliases: [],
            roleSummary: 'r',
            motivation: 'm',
            personality: 'p',
            appearance: 'a',
            outfit: 'o',
            speechStyle: 's',
            relationships: 'rel',
          })),
      )
      expect(await store.listCast('s1')).toHaveLength(5)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
describe('editing and deleting stored assets', () => {
  it('deletes a theme, reports whether it existed, and clears customCss when asked', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-theme-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      const created = await store.upsertTheme({ name: '暗色', active: true, variables: { '--bg': 'black' }, customCss: 'body{}' })
      expect(created.customCss).toBe('body{}')

      const cleared = await store.upsertTheme({ id: created.id, name: '暗色', customCss: '' })
      expect(cleared.customCss).toBe('')
      expect(cleared.variables).toEqual({ '--bg': 'black' })

      const kept = await store.upsertTheme({ id: created.id, name: '暗色', customCss: 'body{color:red}' })
      expect(kept.customCss).toBe('body{color:red}')
      const untouched = await store.upsertTheme({ id: created.id, name: '暗色' })
      expect(untouched.customCss).toBe('body{color:red}')

      expect(await store.deleteTheme(created.id)).toBe(true)
      expect(await store.deleteTheme(created.id)).toBe(false)
      expect((await store.listThemes()).some(t => t.id === created.id)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('renames a script, deletes it, and reports an unknown id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-script-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      const script = await store.importScript({ title: '旧标题', rawText: 'one short chunk' })
      const renamed = await store.updateScript(script.id, { title: '新标题' })
      expect(renamed?.title).toBe('新标题')
      // The cursor stays where it was when only the title changes.
      expect(renamed?.cursorIndex).toBe(script.cursorIndex)
      expect(await store.updateScript('no-such-script', { title: 'x' })).toBeNull()

      expect(await store.deleteScript(script.id)).toBe(true)
      expect(await store.deleteScript(script.id)).toBe(false)
      expect(await store.getScript(script.id)).toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('deletes one cast member and keeps the others', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-cast-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      const base = {
        aliases: [], roleSummary: '', motivation: '', personality: '',
        appearance: '', outfit: '', speechStyle: '', relationships: '',
      }
      const a = await store.upsertCastMember('s1', { ...base, name: '甲' })
      const b = await store.upsertCastMember('s1', { ...base, name: '乙' })

      expect(await store.deleteCastMember('s1', a.id)).toBe(true)
      expect(await store.deleteCastMember('s1', a.id)).toBe(false)
      const left = await store.listCast('s1')
      expect(left.map(m => m.id)).toEqual([b.id])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('renaming a cast member by id does not overwrite a member with the same new name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-cast-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      const base = {
        aliases: [], roleSummary: '', motivation: '', personality: '',
        appearance: '', outfit: '', speechStyle: '', relationships: '',
      }
      const a = await store.upsertCastMember('s1', { ...base, name: '甲' })
      const b = await store.upsertCastMember('s1', { ...base, name: '乙' })

      const renamed = await store.upsertCastMember('s1', { ...base, id: a.id, name: '乙' })
      expect(renamed.id).toBe(a.id)
      const all = await store.listCast('s1')
      expect(all).toHaveLength(2)
      expect(all.find(m => m.id === a.id)?.name).toBe('乙')
      expect(all.find(m => m.id === b.id)?.name).toBe('乙')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('card editing and legacy profile answers', () => {
  it('updates a stored card record and keeps its data mirrors in step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-card-edit-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      const imported = await store.importCardBuffer(
        Buffer.from(JSON.stringify({
          name: 'Aria', first_mes: '开场', creator: '作者', tags: ['旧'],
          description: '旧描述', personality: '旧性格', scenario: '旧场景',
        })),
        'aria.json',
      )
      const before = await store.getCard(imported.cardId)
      expect(before).not.toBeNull()

      const updated = await store.updateCard(imported.cardId, {
        name: '新 Aria', creator: '新作者', tags: ['新标签', '第二'],
        greetings: ['新开场一', '新开场二'],
        description: '新描述', personality: '新性格', scenario: '新场景',
        system_prompt: '新系统词', post_history_instructions: '新历史词',
        mes_example: '新示例', creator_notes: '新备注',
      })
      expect(updated).not.toBeNull()
      expect(updated!.cardId).toBe(imported.cardId)
      expect(updated!.name).toBe('新 Aria')
      expect(updated!.creator).toBe('新作者')
      expect(updated!.tags).toEqual(['新标签', '第二'])
      expect(updated!.greetings).toEqual(['新开场一', '新开场二'])
      expect(updated!.data.name).toBe('新 Aria')
      expect(updated!.data.first_mes).toBe('新开场一')
      expect(updated!.data.alternate_greetings).toEqual(['新开场二'])
      expect(updated!.data.description).toBe('新描述')
      expect(updated!.data.personality).toBe('新性格')
      expect(updated!.data.scenario).toBe('新场景')
      expect(updated!.data.system_prompt).toBe('新系统词')
      expect(updated!.data.post_history_instructions).toBe('新历史词')
      expect(updated!.data.mes_example).toBe('新示例')
      expect(updated!.data.creator_notes).toBe('新备注')
      expect(updated!.cardRevisionId).not.toBe(before!.cardRevisionId)
      expect(updated!.createdAt).toBe(before!.createdAt)
      // The stored record round-trips, and a no-op patch keeps fields intact.
      const again = await store.getCard(imported.cardId)
      expect(again!.data.description).toBe('新描述')
      const kept = await store.updateCard(imported.cardId, {})
      expect(kept!.name).toBe('新 Aria')
      expect(kept!.data.description).toBe('新描述')
      expect(kept!.greetings).toEqual(['新开场一', '新开场二'])
      // A blank-only greeting edit leaves the stored first greeting alone.
      const blank = await store.updateCard(imported.cardId, { greetings: [] })
      expect(blank!.greetings).toEqual([])
      expect(blank!.data.first_mes).toBe('新开场一')
      expect(await store.updateCard('no-such-card', { name: 'x' })).toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('normalizes legacy string rawAnswers into profile answer objects without rewriting the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-profile-legacy-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      await mkdir(join(dir, 'profile'), { recursive: true })
      await writeFile(join(dir, 'profile', 'default.json'), JSON.stringify({
        rawAnswers: ['旧字符串回答', { id: 'a1', topic: 't', question: 'q', answer: '对象回答', createdAt: 5 }],
        draftText: '草稿', confirmedText: '', defaultEnabledNewGames: false, version: 2, updatedAt: 10,
      }))
      const profile = await store.getUserProfile()
      expect(profile.rawAnswers).toEqual([
        { id: 'legacy-0', topic: 'legacy', question: '', answer: '旧字符串回答', createdAt: 0 },
        { id: 'a1', topic: 't', question: 'q', answer: '对象回答', createdAt: 5 },
      ])
      expect(profile.version).toBe(2)
      expect(profile.draftText).toBe('草稿')
      // The next real update persists the normalized objects.
      const updated = await store.updateUserProfile({ draftText: '新草稿' })
      expect(updated.rawAnswers).toHaveLength(2)
      const saved = JSON.parse(await readFile(join(dir, 'profile', 'default.json'), 'utf8')) as { rawAnswers: unknown[] }
      expect(saved.rawAnswers[0]).toMatchObject({ answer: '旧字符串回答' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('treats a non-array stored rawAnswers as an empty list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-profile-bad-'))
    try {
      const store = new TavernAssetStore(dir)
      await store.ensureReady()
      await mkdir(join(dir, 'profile'), { recursive: true })
      await writeFile(join(dir, 'profile', 'default.json'), JSON.stringify({
        rawAnswers: 'not-an-array', draftText: '', confirmedText: '', defaultEnabledNewGames: false, version: 1, updatedAt: 1,
      }))
      const profile = await store.getUserProfile()
      expect(profile.rawAnswers).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
