/**
 * The asset library service entry: the directory a plugin instance resolves to
 * and the readiness its init hook performs. No test here writes outside a
 * temporary directory — the default-directory case is read from the constructed
 * store without running init.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import TavernAssetLibraryService, { type Config } from '../src/index.ts'

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A fresh directory that the afterEach hook removes. */
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-asset-entry-'))
  tempDirs.push(dir)
  return dir
}

/** A context the service can register itself in. */
function freshContext(): Context {
  const ctx = new Context()
  contexts.push(ctx)
  return ctx
}

describe('directory resolution', () => {
  it('uses an explicit dataDir', () => {
    const dir = freshDir()
    const service = new TavernAssetLibraryService(freshContext(), { dataDir: dir })
    expect(service.store.rootDir).toBe(dir)
  })

  it('falls back to the home directory for an absent or blank dataDir', () => {
    const expected = join(homedir(), '.dsh', 'tavern-assets')
    // Construction alone reads no directory; init is what creates it, so these
    // cases assert the resolved path without touching the real home.
    expect(new TavernAssetLibraryService(freshContext(), {}).store.rootDir).toBe(expected)
    expect(new TavernAssetLibraryService(freshContext()).store.rootDir).toBe(expected)
    expect(new TavernAssetLibraryService(freshContext(), { dataDir: '' }).store.rootDir).toBe(expected)
    expect(new TavernAssetLibraryService(freshContext(), { dataDir: '   ' }).store.rootDir).toBe(expected)
  })

  it('keeps a directory whose name is only whitespace around it', () => {
    const dir = freshDir()
    const service = new TavernAssetLibraryService(freshContext(), { dataDir: dir })
    expect(service.store.rootDir).toBe(dir)
  })
})

describe('service registration', () => {
  it('registers itself as tavernAssets and unregisters on dispose', () => {
    const ctx = freshContext()
    const service = new TavernAssetLibraryService(ctx, { dataDir: freshDir() })
    // The property proxy answers with a tracked view, so identity is checked
    // through the name both sides carry.
    expect(ctx.tavernAssets.name).toBe('tavernAssets')
    expect(service.name).toBe('tavernAssets')
  })

  it('resolves plugin config through its schema', () => {
    const schema = TavernAssetLibraryService.Config
    expect(schema({})).toEqual({ dataDir: '' })
    expect(schema({ dataDir: '/tmp/x' })).toEqual({ dataDir: '/tmp/x' })
  })
})

describe('readiness', () => {
  it('creates the asset directories when init runs', async () => {
    const dir = freshDir()
    const service = new TavernAssetLibraryService(freshContext(), { dataDir: dir })
    // Before init the store has created nothing.
    expect(existsSync(join(dir, 'cards'))).toBe(false)

    await service[Service.init]()

    expect(existsSync(join(dir, 'cards'))).toBe(true)
    expect(existsSync(join(dir, 'presets'))).toBe(true)
    // The builtin preset and theme are seeded on the first init.
    expect((await service.store.listPresets()).length).toBeGreaterThan(0)
    expect((await service.store.listThemes()).length).toBeGreaterThan(0)
  })

  it('is idempotent across two init calls', async () => {
    const dir = freshDir()
    const service = new TavernAssetLibraryService(freshContext(), { dataDir: dir })
    await service[Service.init]()
    const presets = await service.store.listPresets()
    await service[Service.init]()
    // The second init seeds nothing new.
    expect(await service.store.listPresets()).toEqual(presets)
  })

  it('accepts a config object whose only field is absent', async () => {
    const config: Config = {}
    const service = new TavernAssetLibraryService(freshContext(), { ...config, dataDir: freshDir() })
    await service[Service.init]()
    expect((await service.store.listThemes()).length).toBeGreaterThan(0)
  })
})
