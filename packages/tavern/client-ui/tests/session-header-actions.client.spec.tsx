// @vitest-environment jsdom
/**
 * Top-right conversation header actions: status and story export controls for
 * play sessions, export download and failure reporting, and creator-mode hiding.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { allowAllAccess, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  TavernSessionHeaderActions,
  type TavernSessionHeaderActionsInjected,
} from '../src/client/TavernSessionHeaderActions.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const sessionId = 'sess-tavern' as SessionId
const t = makeTranslate(zh)

/** A `useSessions` seat answering one session's agent preset. */
function sessionsSeat(preset?: string) {
  return ((selector: (state: {
    ids: readonly SessionId[]
    byId: Record<string, unknown>
    phase: string
  }) => unknown) => selector({
    ids: [sessionId],
    phase: 'ready',
    byId: {
      [sessionId]: { id: sessionId, projectionValues: { agentPreset: preset } },
    },
  })) as never
}

/** Build slot props with the selected agent preset and status callback. */
function renderActions(
  preset?: string,
  injected: Partial<TavernSessionHeaderActionsInjected> = {},
) {
  const unused = (): never => { throw new Error('unused slot hook') }
  return render(
    <TavernSessionHeaderActions
      sessionId={sessionId}
      useSessions={sessionsSeat(preset)}
      useSession={unused as never}
      useProjection={unused as never}
      useConversation={unused as never}
      useSessionStatus={unused as never}
      useSessionRetainInfo={unused as never}
      useWorkspaces={unused as never}
      useContextMenu={unused as never}
      useInput={unused as never}
      inputActions={unused as never}
      useChat={unused as never}
      useTrajectory={unused as never}
      usePanelInfo={unused as never}
      useResource={unused as never}
      {...allowAllAccess}
      onOpenStatus={injected.onOpenStatus ?? (() => {})}
      t={t}
    />,
  )
}

/** Stub `fetch` for the export-story route and return recorded urls. */
function stubExportFetch(respond: (url: string) => Promise<Response>): string[] {
  const calls: string[] = []
  vi.stubGlobal('fetch', (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push(url)
    return respond(url)
  })
  return calls
}

describe('TavernSessionHeaderActions', () => {
  it('renders 酒馆状态 and 导出 in play sessions and opens status on click', () => {
    const onOpenStatus = vi.fn()
    const view = renderActions(undefined, { onOpenStatus })

    const status = view.container.querySelector('[data-tavern-header-status=""]')
    const exportBtn = view.container.querySelector('[data-tavern-header-export=""]')
    expect(status?.textContent).toContain('酒馆状态')
    expect(exportBtn?.textContent).toContain('导出')
    expect(status?.querySelector('svg')).not.toBeNull()
    expect(exportBtn?.querySelector('svg')).not.toBeNull()

    fireEvent.click(status!)
    expect(onOpenStatus).toHaveBeenCalledExactlyOnceWith(sessionId)
  })

  it('calls the export-story route and downloads the Markdown blob', async () => {
    const calls = stubExportFetch(() => Promise.resolve(new Response(JSON.stringify({
      filename: 'story.md',
      markdown: '# 故事正文\n',
    }), { status: 200 })))
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:story')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    const clicks: { href: string; download: string }[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ href: this.href, download: this.download })
    })

    const view = renderActions('tavern-play')
    fireEvent.click(view.container.querySelector('[data-tavern-header-export=""]')!)

    await waitFor(() => { expect(clicks).toEqual([{ href: 'blob:story', download: 'story.md' }]) })
    expect(calls.map(url => url.replace(/^\.\//, '/')))
      .toEqual(['/api/tavern/sessions/sess-tavern/export-story'])
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(createObjectURL.mock.calls[0]?.[0]).toBeInstanceOf(Blob)
    expect((createObjectURL.mock.calls[0]?.[0] as Blob).type).toBe('text/markdown;charset=utf-8')
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:story')
  })

  it('shows the localized error alert when export fails', async () => {
    stubExportFetch(() => Promise.resolve(new Response('{"error":"读取失败"}', { status: 500 })))
    const view = renderActions('tavern-play')
    fireEvent.click(view.container.querySelector('[data-tavern-header-export=""]')!)

    await waitFor(() => {
      expect(view.container.querySelector('[role="alert"]')?.textContent)
        .toBe('导出失败：读取失败')
    })
  })

  it('renders nothing for scenario-creator sessions', () => {
    const view = renderActions('scenario-creator')
    expect(view.container.querySelector('[data-tavern-header-status=""]')).toBeNull()
    expect(view.container.querySelector('[data-tavern-header-export=""]')).toBeNull()
    expect(view.container.textContent).toBe('')
  })
})
