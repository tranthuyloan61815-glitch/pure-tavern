// @vitest-environment jsdom
/**
 * The hero options and composer dock: the creator-mode starters, the classic
 * chat import, the candidate panel's polling and regeneration, and the quick
 * replies that run a slash command or a prompt.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess,
  bindSnapshotSelector,
  contextMenuHook,
  makeTranslate,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  TavernQuickReply,
  TavernScenarioProfile,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import {
  TavernComposerDock,
  TavernHeroOptions,
  TavernNextStepSuggestions,
} from '../src/client/TavernDockControls.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

/** Mirror the locale runtime's `{{param}}` interpolation over the test `t` stub. */
const tLocale = (key: 'candidates.focusCastPrompt', params: Record<string, unknown>): string =>
  t(key, params).replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match)

/** A hook a dock slot never calls, so reaching it is a test defect. */
const unusedHook = (): never => { throw new Error('unused slot runtime hook') }

/** The session-scoped slot props a dock receives. */
const standardSession = {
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
function sessionsSeat(preset?: string, running = false) {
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

/** One quick reply. */
function quickReply(overrides: Partial<TavernQuickReply> & Pick<TavernQuickReply, 'id' | 'label'>): TavernQuickReply {
  return { message: '内容', order: 0, ...overrides }
}

/** One published scenario. */
function scenario(overrides: Partial<TavernScenarioProfile> & Pick<TavernScenarioProfile, 'workspaceId' | 'title'>): TavernScenarioProfile {
  return {
    synopsis: '', directory: '/p', worldInfoIds: [], regexIds: [],
    createdAt: 0, updatedAt: 0, ...overrides,
  }
}

/** A fetch stub whose calls carry the request init a test asserts on. */
type FetchCall = readonly [string | URL | Request, RequestInit | undefined]

/** Stub `fetch` with a response and return the recorded calls. */
function stubFetch(respond: (url: string) => Promise<Response>): ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } } {
  const fetchMock = vi.fn((input: string | URL | Request, _init?: RequestInit) =>
    respond(input instanceof Request ? input.url : input.toString()))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock as ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } }
}

/** The background route answer a test controls. */
function backgroundResponse(options: {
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

/** The `/cast` route answer a test controls. */
function castResponse(members: readonly Record<string, unknown>[]): Response {
  return new Response(JSON.stringify({ cast: members }), { status: 200 })
}

/** A file whose text a test controls. */
function makeFile(name: string, text: string): File {
  const file = new File([text], name, { type: 'application/octet-stream' })
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(text), configurable: true })
  return file
}

/** Pick a file on a hidden input. */
function pickFile(input: HTMLInputElement, file: File | undefined): void {
  Object.defineProperty(input, 'files', { value: file === undefined ? [] : [file], configurable: true })
  fireEvent.change(input)
}

const chat = [
  JSON.stringify({ user_name: 'Hero', character_name: 'Alice', chat_metadata: {} }),
  JSON.stringify({ name: 'Alice', is_user: false, is_system: false, mes: 'Hi' }),
].join('\n')

