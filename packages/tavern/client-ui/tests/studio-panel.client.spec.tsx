// @vitest-environment jsdom
/**
 * The studio panel's own branches: the navigation params it reads, the stale
 * reload guard, the roving-tabindex keyboard navigation, the status and error
 * lines, and the five sub-tabs it switches between.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import {
  allowAllAccess,
  contextMenuHook,
  makeTranslate,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PaneId, TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { TavernStudioPanel } from '../src/client/TavernStudioPanel.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

/** A hook a studio slot never calls, so reaching it is a test defect. */
const unusedHook = (): never => { throw new Error('unused slot runtime hook') }

/** The session-scoped slot props the panel receives. */
const standardSession = {
  useSession: unusedHook,
  useProjection: unusedHook,
  useConversation: unusedHook,
  useInput: unusedHook,
  useChat: unusedHook,
  useTrajectory: unusedHook,
  usePanelInfo: unusedHook,
  useSessions: ((selector: (state: { ids: readonly SessionId[]; byId: Record<string, unknown>; phase: string }) => unknown) =>
    selector({ ids: [], byId: {}, phase: 'ready' })) as never,
  useSessionStatus: unusedHook,
  useSessionRetainInfo: unusedHook,
  useResource: unusedHook,
  useWorkspaces: unusedHook,
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
  inputActions: {
    insertQuote: () => false,
    captureInsertion: unusedHook,
    insertText: unusedHook,
    setDraft: unusedHook,
    persistDraft: unusedHook,
    addAttachments: unusedHook,
    removeAttachment: unusedHook,
    pruneAttachments: unusedHook,
    submit: unusedHook,
  },
} as Omit<GlobalStandardProps & SessionStandardProps, 'sessionId'>

/** Tab info whose navigation params a test controls. */
function tabInfo(params: unknown): SidebarRightTabInfo {
  return {
    sidebar: { expanded: true, fullscreen: false },
    panel: { id: 'pane-1' as PaneId, isFloating: false },
    tab: {
      id: 'tab-studio' as TabId,
      kind: 'tavern-studio',
      contentId: 'tavern-studio',
      title: 'Studio',
      visible: true,
      signal: new AbortController().signal,
      // The panel guards every shape, so the tests pass values the declared
      // navigation params do not admit.
      navigation: { address: 'tavern-studio', params: params as never, revision: 0 },
      actions: { bindCommands: () => () => {}, openResource: () => {}, openTab: () => {}, close: () => {} },
    },
  }
}

/** The ten reload routes and the field each answers. */
const RELOAD_ROUTES: Array<[string, string]> = [
  ['/cards', 'cards'],
  ['/presets', 'presets'],
  ['/worldbooks', 'books'],
  ['/regex', 'rules'],
  ['/scripts', 'scripts'],
  ['/memories', 'memories'],
  ['/cast', 'cast'],
  ['/profile', 'profile'],
  ['/themes', 'themes'],
  ['/quick-replies', 'quickReplies'],
]

