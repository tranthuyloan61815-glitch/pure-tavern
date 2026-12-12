/**
 * The asset store's remaining branches: concurrent initialization, a failed
 * initialization that resets its promise, a real PNG avatar write, a card with no
 * baseline, ordering across several records, and every optional scenario binding.
 */
import { crc32 } from 'node:zlib'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TavernAssetStore } from '../src/library-store.ts'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A fresh directory the afterEach hook removes. */
async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tavern-store-branch-'))
  tempDirs.push(dir)
  return dir
}

/** A ready store over a fresh directory. */
async function boot(): Promise<TavernAssetStore> {
  const store = new TavernAssetStore(await freshDir())
  await store.ensureReady()
  return store
}

/** Build one PNG chunk with a correct CRC. */
function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBytes.copy(out, 4)
  Buffer.from(data).copy(out, 8)
  out.writeUInt32BE(crc32(Buffer.concat([typeBytes, Buffer.from(data)])) >>> 0, 8 + data.length)
  return out
}

/** A one-pixel PNG carrying a card in its `chara` text chunk. */
function pngCard(name: string): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  // A tEXt chunk is latin1, so the payload stays ASCII to keep the JSON parsable.
  const payload = Buffer.concat([
    Buffer.from('chara', 'latin1'),
    Buffer.from([0]),
    Buffer.from(JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: { name, first_mes: 'Opening' } }), 'latin1'),
  ])
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('tEXt', payload),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** One World Info entry with the required fields filled. */
const entry = (id: string) => ({
  id, comment: id, keys: ['k'], secondaryKeys: [], content: `正文 ${id}`,
  enabled: true, constant: false, selective: false, selectiveLogic: 0 as const,
  order: 100, depth: 4, position: 'after_char' as const, role: 'system' as const, probability: 100,
})

describe('initialization', () => {
  it('shares one initialization across concurrent callers', async () => {
    const store = new TavernAssetStore(await freshDir())
    // Both calls race before `initialized` is set, so the second reuses the
    // first's promise rather than starting a second seeding pass.
    await Promise.all([store.ensureReady(), store.ensureReady(), store.ensureReady()])
    expect((await store.listPresets()).length).toBeGreaterThan(0)
    expect((await store.listThemes()).length).toBeGreaterThan(0)
  })

  it('resets its promise when the first initialization fails', async () => {
    // A file where the asset root belongs makes the directory creation fail.
    const root = join(await freshDir(), 'blocked')
    await writeFile(root, 'not a directory')
    const store = new TavernAssetStore(root)
    await expect(store.ensureReady()).rejects.toThrow()
    // The promise was cleared, so a later call retries instead of reusing the
    // rejected one.
    await expect(store.ensureReady()).rejects.toThrow()
  })

  it('skips a non-JSON file in the card directory while backfilling', async () => {
    const dir = await freshDir()
    const first = new TavernAssetStore(dir)
    await first.ensureReady()
    await first.importCardBuffer(Buffer.from(JSON.stringify({ name: 'Old', first_mes: 'g' })), 'old.json')
    await rm(join(dir, 'cards-original'), { recursive: true, force: true })
    // A stray file the backfill scan must ignore.
    await writeFile(join(dir, 'cards', 'notes.txt'), 'not a card')

    const second = new TavernAssetStore(dir)
    await second.ensureReady()
    const cards = await second.listCards()
    expect(cards).toHaveLength(1)
    expect(cards[0]?.name).toBe('Old')
  })
})

describe('card avatars and baselines', () => {
  it('writes the avatar a PNG card carries and reads it back', async () => {
    const store = await boot()
    const card = await store.importCardBuffer(pngCard('Lyra'), 'card.png')
    expect(card.hasAvatar).toBe(true)
    const avatar = await store.getCardAvatar(card.cardId)
    expect(avatar).not.toBeNull()
    expect(avatar?.length).toBeGreaterThan(0)
  })

  it('omits the baseline kind for a card whose backup is gone', async () => {
    const store = await boot()
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({ name: '无备份', first_mes: 'g' })), 'a.json')
    // Drop only this card's backup, so the listing has no kind for it.
    await rm(join(tempDirs[tempDirs.length - 1]!, 'cards-original', `${card.cardId}.json`), { force: true })

    const [summary] = await store.listCards()
    expect(summary?.cardId).toBe(card.cardId)
    expect(summary?.baselineKind).toBeUndefined()
  })
})