describe('hero options in creator mode', () => {
  it('sends the adapt starter and opens the library', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const prompt = vi.fn((_content: unknown, _mode: string) => Promise.resolve({ ok: true as const, value: { accepted: true as const } }))
    const openStudio = vi.fn()
    const view = render(
      <TavernHeroOptions
        {...standardSession}
        useSessions={sessionsSeat('scenario-creator')}
        sessionId={'sess-dock' as SessionId}
        sessions={{ binding: () => ({ session: { prompt } }) }}
        useQuickReplies={bindSnapshotSelector(createSnapshotStore([]))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        openStudio={openStudio}
        openMvu={vi.fn()}
        t={t}
      />,
    )

    await act(async () => {
      fireEvent.click(view.getByText('🃏 基于现有资产改编'))
      await Promise.resolve()
    })
    expect(prompt).toHaveBeenCalledOnce()
    expect((prompt.mock.calls[0]![0] as { text: string }[])[0]!.text).toContain('tavern_list_assets')

    fireEvent.click(view.getByText('打开资产库'))
    expect(openStudio).toHaveBeenCalledWith('sess-dock', 'cards')
  })

  it('does nothing when no session is bound', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const view = render(
      <TavernHeroOptions
        {...standardSession}
        useSessions={sessionsSeat('scenario-creator')}
        sessionId={'sess-dock' as SessionId}
        sessions={{ binding: () => undefined }}
        useQuickReplies={bindSnapshotSelector(createSnapshotStore([]))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        openStudio={vi.fn()}
        openMvu={vi.fn()}
        t={t}
      />,
    )
    await act(async () => {
      fireEvent.click(view.getByText('✨ 从零构思新剧本'))
      await Promise.resolve()
    })
    // Nothing was sent, so no error line appears either.
    expect(view.container.querySelector('[class*="errorLine"]')).toBeNull()
  })

  it('reports a refused starter through the error line', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const view = render(
      <TavernHeroOptions
        {...standardSession}
        useSessions={sessionsSeat('scenario-creator')}
        sessionId={'sess-dock' as SessionId}
        sessions={{ binding: () => ({ session: { prompt: (_content: unknown, _mode: string) => Promise.reject(new Error('发送被拒')) } }) }}
        useQuickReplies={bindSnapshotSelector(createSnapshotStore([]))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        openStudio={vi.fn()}
        openMvu={vi.fn()}
        t={t}
      />,
    )
    await act(async () => {
      fireEvent.click(view.getByText('✨ 从零构思新剧本'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('发送被拒') })
  })

  it('reports a starter rejection that is not an Error', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
    const rejection = Promise.reject('裸拒绝')
    const view = render(
      <TavernHeroOptions
        {...standardSession}
        useSessions={sessionsSeat('scenario-creator')}
        sessionId={'sess-dock' as SessionId}
        sessions={{ binding: () => ({ session: { prompt: () => rejection } }) }}
        useQuickReplies={bindSnapshotSelector(createSnapshotStore([]))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        openStudio={vi.fn()}
        openMvu={vi.fn()}
        t={t}
      />,
    )
    await act(async () => {
      fireEvent.click(view.getByText('✨ 从零构思新剧本'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸拒绝') })
  })
})

describe('hero classic chat import', () => {
  /** Render the ordinary-mode hero with a tavern service. */
  function renderHero(tavern?: unknown) {
    return render(
      <TavernHeroOptions
        {...standardSession}
        useSessions={sessionsSeat()}
        sessionId={'sess-dock' as SessionId}
        sessions={{ binding: () => undefined, ...(tavern === undefined ? {} : { tavern: tavern as never }) }}
        useQuickReplies={bindSnapshotSelector(createSnapshotStore([]))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        openStudio={vi.fn()}
        openMvu={vi.fn()}
        t={t}
      />,
    )
  }

  it('imports a transcript and reports nothing on success', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const importClassicChat = vi.fn((_request: { format: string }) => Promise.resolve({ ok: true as const, value: { importedCount: 1 } }))
    const view = renderHero({ importClassicChat })
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      pickFile(input, makeFile('chat.jsonl', chat))
      await Promise.resolve()
    })
    await waitFor(() => { expect(importClassicChat).toHaveBeenCalled() })
    expect(importClassicChat.mock.calls[0]![0]).toMatchObject({ format: 'jsonl' })
    expect(view.container.querySelector('[class*="errorLine"]')).toBeNull()
  })

  it('reads a `.json` transcript as the JSON format', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const importClassicChat = vi.fn((_request: { format: string }) => Promise.resolve({ ok: true as const, value: { importedCount: 1 } }))
    const view = renderHero({ importClassicChat })
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      pickFile(input, makeFile('chat.JSON', chat))
      await Promise.resolve()
    })
    await waitFor(() => { expect(importClassicChat).toHaveBeenCalled() })
    expect(importClassicChat.mock.calls[0]![0]).toMatchObject({ format: 'json' })
  })

  it('does nothing when the picker is dismissed or no service is injected', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const importClassicChat = vi.fn((_request: { format: string }) => Promise.resolve({ ok: true as const, value: { importedCount: 0 } }))
    const view = renderHero({ importClassicChat })
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      pickFile(input, undefined)
      await Promise.resolve()
    })
    expect(importClassicChat).not.toHaveBeenCalled()

    const bare = renderHero()
    const bareInput = bare.container.querySelector('input[type="file"]') as HTMLInputElement
    await act(async () => {
      pickFile(bareInput, makeFile('chat.jsonl', chat))
      await Promise.resolve()
    })
    expect(bare.container.querySelector('[class*="errorLine"]')).toBeNull()
  })

  it('reports an empty transcript through the error line', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const importClassicChat = vi.fn((_request: { format: string }) => Promise.resolve({ ok: true as const, value: { importedCount: 0 } }))
    const view = renderHero({ importClassicChat })
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      pickFile(input, makeFile('chat.jsonl', '   '))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('聊天记录文件为空') })
    expect(importClassicChat).not.toHaveBeenCalled()
  })

  it('reports a refused import through the error line', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const importClassicChat = vi.fn(() => Promise.resolve({ ok: false as const, error: { message: '会话已关闭' } }))
    const view = renderHero({ importClassicChat })
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      pickFile(input, makeFile('chat.jsonl', chat))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('会话已关闭') })
  })

  it('reports an import rejection that is not an Error', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
    const importClassicChat = vi.fn(() => Promise.reject('裸导入错误'))
    const view = renderHero({ importClassicChat })
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      pickFile(input, makeFile('chat.jsonl', chat))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸导入错误') })
  })

  it('opens the quick-start flow when the host injects one', () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const openQuickStart = vi.fn()
    const openStudio = vi.fn()
    const view = render(
      <TavernHeroOptions
        {...standardSession}
        useSessions={sessionsSeat()}
        sessionId={'sess-dock' as SessionId}
        sessions={{ binding: () => undefined }}
        useQuickReplies={bindSnapshotSelector(createSnapshotStore([]))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        openStudio={openStudio}
        openMvu={vi.fn()}
        openQuickStart={openQuickStart}
        t={t}
      />,
    )
    fireEvent.click(view.getByText('选择角色卡开局'))
    expect(openQuickStart).toHaveBeenCalledWith('sess-dock')
    expect(openStudio).not.toHaveBeenCalled()
  })

  it('opens the hidden file input from the import button', () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const view = renderHero()
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement
    const click = vi.fn()
    Object.defineProperty(input, 'click', { value: click, configurable: true })

    fireEvent.click(view.getByText('导入经典记录 (.jsonl)'))
    expect(click).toHaveBeenCalled()
  })
})

