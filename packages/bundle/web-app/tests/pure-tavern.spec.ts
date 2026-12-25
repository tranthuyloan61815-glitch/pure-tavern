import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import TavernAssets from '@deepseek-ai/dsh-tavern-asset-library'
import TavernDomain from '@deepseek-ai/dsh-tavern-domain-engine'
import { afterEach, describe, expect, it } from 'vitest'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Pure Tavern web-app bundle composition', () => {
  it('configures Pure Tavern defaults and disables coding-agent overlays in web-app patch', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    expect(manifest.dependencies).toHaveProperty('@deepseek-ai/dsh-tavern-client-ui')

    const patches = loadOverlayPatches('web-app', resolve(root, 'cordis.patch.yml'))
    const byId = new Map<string, { id?: string; name?: string; disabled?: unknown; config?: Record<string, unknown> }>()
    for (const patch of patches) {
      for (const row of patch.insert ?? []) {
        if (typeof row.id === 'string') byId.set(row.id, row)
      }
      if (typeof (patch as { id?: string }).id === 'string') {
        const single = patch as { id: string; disabled?: unknown; config?: Record<string, unknown> }
        byId.set(single.id, { ...byId.get(single.id), ...single })
      }
    }

    expect(byId.get('system-prompt')?.config).toEqual({
      includeHarnessIdentity: false,
      includeRuntimeContext: false,
      personaPrefix: '',
      personaSuffix: '',
    })
    for (const disabledId of ['harness-dev-context', 'deliverable-file-references', 'ui-brand-official', 'ui-goal', 'ui-plan', 'ui-deliverables', 'ui-schedule']) {
      expect(byId.get(disabledId)?.disabled, `${disabledId} must be disabled`).toBe(true)
    }
    expect(byId.get('tavern-client-ui')?.name).toBe('@deepseek-ai/dsh-tavern-client-ui')
  })

  it('keeps default standard preset free of coding agent persona and shell tools', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const patches = loadOverlayPatches('standard', resolve(root, 'presets/standard.patch.yml'))
    const presetRow = patches.flatMap(p => p.insert ?? []).find(r => r.id === 'preset-standard')
    expect(presetRow).toBeDefined()
    const plugins = (presetRow!.config as { plugins: { id: string; config?: Record<string, unknown> }[] }).plugins
    const ids = plugins.map(p => p.id)

    expect(ids).toContain('persona')
    expect(ids).toContain('compaction')
    for (const forbidden of ['tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search', 'command-goal', 'tool-goal', 'planning', 'tool-office']) {
      expect(ids).not.toContain(forbidden)
    }
    const persona = plugins.find(p => p.id === 'persona')
    expect(persona?.config).toEqual({
      prefix: '',
      suffix: '',
      includeRuntimeContext: false,
    })
  })

  it('ships scenario-creator preset with Pure Tavern creator tools and persona', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const patches = loadOverlayPatches('scenario-creator', resolve(root, 'presets/scenario-creator.patch.yml'))
    const presetRow = patches.flatMap(p => p.insert ?? []).find(r => r.id === 'preset-scenario-creator')
    expect(presetRow).toBeDefined()
    const config = presetRow!.config as { id: string; plugins: { id: string; name: string }[] }
    expect(config.id).toBe('scenario-creator')
    expect(config.plugins.some(p => p.name === '@deepseek-ai/dsh-tavern-domain-engine/creator-tools')).toBe(true)
    expect(config.plugins.some(p => p.name === '@deepseek-ai/dsh-persona')).toBe(true)
  })

  it('mounts TavernAssetLibraryService and TavernDomainService cleanly without sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-pure-tavern-'))
    tempDirs.push(dir)
    const ctx = new Context()
    await ctx.plugin(TavernAssets, { dataDir: dir })
    await ctx.plugin(TavernDomain)

    const cards = await ctx.tavernAssets.store.listCards()
    const presets = await ctx.tavernAssets.store.listPresets()
    expect(Array.isArray(cards)).toBe(true)
    expect(presets.some(p => p.id === 'default-tavern-preset')).toBe(true)
    await ctx.fiber.dispose()
  })
})
