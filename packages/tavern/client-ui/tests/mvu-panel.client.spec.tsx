// @vitest-environment jsdom
/**
 * The player-facing status and MVU panel: the session it reads, the settings
 * toggles, the guides, the posture, the variable tree and its settlement, the
 * script progress, the story export, and the developer tools.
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
import type { TavernSessionGuideItem } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { TavernMvuPanel } from '../src/client/TavernMvuPanel.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)
const sessionId = 'sess-mvu' as SessionId

/** A hook a panel slot never calls, so reaching it is a test defect. */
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
      id: 'tab-1' as TabId,
      kind: 'tavern-mvu',
      contentId: 'tavern-mvu',
      title: 'MVU',
      visible: true,
      signal: new AbortController().signal,
      navigation: { address: 'tavern-mvu', params: params as never, revision: 0 },
      actions: { bindCommands: () => () => {}, openResource: () => {}, openTab: () => {}, close: () => {} },
    },
  }
}

/** A fetch stub whose calls carry the request init a test asserts on. */
type FetchCall = readonly [string | URL | Request, RequestInit | undefined]

/** Stub `fetch` with a response and return the recorded calls. */
function stubFetch(respond: (url: string, init?: RequestInit) => Promise<Response>):
  ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } } {
  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) =>
    respond(input instanceof Request ? input.url : input.toString(), init))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock as ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } }
}

/** A rejection whose reason is not an Error, for a handler's `String(error)` arm. */
function rejectBare(reason: string): Promise<never> {
  // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the panel's `String(error)` arm needs a non-Error rejection
  return Promise.reject(reason)
}

/** One settings object. */
function settings(overrides: Record<string, unknown> = {}) {
  return {
    autoCandidates: true,
    mvuInjectMode: 'summary',
    promptMode: 'full',
    injectWorldInfo: true,
    injectPreset: true,
    injectPosture: true,
    injectGuides: true,
    ...overrides,
  }
}

/** The default answers every reload route returns. */
const DEFAULTS = {
  mvu: { variables: { hero: { hp: 85 } }, summary: '' },
  background: { settings: settings(), statuses: {}, posture: null },
  guides: [] as TavernSessionGuideItem[],
  name: '旅行者',
  scripts: [] as unknown[],
}

/** Stub every reload route with the given overrides. */
function stubReload(overrides: {
  readonly mvu?: unknown
  readonly background?: unknown
  readonly guides?: unknown
  readonly name?: unknown
  readonly scripts?: unknown
  readonly mvuStatus?: number
} = {}): ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } } {
  return stubFetch((url) => {
    if (url.endsWith('/mvu')) {
      if (overrides.mvuStatus !== undefined) {
        return Promise.resolve(new Response('{"error":"读取失败"}', { status: overrides.mvuStatus }))
      }
      return Promise.resolve(new Response(JSON.stringify(overrides.mvu ?? DEFAULTS.mvu), { status: 200 }))
    }
    if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(overrides.background ?? DEFAULTS.background), { status: 200 }))
    if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: overrides.guides ?? DEFAULTS.guides }), { status: 200 }))
    if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: overrides.name ?? DEFAULTS.name }), { status: 200 }))
    if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: overrides.scripts ?? DEFAULTS.scripts }), { status: 200 }))
    return Promise.resolve(new Response('{}', { status: 200 }))
  })
}

/** Render the panel with recording callbacks. */
function renderPanel(options: {
  readonly params?: unknown
  readonly onDebugSession?: (id: SessionId, floor?: number) => void
  readonly onOpenStudio?: (id: SessionId, tab: 'cards' | 'world', resourceId?: string) => void
  readonly listBackgroundModels?: () => Promise<readonly { provider: string; model: string; label: string }[]>
} = {}) {
  const info = tabInfo(options.params)
  const view = render(
    <TavernMvuPanel
      {...standardSession}
      useTabInfo={() => info}
      sessionId={sessionId}
      {...(options.onDebugSession === undefined ? {} : { onDebugSession: options.onDebugSession })}
      {...(options.onOpenStudio === undefined ? {} : { onOpenStudio: options.onOpenStudio })}
      {...(options.listBackgroundModels === undefined ? {} : { listBackgroundModels: options.listBackgroundModels })}
      t={t}
    />,
  )
  return { ...view, info }
}

/** Re-render the panel with a different navigation target or injected session. */
function rerenderPanel(
  view: ReturnType<typeof renderPanel>,
  info: SidebarRightTabInfo,
  nextSessionId: SessionId = sessionId,
): void {
  view.rerender(
    <TavernMvuPanel
      {...standardSession}
      useTabInfo={() => info}
      sessionId={nextSessionId}
      t={t}
    />,
  )
}

/** The button whose text contains a label. */
function buttonWith(container: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(label))
  if (found === undefined) throw new Error(`no button containing ${label}`)
  return found
}

/** Wait until the first reload has painted its options and released its controls. */
async function settled(container: HTMLElement): Promise<void> {
  await waitFor(() => {
    expect(container.textContent).toContain('本局称呼与开关')
    // The refresh button disables while a reload runs, so waiting for it to
    // enable is what tells the reload finished.
    expect(buttonWith(container, '刷新状态').disabled).toBe(false)
  })
}

describe('session resolution', () => {
  it('reads the session named in the navigation params', async () => {
    const fetchMock = stubReload()
    const view = renderPanel({ params: { sessionId: 'sess-from-nav' } })
    await settled(view.container)
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/sessions/sess-from-nav/mvu'))).toBe(true)
  })

  it('falls back to the injected session for params that name none', async () => {
    const fetchMock = stubReload()
    const view = renderPanel({ params: { other: 'x' } })
    await settled(view.container)
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/sessions/sess-mvu/mvu'))).toBe(true)
  })

  it('falls back for params that are not an object', async () => {
    const fetchMock = stubReload()
    const view = renderPanel({ params: null })
    await settled(view.container)
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/sessions/sess-mvu/mvu'))).toBe(true)
  })

  it('falls back when the param is not a string', async () => {
    const fetchMock = stubReload()
    const view = renderPanel({ params: { sessionId: 7 } })
    await settled(view.container)
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/sessions/sess-mvu/mvu'))).toBe(true)
  })
})