describe('composer dock content', () => {
  /** Render the dock with the given lists and services. */
  function renderDock(options: {
    readonly preset?: string
    readonly running?: boolean
    readonly quickReplies?: readonly TavernQuickReply[]
    readonly scenarios?: readonly TavernScenarioProfile[]
    readonly prompt?: (content: unknown, mode: string) => Promise<{ ok: true; value: { accepted: true } }>
    readonly fillDraft?: (id: SessionId, text: string) => boolean
    readonly playScenario?: (id: string) => void
    readonly editScenario?: (id: string, title: string) => void
    readonly openMvu?: (id: SessionId) => void
    readonly tavern?: {
      readonly regenerateSwipe: (request: {
        readonly sessionId: SessionId
        readonly targetSeq: number
        readonly guidance?: string
      }) => Promise<{ ok: true; value: { accepted: true; targetSeq: number; swipeIndex: number } }>
    }
  } = {}) {
    return render(
      <TavernComposerDock
        {...standardSession}
        useSessions={sessionsSeat(options.preset, options.running)}
        sessionId={'sess-dock' as SessionId}
        sessions={{
          binding: () => (options.prompt === undefined ? undefined : { session: { prompt: options.prompt } }),
          ...(options.tavern === undefined ? {} : { tavern: options.tavern as never }),
        }}
        openMvu={options.openMvu ?? vi.fn()}
        useQuickReplies={bindSnapshotSelector(createSnapshotStore(options.quickReplies ?? []))}
        useScenarios={bindSnapshotSelector(createSnapshotStore(options.scenarios ?? []))}
        openStudio={vi.fn()}
        {...(options.fillDraft === undefined ? {} : { fillDraft: options.fillDraft })}
        {...(options.playScenario === undefined ? {} : { playScenario: options.playScenario })}
        {...(options.editScenario === undefined ? {} : { editScenario: options.editScenario })}
        t={t}
      />,
    )
  }

  it('renders nothing when the dock holds no content', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse()))
    const view = renderDock()
    await waitFor(() => { expect(view.container.querySelector('[class*="dockStrip"]')).toBeNull() })
  })

  it('renders a published scenario without the play and edit launchers', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse()))
    // The publish group renders, but each launcher appears only when the host
    // injects it, so an uninjected group carries no button.
    const view = renderDock({
      scenarios: [scenario({ workspaceId: 'ws-1', title: '霓虹雨夜', creatorSessionId: 'sess-dock' })],
    })
    await waitFor(() => { expect(view.container.querySelector('[class*="dockPublishGroup"]')).not.toBeNull() })
    expect(view.container.textContent).not.toContain('进入「霓虹雨夜」开玩')
    expect(view.container.textContent).not.toContain('微调设定')
  })

  it('renders only the scenarios this session published', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse()))
    const view = renderDock({
      scenarios: [
        scenario({ workspaceId: 'ws-1', title: '本局的', creatorSessionId: 'sess-dock' }),
        scenario({ workspaceId: 'ws-2', title: '别局的', creatorSessionId: 'sess-other' }),
      ],
      playScenario: vi.fn(),
    })
    await waitFor(() => { expect(view.container.textContent).toContain('本局的') })
    expect(view.container.textContent).not.toContain('别局的')
  })

  it('generates candidates from the compact action bar', async () => {
    const fetchMock = stubFetch(url => url.includes('/candidates')
      ? Promise.resolve(new Response(JSON.stringify({ candidates: [{ id: 'c1', kind: 'action', text: '推开门' }] }), { status: 200 }))
      : Promise.resolve(backgroundResponse()))
    const regenerateSwipe = vi.fn((_request: {
      readonly sessionId: SessionId
      readonly targetSeq: number
    }) => Promise.resolve({ ok: true as const, value: { accepted: true as const, targetSeq: 1, swipeIndex: 1 } }))
    const view = renderDock({ tavern: { regenerateSwipe } })
    const bar = view.getByTestId('tavern-composer-action-bar')

    await act(async () => {
      fireEvent.click(bar.querySelector('button')!)
      await Promise.resolve()
    })

    const post = fetchMock.mock.calls.find(c => String(c[0]).includes('/candidates'))
    expect(post).toBeDefined()
    expect(String(post![0])).toContain('/api/tavern/sessions/sess-dock/candidates')
    expect((post![1] as RequestInit | undefined)?.method).toBe('POST')
  })

  it('submits rewrite guidance against the latest assistant floor', async () => {
    const regenerateSwipe = vi.fn((_request: {
      readonly sessionId: SessionId
      readonly targetSeq: number
      readonly guidance?: string
    }) => Promise.resolve({ ok: true as const, value: { accepted: true as const, targetSeq: 12, swipeIndex: 1 } }))
    const fetchMock = stubFetch(url => url.includes('/mvu')
      ? Promise.resolve(new Response(JSON.stringify({
        variables: {}, lastDiff: [], summary: '',
        recentFloors: [
          { floor: 1, seq: 10, role: 'assistant', preview: '旧正文' },
          { floor: 2, seq: 11, role: 'user', preview: '继续' },
          { floor: 3, seq: 12, role: 'assistant', preview: '新正文' },
        ],
      }), { status: 200 }))
      : Promise.resolve(backgroundResponse()))
    const view = renderDock({ tavern: { regenerateSwipe } })

    fireEvent.click(view.getByText('重新生成正文'))
    const card = view.getByTestId('composer-rewrite-card')
    expect(card.textContent).toContain('生成后直接替换当前正文（留空则完全重写）')
    const textarea = card.querySelector('textarea[aria-label="例如：保留事件，但减少旁白解释；多写动作细节，对白更短一些。"]') as HTMLTextAreaElement
    expect(textarea).not.toBeNull()
    fireEvent.change(textarea, { target: { value: '  多写动作细节  ' } })

    await act(async () => {
      fireEvent.click(view.getByText('生成并替换正文'))
      await Promise.resolve()
    })

    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/mvu'))).toBe(true)
    expect(regenerateSwipe).toHaveBeenCalledWith({
      sessionId: 'sess-dock',
      targetSeq: 12,
      guidance: '多写动作细节',
    })
    expect(view.queryByTestId('composer-rewrite-card')).toBeNull()
  })

  it('opens the MVU status panel from the compact more menu', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse()))
    const openMvu = vi.fn()
    const view = renderDock({ openMvu, tavern: {} as never })
    const more = Array.from(view.getByTestId('tavern-composer-action-bar').querySelectorAll('button'))
      .find(b => b.textContent === '更多')!

    fireEvent.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(view.getByText('酒馆状态'))
    expect(openMvu).toHaveBeenCalledWith('sess-dock')
  })
})

