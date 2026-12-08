/**
 * Pure Tavern Asset Library Cordis service (`ctx.tavernAssets`) and re-exports.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { TavernAssetStore } from './library-store.ts'

export * from './types.ts'
export * from './card-parser.ts'
export * from './jsonl.ts'
export {
  TavernAssetStore,
  createBuiltinDefaultPreset,
  createBuiltinDefaultTheme,
} from './library-store.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Pure Tavern local asset repository service. */
    tavernAssets: TavernAssetLibraryService
  }
}

/** Configuration for the Tavern Asset Library plugin. */
export interface Config {
  /** Override base storage directory (defaults to `~/.dsh/tavern-assets`). */
  dataDir?: string
}

/** Resolved configuration after schemastery defaults. */
type ResolvedConfig = Config & { dataDir: string }

/** Service schema exported at plugin top level for Loader config resolution. */
export const Config: z<Config, ResolvedConfig> = z.object({
  dataDir: z.string().default(''),
})

/**
 * Cordis Service exposing the local SillyTavern asset store (`cards`, `presets`,
 * `worldbooks`, `regex`, `themes`, `quickReplies`, `scripts`, `memories`, `cast`,
 * and `userProfile`).
 */
export class TavernAssetLibraryService extends Service {
  static Config = Config

  readonly store: TavernAssetStore

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'tavernAssets')
    const dir = config.dataDir && config.dataDir.trim() !== ''
      ? config.dataDir
      : join(homedir(), '.dsh', 'tavern-assets')
    this.store = new TavernAssetStore(dir)
  }

  async [Service.init](): Promise<void> {
    await this.store.ensureReady()
  }
}

/** Default plugin entry for Loader mounting `@deepseek-ai/dsh-tavern-asset-library`. */
export const name = 'tavern-asset-library'

/**
 * Mount the Pure Tavern Asset Library service onto `ctx`.
 * @param ctx - Host Cordis context.
 * @param config - Plugin configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  ctx.plugin(TavernAssetLibraryService, config)
}

export default TavernAssetLibraryService
