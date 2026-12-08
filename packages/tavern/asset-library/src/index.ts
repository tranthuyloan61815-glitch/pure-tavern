/**
 * Pure Tavern Asset Library Cordis service (`ctx.tavernAssets`).
 *
 * The entry exports only what the Loader loads plus the `TavernAssetStore` service
 * definition other packages type against. Card parsing, JSONL, and preview helpers
 * stay internal: same-package tests import `../src/*.ts` directly, and cross-package
 * consumers use the `./types` subpath.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { TavernAssetStore } from './library-store.ts'

export type { TavernAssetStore } from './library-store.ts'
export type * from './types.ts'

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

/** Service schema the Loader resolves plugin config through. */
const ConfigSchema: z<Config, ResolvedConfig> = z.object({
  dataDir: z.string().default(''),
})

/**
 * Cordis Service exposing the local SillyTavern asset store (`cards`, `presets`,
 * `worldbooks`, `regex`, `themes`, `quickReplies`, `scripts`, `memories`, `cast`,
 * and `userProfile`).
 */
export class TavernAssetLibraryService extends Service {
  static Config = ConfigSchema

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

export default TavernAssetLibraryService