describe('candidate panel (TavernNextStepSuggestions in composer toolbar)', () => {
  const dockElement = (options: {
    readonly preset?: string
    readonly running?: boolean
    readonly fillDraft?: (id: SessionId, text: string) => boolean
    readonly prompt?: (content: unknown, mode: string) => Promise<{ ok: true; value: { accepted: true } }>
  } = {}) => (
    <TavernNextStepSuggestions
      {...standardSession}
      useSessions={sessionsSeat(options.preset, options.running)}
      locked={false}
      sessionId={'sess-dock' as SessionId}
      sessions={{ binding: () => (options.prompt === undefined ? undefined : { session: { prompt: options.prompt } }) }}
      {...(options.fillDraft === undefined ? {} : { fillDraft: options.fillDraft })}
      t={t}
    />
  )

  const renderWithCandidates = (options: Parameters<typeof dockElement>[0] = {}) => render(dockElement(options))

  const candidates = [
    { id: 'cand-1', kind: 'action', text: '推开门' },
    { id: 'cand-2', kind: 'scene', text: '灯灭了' },
  ]

  const chipButton = (): HTMLButtonElement => {
    const found = Array.from(document.querySelectorAll('button')).find(b => b.getAttribute('aria-haspopup') === 'dialog')
    if (!found) throw new Error('next-step trigger chip not found')
    return found
  }

  it('renders nothing and fetches nothing when there are no candidates', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates: [] })))
    renderWithCandidates()
    await waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
    expect(document.querySelector('[aria-haspopup="dialog"]')).toBeNull()
  })

  it('loads the candidates and toggles the portal panel open and closed', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })

    const toggle = chipButton()
    expect(toggle.textContent).toContain('下一步推荐')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { fireEvent.click(toggle) })
    expect(document.body.textContent).toContain('推开门')
    expect(document.body.textContent).toContain('场景')

    await act(async () => { fireEvent.click(toggle) })
    expect(document.body.textContent).not.toContain('推开门')
  })

  it('polls again while the background task is running', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates, candidatesRunning: true })))
      renderWithCandidates()
      await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
      const before = fetchMock.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
      expect(fetchMock.mock.calls.length).toBeGreaterThan(before)
      expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops polling after a turn ends and the follow-up window passes', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
      renderWithCandidates()
      await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
      const settled = fetchMock.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(3200) })
      expect(fetchMock.mock.calls.length).toBe(settled)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps polling for a few rounds after a turn ends', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
      const view = renderWithCandidates({ running: true })
      await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
      const before = fetchMock.mock.calls.length

      await act(async () => { view.rerender(dockElement({ running: false })) })
      await act(async () => { await vi.advanceTimersByTimeAsync(1600) })

      expect(fetchMock.mock.calls.length).toBeGreaterThan(before)
      expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ends the follow-up window after its three rounds', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
      const view = renderWithCandidates({ running: true })
      await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
      await act(async () => { view.rerender(dockElement({ running: false })) })
      for (let round = 0; round < 4; round += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
      }
      const ended = fetchMock.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(9000) })
      expect(fetchMock.mock.calls.length).toBe(ended)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops a poll response that arrives after unmount', async () => {
    let resolveFirst: (value: Response) => void = () => {}
    stubFetch(() => new Promise<Response>((resolve) => { resolveFirst = resolve }))
    const view = renderWithCandidates()
    view.unmount()

    await act(async () => {
      resolveFirst(backgroundResponse({ candidates }))
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain('推开门')
  })

  it('keeps the candidate list when a poll fails', async () => {
    vi.useFakeTimers()
    try {
      let call = 0
      stubFetch(() => {
        call += 1
        return call === 1
          ? Promise.resolve(backgroundResponse({ candidates, candidatesRunning: true }))
          : Promise.reject(new Error('轮询失败'))
      })
      renderWithCandidates()
      await vi.waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')?.textContent).toContain('2') })
      await act(async () => { await vi.advanceTimersByTimeAsync(1600) })

      expect(chipButton().textContent).toContain('2')
      await act(async () => { fireEvent.click(chipButton()) })
      expect(document.body.textContent).toContain('推开门')
    } finally {
      vi.useRealTimers()
    }
  })

  it('loads nothing in creator mode', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    render(dockElement({ preset: 'scenario-creator' }))
    await waitFor(() => { expect(fetchMock).not.toHaveBeenCalled() })
    expect(document.querySelector('[aria-haspopup="dialog"]')).toBeNull()
  })

  it('regenerates the candidates and closes the guidance row', async () => {
    const fetchMock = stubFetch(url => url.includes('/candidates')
      ? Promise.resolve(new Response(JSON.stringify({ candidates: [{ id: 'c2', kind: 'action', text: '新的候选' }] }), { status: 200 }))
      : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })

    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '按意见重生成')!) })
    expect(document.querySelector('input[aria-label="输入对候选项的方向要求…"]')).not.toBeNull()

    const refreshes = Array.from(document.querySelectorAll('button'))
      .filter(b => b.textContent === '换一批候选')
    expect(refreshes).toHaveLength(2)
    expect(refreshes[1]!.disabled).toBe(true)
    await act(async () => {
      fireEvent.click(refreshes[0]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('新的候选') })
    expect(document.querySelector('input[aria-label="输入对候选项的方向要求…"]')).toBeNull()
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/candidates'))).toBe(true)
  })

  it('regenerates with the guidance the user typed', async () => {
    const fetchMock = stubFetch(url => url.includes('/candidates')
      ? Promise.resolve(new Response(JSON.stringify({ candidates: [] }), { status: 200 }))
      : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })

    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '按意见重生成')!) })
    const guidance = document.querySelector('input[aria-label="输入对候选项的方向要求…"]') as HTMLInputElement
    fireEvent.change(guidance, { target: { value: '  更冒险  ' } })

    const guided = Array.from(document.querySelectorAll('button'))
      .filter(b => b.textContent === '换一批候选').at(-1)!
    await act(async () => {
      fireEvent.click(guided)
      await Promise.resolve()
    })
    await waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
    const post = fetchMock.mock.calls.find(c => String(c[0]).includes('/candidates'))
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ guidance: '更冒险' })
  })

  it('reports a failed regeneration through the status line', async () => {
    stubFetch(url => url.includes('/candidates')
      ? Promise.resolve(new Response('{"error":"生成失败"}', { status: 500 }))
      : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => {
      fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '换一批候选')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('生成失败') })
  })

  it('reports a regeneration rejection that is not an Error', async () => {
    stubFetch(url => url.includes('/candidates')
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
      ? Promise.reject('裸生成错误')
      : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => {
      fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '换一批候选')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('裸生成错误') })
  })

  it('closes the panel from its close button or an outside click', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => {
      fireEvent.click(document.querySelector('[aria-label="关闭"]')!)
    })
    expect(document.body.textContent).not.toContain('推开门')

    await act(async () => { fireEvent.click(chipButton()) })
    expect(document.body.textContent).toContain('推开门')
    await act(async () => { fireEvent.mouseDown(document.body) })
    expect(document.body.textContent).not.toContain('推开门')
  })

  it('fills the draft with the candidate the user picks', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    const fillDraft = vi.fn(() => true)
    renderWithCandidates({ fillDraft })
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    expect(fillDraft).toHaveBeenCalledWith('sess-dock', '推开门')
    expect(document.body.textContent).not.toContain('推开门')
  })

  it('keeps the panel open when the composer blocks the draft', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates({ fillDraft: () => false })
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    expect(document.body.textContent).toContain('正在发送上一条消息')
    expect(document.body.textContent).toContain('推开门')
  })

  it('prompts the session when no draft filler is injected', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    const prompt = vi.fn((_content: unknown, _mode: string) => Promise.resolve({ ok: true as const, value: { accepted: true as const } }))
    renderWithCandidates({ prompt })
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    await waitFor(() => { expect(prompt).toHaveBeenCalled() })
    expect((prompt.mock.calls[0]![0] as { text: string }[])[0]!.text).toBe('推开门')
  })

  it('reports a blocked candidate when no session is bound', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    expect(document.body.textContent).toContain('正在发送上一条消息')
  })

  it('reports a refused candidate prompt', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates({ prompt: (_content: unknown, _mode: string) => Promise.reject(new Error('发送被拒')) })
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    await waitFor(() => { expect(document.body.textContent).toContain('发送被拒') })
  })

  it('reports a candidate prompt rejection that is not an Error', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates({
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
      prompt: (_content: unknown, _mode: string) => Promise.reject('裸发送错误'),
    })
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    await waitFor(() => { expect(document.body.textContent).toContain('裸发送错误') })
  })

  it('renders focus chips only for cast members present in the scene', async () => {
    stubFetch(url => url.includes('/cast')
      ? Promise.resolve(castResponse([
        { id: 'npc-1', name: '林晚', roleSummary: '酒馆老板', presentInScene: true },
        { id: 'npc-2', name: '路人甲', roleSummary: '远处路人', presentInScene: false },
        { id: 'npc-3', name: '沈砚', roleSummary: '剑客', presentInScene: true, currentState: { mood: '警惕' } },
      ]))
      : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })

    await waitFor(() => { expect(document.body.textContent).toContain(t('candidates.focusCastLabel')) })
    const panel = document.querySelector('[role="dialog"]')!
    const buttons = Array.from(panel.querySelectorAll('button'))
    const focusChips = buttons.filter(b => b.textContent === '林晚' || b.textContent === '沈砚' || b.textContent === '路人甲')
    expect(focusChips.map(b => b.textContent)).toEqual(['林晚', '沈砚'])
    expect(panel.querySelector('button[title="警惕"]')?.textContent).toBe('沈砚')
    expect(panel.querySelector('button[title="酒馆老板"]')?.textContent).toBe('林晚')
  })

  it('regenerates candidates with the focused character name when a focus chip is clicked', async () => {
    const fetchMock = stubFetch(url => url.includes('/cast')
      ? Promise.resolve(castResponse([
        { id: 'npc-1', name: '林晚', roleSummary: '酒馆老板', presentInScene: true },
      ]))
      : url.includes('/candidates')
        ? Promise.resolve(new Response(JSON.stringify({ candidates: [{ id: 'c3', kind: 'action', text: '与林晚攀谈' }] }), { status: 200 }))
        : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })

    const expected = tLocale('candidates.focusCastPrompt', { name: '林晚' })
    const panel = document.querySelector('[role="dialog"]')!
    await waitFor(() => {
      expect(Array.from(panel.querySelectorAll('button')).some(b => b.textContent === '林晚')).toBe(true)
    })
    const chip = Array.from(panel.querySelectorAll('button')).find(b => b.textContent === '林晚')!
    await act(async () => {
      fireEvent.click(chip)
      await Promise.resolve()
    })

    const post = fetchMock.mock.calls.find(c => String(c[0]).includes('/candidates') && (c[1] as RequestInit | undefined)?.method === 'POST')
    expect(post).toBeDefined()
    expect(String(post![0])).toContain('/api/tavern/sessions/sess-dock/candidates')
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ guidance: expected })
    await waitFor(() => { expect(document.body.textContent).toContain('与林晚攀谈') })
  })
})

