// @vitest-environment jsdom
/**
 * The tavern brand marks: the hero chalice emblem, the two right-sidebar tab
 * title icons, and the sidebar brand name. Each renders a fixed SVG plus one
 * caller-supplied label, so each is asserted through the DOM it produces.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import {
  allowAllAccess,
  contextMenuHook,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PaneId, TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import {
  TavernBrandMark,
  TavernMvuTitle,
  TavernSidebarBrandName,
  TavernStudioTitle,
} from '../src/client/TavernBrandMark.tsx'

afterEach(() => {
  cleanup()
})

/** A hook a title slot never calls, so reaching it is a test defect. */
const unusedHook = (): never => { throw new Error('unused slot runtime hook') }

/** The session-scoped slot props a right-sidebar title slot receives. */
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

/** Build the tab info a right-sidebar title slot receives. */
function tabInfo(title: string): SidebarRightTabInfo {
  return {
    sidebar: { expanded: true, fullscreen: false },
    panel: { id: 'pane-1' as PaneId, isFloating: false },
    tab: {
      id: 'tab-1' as TabId,
      kind: 'tavern-studio',
      contentId: 'tavern-studio',
      title,
      visible: true,
      signal: new AbortController().signal,
      navigation: { address: 'tavern-studio', params: undefined, revision: 0 },
      actions: {
        bindCommands: () => () => {},
        openResource: () => {},
        openTab: () => {},
        close: () => {},
      },
    },
  }
}

describe('TavernBrandMark', () => {
  it('renders the chalice emblem at the requested size and class', () => {
    const view = render(<TavernBrandMark size={28} className="mark" />)
    const svg = view.container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('width')).toBe('28')
    expect(svg?.getAttribute('height')).toBe('28')
    expect(svg?.getAttribute('viewBox')).toBe('0 0 28 28')
    expect(svg?.getAttribute('class')).toBe('mark')
    // The emblem is decorative, so it stays hidden from assistive technology.
    expect(svg?.getAttribute('aria-hidden')).toBe('true')
    // Three strokes and one filled star.
    expect(svg?.querySelectorAll('path')).toHaveLength(3)
    expect(svg?.querySelectorAll('circle')).toHaveLength(1)
  })

  it('omits the class attribute when the caller passes none', () => {
    const view = render(<TavernBrandMark size={16} />)
    const svg = view.container.querySelector('svg')
    expect(svg?.getAttribute('width')).toBe('16')
    expect(svg?.getAttribute('class')).toBeNull()
  })
})

describe('TavernStudioTitle', () => {
  it('renders the studio icon beside the tab title', () => {
    const view = render(
      <TavernStudioTitle
        {...standardSession}
        useTabInfo={() => tabInfo('工作室')}
        sessionId={'sess-brand' as SessionId}
      />,
    )
    const svg = view.container.querySelector('svg')
    expect(svg?.getAttribute('width')).toBe('15')
    expect(svg?.getAttribute('viewBox')).toBe('0 0 16 16')
    expect(view.container.textContent).toContain('工作室')
  })
})

describe('TavernMvuTitle', () => {
  it('renders the MVU icon beside the tab title', () => {
    const view = render(
      <TavernMvuTitle
        {...standardSession}
        useTabInfo={() => tabInfo('MVU')}
        sessionId={'sess-brand' as SessionId}
      />,
    )
    const svg = view.container.querySelector('svg')
    expect(svg?.getAttribute('width')).toBe('15')
    // The MVU icon draws a panel and its two lines.
    expect(svg?.querySelectorAll('rect')).toHaveLength(1)
    expect(svg?.querySelectorAll('path')).toHaveLength(1)
    expect(view.container.textContent).toContain('MVU')
  })
})

describe('TavernSidebarBrandName', () => {
  it('renders the localized brand name', () => {
    const view = render(<TavernSidebarBrandName t={() => 'Pure Tavern'} />)
    expect(view.container.querySelector('span')?.textContent).toBe('Pure Tavern')
  })

  it('renders whatever the translator answers', () => {
    const view = render(<TavernSidebarBrandName t={key => `t:${key}`} />)
    expect(view.container.textContent).toBe('t:brand.name')
  })
})