/** Stub `fetch` so every reload route answers an empty list. */
function stubReload(overrides: Record<string, unknown> = {}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString()
    for (const [segment, field] of RELOAD_ROUTES) {
      if (url.includes(segment)) {
        const value = overrides[field] ?? (field === 'profile'
          ? { draftText: '', confirmedText: '', defaultEnabledNewGames: false, rawAnswers: [], version: 0, updatedAt: 0 }
          : [])
        return Promise.resolve(new Response(JSON.stringify({ [field]: value }), { status: 200 }))
      }
    }
    return Promise.resolve(new Response('{}', { status: 200 }))
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** Render the panel with the given navigation params. */
function renderPanel(options: {
  readonly params?: unknown
  readonly sessionId?: SessionId
  readonly onQuickRepliesChanged?: (items: readonly unknown[]) => void
  readonly onAssetsChanged?: () => Promise<void> | void
} = {}) {
  const info = tabInfo(options.params)
  return render(
    <TavernStudioPanel
      {...standardSession}
      useTabInfo={() => info}
      sessionId={options.sessionId ?? ('sess-studio' as SessionId)}
      sessions={{}}
      {...(options.onQuickRepliesChanged === undefined ? {} : { onQuickRepliesChanged: options.onQuickRepliesChanged })}
      {...(options.onAssetsChanged === undefined ? {} : { onAssetsChanged: options.onAssetsChanged })}
      t={t}
    />,
  )
}

/** The tab button for one sub-tab. */
function tabButton(container: HTMLElement, key: string): HTMLButtonElement {
  const found = container.querySelector(`#tavern-studio-tab-${key}`)
  if (found === null) throw new Error(`no tab ${key}`)
  return found as HTMLButtonElement
}

describe('navigation params', () => {
  it('ignores params that are not an object', async () => {
    stubReload()
    const view = renderPanel({ params: null })
    await waitFor(() => { expect(view.container.textContent).toContain('角色卡') })
    // The default sub-tab is the card library.
    expect(tabButton(view.container, 'cards').getAttribute('aria-selected')).toBe('true')
  })

  it('ignores a non-string session id and a non-string tab', async () => {
    const fetchMock = stubReload()
    const view = renderPanel({ params: { sessionId: 7, tab: 7 } })
    await waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
    // The injected session id is used, and the default sub-tab stays.
    expect(tabButton(view.container, 'cards').getAttribute('aria-selected')).toBe('true')
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/sessions/7/'))).toBe(false)
  })

  it('ignores a tab that is not one of the five', async () => {
    stubReload()
    const view = renderPanel({ params: { tab: 'unknown' } })
    await waitFor(() => { expect(view.container.textContent).toContain('角色卡') })
    expect(tabButton(view.container, 'cards').getAttribute('aria-selected')).toBe('true')
  })

  it('opens the sub-tab the params name', async () => {
    stubReload()
    const view = renderPanel({ params: { tab: 'story' } })
    await waitFor(() => { expect(tabButton(view.container, 'story')).toBeDefined() })
    expect(tabButton(view.container, 'story').getAttribute('aria-selected')).toBe('true')
  })

  it('reads a session id from the params and scopes the reload to it', async () => {
    const fetchMock = stubReload()
    renderPanel({ params: { sessionId: 'sess-from-nav' } })
    await waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/sessions/sess-from-nav/'))).toBe(true)
  })

  it('follows a later params change to another sub-tab', async () => {
    stubReload()
    const first = tabInfo({ tab: 'cards' })
    const view = render(
      <TavernStudioPanel
        {...standardSession}
        useTabInfo={() => first}
        sessionId={'sess-studio' as SessionId}
        sessions={{}}
        t={t}
      />,
    )
    await waitFor(() => { expect(tabButton(view.container, 'cards')).toBeDefined() })

    const second = tabInfo({ tab: 'world' })
    await act(async () => {
      view.rerender(
        <TavernStudioPanel
          {...standardSession}
          useTabInfo={() => second}
          sessionId={'sess-studio' as SessionId}
          sessions={{}}
          t={t}
        />,
      )
    })
    expect(tabButton(view.container, 'world').getAttribute('aria-selected')).toBe('true')
  })
})

describe('reload guard', () => {
  it('notifies the host of the quick replies and the asset change', async () => {
    stubReload({ quickReplies: [{ id: 'q1', label: '按钮', message: 'm', order: 0 }] })
    const onQuickRepliesChanged = vi.fn()
    const onAssetsChanged = vi.fn()
    renderPanel({ onQuickRepliesChanged, onAssetsChanged })
    await waitFor(() => { expect(onQuickRepliesChanged).toHaveBeenCalled() })
    expect(onQuickRepliesChanged.mock.calls[0]![0]).toHaveLength(1)
    expect(onAssetsChanged).toHaveBeenCalled()
  })

  it('drops a response that a later reload superseded', async () => {
    let resolveFirst: (value: Response) => void = () => {}
    let call = 0
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString()
      call += 1
      // The first cards request stays pending until the second reload starts.
      if (url.includes('/cards') && call <= 10) {
        return new Promise<Response>((resolve) => { resolveFirst = resolve })
      }
      for (const [segment, field] of RELOAD_ROUTES) {
        if (url.includes(segment)) {
          const value = field === 'profile'
            ? { draftText: '', confirmedText: '', defaultEnabledNewGames: false, rawAnswers: [], version: 0, updatedAt: 0 }
            : []
          return Promise.resolve(new Response(JSON.stringify({ [field]: value }), { status: 200 }))
        }
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const info = tabInfo(undefined)
    const view = render(
      <TavernStudioPanel
        {...standardSession}
        useTabInfo={() => info}
        sessionId={'sess-a' as SessionId}
        sessions={{}}
        t={t}
      />,
    )
    // Switching sessions starts a second reload that supersedes the first.
    await act(async () => {
      view.rerender(
        <TavernStudioPanel
          {...standardSession}
          useTabInfo={() => info}
          sessionId={'sess-b' as SessionId}
          sessions={{}}
          t={t}
        />,
      )
    })
    // The stale first response lands after the switch and must be dropped.
    await act(async () => {
      resolveFirst(new Response(JSON.stringify({ cards: [{ cardId: 'stale', name: '过期' }] }), { status: 200 }))
      await Promise.resolve()
    })
    expect(view.container.textContent).not.toContain('过期')
  })

  it('drops an error that a later reload superseded', async () => {
    let rejectFirst: (reason: unknown) => void = () => {}
    let call = 0
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString()
      call += 1
      // The first cards request stays pending until the second reload starts.
      if (url.includes('/cards') && call <= 10) {
        return new Promise<Response>((_resolve, reject) => { rejectFirst = reject })
      }
      for (const [segment, field] of RELOAD_ROUTES) {
        if (url.includes(segment)) {
          const value = field === 'profile'
            ? { draftText: '', confirmedText: '', defaultEnabledNewGames: false, rawAnswers: [], version: 0, updatedAt: 0 }
            : []
          return Promise.resolve(new Response(JSON.stringify({ [field]: value }), { status: 200 }))
        }
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const info = tabInfo(undefined)
    const view = render(
      <TavernStudioPanel
        {...standardSession}
        useTabInfo={() => info}
        sessionId={'sess-a' as SessionId}
        sessions={{}}
        t={t}
      />,
    )
    await act(async () => {
      view.rerender(
        <TavernStudioPanel
          {...standardSession}
          useTabInfo={() => info}
          sessionId={'sess-b' as SessionId}
          sessions={{}}
          t={t}
        />,
      )
    })
    // The stale first request rejects after the switch and must be dropped.
    await act(async () => {
      rejectFirst(new Error('过期的失败'))
      await Promise.resolve()
    })
    expect(view.container.textContent).not.toContain('过期的失败')
  })

  it('reports a failed reload through the error line', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"error":"加载失败"}', { status: 500 }))))
    const view = renderPanel()
    await waitFor(() => { expect(view.container.textContent).toContain('加载失败') })
  })

  it('reports a reload rejection that is not an Error', async () => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the panel's `String(error)` arm needs a non-Error rejection
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject('裸加载错误')))
    const view = renderPanel()
    await waitFor(() => { expect(view.container.textContent).toContain('裸加载错误') })
  })
})

