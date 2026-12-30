import { afterEach, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import {
  allowAllAccess,
  contextMenuHook,
  makeTranslate,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

export const t = makeTranslate(zh)

/** A hook a dock slot never calls, so reaching it is a test defect. */
const unusedHook = (): never => { throw new Error('unused slot runtime hook') }

/** The session-scoped slot props a dock receives. */
export const standardSession = {
  useSession: unusedHook,
  useProjection: unusedHook,
  useConversation: unusedHook,
  useInput: unusedHook,
  useChat: unusedHook,
  useTrajectory: unusedHook,
  usePanelInfo: unusedHook,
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
} as Omit<GlobalStandardProps & SessionStandardProps, 'sessionId' | 'useSessions'>

/** A `useSessions` seat answering one session's preset and running state. */
export function sessionsSeat(preset?: string, running = false) {
  return ((selector: (state: {
    ids: readonly SessionId[]
    byId: Record<string, unknown>
    phase: string
  }) => unknown) => selector({
    ids: ['sess-dock' as SessionId],
    phase: 'ready',
    byId: {
      'sess-dock': { id: 'sess-dock', projectionValues: { agentPreset: preset }, running },
    },
  })) as never
}

/** A fetch stub whose calls carry the request init a test asserts on. */
type FetchCall = readonly [string | URL | Request, RequestInit | undefined]

/** Stub `fetch` with a response and return the recorded calls. */
export function stubFetch(respond: (url: string) => Promise<Response>): ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } } {
  const fetchMock = vi.fn((input: string | URL | Request, _init?: RequestInit) =>
    respond(input instanceof Request ? input.url : input.toString()))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock as ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } }
}

/** The background route answer a test controls. */
export function backgroundResponse(options: {
  readonly candidates?: readonly unknown[]
  readonly candidatesRunning?: boolean
  readonly settlementRunning?: boolean
} = {}): Response {
  return new Response(JSON.stringify({
    candidates: options.candidates ?? [],
    statuses: {
      candidates: { status: options.candidatesRunning === true ? 'running' : 'done' },
      settlement: { status: options.settlementRunning === true ? 'running' : 'done' },
    },
  }), { status: 200 })
}
