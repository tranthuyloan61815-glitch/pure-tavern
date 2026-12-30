// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PaneId, TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { parseClassicChatClientText } from '../src/client/api.ts'
import { TAVERN_UI_NS, zh } from '../src/client/locales.ts'
import { TavernBrandMark } from '../src/client/TavernBrandMark.tsx'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { TavernComposerDock, TavernHeroOptions } from '../src/client/TavernDockControls.tsx'
import { TavernMvuPanel } from '../src/client/TavernMvuPanel.tsx'
import { TavernStudioPanel } from '../src/client/TavernStudioPanel.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const unusedHook = (): never => { throw new Error('unused slot runtime hook') }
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

describe('Pure Tavern client-ui components', () => {
  it('parses classic SillyTavern JSONL exports skipping chat header metadata', () => {
    const jsonl = [
      JSON.stringify({ user_name: 'Hero', character_name: 'Alice', chat_metadata: {} }),
      JSON.stringify({ name: 'Alice', is_user: false, is_system: false, mes: 'Hi there!', swipes: ['Hi there!', 'Hello!'], swipe_id: 1 }),
      JSON.stringify({ name: 'Hero', is_user: true, is_system: false, mes: 'How are you?' }),
    ].join('\n')
    const items = parseClassicChatClientText(jsonl)
    expect(items).toEqual([
      { role: 'assistant', text: 'Hello!', name: 'Alice', swipes: ['Hi there!', 'Hello!'], swipeIndex: 1 },
      { role: 'user', text: 'How are you?', name: 'Hero', swipes: ['How are you?'], swipeIndex: 0 },
    ])
  })

  it('clamps a classic-chat swipe index that points past the swipe list', () => {
    // SillyTavern can leave swipe_id past the end after a swipe is deleted. An
    // unclamped index imported a cursor that addresses no swipe and fell back to
    // `mes`, which is not any swipe's text.
    const line = (obj: Record<string, unknown>): string => JSON.stringify(obj)
    const past = parseClassicChatClientText(
      line({ name: 'A', is_user: false, mes: 'base', swipes: ['s0', 's1'], swipe_id: 7 }),
    )[0]
    expect(past?.swipeIndex).toBe(1)
    expect(past?.text).toBe('s1')

    const negative = parseClassicChatClientText(
      line({ name: 'A', is_user: false, mes: 'base', swipes: ['s0', 's1'], swipe_id: -3 }),
    )[0]
    expect(negative?.swipeIndex).toBe(0)
    expect(negative?.text).toBe('s0')
  })

  it('renders Pure Tavern brand chalice emblem SVG', () => {
    const view = render(<TavernBrandMark size={28} className="mark" />)
    const svg = view.container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('width')).toBe('28')
    expect(svg?.getAttribute('class')).toBe('mark')
  })

  it('renders MVU variable tree and submits script mutations to /api/tavern', async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/mvu') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          variables: { hero: { hp: 85 }, mood: 'calm' },
          lastDiff: [],
          summary: 'Initial seed',
        }), { status: 200 })
      }
      if (url.endsWith('/mvu') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          variables: { hero: { hp: 95 }, mood: 'calm' },
          summary: 'Manual variable update',
        }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const t = makeTranslate(zh)
    const tabInfo: SidebarRightTabInfo = {
      sidebar: { expanded: true, fullscreen: false },
      panel: { id: 'pane-1' as PaneId, isFloating: false },
      tab: {
        id: 'tab-1' as TabId,
        kind: 'tavern-mvu',
        contentId: 'tavern-mvu',
        title: 'MVU',
        visible: true,
        signal: new AbortController().signal,
        navigation: {
          address: 'tavern-mvu',
          params: undefined,
          revision: 0,
        },
        actions: {
          bindCommands: () => () => {},
          openResource: () => {},
          openTab: () => {},
          close: () => {},
        },
      },
    }

    const view = render(
      <TavernMvuPanel
        {...standardSession}
        useTabInfo={() => tabInfo}
        sessionId={'sess-mvu' as SessionId}
        t={t}
      />,
    )

    await waitFor(() => {
      expect(view.getByText('$.hero.hp')).toBeDefined()
      expect(view.getByText('85')).toBeDefined()
    })

    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '$.hero.hp += 10' } })
    await act(async () => {
      fireEvent.click(view.getByText('执行更新提交'))
    })

    expect(fetchMock).toHaveBeenCalledWith(
      './api/tavern/sessions/sess-mvu/mvu',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ script: '$.hero.hp += 10' }),
      }),
    )
  })

  it('triggers Studio/MVU launchers and QuickReply commands from hero and dock', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      result: { handled: true, output: 'Rolled d20 -> 17', varOps: [] },
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const t = makeTranslate(zh)
    const promptSpy = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const sessionBinding = {
      binding: () => ({
        session: { prompt: promptSpy },
      }),
    }

    const openStudio = vi.fn()
    const openMvu = vi.fn()
    const openCreateScenario = vi.fn()
    const quickReplies = createSnapshotStore([
      { id: 'qr1', label: '掷骰', message: '/roll 1d20', executeOnClick: true, order: 0 },
      { id: 'qr2', label: '继续剧情', message: '请接着描述接下来的情景。', executeOnClick: true, order: 1 },
    ])

    const heroView = render(
      <TavernHeroOptions
        {...standardSession}
        onOpenSession={vi.fn()}
        sessionId={'sess-1' as SessionId}
        sessions={sessionBinding}
        useQuickReplies={bindSnapshotSelector(quickReplies)}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        openStudio={openStudio}
        openMvu={openMvu}
        openCreateScenario={openCreateScenario}
        t={t}
      />,
    )
    fireEvent.click(heroView.getByText('选择角色卡开局'))
    expect(openStudio).toHaveBeenCalledWith('sess-1', 'cards')
    fireEvent.click(heroView.getByText('+ 制作剧本'))
    expect(openCreateScenario).toHaveBeenCalledTimes(1)

    const dockView = render(
      <TavernComposerDock
        {...standardSession}
        onOpenSession={vi.fn()}
        sessionId={'sess-1' as SessionId}
        sessions={sessionBinding}
        useQuickReplies={bindSnapshotSelector(quickReplies)}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        openStudio={openStudio}
        openMvu={openMvu}
        openCreateScenario={openCreateScenario}
        t={t}
      />,
    )
    // 工作室/酒馆状态/制作剧本入口已归位左右侧边栏，底部 Dock 仅保留快捷回复与行动候选项
    expect(dockView.queryByText('酒馆状态')).toBeNull()
    expect(within(dockView.container).queryByText('+ 制作剧本')).toBeNull()

    await act(async () => {
      fireEvent.click(dockView.getByText('掷骰'))
    })
    await waitFor(() => {
      expect(dockView.getByText('Rolled d20 -> 17')).toBeDefined()
    })

    await act(async () => {
      fireEvent.click(dockView.getByText('继续剧情'))
    })
    expect(promptSpy).toHaveBeenCalledWith([{ type: 'text', text: '请接着描述接下来的情景。' }], 'queue')
    expect(TAVERN_UI_NS).toBe('tavernClientUi')
  })

  it('exposes New Scenario launcher in Studio banner with or without an active scenario', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/cards')) return new Response(JSON.stringify({ cards: [] }), { status: 200 })
      if (url.includes('/presets')) return new Response(JSON.stringify({ presets: [] }), { status: 200 })
      if (url.includes('/worldbooks')) return new Response(JSON.stringify({ books: [] }), { status: 200 })
      if (url.includes('/regex')) return new Response(JSON.stringify({ rules: [] }), { status: 200 })
      if (url.includes('/scripts')) return new Response(JSON.stringify({ scripts: [] }), { status: 200 })
      if (url.includes('/memories')) return new Response(JSON.stringify({ memories: [] }), { status: 200 })
      if (url.includes('/cast')) return new Response(JSON.stringify({ members: [] }), { status: 200 })
      if (url.includes('/user-profile')) {
        return Response.json({ profile: { draftText: '', confirmedText: '', defaultEnabled: true, updatedAt: 1 } })
      }
      if (url.includes('/themes')) return new Response(JSON.stringify({ themes: [] }), { status: 200 })
      if (url.includes('/quick-replies')) return new Response(JSON.stringify({ items: [] }), { status: 200 })
      return new Response('{}', { status: 200 })
    }))

    const t = makeTranslate(zh)
    const onEditScenario = vi.fn()
    const onCreateScenario = vi.fn()
    const studioTabInfo: SidebarRightTabInfo = {
      sidebar: { expanded: true, fullscreen: false },
      panel: { id: 'pane-1' as PaneId, isFloating: false },
      tab: {
        id: 'tab-studio' as TabId,
        kind: 'tavern-studio',
        contentId: 'tavern-studio',
        title: 'Studio',
        visible: true,
        signal: new AbortController().signal,
        navigation: { address: 'tavern-studio', params: undefined, revision: 0 },
        actions: { bindCommands: () => () => {}, openResource: () => {}, openTab: () => {}, close: () => {} },
      },
    }

    const view = render(
      <TavernStudioPanel
        {...standardSession}
        onOpenSession={vi.fn()}
        useTabInfo={() => studioTabInfo}
        sessionId={'sess-studio' as SessionId}
        sessions={{}}
        onCreateScenario={onCreateScenario}
        t={t}
      />,
    )
    expect(view.getByText('当前剧本：自由模式（未选具体剧本）')).toBeDefined()
    fireEvent.click(view.getByText('+ 制作剧本'))
    expect(onCreateScenario).toHaveBeenCalledTimes(1)

    view.rerender(
      <TavernStudioPanel
        {...standardSession}
        onOpenSession={vi.fn()}
        useTabInfo={() => studioTabInfo}
        sessionId={'sess-studio' as SessionId}
        sessions={{}}
        activeScenario={{ workspaceId: 'ws-1', title: '苍白庄园' }}
        onEditScenario={onEditScenario}
        onCreateScenario={onCreateScenario}
        t={t}
      />,
    )
    expect(view.getByText('当前剧本：苍白庄园')).toBeDefined()
    fireEvent.click(view.getByText('剧本设定'))
    expect(onEditScenario).toHaveBeenCalledWith('ws-1', '苍白庄园')
  })

  it('renders creator starters and published play launchers inside scenario-creator sessions', async () => {
    const t = makeTranslate(zh)
    const promptSpy = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const playScenario = vi.fn()
    const editScenario = vi.fn()
    const openStudio = vi.fn()
    const creatorSessions = ((selector: (state: { ids: readonly SessionId[]; byId: Record<string, unknown>; phase: string }) => unknown) =>
      selector({
        ids: ['sess-creator' as SessionId],
        phase: 'ready',
        byId: {
          'sess-creator': {
            id: 'sess-creator',
            projectionValues: { agentPreset: 'scenario-creator' },
          },
        },
      })) as never

    const scenariosStore = createSnapshotStore([
      {
        workspaceId: 'ws-created',
        title: '霓虹雨夜',
        synopsis: '都市侦探剧本',
        directory: '/dsh/scenarios/neon-rain',
        worldInfoIds: [],
        regexIds: [],
        creatorSessionId: 'sess-creator',
        createdAt: 1,
        updatedAt: 2,
      },
    ])

    const creatorHero = render(
      <TavernHeroOptions
        {...standardSession}
        onOpenSession={vi.fn()}
        useSessions={creatorSessions}
        sessionId={'sess-creator' as SessionId}
        sessions={{ binding: () => ({ session: { prompt: promptSpy } }) }}
        useQuickReplies={bindSnapshotSelector(createSnapshotStore([]))}
        useScenarios={bindSnapshotSelector(scenariosStore)}
        openStudio={openStudio}
        openMvu={vi.fn()}
        t={t}
      />,
    )
    expect(creatorHero.getByText(/聊创意或拖入小说/)).toBeDefined()
    await act(async () => {
      fireEvent.click(creatorHero.getByText('✨ 从零构思新剧本'))
    })
    expect(promptSpy).toHaveBeenCalledOnce()

    const creatorDock = render(
      <TavernComposerDock
        {...standardSession}
        onOpenSession={vi.fn()}
        useSessions={creatorSessions}
        sessionId={'sess-creator' as SessionId}
        sessions={{ binding: () => ({ session: { prompt: promptSpy } }) }}
        useQuickReplies={bindSnapshotSelector(createSnapshotStore([]))}
        useScenarios={bindSnapshotSelector(scenariosStore)}
        openStudio={openStudio}
        openMvu={vi.fn()}
        playScenario={playScenario}
        editScenario={editScenario}
        t={t}
      />,
    )
    fireEvent.click(within(creatorDock.container).getByText('进入「霓虹雨夜」开玩 ▶'))
    expect(playScenario).toHaveBeenCalledWith('ws-created')
    fireEvent.click(within(creatorDock.container).getByText('微调设定'))
    expect(editScenario).toHaveBeenCalledWith('ws-created', '霓虹雨夜')
  })
})
