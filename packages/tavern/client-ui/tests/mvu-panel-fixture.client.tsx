import { afterEach, expect, vi } from 'vitest'
import { cleanup, render, waitFor, type RenderResult } from '@testing-library/react'
import {
  allowAllAccess,
  contextMenuHook,
  makeTranslate,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { TavernSessionGuideItem } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { TavernMvuPanel } from '../src/client/TavernMvuPanel.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

export const t = makeTranslate(zh)
export const sessionId = 'sess-mvu' as SessionId

/** A hook a panel slot never calls, so reaching it is a test defect. */
const unusedHook = (): never => { throw new Error('unused slot runtime hook') }

/** The session-scoped slot props the panel receives. */
export const standardSession = {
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
export function tabInfo(params: unknown): SidebarRightTabInfo {
  return {
    sidebar: { expanded: true, fullscreen: false },
    panel: { id: 'pane-1' as SidebarRightTabInfo['panel']['id'], isFloating: false },
    tab: {
      id: 'tab-1' as SidebarRightTabInfo['tab']['id'],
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
export function stubFetch(respond: (url: string, init?: RequestInit) => Promise<Response>):
  ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } } {
  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) =>
    respond(input instanceof Request ? input.url : input.toString(), init))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock as ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } }
}

/** A rejection whose reason is not an Error, for a handler's `String(error)` arm. */
export function rejectBare(reason: string): Promise<never> {
  // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the panel's `String(error)` arm needs a non-Error rejection
  return Promise.reject(reason)
}

/** One settings object. */
export function settings(overrides: Record<string, unknown> = {}) {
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
export const DEFAULTS = {
  mvu: { variables: { hero: { hp: 85 } }, summary: '' },
  background: { settings: settings(), statuses: {}, posture: null },
  guides: [] as TavernSessionGuideItem[],
  name: '旅行者',
  scripts: [],
}

/** Stub every reload route with the given overrides. */
export function stubReload(overrides: {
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
    if (url.includes('/background')) return Promise.resolve(Response.json(overrides.background ?? DEFAULTS.background))
    if (url.includes('/guide')) return Promise.resolve(Response.json({ guides: overrides.guides ?? DEFAULTS.guides }))
    if (url.includes('/player-name')) return Promise.resolve(Response.json({ userName: overrides.name ?? DEFAULTS.name }))
    if (url.includes('/scripts')) return Promise.resolve(Response.json({ scripts: overrides.scripts ?? DEFAULTS.scripts }))
    return Promise.resolve(new Response('{}', { status: 200 }))
  })
}

/** Render the panel with recording callbacks. */
export function renderPanel(options: {
  readonly params?: unknown
  readonly onDebugSession?: (id: SessionId, floor?: number) => void
  readonly onOpenStudio?: (id: SessionId, tab: 'cards' | 'world', resourceId?: string) => void
  readonly listBackgroundModels?: () => Promise<readonly { provider: string; model: string; label: string }[]>
} = {}): RenderResult & { info: SidebarRightTabInfo } {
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
export function rerenderPanel(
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
export function buttonWith(container: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(label))
  if (found === undefined) throw new Error(`no button containing ${label}`)
  return found
}

/** Wait until the first reload has painted its options and released its controls. */
export async function settled(container: HTMLElement): Promise<void> {
  await waitFor(() => {
    expect(container.textContent).toContain('本局称呼与开关')
    // The refresh button disables while a reload runs, so waiting for it to
    // enable is what tells the reload finished.
    expect(buttonWith(container, '刷新状态').disabled).toBe(false)
  })
}
