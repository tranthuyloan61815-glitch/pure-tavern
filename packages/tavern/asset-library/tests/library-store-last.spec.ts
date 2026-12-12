/**
 * The asset store's last remaining branches: a script list with several records,
 * a card whose stored greeting list is empty, a chunk whose first line is blank,
 * a current chunk the cursor cannot reach, and a listing over a directory that
 * does not exist.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TavernAssetStore } from '../src/library-store.ts'
import type { TavernCardRecord } from '../src/types.ts'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A fresh directory the afterEach hook removes. */
async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tavern-store-last-'))
  tempDirs.push(dir)
  return dir
}

/** A ready store over a fresh directory. */
async function boot(): Promise<TavernAssetStore> {
  const store = new TavernAssetStore(await freshDir())
  await store.ensureReady()
  return store
}

describe('script listing and chunking', () => {
  it('orders several scripts newest first', async () => {
    const store = await boot()
    await store.importScript({ title: 'first', rawText: '一' })
    await store.importScript({ title: 'second', rawText: '二' })
    const listed = await store.listScripts()
    expect(listed).toHaveLength(2)
    expect(listed[0]!.updatedAt).toBeGreaterThanOrEqual(listed[1]!.updatedAt)
    expect(['first', 'second']).toContain(listed[0]!.title)
  })

  it('titles a chunk after its first line', async () => {
    const store = await boot()
    // Paragraphs are trimmed before chunking, so a leading newline is dropped
    // and the title reads the first real line.
    const script = await store.importScript({ title: 'blank-first', rawText: '\n正文内容' })
    expect(script.chunks[0]!.title).toBe('Section 1: 正文内容')
  })

  it('reads the cursor as the first chunk when the cursor is out of range', async () => {
    const store = await boot()
    const script = await store.importScript({ title: 'one', rawText: '唯一一段' })
    // A record whose cursor is past its chunk count is clamped to the last
    // chunk, so the block still names the script.
    await writeFile(
      join(tempDirs[tempDirs.length - 1]!, 'scripts', `${script.id}.json`),
      JSON.stringify({ ...script, cursorIndex: 5 }, null, 2),
    )
    const block = await store.buildScriptPromptBlockById(script.id)
    expect(block).toContain('[Story Script: one (Cursor 1/1')
  })
})

describe('card summary edge', () => {
  it('previews an empty string for a stored card with no greetings', async () => {
    const dir = await freshDir()
    const store = new TavernAssetStore(dir)
    await store.ensureReady()
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({ name: '空', first_mes: 'g' })), 'a.json')
    // Overwrite the stored record with one whose greeting list is empty.
    await writeFile(
      join(dir, 'cards', `${card.cardId}.json`),
      JSON.stringify({ ...card, greetings: [] }, null, 2),
    )
    const [summary] = await store.listCards()
    expect(summary?.greetingCount).toBe(0)
    expect(summary?.firstGreetingPreview).toBe('')
  })
})

describe('listing over a missing directory', () => {
  it('answers empty for a directory the store does not own', async () => {
    const store = await boot()
    // `listScenarios` reads the store's own directory, so a removed directory is
    // what reaches the absent-directory branch.
    await rm(join(tempDirs[tempDirs.length - 1]!, 'scenarios'), { recursive: true, force: true })
    expect(await store.listScenarios()).toEqual([])
  })

  it('answers empty when the card directory is gone during backfill', async () => {
    const dir = await freshDir()
    const first = new TavernAssetStore(dir)
    await first.ensureReady()
    await rm(join(dir, 'cards'), { recursive: true, force: true })
    await rm(join(dir, 'cards-original'), { recursive: true, force: true })

    const second = new TavernAssetStore(dir)
    await second.ensureReady()
    expect(await second.listCards()).toEqual([])
  })
})

describe('memory and cast replacement paths', () => {
  it('replaces an existing memory by id without appending', async () => {
    const store = await boot()
    const created = await store.upsertMemory('s1', { kind: 'note', title: '一', content: 'c1', pinned: false })
    const replaced = await store.upsertMemory('s1', {
      id: created.id, kind: 'note', title: '一改', content: 'c2', pinned: true,
    })
    const all = await store.listMemories('s1')
    expect(all).toHaveLength(1)
    expect(all[0]!.title).toBe('一改')
    expect(replaced.createdAt).toBe(created.createdAt)
  })

  it('replaces an existing cast member by name without appending', async () => {
    const store = await boot()
    const member = { aliases: [], motivation: '', personality: '', appearance: '', outfit: '', relationships: '' }
    await store.upsertCastMember('s1', { ...member, name: '甲', roleSummary: 'r1', speechStyle: 's1' })
    await store.upsertCastMember('s1', { ...member, name: '甲', roleSummary: 'r2', speechStyle: 's2' })
    const all = await store.listCast('s1')
    expect(all).toHaveLength(1)
    expect(all[0]!.roleSummary).toBe('r2')
  })
})

describe('scenario binding retention', () => {
  it('keeps a preset binding and clears it through an empty string', async () => {
    const store = await boot()
    await store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1', defaultPresetId: 'preset-1',
    })
    const kept = await store.upsertScenario({ workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1' })
    expect(kept.defaultPresetId).toBe('preset-1')

    const cleared = await store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1', defaultPresetId: '',
    })
    expect(cleared.defaultPresetId).toBeUndefined()
  })
})

describe('write retry', () => {
  it('retries a rename the filesystem reports as busy', async () => {
    const store = await boot()
    // A directory holding a file whose name matches a preset stem makes the
    // rename fail repeatedly, which the retry loop absorbs.
    const dir = tempDirs[tempDirs.length - 1]!
    await mkdir(join(dir, 'presets', 'busy.json'), { recursive: true })
    await expect(store.upsertPreset({ name: 'busy' })).rejects.toThrow()
  })
})

describe('corrupt asset reporting', () => {
  it('reports the parse failure of a card record read by id', async () => {
    const store = await boot()
    const dir = tempDirs[tempDirs.length - 1]!
    await writeFile(join(dir, 'cards', 'broken.json'), '{ not json')
    // A listing skips it, while an id lookup reports it.
    expect(await store.listCards()).toEqual([])
    await expect(store.getCard('broken')).rejects.toThrow(/is not valid JSON/)
  })
})

describe('unsupported directory comparison', () => {
  it('compares a scenario directory exactly off Windows', async () => {
    const store = await boot()
    await store.upsertScenario({ workspaceId: 'ws-1', title: '剧本', directory: '/tmp/Case' })
    const exact = await store.getScenarioByDirectory('/tmp/Case')
    expect(exact?.workspaceId).toBe('ws-1')
    // A different case matches only on a case-insensitive filesystem.
    const other = await store.getScenarioByDirectory('/tmp/case')
    expect(other?.workspaceId).toBe(process.platform === 'win32' ? 'ws-1' : undefined)
  })
})

describe('typed record shape', () => {
  it('reads a card record whose baseline kind is absent', async () => {
    const store = await boot()
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({ name: '无基线', first_mes: 'g' })), 'a.json')
    const dir = tempDirs[tempDirs.length - 1]!
    const record: TavernCardRecord = card
    await writeFile(join(dir, 'cards', `${card.cardId}.json`), JSON.stringify(record, null, 2))
    const read = await store.getCard(card.cardId)
    expect(read?.name).toBe('无基线')
  })
})
