import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const driver = fileURLToPath(new URL('./fixtures/tavern-loader/driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/tavern-loader/cordis.yml', import.meta.url))

it('activates both Pure Tavern services through the real Loader export path', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-tavern-loader-data-'))
  try {
    const { stdout, stderr } = await runLoaderSmoke({
      label: 'Pure Tavern real-Loader composition',
      tempDirPrefix: 'dsh-tavern-loader-',
      binScript: driver,
      libBinScript: driver,
      configPath,
      tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
      env: { TAVERN_FIXTURE_DATA_DIR: dataDir },
      processTimeoutMs: 60_000,
    })
    expect(stderr).toBe('')
    expect(JSON.parse(stdout)).toEqual({
      tavernAssets: true,
      tavern: true,
      backgroundRunner: true,
      seededDefaultPreset: true,
      cards: 0,
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}, LOADER_SMOKE_TEST_TIMEOUT_MS)
