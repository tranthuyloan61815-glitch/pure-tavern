/**
 * The asset store's write-retry path, the chunk-list edges a corrupted record
 * reaches, and the two-key replacement that keeps every other entry in place.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  const dir = await mkdtemp(join(tmpdir(), 'tavern-store-retry-'))
  tempDirs.push(dir)
  return dir
}

describe('write retry', () => {
  it('retries a rename that cannot replace a directory and then reports it', async () => {
    const dir = await freshDir()
    const first = new TavernAssetStore(dir)
    await first.ensureReady()
    const card = await first.importCardBuffer(Buffer.from(JSON.stringify({ name: 'Aria', first_mes: 'g' })), 'a.json')
    await rm(join(dir, 'cards-original'), { recursive: true, force: true })

    // A directory where the backfill writes the baseline: the listing read
    // answers null for it, so the write is attempted and the rename fails.
    await mkdir(join(dir, 'cards-original', `${card.cardId}.json`), { recursive: true })

    const second = new TavernAssetStore(dir)
    // The failed initialization clears its promise and rethrows.
    await expect(second.ensureReady()).rejects.toThrow()
    await expect(second.ensureReady()).rejects.toThrow()
  })
})

describe('chunk list edges', () => {
  it('builds a header with no segment for a record whose chunk list is empty', async () => {
    const dir = await freshDir()
    const store = new TavernAssetStore(dir)
    await store.ensureReady()
    const script = await store.importScript({ title: 'one', rawText: '唯一一段' })
    // A record whose chunk count disagrees with its chunk array: the cursor
    // clamps into range, but the chunk it names is absent.
    await writeFile(
      join(dir, 'scripts', `${script.id}.json`),
      JSON.stringify({ ...script, chunks: [], chunkCount: 1, cursorIndex: 0 }, null, 2),
    )
    const block = await store.buildScriptPromptBlockById(script.id)
    expect(block).toContain('[Story Script: one (Cursor 1/1')
    expect(block).not.toContain('[Current Script Segment')
  })
})

describe('two-key replacement', () => {
  it('replaces one memory and leaves the other in place', async () => {
    const dir = await freshDir()
    const store = new TavernAssetStore(dir)
    await store.ensureReady()
    const first = await store.upsertMemory('s1', { kind: 'note', title: '一', content: 'c1', pinned: false })
    await store.upsertMemory('s1', { kind: 'note', title: '二', content: 'c2', pinned: false })

    await store.upsertMemory('s1', { id: first.id, kind: 'note', title: '一改', content: 'c3', pinned: true })
    const all = await store.listMemories('s1')
    expect(all).toHaveLength(2)
    expect(all.find(m => m.id === first.id)?.title).toBe('一改')
    expect(all.find(m => m.title === '二')?.content).toBe('c2')
  })

  it('replaces one cast member and leaves the other in place', async () => {
    const dir = await freshDir()
    const store = new TavernAssetStore(dir)
    await store.ensureReady()
    const member = { aliases: [], motivation: '', personality: '', appearance: '', outfit: '', relationships: '' }
    await store.upsertCastMember('s1', { ...member, name: '甲', roleSummary: 'r1', speechStyle: 's1' })
    await store.upsertCastMember('s1', { ...member, name: '乙', roleSummary: 'r2', speechStyle: 's2' })

    await store.upsertCastMember('s1', { ...member, name: '甲', roleSummary: 'r3', speechStyle: 's3' })
    const all = await store.listCast('s1')
    expect(all).toHaveLength(2)
    expect(all.find(c => c.name === '甲')?.roleSummary).toBe('r3')
    expect(all.find(c => c.name === '乙')?.roleSummary).toBe('r2')
  })
})
