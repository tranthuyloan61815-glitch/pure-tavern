// @vitest-environment jsdom
/** Pure Tavern keyboard shortcut registrations, handlers, reader-mode toggle, and HMR disposal. */
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ShortcutCommand, ShortcutContext } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { restorePersistedReaderMode, togglePersistedReaderMode } from '../src/client/boot-helpers.ts'
import { en } from '../src/client/locales.ts'
import { registerTavernShortcuts } from '../src/client/tavern-shortcuts.ts'

const EXPECTED_PROFILES = [
  'desktop:macos',
  'desktop:windows',
  'desktop:linux',
  'web:macos',
  'web:windows',
] as const

const BASE_CONTEXT: ShortcutContext = {
  region: 'page',
  modal: null,
  target: null,
}

const t = makeTranslate(en)
const contexts: Context[] = []

interface SidebarRightMockState {
  mounted: ReturnType<typeof createSnapshotStore<SessionId | undefined>>
  expanded: boolean
  activeTab: { readonly id: string; readonly kind: string } | undefined
  targetSessionId: SessionId | undefined
  hide: ReturnType<typeof vi.fn>
}

function createSidebarRightMock(): SidebarRightMockState {
  return {
    mounted: createSnapshotStore<SessionId | undefined>(undefined),
    expanded: false,
    activeTab: undefined,
    targetSessionId: undefined,
    hide: vi.fn(),
  }
}