describe('quick replies', () => {
  /** Render the dock with quick replies. */
  function renderWithQuickReplies(options: {
    readonly replies: readonly TavernQuickReply[]
    readonly prompt?: (content: unknown, mode: string) => Promise<{ ok: true; value: { accepted: true } }>
  }) {
    return render(
      <TavernComposerDock
        {...standardSession}
        useSessions={sessionsSeat()}
        sessionId={'sess-dock' as SessionId}
        sessions={{ binding: () => (options.prompt === undefined ? undefined : { session: { prompt: options.prompt } }) }}
        useQuickReplies={bindSnapshotSelector(createSnapshotStore(options.replies))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        openStudio={vi.fn()}
        openMvu={vi.fn()}
        t={t}
      />,
    )
  }

  it('runs a slash command and shows its output', async () => {
    const fetchMock = stubFetch(url => url.includes('/slash')
      ? Promise.resolve(new Response(JSON.stringify({
        result: { handled: true, output: '掷出 17', pipe: '', systemNotice: '', varOps: [] },
      }), { status: 200 }))
      : Promise.resolve(backgroundResponse()))
    const view = renderWithQuickReplies({
      replies: [quickReply({ id: 'q1', label: '掷骰', message: '/roll 1d20' })],
    })
    await waitFor(() => { expect(view.container.textContent).toContain('掷骰') })

    await act(async () => {
      fireEvent.click(view.getByText('掷骰'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('掷出 17') })
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/slash'))).toBe(true)
  })

  it('falls back to the reply label when the slash output is empty', async () => {
    stubFetch(url => url.includes('/slash')
      ? Promise.resolve(new Response(JSON.stringify({
        result: { handled: true, output: '', pipe: '', systemNotice: '', varOps: [] },
      }), { status: 200 }))
      : Promise.resolve(backgroundResponse()))
    const view = renderWithQuickReplies({
      replies: [quickReply({ id: 'q1', label: '空输出', message: '/noop' })],
    })
    await waitFor(() => { expect(view.container.textContent).toContain('空输出') })
    await act(async () => {
      fireEvent.click(view.getByText('空输出'))
      await Promise.resolve()
    })
    // The status line repeats the label the button carries.
    await waitFor(() => { expect(view.container.querySelector('[class*="statusLine"]')?.textContent).toBe('空输出') })
  })

  it('reports a failed slash command', async () => {
    stubFetch(url => url.includes('/slash')
      ? Promise.resolve(new Response('{"error":"命令失败"}', { status: 500 }))
      : Promise.resolve(backgroundResponse()))
    const view = renderWithQuickReplies({
      replies: [quickReply({ id: 'q1', label: '掷骰', message: '/roll' })],
    })
    await waitFor(() => { expect(view.container.textContent).toContain('掷骰') })
    await act(async () => {
      fireEvent.click(view.getByText('掷骰'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('命令失败') })
  })

  it('reports a slash rejection that is not an Error', async () => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
    stubFetch(url => url.includes('/slash') ? Promise.reject('裸命令错误') : Promise.resolve(backgroundResponse()))
    const view = renderWithQuickReplies({
      replies: [quickReply({ id: 'q1', label: '掷骰', message: '/roll' })],
    })
    await waitFor(() => { expect(view.container.textContent).toContain('掷骰') })
    await act(async () => {
      fireEvent.click(view.getByText('掷骰'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸命令错误') })
  })

  it('prompts the session with a plain reply message', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse()))
    const prompt = vi.fn((_content: unknown, _mode: string) => Promise.resolve({ ok: true as const, value: { accepted: true as const } }))
    const view = renderWithQuickReplies({
      replies: [quickReply({ id: 'q1', label: '继续', message: '请继续描述。' })],
      prompt,
    })
    await waitFor(() => { expect(view.container.textContent).toContain('继续') })
    await act(async () => {
      fireEvent.click(view.getByText('继续'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(prompt).toHaveBeenCalled() })
    expect((prompt.mock.calls[0]![0] as { text: string }[])[0]!.text).toBe('请继续描述。')
  })

  it('does nothing for a plain reply when no session is bound', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse()))
    const view = renderWithQuickReplies({
      replies: [quickReply({ id: 'q1', label: '继续', message: '请继续描述。' })],
    })
    await waitFor(() => { expect(view.container.textContent).toContain('继续') })
    await act(async () => {
      fireEvent.click(view.getByText('继续'))
      await Promise.resolve()
    })
    expect(view.container.querySelector('[class*="statusLine"]')).toBeNull()
  })

  it('reports a refused plain reply', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse()))
    const view = renderWithQuickReplies({
      replies: [quickReply({ id: 'q1', label: '继续', message: '请继续描述。' })],
      prompt: (_content: unknown, _mode: string) => Promise.reject(new Error('发送被拒')),
    })
    await waitFor(() => { expect(view.container.textContent).toContain('继续') })
    await act(async () => {
      fireEvent.click(view.getByText('继续'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('发送被拒') })
  })

  it('reports a plain reply rejection that is not an Error', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse()))
    const view = renderWithQuickReplies({
      replies: [quickReply({ id: 'q1', label: '继续', message: '请继续描述。' })],
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
      prompt: (_content: unknown, _mode: string) => Promise.reject('裸发送错误'),
    })
    await waitFor(() => { expect(view.container.textContent).toContain('继续') })
    await act(async () => {
      fireEvent.click(view.getByText('继续'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸发送错误') })
  })

  it('shows the reply message as a title', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse()))
    const view = renderWithQuickReplies({
      replies: [quickReply({ id: 'q1', label: '继续', message: '请继续描述。' })],
    })
    await waitFor(() => { expect(view.container.textContent).toContain('继续') })
    expect(view.container.querySelector('button[title="请继续描述。"]')).not.toBeNull()
  })
})
