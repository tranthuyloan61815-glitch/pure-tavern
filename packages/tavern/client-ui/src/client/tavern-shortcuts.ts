/** Optional keyboard shortcut registrations for Pure Tavern actions. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { ShortcutBinding, ShortcutCommand, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { togglePersistedReaderMode } from './boot-helpers.ts'
import type { TAVERN_UI_NS } from './locales.ts'

/** Handlers and localized copy needed to bind Pure Tavern shortcuts. */
export interface TavernShortcutsOptions {
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly mvuTabKind: string
  readonly openMvu: (sessionId: SessionId) => void
  readonly openStudio: (sessionId: SessionId) => void
  readonly openNewGame: () => void
  readonly openLibrary: () => void
  readonly toggleReaderMode?: () => void
}

const SHORTCUT_REGIONS: ShortcutCommand['regions'] = ['page', 'editable', 'terminal']

/** Build non-conflicting default bindings across Desktop and Web profiles (omitting web:linux). */
function buildDefaults(
  code: string,
  overrides?: Partial<Record<keyof NonNullable<ShortcutCommand['defaults']>, ShortcutBinding>>,
): ShortcutCommand['defaults'] {
  const binding: ShortcutBinding = { code, modifiers: ['primary', 'alt'] }
  return {
    'desktop:macos': binding,
    'desktop:windows': binding,
    'desktop:linux': binding,
    'web:macos': binding,
    'web:windows': binding,
    ...overrides,
  }
}

/**
 * Register the 5 Pure Tavern keyboard shortcuts whenever the optional `shortcuts` service is present.
 * @param ctx - client plugin context owning `sidebarRight`.
 * @param options - action callbacks and localized label binder.
 */
export function registerTavernShortcuts(ctx: ClientContext, options: TavernShortcutsOptions): void {
  const { t, mvuTabKind, openMvu, openStudio, openNewGame, openLibrary } = options
  const toggleReaderMode = options.toggleReaderMode ?? (() => { togglePersistedReaderMode() })

  const resolveSessionId = (element: Element | null): SessionId | undefined => {
    const target = ctx.sidebarRight.commandTarget(element)
    if (target !== undefined) return target.sessionId
    return ctx.sidebarRight.mounted.getSnapshot()
  }

  const toggleMvu = (sessionId: SessionId): void => {
    const activeTab = ctx.sidebarRight.active()
    if (ctx.sidebarRight.isExpanded() && activeTab?.kind === mvuTabKind) {
      ctx.sidebarRight.hide(activeTab.id)
    } else {
      openMvu(sessionId)
    }
  }

  ctx.inject(['shortcuts'], (scoped) => {
    scoped.effect(() => {
      const commands: readonly ShortcutCommand[] = [
        {
          id: 'tavern.mvu.toggle' as ShortcutCommandId,
          label: () => t('shortcut.toggleMvu'),
          aliases: ['mvu', 'status hud', 'tavern status'],
          defaults: buildDefaults('KeyM'),
          regions: SHORTCUT_REGIONS,
          modals: [],
          resolve: ({ target }) => {
            const sessionId = resolveSessionId(target)
            if (sessionId === undefined) return { status: 'blocked', reason: t('shortcut.noSession') }
            return { status: 'handled', run: () => { toggleMvu(sessionId) } }
          },
        },
        {
          id: 'tavern.studio.open' as ShortcutCommandId,
          label: () => t('shortcut.openStudio'),
          aliases: ['studio', 'tavern studio', 'assets'],
          defaults: buildDefaults('KeyS'),
          regions: SHORTCUT_REGIONS,
          modals: [],
          resolve: ({ target }) => {
            const sessionId = resolveSessionId(target)
            if (sessionId === undefined) return { status: 'blocked', reason: t('shortcut.noSession') }
            return { status: 'handled', run: () => { openStudio(sessionId) } }
          },
        },
        {
          id: 'tavern.newGame.open' as ShortcutCommandId,
          label: () => t('shortcut.newGame'),
          aliases: ['new game', 'tavern new game'],
          // Avoid Cmd+Option+J on macOS browsers where it opens the JS Console.
          defaults: buildDefaults('KeyJ', {
            'web:macos': { code: 'KeyJ', modifiers: ['primary', 'alt', 'shift'] },
          }),
          regions: SHORTCUT_REGIONS,
          modals: [],
          resolve: () => ({ status: 'handled', run: openNewGame }),
        },
        {
          id: 'tavern.readerMode.toggle' as ShortcutCommandId,
          label: () => t('shortcut.toggleReaderMode'),
          aliases: ['reader mode', 'novel mode'],
          defaults: buildDefaults('KeyE'),
          regions: SHORTCUT_REGIONS,
          modals: [],
          resolve: () => ({ status: 'handled', run: toggleReaderMode }),
        },
        {
          id: 'tavern.library.open' as ShortcutCommandId,
          label: () => t('shortcut.openLibrary'),
          aliases: ['library', 'scenarios', 'tavern library'],
          defaults: buildDefaults('KeyL'),
          regions: SHORTCUT_REGIONS,
          modals: [],
          resolve: () => ({ status: 'handled', run: openLibrary }),
        },
      ]
      const disposers: (() => void)[] = []
      const disposeAll = (): void => {
        while (disposers.length > 0) {
          disposers.pop()?.()
        }
      }
      try {
        for (const command of commands) {
          disposers.push(scoped.shortcuts.register(command))
        }
      } catch (error) {
        disposeAll()
        throw error
      }
      return disposeAll
    }, 'tavern-client-ui: shortcuts')
  })
}