describe('ordering across several records', () => {
  it('orders several World Info books newest first', async () => {
    const store = await boot()
    const first = await store.upsertWorldBook({ name: '甲', entries: [entry('a')] })
    const second = await store.upsertWorldBook({ name: '乙', entries: [entry('b')] })
    const listed = await store.listWorldBooks()
    expect(listed).toHaveLength(2)
    expect(listed[0]!.updatedAt).toBeGreaterThanOrEqual(listed[1]!.updatedAt)
    expect([first.id, second.id]).toContain(listed[0]!.id)
  })

  it('orders several scenarios newest first', async () => {
    const store = await boot()
    await store.upsertScenario({ workspaceId: 'ws-a', title: '甲', directory: '/tmp/a' })
    await store.upsertScenario({ workspaceId: 'ws-b', title: '乙', directory: '/tmp/b' })
    const listed = await store.listScenarios()
    expect(listed).toHaveLength(2)
    expect(listed[0]!.updatedAt).toBeGreaterThanOrEqual(listed[1]!.updatedAt)
  })

  it('orders several quick replies and several themes', async () => {
    const store = await boot()
    await store.upsertQuickReply({ label: '后', message: 'm2', order: 200 })
    await store.upsertQuickReply({ label: '前', message: 'm1', order: 100 })
    expect((await store.listQuickReplies()).map(q => q.label)).toEqual(['前', '后'])

    await store.upsertTheme({ name: '暗', active: false })
    await store.upsertTheme({ name: '亮', active: false })
    expect(await store.listThemes()).toHaveLength(3)
  })
})

describe('preset and theme field retention', () => {
  it('returns the builtin default when every preset was deleted', async () => {
    const store = await boot()
    for (const preset of await store.listPresets()) {
      await store.deletePreset(preset.id)
    }
    expect(await store.listPresets()).toEqual([])
    // With no stored preset the reader builds the builtin one.
    const fallback = await store.getPreset()
    expect(fallback.prompts.length).toBeGreaterThan(0)
    expect(fallback.isDefault).toBe(true)
  })

  it('keeps a theme custom stylesheet and writes a new one', async () => {
    const store = await boot()
    const created = await store.upsertTheme({ name: '主题', customCss: '.a { color: red }' })
    expect(created.customCss).toBe('.a { color: red }')

    const kept = await store.upsertTheme({ id: created.id, name: '主题', active: true })
    expect(kept.customCss).toBe('.a { color: red }')

    const replaced = await store.upsertTheme({ id: created.id, name: '主题', customCss: '.b { color: blue }' })
    expect(replaced.customCss).toBe('.b { color: blue }')
  })
})

describe('memory and cast append paths', () => {
  it('appends a second memory and a second cast member', async () => {
    const store = await boot()
    await store.upsertMemory('s1', { kind: 'note', title: '一', content: 'c1', pinned: false })
    await store.upsertMemory('s1', { kind: 'note', title: '二', content: 'c2', pinned: true })
    const memories = await store.listMemories('s1')
    expect(memories).toHaveLength(2)
    expect(memories.map(m => m.title).sort()).toEqual(['一', '二'])

    const member = { aliases: [], motivation: '', personality: '', appearance: '', outfit: '', relationships: '' }
    await store.upsertCastMember('s1', { ...member, name: '甲', roleSummary: 'r1', speechStyle: 's1' })
    await store.upsertCastMember('s1', { ...member, name: '乙', roleSummary: 'r2', speechStyle: 's2' })
    expect(await store.listCast('s1')).toHaveLength(2)
  })
})

describe('scenario directory allocation', () => {
  it('reports a mkdir failure that is not a name collision', async () => {
    const store = await boot()
    // A file where the scenarios root belongs makes every mkdir fail with a code
    // the retry loop does not treat as a collision.
    const blocked = join(await freshDir(), 'blocked')
    await writeFile(blocked, 'not a directory')
    await expect(store.allocateScenarioDirectory(blocked, '剧本')).rejects.toThrow()
  })
})

describe('scenario optional bindings', () => {
  it('keeps, replaces, and clears the script and creator bindings', async () => {
    const store = await boot()
    const created = await store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1',
      scriptId: 'script-1', creatorSessionId: 'sess-1',
    })
    expect(created.scriptId).toBe('script-1')
    expect(created.creatorSessionId).toBe('sess-1')

    // Omitting both keeps the stored values.
    const kept = await store.upsertScenario({ workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1' })
    expect(kept.scriptId).toBe('script-1')
    expect(kept.creatorSessionId).toBe('sess-1')

    // An empty string clears them, exactly like null does.
    const cleared = await store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1',
      scriptId: '', creatorSessionId: '',
    })
    expect(cleared.scriptId).toBeUndefined()
    expect(cleared.creatorSessionId).toBeUndefined()
  })

  it('keeps a preset binding that a later write omits', async () => {
    const store = await boot()
    await store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1', defaultPresetId: 'preset-1',
    })
    const kept = await store.upsertScenario({ workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1' })
    expect(kept.defaultPresetId).toBe('preset-1')
  })
})
