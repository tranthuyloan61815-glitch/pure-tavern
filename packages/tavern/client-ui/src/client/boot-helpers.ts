import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernBackgroundModelOption } from './TavernMvuPanel.tsx'

/** The minimal model-directory face this plugin reads; ui-model-selection owns it. */
interface ModelDirectoryFace {
  readonly directoryFor: (sessionId: SessionId) => {
    readonly load: () => Promise<{
      readonly groups: readonly {
        readonly id: string
        readonly name?: string | undefined
        readonly models: readonly { readonly id: string; readonly name?: string | undefined }[]
      }[]
    }>
  }
}

/**
 * List the model routes a session may assign to background settlement.
 * @param ctx - client root context.
 * @param sessionId - session whose model directory is read.
 * @returns selectable routes; empty when the model directory is unavailable.
 */
export async function listBackgroundModelRoutes(ctx: ClientContext, sessionId: SessionId): Promise<TavernBackgroundModelOption[]> {
  const directories = ctx.get('modelDirectories') as ModelDirectoryFace | undefined
  if (directories === undefined) return []
  try {
    const state = await directories.directoryFor(sessionId).load()
    return state.groups.flatMap(group => group.models.map(model => ({
      provider: group.id,
      model: model.id,
      label: `${group.name ?? group.id} / ${model.name ?? model.id}`,
    })))
  } catch {
    return []
  }
}

const READER_MODE_STORAGE_KEY = 'dsh:tavern:reader-mode'

/** Restore the persisted Novel Reader Mode attribute before the first chat paint. */
export function restorePersistedReaderMode(): void {
  if (typeof document === 'undefined' || typeof localStorage === 'undefined') return
  try {
    if (localStorage.getItem(READER_MODE_STORAGE_KEY) === 'novel') {
      document.documentElement.dataset.tavernReaderMode = 'novel'
    }
  } catch {
    // Ignore storage restrictions in private browsing or sandboxed iframes.
  }
}

/**
 * Toggle Novel Reader Mode on the document root and persist the preference.
 * @returns `true` when Novel Reader Mode is active after toggling, `false` otherwise.
 */
export function togglePersistedReaderMode(): boolean {
  if (typeof document === 'undefined') return false
  const nextEnabled = document.documentElement.dataset.tavernReaderMode !== 'novel'
  if (nextEnabled) {
    document.documentElement.dataset.tavernReaderMode = 'novel'
  } else {
    delete document.documentElement.dataset.tavernReaderMode
  }
  if (typeof localStorage !== 'undefined') {
    try {
      if (nextEnabled) localStorage.setItem(READER_MODE_STORAGE_KEY, 'novel')
      else localStorage.removeItem(READER_MODE_STORAGE_KEY)
    } catch {
      // Ignore storage restrictions in private browsing or sandboxed iframes.
    }
  }
  return nextEnabled
}
