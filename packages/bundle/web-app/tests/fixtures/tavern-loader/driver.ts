/**
 * Test-only app booting the Pure Tavern plugin rows through a real Cordis Loader.
 *
 * The point of this fixture is the load path, not the domain behavior: it asserts
 * that the Loader's `unwrapExports` handed each entry the `inject` it declares, so
 * `ctx.tavernAssets` and `ctx.tavern` resolve inside the plugin fiber. Hand-built
 * `ctx.plugin(...)` mounts supply `inject` manually and cannot fail that way.
 */
import { boot } from '@deepseek-ai/dsh-app-boot'

const configPath = process.argv[2]
if (configPath === undefined) throw new Error('tavern Loader fixture requires a config path')

const ctx = await boot('tavern-loader-fixture', configPath)
try {
  const assets = ctx.get('tavernAssets')
  const domain = ctx.get('tavern')
  if (assets === undefined) throw new Error('tavernAssets did not activate through the Loader')
  if (domain === undefined) throw new Error('tavern did not activate through the Loader')

  const presets = await assets.store.listPresets()
  const cards = await assets.store.listCards()
  console.log(JSON.stringify({
    tavernAssets: true,
    tavern: true,
    backgroundRunner: typeof domain.backgroundRunner.waitForSettlement === 'function',
    seededDefaultPreset: presets.some(p => p.id === 'default-tavern-preset'),
    cards: cards.length,
  }))
} finally {
  await ctx.fiber.dispose()
}