describe('tab list', () => {
  it('renders five tabs with a roving tabindex', async () => {
    stubReload()
    const view = renderPanel()
    await waitFor(() => { expect(tabButton(view.container, 'cards')).toBeDefined() })
    const tabs = Array.from(view.container.querySelectorAll('[role="tab"]'))
    expect(tabs).toHaveLength(5)
    // Only the selected tab is a tab stop and points at its panel.
    expect(tabButton(view.container, 'cards').getAttribute('tabindex')).toBe('0')
    expect(tabButton(view.container, 'cards').getAttribute('aria-controls')).toBe('tavern-studio-panel-cards')
    expect(tabButton(view.container, 'presets').getAttribute('tabindex')).toBe('-1')
    expect(tabButton(view.container, 'presets').getAttribute('aria-controls')).toBeNull()
  })

  it('switches sub-tabs on click', async () => {
    stubReload()
    const view = renderPanel()
    await waitFor(() => { expect(tabButton(view.container, 'cards')).toBeDefined() })
    await act(async () => {
      fireEvent.click(tabButton(view.container, 'presets'))
    })
    expect(tabButton(view.container, 'presets').getAttribute('aria-selected')).toBe('true')
    expect(view.container.querySelector('#tavern-studio-panel-presets')).not.toBeNull()
  })

  it('moves right and left with the arrow keys and wraps', async () => {
    stubReload()
    const view = renderPanel()
    await waitFor(() => { expect(tabButton(view.container, 'cards')).toBeDefined() })

    await act(async () => {
      fireEvent.keyDown(tabButton(view.container, 'cards'), { key: 'ArrowRight' })
    })
    expect(tabButton(view.container, 'presets').getAttribute('aria-selected')).toBe('true')

    await act(async () => {
      fireEvent.keyDown(tabButton(view.container, 'presets'), { key: 'ArrowLeft' })
    })
    expect(tabButton(view.container, 'cards').getAttribute('aria-selected')).toBe('true')

    // Left from the first tab wraps to the last.
    await act(async () => {
      fireEvent.keyDown(tabButton(view.container, 'cards'), { key: 'ArrowLeft' })
    })
    expect(tabButton(view.container, 'profile').getAttribute('aria-selected')).toBe('true')

    // Right from the last tab wraps to the first.
    await act(async () => {
      fireEvent.keyDown(tabButton(view.container, 'profile'), { key: 'ArrowRight' })
    })
    expect(tabButton(view.container, 'cards').getAttribute('aria-selected')).toBe('true')
  })

  it('ignores a key that is not an arrow', async () => {
    stubReload()
    const view = renderPanel()
    await waitFor(() => { expect(tabButton(view.container, 'cards')).toBeDefined() })
    await act(async () => {
      fireEvent.keyDown(tabButton(view.container, 'cards'), { key: 'Enter' })
    })
    expect(tabButton(view.container, 'cards').getAttribute('aria-selected')).toBe('true')
  })

  it('shows a status line a sub-tab reports', async () => {
    stubReload()
    const view = renderPanel()
    await waitFor(() => { expect(tabButton(view.container, 'cards')).toBeDefined() })
    // The preset tab reports its save through the panel's status line.
    await act(async () => {
      fireEvent.click(tabButton(view.container, 'presets'))
    })
    const nameInput = view.container.querySelector('input[aria-label="预设名称"]') as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: '新预设' } })
    await act(async () => {
      fireEvent.click(Array.from(view.container.querySelectorAll('button'))
        .find(b => b.textContent?.includes('保存预设'))!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('预设已保存') })
  })

  it('renders each sub-tab panel', async () => {
    stubReload()
    const view = renderPanel()
    await waitFor(() => { expect(tabButton(view.container, 'cards')).toBeDefined() })

    for (const key of ['cards', 'presets', 'world', 'story', 'profile']) {
      await act(async () => {
        fireEvent.click(tabButton(view.container, key))
      })
      expect(view.container.querySelector(`#tavern-studio-panel-${key}`), key).not.toBeNull()
    }
  })
})