function createHarness(withShortcuts: boolean) {
  const root = new Context()
  contexts.push(root)
  const sidebar = createSidebarRightMock()
  const registered = new Map<string, ShortcutCommand>()
  const disposeSpy = vi.fn()

  root.provide('sidebarRight', {
    mounted: sidebar.mounted,
    commandTarget: () => (sidebar.targetSessionId === undefined ? undefined : { sessionId: sidebar.targetSessionId }),
    active: () => sidebar.activeTab,
    isExpanded: () => sidebar.expanded,
    hide: sidebar.hide,
  } as never)

  if (withShortcuts) {
    root.provide('shortcuts', {
      register: (command: ShortcutCommand) => {
        registered.set(String(command.id), command)
        return () => {
          registered.delete(String(command.id))
          disposeSpy(String(command.id))
        }
      },
    } as never)
  }

  return { root, sidebar, registered, disposeSpy }
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  delete document.documentElement.dataset.tavernReaderMode
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('tavern-shortcuts', () => {
  it('is a safe no-op when the optional shortcuts service is absent', async () => {
    const { root, registered } = createHarness(false)
    const fiber = root.plugin((ctx) => {
      registerTavernShortcuts(ctx, {
        t,
        mvuTabKind: 'tavern-mvu',
        openMvu: vi.fn(),
        openStudio: vi.fn(),
        openNewGame: vi.fn(),
        openLibrary: vi.fn(),
      })
    })
    await fiber.await()
    expect(registered.size).toBe(0)
    await fiber.dispose()
  })

  it('registers all 5 commands across 5 profiles without web:linux and disposes cleanly on HMR', async () => {
    const { root, registered, disposeSpy } = createHarness(true)
    const fiber = root.plugin((ctx) => {
      registerTavernShortcuts(ctx, {
        t,
        mvuTabKind: 'tavern-mvu',
        openMvu: vi.fn(),
        openStudio: vi.fn(),
        openNewGame: vi.fn(),
        openLibrary: vi.fn(),
      })
    })
    await fiber.await()

    const expected: readonly (readonly [string, string, string])[] = [
      ['tavern.mvu.toggle', 'KeyM', en['shortcut.toggleMvu']],
      ['tavern.studio.open', 'KeyS', en['shortcut.openStudio']],
      ['tavern.newGame.open', 'KeyJ', en['shortcut.newGame']],
      ['tavern.readerMode.toggle', 'KeyE', en['shortcut.toggleReaderMode']],
      ['tavern.library.open', 'KeyL', en['shortcut.openLibrary']],
    ]

    expect(registered.size).toBe(5)
    for (const [id, code, label] of expected) {
      const cmd = registered.get(id)
      expect(cmd).toBeDefined()
      expect(cmd?.label()).toBe(label)
      expect(Object.keys(cmd?.defaults ?? {}).sort()).toEqual([...EXPECTED_PROFILES].sort())
      expect(cmd?.defaults['web:linux']).toBeUndefined()
      for (const profile of EXPECTED_PROFILES) {
        const expectedModifiers = id === 'tavern.newGame.open' && profile === 'web:macos'
          ? ['primary', 'alt', 'shift']
          : ['primary', 'alt']
        expect(cmd?.defaults[profile]).toEqual({ code, modifiers: expectedModifiers })
      }
      expect(cmd?.defaults['web:macos']).not.toEqual({ code: 'KeyJ', modifiers: ['primary', 'alt'] })
    }

    await fiber.dispose()
    expect(registered.size).toBe(0)
    expect(disposeSpy).toHaveBeenCalledTimes(5)
  })

  it('rolls back previously registered commands in reverse order when mid-batch registration throws', () => {
    const registered: string[] = []
    const disposed: string[] = []
    const failure = new Error('boom during shortcut registration')
    let effectCallback: (() => (() => void) | undefined) | undefined

    const fakeScoped = {
      shortcuts: {
        register: (command: ShortcutCommand) => {
          const id = String(command.id)
          if (registered.length === 3) throw failure
          registered.push(id)
          return () => {
            disposed.push(id)
          }
        },
      },
      effect: (fn: () => (() => void) | undefined) => {
        effectCallback = fn
      },
    }
    const fakeCtx = {
      sidebarRight: {
        mounted: createSnapshotStore<SessionId | undefined>(undefined),
        commandTarget: () => undefined,
        active: () => undefined,
        isExpanded: () => false,
        hide: vi.fn(),
      },
      inject: (_deps: readonly string[], callback: (scoped: typeof fakeScoped) => void) => {
        callback(fakeScoped)
      },
    }

    registerTavernShortcuts(fakeCtx as never, {
      t,
      mvuTabKind: 'tavern-mvu',
      openMvu: vi.fn(),
      openStudio: vi.fn(),
      openNewGame: vi.fn(),
      openLibrary: vi.fn(),
    })

    expect(() => effectCallback?.()).toThrow(failure)
    expect(registered).toEqual([
      'tavern.mvu.toggle',
      'tavern.studio.open',
      'tavern.newGame.open',
    ])
    expect(disposed).toEqual([
      'tavern.newGame.open',
      'tavern.studio.open',
      'tavern.mvu.toggle',
    ])
  })

  it('blocks session-scoped commands when no session is active and executes all 5 actions when available', async () => {
    const { root, sidebar, registered } = createHarness(true)
    const openMvu = vi.fn()
    const openStudio = vi.fn()
    const openNewGame = vi.fn()
    const openLibrary = vi.fn()

    const fiber = root.plugin((ctx) => {
      registerTavernShortcuts(ctx, {
        t,
        mvuTabKind: 'tavern-mvu',
        openMvu,
        openStudio,
        openNewGame,
        openLibrary,
      })
    })
    await fiber.await()

    const mvuCmd = registered.get('tavern.mvu.toggle')!
    const studioCmd = registered.get('tavern.studio.open')!
    const newGameCmd = registered.get('tavern.newGame.open')!
    const readerCmd = registered.get('tavern.readerMode.toggle')!
    const libraryCmd = registered.get('tavern.library.open')!

    expect(mvuCmd.resolve(BASE_CONTEXT)).toEqual({ status: 'blocked', reason: en['shortcut.noSession'] })
    expect(studioCmd.resolve(BASE_CONTEXT)).toEqual({ status: 'blocked', reason: en['shortcut.noSession'] })

    const sid = 'sess-active' as SessionId
    sidebar.mounted.set(sid)

    const mvuOpenRes = mvuCmd.resolve(BASE_CONTEXT)
    expect(mvuOpenRes.status).toBe('handled')
    if (mvuOpenRes.status === 'handled') mvuOpenRes.run()
    expect(openMvu).toHaveBeenCalledWith(sid)

    sidebar.expanded = true
    sidebar.activeTab = { id: 'tab-mvu-1', kind: 'tavern-mvu' }
    const mvuHideRes = mvuCmd.resolve(BASE_CONTEXT)
    expect(mvuHideRes.status).toBe('handled')
    if (mvuHideRes.status === 'handled') mvuHideRes.run()
    expect(sidebar.hide).toHaveBeenCalledWith('tab-mvu-1')

    const studioRes = studioCmd.resolve(BASE_CONTEXT)
    expect(studioRes.status).toBe('handled')
    if (studioRes.status === 'handled') studioRes.run()
    expect(openStudio).toHaveBeenCalledWith(sid)

    const newGameRes = newGameCmd.resolve(BASE_CONTEXT)
    expect(newGameRes.status).toBe('handled')
    if (newGameRes.status === 'handled') newGameRes.run()
    expect(openNewGame).toHaveBeenCalledTimes(1)

    const libraryRes = libraryCmd.resolve(BASE_CONTEXT)
    expect(libraryRes.status).toBe('handled')
    if (libraryRes.status === 'handled') libraryRes.run()
    expect(openLibrary).toHaveBeenCalledTimes(1)

    const readerOnRes = readerCmd.resolve(BASE_CONTEXT)
    expect(readerOnRes.status).toBe('handled')
    if (readerOnRes.status === 'handled') readerOnRes.run()
    expect(document.documentElement.dataset.tavernReaderMode).toBe('novel')
    expect(localStorage.getItem('dsh:tavern:reader-mode')).toBe('novel')

    if (readerOnRes.status === 'handled') readerOnRes.run()
    expect(document.documentElement.dataset.tavernReaderMode).toBeUndefined()
    expect(localStorage.getItem('dsh:tavern:reader-mode')).toBe('off')
  })

  it('persists and restores Novel Reader Mode via togglePersistedReaderMode', () => {
    expect(togglePersistedReaderMode()).toBe(true)
    expect(document.documentElement.dataset.tavernReaderMode).toBe('novel')
    expect(localStorage.getItem('dsh:tavern:reader-mode')).toBe('novel')

    delete document.documentElement.dataset.tavernReaderMode
    restorePersistedReaderMode()
    expect(document.documentElement.dataset.tavernReaderMode).toBe('novel')

    expect(togglePersistedReaderMode()).toBe(false)
    expect(document.documentElement.dataset.tavernReaderMode).toBeUndefined()
    expect(localStorage.getItem('dsh:tavern:reader-mode')).toBe('off')
  })
})