describe('reload', () => {
  it('reports a failed read through the error line', async () => {
    stubReload({ mvuStatus: 500 })
    const view = renderPanel()
    await waitFor(() => { expect(view.container.textContent).toContain('读取失败') })
  })

  it('reports a read rejection that is not an Error', async () => {
    vi.stubGlobal('fetch', vi.fn(() => rejectBare('裸读取错误')))
    const view = renderPanel()
    await waitFor(() => { expect(view.container.textContent).toContain('裸读取错误') })
  })

  it('keeps the panel usable when the background read fails', async () => {
    stubFetch((url) => {
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response('{"error":"后台失败"}', { status: 500 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    // A failed background read leaves the settings block absent and no error.
    expect(view.container.textContent).not.toContain('后台失败')
    expect(view.container.textContent).not.toContain('每轮自动生成行动候选项')
  })

  it('keeps the panel usable when the guides, name, and scripts reads fail', async () => {
    stubFetch((url) => {
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response('{"error":"x"}', { status: 500 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response('{"error":"x"}', { status: 500 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response('{"error":"x"}', { status: 500 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    expect((view.container.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('旅行者')
  })

  it('ignores a background answer that carries no settings', async () => {
    stubReload({ background: { statuses: {}, posture: null } })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).not.toContain('每轮自动生成行动候选项')
  })

  it('falls back to the default name for an empty stored name', async () => {
    stubReload({ name: '' })
    const view = renderPanel()
    await settled(view.container)
    expect((view.container.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('旅行者')
  })

  it('shows the stored player name', async () => {
    stubReload({ name: '林见深' })
    const view = renderPanel()
    await settled(view.container)
    expect((view.container.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('林见深')
  })

  it('drops a response that arrives after the panel unmounted', async () => {
    let resolveFirst: (value: Response) => void = () => {}
    stubFetch(() => new Promise<Response>((resolve) => { resolveFirst = resolve }))
    const view = renderPanel()
    view.unmount()

    // The response lands after unmount and must not touch state.
    await act(async () => {
      resolveFirst(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain('$.hero.hp')
  })

  it('drops a rejection that a newer session superseded', async () => {
    let rejectFirst: (reason: unknown) => void = () => {}
    let first = true
    stubFetch((url) => {
      if (url.endsWith('/mvu')) {
        if (first) {
          first = false
          return new Promise<Response>((_resolve, reject) => { rejectFirst = reject })
        }
        return Promise.resolve(new Response(JSON.stringify({ variables: { hero: { hp: 9 } }, summary: '' }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })

    const view = renderPanel({ params: { sessionId: 'sess-a' } })
    await act(async () => {
      rerenderPanel(view, tabInfo({ sessionId: 'sess-b' }))
    })
    await waitFor(() => { expect(view.container.textContent).toContain('$.hero.hp') })

    // The first session's rejection lands after the switch and is dropped.
    await act(async () => {
      rejectFirst(new Error('过期的失败'))
      await Promise.resolve()
    })
    expect(view.container.textContent).not.toContain('过期的失败')
  })

  it('drops a response that a newer session superseded', async () => {
    let resolveFirst: (value: Response) => void = () => {}
    let first = true
    stubFetch((url) => {
      if (url.endsWith('/mvu')) {
        if (first) {
          first = false
          return new Promise<Response>((resolve) => { resolveFirst = resolve })
        }
        return Promise.resolve(new Response(JSON.stringify({ variables: { hero: { hp: 9 } }, summary: '' }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })

    const view = renderPanel({ params: { sessionId: 'sess-a' } })
    await act(async () => {
      rerenderPanel(view, tabInfo({ sessionId: 'sess-b' }))
    })
    await waitFor(() => { expect(view.container.textContent).toContain('9') })

    // The first session's response lands after the switch and is dropped.
    await act(async () => {
      resolveFirst(new Response(JSON.stringify({ variables: { stale: 1 }, summary: '' }), { status: 200 }))
      await Promise.resolve()
    })
    expect(view.container.textContent).not.toContain('$.stale')
  })

  it('reloads from the refresh button', async () => {
    const fetchMock = stubReload()
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '刷新状态'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(fetchMock.mock.calls.length).toBeGreaterThan(before) })
  })
})

describe('player name', () => {
  it('saves the trimmed name and adopts the stored answer', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/player-name') && init?.method === 'PATCH') {
        return Promise.resolve(new Response(JSON.stringify({ userName: '林见深' }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)

    const input = view.container.querySelector('input[type="text"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '  林见深  ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '更新称呼'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(input.value).toBe('林见深') })
    const patch = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'PATCH')
    expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ userName: '林见深' })
  })

  it('refuses a blank name without calling the API', async () => {
    const fetchMock = stubReload()
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length

    fireEvent.change(view.container.querySelector('input[type="text"]')!, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '更新称呼'))
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('reports a failed save through the error line', async () => {
    stubFetch((url, init) => {
      if (init?.method === 'PATCH') return Promise.resolve(new Response('{"error":"写入失败"}', { status: 500 }))
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '更新称呼'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('写入失败') })
  })

  it('reports a save rejection that is not an Error', async () => {
    stubFetch((url, init) => {
      if (init?.method === 'PATCH') return rejectBare('裸写入错误')
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '更新称呼'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸写入错误') })
  })
})

describe('settings', () => {
  /**
   * Stub the settings route with a PATCH answer, over the given initial settings.
   * The route answers `{ settings }`, which `updateSettings` unwraps.
   */
  function stubSettings(
    answer: (patch: Record<string, unknown>) => Record<string, unknown>,
    initial: Record<string, unknown> = {},
  ) {
    return stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') {
        const next = answer(JSON.parse(init.body as string) as Record<string, unknown>)
        return Promise.resolve(new Response(JSON.stringify({ settings: next }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) {
        return Promise.resolve(new Response(JSON.stringify({ settings: settings(initial), statuses: {}, posture: null }), { status: 200 }))
      }
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
  }

  it('toggles auto candidates', async () => {
    const fetchMock = stubSettings(patch => settings(patch))
    const view = renderPanel()
    await settled(view.container)

    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(c => String(c[0]).includes('/settings'))
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ autoCandidates: false })
    })
  })

  it('switches the MVU inject mode', async () => {
    const fetchMock = stubSettings(patch => settings(patch))
    const view = renderPanel()
    await settled(view.container)

    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[1]!)
      await Promise.resolve()
    })
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(c => String(c[0]).includes('/settings'))
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ mvuInjectMode: 'display-only' })
    })
  })

  it('switches back to the summary inject mode', async () => {
    const fetchMock = stubSettings(patch => settings(patch), { mvuInjectMode: 'display-only' })
    const view = renderPanel()
    await settled(view.container)

    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[1]!)
      await Promise.resolve()
    })
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(c => String(c[0]).includes('/settings'))
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ mvuInjectMode: 'summary' })
    })
  })

  it('changes the prompt mode and hides the fine switches for minimal', async () => {
    const fetchMock = stubSettings(patch => settings(patch))
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('精细模块开关')

    const select = view.container.querySelector('select') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'minimal' } })
    await waitFor(() => { expect(view.container.textContent).not.toContain('精细模块开关') })

    const patch = fetchMock.mock.calls.find(c => String(c[0]).includes('/settings'))
    expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ promptMode: 'minimal' })
  })

  it('toggles each fine inject switch', async () => {
    // The PATCH answer keeps the patch merged over the current settings, so a
    // later switch still reads the earlier ones back unchanged.
    let current = settings()
    const fetchMock = stubSettings((patch) => {
      current = settings({ ...current, ...patch })
      return current
    })
    const view = renderPanel()
    await settled(view.container)

    const labels = ['注入世界书', '注入预设条目', '注入人物姿势', '注入持续指引']
    for (const label of labels) {
      const box = Array.from(view.container.querySelectorAll('input[type="checkbox"]'))
        .find(b => b.closest('label')?.textContent?.includes(label))
      expect(box, label).toBeDefined()
      await act(async () => {
        fireEvent.click(box!)
        await Promise.resolve()
      })
    }
    const patches = fetchMock.mock.calls
      .filter(c => String(c[0]).includes('/settings'))
      .map(c => JSON.parse((c[1] as RequestInit).body as string) as Record<string, unknown>)
    expect(patches).toEqual([
      { injectWorldInfo: false }, { injectPreset: false },
      { injectPosture: false }, { injectGuides: false },
    ])
  })

  it('keeps the background absent when a settings write lands after it cleared', async () => {
    // The PATCH is in flight while a re-read answers without settings, so the
    // update finds no background to merge into.
    let resolvePatch: (value: Response) => void = () => {}
    let backgroundReads = 0
    stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') {
        return new Promise<Response>((resolve) => { resolvePatch = resolve })
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) {
        backgroundReads += 1
        // The second read answers a payload that carries no settings.
        const body = backgroundReads === 1 ? DEFAULTS.background : { statuses: {}, posture: null }
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
      }
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)

    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    // A refresh clears the background while the PATCH is still pending.
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '刷新状态'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).not.toContain('每轮自动生成行动候选项') })

    await act(async () => {
      resolvePatch(new Response(JSON.stringify({ settings: settings({ autoCandidates: false }) }), { status: 200 }))
      await Promise.resolve()
    })
    // The late answer finds no background, so the settings block stays absent.
    expect(view.container.textContent).not.toContain('每轮自动生成行动候选项')
  })

  it('reports a refused settings write and re-reads', async () => {
    let patchAttempts = 0
    stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') {
        patchAttempts += 1
        return Promise.resolve(new Response('{"error":"设置被拒"}', { status: 500 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)

    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    // The error survives the re-read that follows it.
    await waitFor(() => { expect(view.container.textContent).toContain('设置被拒') })
    expect(patchAttempts).toBe(1)
  })

  it('reports a settings rejection that is not an Error', async () => {
    stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') return rejectBare('裸设置错误')
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸设置错误') })
  })

  it('keeps the settings block absent when no background answer arrived', async () => {
    stubFetch((url) => {
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.reject(new Error('x'))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
  })
})

describe('guides', () => {
  /** Stub the guide route with a PUT answer. */
  function stubGuides(
    answer: (guides: readonly TavernSessionGuideItem[]) => Promise<Response>,
    initial: readonly TavernSessionGuideItem[] = [],
  ) {
    return stubFetch((url, init) => {
      if (url.includes('/guide') && init?.method === 'PUT') {
        const sent = JSON.parse(init.body as string) as { guides: TavernSessionGuideItem[] }
        return answer(sent.guides)
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: initial }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
  }

  it('adds a guide and clears the input', async () => {
    const fetchMock = stubGuides(guides => Promise.resolve(new Response(JSON.stringify({ guides }), { status: 200 })))
    const view = renderPanel()
    await settled(view.container)

    const input = view.container.querySelector('input[aria-label="输入持续生效的文风或剧情指引（如：多写对话、节奏慢一点）"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '  多写对话  ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '添加指引'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(view.container.textContent).toContain('多写对话') })
    expect(input.value).toBe('')
    const put = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'PUT')
    const sent = JSON.parse((put![1] as RequestInit).body as string) as { guides: { text: string; enabled: boolean }[] }
    const added = sent.guides
    expect(added).toHaveLength(1)
    expect(added[0]!.text).toBe('多写对话')
    expect(added[0]!.enabled).toBe(true)
  })

  it('refuses a blank guide without calling the API', async () => {
    const fetchMock = stubGuides(guides => Promise.resolve(new Response(JSON.stringify({ guides }), { status: 200 })))
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length

    const input = view.container.querySelector('input[aria-label="输入持续生效的文风或剧情指引（如：多写对话、节奏慢一点）"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '添加指引'))
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('reports a failed add through the error line', async () => {
    stubGuides(() => Promise.resolve(new Response('{"error":"添加失败"}', { status: 500 })))
    const view = renderPanel()
    await settled(view.container)
    const input = view.container.querySelector('input[aria-label="输入持续生效的文风或剧情指引（如：多写对话、节奏慢一点）"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '多写对话' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '添加指引'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('添加失败') })
  })

  it('reports an add rejection that is not an Error', async () => {
    stubGuides(() => rejectBare('裸添加错误'))
    const view = renderPanel()
    await settled(view.container)
    const input = view.container.querySelector('input[aria-label="输入持续生效的文风或剧情指引（如：多写对话、节奏慢一点）"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '多写对话' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '添加指引'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸添加错误') })
  })

  it('toggles a guide and removes one', async () => {
    const stored: TavernSessionGuideItem[] = [
      { id: 'g1', text: '第一条', enabled: true, createdAt: 1 },
      { id: 'g2', text: '第二条', enabled: false, createdAt: 2 },
    ]
    const fetchMock = stubGuides(guides => Promise.resolve(new Response(JSON.stringify({ guides }), { status: 200 })), stored)
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('第一条')

    const boxes = Array.from(view.container.querySelectorAll('input[type="checkbox"]'))
      .filter(b => b.closest('label')?.querySelector('span[class*="cardPreview"]') !== null)
    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    let put = fetchMock.mock.calls.filter(c => (c[1] as RequestInit | undefined)?.method === 'PUT').at(-1)
    const toggled = JSON.parse((put![1] as RequestInit).body as string) as { guides: TavernSessionGuideItem[] }
    expect(toggled.guides[0]!.enabled).toBe(false)

    await act(async () => {
      fireEvent.click(view.container.querySelectorAll('[aria-label="移除"]')[0]!)
      await Promise.resolve()
    })
    put = fetchMock.mock.calls.filter(c => (c[1] as RequestInit | undefined)?.method === 'PUT').at(-1)
    const removed = JSON.parse((put![1] as RequestInit).body as string) as { guides: TavernSessionGuideItem[] }
    expect(removed.guides).toHaveLength(1)
  })

  it('reports a failed toggle and re-reads', async () => {
    const stored: TavernSessionGuideItem[] = [{ id: 'g1', text: '第一条', enabled: true, createdAt: 1 }]
    stubGuides(() => Promise.resolve(new Response('{"error":"切换失败"}', { status: 500 })), stored)
    const view = renderPanel()
    await settled(view.container)

    const box = Array.from(view.container.querySelectorAll('input[type="checkbox"]'))
      .find(b => b.closest('label')?.querySelector('span[class*="cardPreview"]') !== null)
    await act(async () => {
      fireEvent.click(box!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('切换失败') })
  })

  it('reports a toggle rejection that is not an Error', async () => {
    const stored: TavernSessionGuideItem[] = [{ id: 'g1', text: '第一条', enabled: true, createdAt: 1 }]
    stubGuides(() => rejectBare('裸切换错误'), stored)
    const view = renderPanel()
    await settled(view.container)

    const box = Array.from(view.container.querySelectorAll('input[type="checkbox"]'))
      .find(b => b.closest('label')?.querySelector('span[class*="cardPreview"]') !== null)
    await act(async () => {
      fireEvent.click(box!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸切换错误') })
  })
})

describe('posture', () => {
  it('shows the empty line when no posture is recorded', async () => {
    stubReload()
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('暂无人物姿势记录')
  })

  it('shows the summary and each character with its location and outfit', async () => {
    stubReload({
      background: {
        settings: settings(),
        statuses: {},
        posture: {
          summary: '雨夜对峙',
          characters: [
            { name: '守钟人', location: '钟楼', posture: '警戒', outfit: '旧斗篷' },
            { name: '旅人', location: '', posture: '疲惫', outfit: '' },
          ],
        },
      },
    })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('雨夜对峙')
    expect(view.container.textContent).toContain('守钟人 · 钟楼')
    expect(view.container.textContent).toContain('警戒 (旧斗篷)')
    expect(view.container.textContent).toContain('旅人')
    expect(view.container.textContent).toContain('疲惫')
  })
})

describe('variables and settlement', () => {
  it('shows the empty line for a projection without variables', async () => {
    stubReload({ mvu: { summary: '' } })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('暂无活跃 MVU 变量')
  })

  it('flattens nested variables and arrays', async () => {
    stubReload({
      mvu: {
        variables: {
          hero: { hp: 85, tags: ['a', 'b'] },
          mood: 'calm',
          flag: true,
          nothing: null,
        },
        summary: '',
      },
    })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('$.hero.hp')
    expect(view.container.textContent).toContain('85')
    expect(view.container.textContent).toContain('$.hero.tags')
    expect(view.container.textContent).toContain('["a","b"]')
    expect(view.container.textContent).toContain('$.mood')
    expect(view.container.textContent).toContain('"calm"')
    expect(view.container.textContent).toContain('$.flag')
    expect(view.container.textContent).toContain('true')
    expect(view.container.textContent).toContain('$.nothing')
    expect(view.container.textContent).toContain('null')
  })

  it('shows the receipt line for a non-empty summary', async () => {
    stubReload({ mvu: { variables: {}, summary: '变量已更新' } })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('本轮变量回执: 变量已更新')
  })

  it('shows each settlement status with its error', async () => {
    for (const [status, label] of [['running', '结算中…'], ['done', '结算完成'], ['failed', '结算失败']] as const) {
      cleanup()
      stubReload({ background: { settings: settings(), statuses: { settlement: { status, error: status === 'failed' ? '超时' : undefined } }, posture: null } })
      const view = renderPanel()
      await settled(view.container)
      expect(view.container.textContent, status).toContain(label)
      if (status === 'failed') expect(view.container.textContent).toContain('超时')
    }
  })

  it('retries the settlement and re-reads', async () => {
    let retried = 0
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/settlement/retry') && init?.method === 'POST') {
        retried += 1
        return Promise.resolve(new Response('{"ok":true}', { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '重试后台结算'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(retried).toBe(1) })
    expect(fetchMock.mock.calls.length).toBeGreaterThan(6)
  })

  it('reports a failed retry', async () => {
    stubFetch((url, init) => {
      if (url.includes('/settlement/retry') && init?.method === 'POST') {
        return Promise.resolve(new Response('{"error":"重试失败"}', { status: 500 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '重试后台结算'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('重试失败') })
  })

  it('reports a retry rejection that is not an Error', async () => {
    stubFetch((url, init) => {
      if (url.includes('/settlement/retry') && init?.method === 'POST') return rejectBare('裸重试错误')
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '重试后台结算'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸重试错误') })
  })
})

describe('script progress', () => {
  /** One stored script with two chunks. */
  const storedScript = {
    id: 'script-1', title: '长篇', chunks: [{ index: 0, title: 'S1', text: '一' }, { index: 1, title: 'S2', text: '二' }],
    chunkCount: 2, cursorIndex: 1, createdAt: 0, updatedAt: 0,
  }

  it('shows the script the session reads and moves its cursor back', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/scripts/script-1/cursor') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ script: { ...storedScript, cursorIndex: 0 } }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) {
        return Promise.resolve(new Response(JSON.stringify({ variables: {}, summary: '', scriptId: 'script-1' }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [storedScript] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    const card = view.container.querySelector('[data-testid="script-progress-card"]') as HTMLElement
    await waitFor(() => { expect(card.textContent).toContain('第 2 / 2 块') })
    expect(card.textContent).toContain('长篇')

    const continueBtn = buttonWith(card, '下一轮从这里继续')
    expect(continueBtn.disabled).toBe(true)
    fireEvent.click(card.querySelector('[data-script-chunk-index="0"]')!)
    await act(async () => {
      fireEvent.click(buttonWith(card, '下一轮从这里继续'))
      await Promise.resolve()
    })
    const post = fetchMock.mock.calls.find(c => String(c[0]).includes('/scripts/script-1/cursor'))
    expect(post).toBeDefined()
    expect(String(post![0])).toContain('/api/tavern/scripts/script-1/cursor')
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ cursorIndex: 0 })
  })

  it('shows no script section when the session binds none', async () => {
    stubReload({ scripts: [storedScript] })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.querySelector('[data-testid="script-progress-card"]')).toBeNull()
    expect(view.container.textContent).not.toContain('剧本进度')
  })

  it('moves the cursor forward', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/scripts/script-1/cursor') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ script: storedScript }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) {
        return Promise.resolve(new Response(JSON.stringify({ variables: {}, summary: '', scriptId: 'script-1' }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) {
        return Promise.resolve(new Response(JSON.stringify({ scripts: [{ ...storedScript, cursorIndex: 0 }] }), { status: 200 }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await waitFor(() => { expect(view.container.textContent).toContain('第 1 / 2 块') })
    const card = view.container.querySelector('[data-testid="script-progress-card"]') as HTMLElement
    fireEvent.click(card.querySelector('[data-script-chunk-index="1"]')!)
    await act(async () => {
      fireEvent.click(buttonWith(card, '下一轮从这里继续'))
      await Promise.resolve()
    })
    const post = fetchMock.mock.calls.find(c => String(c[0]).includes('/scripts/script-1/cursor'))
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ cursorIndex: 1 })
  })

  it('renders the script progress card and commits a cursor jump', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/scripts/script-1/cursor') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ script: storedScript }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) {
        return Promise.resolve(new Response(JSON.stringify({ variables: {}, summary: '', scriptId: 'script-1' }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) {
        return Promise.resolve(new Response(JSON.stringify({ scripts: [{ ...storedScript, cursorIndex: 0 }] }), { status: 200 }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await waitFor(() => { expect(view.container.textContent).toContain('第 1 / 2 块') })
    const card = view.container.querySelector('[data-testid="script-progress-card"]') as HTMLElement
    expect(card.textContent).toContain('长篇')
    fireEvent.click(card.querySelector('[data-script-chunk-index="1"]')!)
    await act(async () => {
      fireEvent.click(buttonWith(card, '下一轮从这里继续'))
      await Promise.resolve()
    })
    const jump = fetchMock.mock.calls.find(c => String(c[0]).includes('/scripts/script-1/cursor'))
    expect(jump).toBeDefined()
    expect(String(jump![0])).toContain('/api/tavern/scripts/script-1/cursor')
    expect(JSON.parse((jump![1] as RequestInit).body as string)).toEqual({ cursorIndex: 1 })
  })
})

describe('story export and debug', () => {
  it('downloads the exported story', async () => {
    const createObjectURL = vi.fn(() => 'blob:story')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    // The panel builds a detached anchor and clicks it, so the prototype spy
    // is what sees the download name it carries.
    const downloads: string[] = []
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function click(this: HTMLAnchorElement) {
        downloads.push(this.download)
      })

    stubFetch((url) => {
      if (url.includes('/export-story')) {
        return Promise.resolve(new Response(JSON.stringify({ filename: 'story.md', markdown: '# 故事' }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '导出纯净故事'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(downloads).toEqual(['story.md']) })
    expect(createObjectURL).toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:story')
    expect(clickSpy).toHaveBeenCalled()
  })

  it('reports a failed export through the error line', async () => {
    stubFetch((url) => {
      if (url.includes('/export-story')) return Promise.resolve(new Response('{"error":"导出失败"}', { status: 500 }))
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '导出纯净故事'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('导出失败') })
  })

  it('reports an export rejection that is not an Error', async () => {
    stubFetch((url) => {
      if (url.includes('/export-story')) return rejectBare('裸导出错误')
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '导出纯净故事'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸导出错误') })
  })

  it('offers the debug button only when the host injects it', async () => {
    stubReload()
    const onDebugSession = vi.fn()
    const view = renderPanel({ onDebugSession })
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '交给工作台 Agent 调试'))
    })
    expect(onDebugSession).toHaveBeenCalledWith(sessionId)
  })

  it('omits the debug button without a host callback', async () => {
    stubReload()
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).not.toContain('交给工作台 Agent 调试')
    expect(view.container.querySelector('[data-testid="mvu-debug-section"]')).toBeNull()
  })

  it('passes the selected floor to the debug callback', async () => {
    stubReload({
      mvu: {
        variables: {},
        summary: '',
        recentFloors: [{ floor: 7, seq: 33, role: 'assistant', preview: '钟楼的灯亮起' }],
      },
    })
    const onDebugSession = vi.fn()
    const view = renderPanel({ onDebugSession })
    await settled(view.container)
    expect(view.container.textContent).toContain('遇到显示或生成问题？')

    const floorSelect = view.container.querySelector('select[aria-label="选择要排查的对话轮次"]') as HTMLSelectElement
    expect(floorSelect).not.toBeNull()
    expect(floorSelect.options[0]!.textContent).toBe('最近一轮')
    expect(floorSelect.options[1]!.textContent).toContain('第 7 楼')
    fireEvent.change(floorSelect, { target: { value: '7' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '交给工作台 Agent 调试'))
    })
    expect(onDebugSession).toHaveBeenCalledWith(sessionId, 7)
  })

  it('renders the active card header and studio jump chips', async () => {
    stubReload({
      mvu: {
        variables: {},
        summary: '',
        cardId: 'card-1',
        cardName: '守钟人',
        cardTags: ['悬疑', '钟楼', '夜色', '旧城', '静谧', '第六个标签'],
        worldBookIds: ['book-1', 'book-2'],
      },
      background: {
        settings: settings(),
        statuses: { settlement: { status: 'done' } },
        posture: null,
      },
    })
    const onOpenStudio = vi.fn()
    const view = renderPanel({ onOpenStudio })
    await settled(view.container)
    const header = view.container.querySelector('[data-testid="mvu-card-header"]') as HTMLElement
    expect(header).not.toBeNull()
    expect(header.textContent).toContain('守钟人')
    for (const tag of header.querySelectorAll('span[class*="scenarioDefaultTag"]')) {
      expect(header.textContent).toContain(tag.textContent ?? '')
    }
    expect(header.textContent).toContain('悬疑')
    expect(header.textContent).toContain('旧城')
    expect(header.textContent).not.toContain('第六个标签')
    expect(header.querySelectorAll('span[class*="scenarioDefaultTag"]')).toHaveLength(5)
    expect(header.querySelector('[aria-hidden="true"]')).not.toBeNull()

    fireEvent.click(buttonWith(header, '打开人物卡 ↗'))
    fireEvent.click(buttonWith(header, '打开世界书 ↗'))
    expect(onOpenStudio).toHaveBeenCalledWith(sessionId, 'cards', 'card-1')
    expect(onOpenStudio).toHaveBeenCalledWith(sessionId, 'world', 'book-1')
  })
})

describe('developer tools', () => {
  /** Stub the two developer routes. */
  function stubDev(answers: { mvuPost?: () => Promise<Response>; slash?: () => Promise<Response> }) {
    return stubFetch((url, init) => {
      if (url.endsWith('/mvu') && init?.method === 'POST') {
        return answers.mvuPost?.() ?? Promise.resolve(new Response('{"variables":{},"summary":""}', { status: 200 }))
      }
      if (url.includes('/slash') && init?.method === 'POST') {
        return answers.slash?.() ?? Promise.resolve(new Response(JSON.stringify({
          result: { handled: true, output: '掷出 17', varOps: [] },
        }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
  }

  it('commits a variable script and clears the field', async () => {
    const fetchMock = stubDev({})
    const view = renderPanel()
    await settled(view.container)

    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '$.hp -= 10' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '执行更新提交'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(textarea.value).toBe('') })
    const post = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST' && String(c[0]).endsWith('/mvu'))
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ script: '$.hp -= 10' })
  })

  it('refuses a blank variable script', async () => {
    const fetchMock = stubDev({})
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length

    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '执行更新提交'))
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('reports a failed variable commit', async () => {
    stubDev({ mvuPost: () => Promise.resolve(new Response('{"error":"提交失败"}', { status: 500 })) })
    const view = renderPanel()
    await settled(view.container)
    fireEvent.change(view.container.querySelector('textarea')!, { target: { value: '$.hp -= 10' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '执行更新提交'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('提交失败') })
  })

  it('reports a variable commit rejection that is not an Error', async () => {
    stubDev({ mvuPost: () => rejectBare('裸提交错误') })
    const view = renderPanel()
    await settled(view.container)
    fireEvent.change(view.container.querySelector('textarea')!, { target: { value: '$.hp -= 10' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '执行更新提交'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸提交错误') })
  })

  it('runs a slash command and shows its output', async () => {
    stubDev({})
    const view = renderPanel()
    await settled(view.container)

    const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '/roll 1d20' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '运行命令'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('掷出 17') })
  })

  it('falls back to the handled and unhandled labels for an empty output', async () => {
    for (const [handled, label] of [[true, '已执行'], [false, '未识别命令']] as const) {
      cleanup()
      stubDev({
        slash: () => Promise.resolve(new Response(JSON.stringify({
          result: { handled, output: '', varOps: [] },
        }), { status: 200 })),
      })
      const view = renderPanel()
      await settled(view.container)
      const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
      fireEvent.change(input, { target: { value: '/noop' } })
      await act(async () => {
        fireEvent.click(buttonWith(view.container, '运行命令'))
        await Promise.resolve()
      })
      await waitFor(() => { expect(view.container.textContent, String(handled)).toContain(label) })
    }
  })

  it('re-reads when the command changed variables', async () => {
    const fetchMock = stubDev({
      slash: () => Promise.resolve(new Response(JSON.stringify({
        result: { handled: true, output: '已设置', varOps: [{ op: 'set', path: '$.hp', value: 1 }] },
      }), { status: 200 })),
    })
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length

    const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '/setvar $.hp=1' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '运行命令'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(fetchMock.mock.calls.length).toBeGreaterThan(before + 1) })
  })

  it('refuses a blank slash command', async () => {
    const fetchMock = stubDev({})
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length

    const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '运行命令'))
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('reports a failed slash command', async () => {
    stubDev({ slash: () => Promise.resolve(new Response('{"error":"命令失败"}', { status: 500 })) })
    const view = renderPanel()
    await settled(view.container)
    const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '/roll' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '运行命令'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('命令失败') })
  })

  it('reports a slash rejection that is not an Error', async () => {
    stubDev({ slash: () => rejectBare('裸命令错误') })
    const view = renderPanel()
    await settled(view.container)
    const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '/roll' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '运行命令'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸命令错误') })
  })
})

describe('background model picker', () => {
  const ROUTES = [
    { provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek / DeepSeek Chat' },
    { provider: 'deepseek', model: 'deepseek-reasoner', label: 'DeepSeek / DeepSeek Reasoner' },
  ]

  it('lists the model routes, saves the chosen route, and clears it back to the default', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') {
        const patch = JSON.parse(init.body as string) as Record<string, unknown>
        return Promise.resolve(new Response(JSON.stringify({ settings: settings(patch) }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify({ settings: settings(), statuses: {}, posture: null }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel({ listBackgroundModels: () => Promise.resolve(ROUTES) })
    await settled(view.container)

    const select = view.container.querySelector('select[aria-label="后台结算模型"]') as HTMLSelectElement
    expect(select).not.toBeNull()
    await waitFor(() => { expect(select.options).toHaveLength(3) })
    expect(select.options[0]!.textContent).toBe('默认（跟随全局设置）')
    expect(select.options[1]!.textContent).toBe('DeepSeek / DeepSeek Chat')

    await act(async () => {
      fireEvent.change(select, { target: { value: 'deepseek::deepseek-reasoner' } })
      await Promise.resolve()
    })
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'PATCH')
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ backgroundModel: { provider: 'deepseek', model: 'deepseek-reasoner' } })
    })

    await act(async () => {
      fireEvent.change(select, { target: { value: '' } })
      await Promise.resolve()
    })
    await waitFor(() => {
      const patches = fetchMock.mock.calls.filter(c => (c[1] as RequestInit | undefined)?.method === 'PATCH')
      expect(JSON.parse((patches[patches.length - 1]![1] as RequestInit).body as string)).toEqual({ backgroundModel: null })
    })
  })

  it('shows the stored background model even when the model list does not contain it', async () => {
    stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') return Promise.resolve(new Response('{"error":"x"}', { status: 500 }))
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify({ settings: settings({ backgroundModel: { provider: 'custom', model: 'm1' } }), statuses: {}, posture: null }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel({ listBackgroundModels: () => Promise.resolve(ROUTES) })
    await settled(view.container)
    const select = view.container.querySelector('select[aria-label="后台结算模型"]') as HTMLSelectElement
    expect(select.value).toBe('custom::m1')
    await waitFor(() => { expect(select.options).toHaveLength(4) })
    expect([...select.options].map(o => o.textContent)).toContain('custom / m1')
  })

  it('offers only the default when the model directory is absent or fails', async () => {
    stubReload()
    const view = renderPanel()
    await settled(view.container)
    const select = view.container.querySelector('select[aria-label="后台结算模型"]') as HTMLSelectElement
    expect(select.options).toHaveLength(1)

    const rejecting = vi.fn(() => Promise.reject(new Error('catalog failed')))
    const failed = renderPanel({ listBackgroundModels: rejecting })
    await settled(failed.container)
    const failedSelect = failed.container.querySelector('select[aria-label="后台结算模型"]') as HTMLSelectElement
    expect(failedSelect.options).toHaveLength(1)
    expect(rejecting).toHaveBeenCalled()
  })
})

describe('MVU meter filtering and full prompt inspection', () => {
  it('renders meter bars only for explicit percentage-like gauges, never age or day counters', async () => {
    stubReload({ mvu: { variables: { hero: { hp: 80, 好感度: 62, 年龄: 18, 天数: 3, mp: 120 } } } })
    const view = renderPanel()
    await settled(view.container)
    await waitFor(() => { expect(view.container.textContent).toContain('62 / 100') })
    expect(view.container.textContent).toContain('80 / 100')
    expect(view.container.textContent).not.toContain('18 / 100')
    expect(view.container.textContent).not.toContain('3 / 100')
    expect(view.container.textContent).not.toContain('120 / 100')
  })

  it('searches story floors and opens full untruncated prompt details', async () => {
    stubFetch((url) => {
      if (url.includes('/history-search')) {
        return Promise.resolve(new Response(JSON.stringify({
          totalFloors: 12,
          matches: [{ floor: 4, seq: 20, role: 'assistant', snippet: '咖啡馆里的约定' }],
        }), { status: 200 }))
      }
      if (url.includes('/prompt-preview')) {
        const full = url.includes('previewLimit=0')
        return Promise.resolve(new Response(JSON.stringify({
          preview: {
            presetName: 'Preset', mergeSystemMessages: true, promptMode: 'full',
            provider: 'p', model: 'm', trailingSystemCount: 0, damperTriggered: false,
            activatedWorldInfoIds: [], sampling: {}, totalChars: full ? 30000 : 20000,
            breakdown: { userProfileChars: 0, cardSystemChars: 100, mesExampleChars: 0, postHistoryChars: 0, worldInfoChars: 0 },
            messages: [{ role: 'system', source: 'preset', chars: full ? 30000 : 20000, preview: full ? 'FULL-TEXT' : 'SHORT' }],
          },
        }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)

    fireEvent.change(view.container.querySelector(`input[placeholder="${zh['status.historySearchPlaceholder']}"]`)!, {
      target: { value: '约定' },
    })
    fireEvent.click(buttonWith(view.container, zh['status.historySearchBtn']))
    await waitFor(() => { expect(view.container.textContent).toContain('咖啡馆里的约定') })
    expect(view.container.textContent).toContain('第 4 楼')

    fireEvent.click(buttonWith(view.container, zh['status.promptPreviewBtn']))
    await waitFor(() => { expect(buttonWith(view.container, zh['status.promptInspectFull'])).toBeDefined() })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, zh['status.promptInspectFull']))
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('FULL-TEXT') })
  })

  /** Stub the history search and prompt preview routes for the next two tests. */
  function stubHistoryAndPreview() {
    return stubFetch((url) => {
      if (url.includes('/history-search')) {
        return Promise.resolve(new Response(JSON.stringify({
          totalFloors: 12,
          matches: [{ floor: 4, seq: 20, role: 'assistant', snippet: '咖啡馆里的约定' }],
        }), { status: 200 }))
      }
      if (url.includes('/prompt-preview')) {
        const full = url.includes('previewLimit=0')
        return Promise.resolve(new Response(JSON.stringify({
          preview: {
            presetName: 'Preset', mergeSystemMessages: true, promptMode: 'full',
            provider: 'p', model: 'm', trailingSystemCount: 0, damperTriggered: false,
            activatedWorldInfoIds: [], sampling: {}, totalChars: full ? 30000 : 20000,
            breakdown: { userProfileChars: 0, cardSystemChars: 100, mesExampleChars: 0, postHistoryChars: 0, worldInfoChars: 0 },
            messages: [{ role: 'system', source: 'preset', chars: full ? 30000 : 20000, preview: full ? 'FULL-TEXT' : 'SHORT' }],
          },
        }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
  }

  it('clears stale history matches and prompt preview immediately on a session switch', async () => {
    stubHistoryAndPreview()
    const view = renderPanel()
    await settled(view.container)

    const searchInput = view.container.querySelector(`input[placeholder="${zh['status.historySearchPlaceholder']}"]`)!
    fireEvent.change(searchInput, { target: { value: '约定' } })
    fireEvent.click(buttonWith(view.container, zh['status.historySearchBtn']))
    await waitFor(() => { expect(view.container.textContent).toContain('咖啡馆里的约定') })

    fireEvent.click(buttonWith(view.container, zh['status.promptPreviewBtn']))
    await waitFor(() => { expect(buttonWith(view.container, zh['status.promptInspectFull'])).toBeDefined() })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, zh['status.promptInspectFull']))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('FULL-TEXT') })
    expect(view.container.textContent).toContain('第 4 楼')

    rerenderPanel(view, view.info, 'sess-mvu-other' as SessionId)
    expect(view.container.textContent).not.toContain('咖啡馆里的约定')
    expect(view.container.textContent).not.toContain('第 4 楼')
    expect(view.container.textContent).not.toContain('FULL-TEXT')
    expect(view.container.querySelector('[role="dialog"]')).toBeNull()
    expect((searchInput as HTMLInputElement).value).toBe('')
  })

  it('closes the full prompt preview dialog on Escape', async () => {
    stubHistoryAndPreview()
    const view = renderPanel()
    await settled(view.container)

    fireEvent.click(buttonWith(view.container, zh['status.promptPreviewBtn']))
    await waitFor(() => { expect(buttonWith(view.container, zh['status.promptInspectFull'])).toBeDefined() })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, zh['status.promptInspectFull']))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('FULL-TEXT') })
    expect(view.container.querySelector('[role="dialog"]')).not.toBeNull()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(view.container.querySelector('[role="dialog"]')).toBeNull()
  })
})

describe('scene radar', () => {
  const radar = {
    totalFloors: 24,
    lastSummarizedFloor: 10,
    unsummarizedFloors: 14,
    activeCast: [
      { id: 'c1', name: '守钟人', relationshipStage: '熟识', mood: '警惕', location: '钟楼' },
      { id: 'c2', name: '旅人' },
    ],
    activatedSkills: [
      { id: 'sk1', name: '慢节奏对话', sceneType: 'dialogue' },
    ],
  }

  it('renders floor counts, active cast chips, and activated skills when /radar answers', async () => {
    stubFetch((url) => {
      if (url.includes('/radar')) return Promise.resolve(new Response(JSON.stringify(radar), { status: 200 }))
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await waitFor(() => { expect(view.container.querySelector('[data-testid="scene-radar"]')).not.toBeNull() })

    const section = view.container.querySelector('[data-testid="scene-radar"]') as HTMLElement
    expect(section.textContent).toContain('本场景雷达')
    expect(section.textContent).toContain('剧情 24 楼 · 已摘要至第 10 楼')
    expect(section.textContent).toContain('在场人物')
    expect(section.textContent).toContain('激活写作技巧')
    expect(section.textContent).toContain('守钟人')
    expect(section.textContent).toContain('旅人')
    expect(section.textContent).toContain('慢节奏对话')
    const chip = [...section.querySelectorAll('span')].find(s => s.textContent === '守钟人')
    expect(chip?.getAttribute('title')).toContain('警惕')
    expect(chip?.getAttribute('title')).toContain('钟楼')
  })

  it('hides the radar gracefully when /radar fails or answers without radar fields', async () => {
    stubFetch((url) => {
      if (url.includes('/radar')) return Promise.resolve(new Response('{"error":"radar failed"}', { status: 404 }))
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.querySelector('[data-testid="scene-radar"]')).toBeNull()
    expect(view.container.textContent).not.toContain('radar failed')
    expect(view.container.textContent).not.toContain('本场景雷达')
  })

  it('places live MVU variables above collapsed session settings, guides, and history search', async () => {
    stubReload({
      mvu: { cardName: '苏雨萌', variables: { 好感: 25 }, summary: '好感 +2' },
    })
    const view = renderPanel()
    await settled(view.container)

    const liveVars = view.container.querySelector('[data-testid="mvu-live-vars"]') as HTMLElement
    const settingsFold = view.container.querySelector('[data-testid="mvu-session-settings-fold"]') as HTMLDetailsElement
    const guidesFold = view.container.querySelector('[data-testid="mvu-guides-fold"]') as HTMLDetailsElement
    const historyFold = view.container.querySelector('[data-testid="mvu-history-search-fold"]') as HTMLDetailsElement

    expect(liveVars).not.toBeNull()
    expect(settingsFold).not.toBeNull()
    expect(guidesFold).not.toBeNull()
    expect(historyFold).not.toBeNull()
    expect(liveVars.compareDocumentPosition(settingsFold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeGreaterThan(0)
    expect(settingsFold.open).toBe(false)
    expect(guidesFold.open).toBe(false)
    expect(historyFold.open).toBe(false)
  })

  it('auto-refreshes MVU projection when the session transitions from running to idle', async () => {
    let callCount = 0
    stubFetch((url) => {
      if (url.endsWith('/mvu')) {
        callCount += 1
        return Promise.resolve(new Response(JSON.stringify({
          variables: { hp: callCount === 1 ? 80 : 95 },
          summary: callCount === 1 ? '' : 'hp=95',
        }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const makeProps = (running: boolean) => ({
      ...standardSession,
      sessionId,
      useTabInfo: () => tabInfo({ sessionId }),
      useSessions: ((selector: (s: { ids: readonly SessionId[]; byId: Record<string, { running: boolean }>; phase: string }) => unknown) =>
        selector({ ids: [sessionId], byId: { [sessionId]: { running } }, phase: 'ready' })) as never,
      t,
    })

    const view = render(<TavernMvuPanel {...makeProps(true)} />)
    await settled(view.container)
    expect(view.container.textContent).toContain('80')

    view.rerender(<TavernMvuPanel {...makeProps(false)} />)
    await waitFor(() => { expect(view.container.textContent).toContain('95') })
    expect(callCount).toBeGreaterThanOrEqual(2)
  })
})
