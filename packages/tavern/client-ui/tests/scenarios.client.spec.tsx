// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernCardSummary, TavernPreset, TavernScenarioProfile } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { zh } from '../src/client/locales.ts'
import {
  TavernScenarioCreateModal,
  TavernScenarioEditOverlay,
  TavernScenarioHoverBadge,
  type TavernScenarioEditTarget,
} from '../src/client/TavernScenarioModal.tsx'
import {
  SCENARIOS_PANEL_ID,
  TavernScenariosNavIcon,
  TavernScenariosPage,
} from '../src/client/TavernScenariosPage.tsx'

const runtimes: SlotTestRuntime[] = []

afterEach(async () => {
  cleanup()
  for (const runtime of runtimes.splice(0)) await runtime.dispose()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

function resolveRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

function parseRequestBody(init?: RequestInit): Record<string, unknown> {
  const raw = typeof init?.body === 'string' ? init.body : '{}'
  return JSON.parse(raw) as Record<string, unknown>
}

const CARDS: TavernCardSummary[] = [
  {
    cardId: 'card-iris',
    cardRevisionId: 'rev-1',
    name: 'Iris',
    creator: 'Tester',
    tags: [],
    greetingCount: 1,
    firstGreetingPreview: 'Hello!',
    hasAvatar: false,
    worldInfoCount: 0,
    regexCount: 0,
    createdAt: 100,
    updatedAt: 100,
  },
]

const PRESETS: TavernPreset[] = [
  {
    id: 'default-tavern-preset',
    name: 'Pure Tavern Default',
    isDefault: true,
    sampling: { temperature: 0.9, topP: 0.95, maxTokens: 2048 },
    promptOrder: ['main', 'chatHistory'],
    prompts: [],
    createdAt: 100,
    updatedAt: 100,
  },
]

describe('Pure Tavern Scenario modals & hover card badge', () => {
  it('starts a Scenario Creator session via directory flow instead of rendering a creation form modal', async () => {
    const onStartCreateSession = vi.fn()
    const onCancel = vi.fn()
    render(
      <TavernScenarioCreateModal
        open
        busy={false}
        onPicked={vi.fn()}
        onCancel={onCancel}
        onError={vi.fn()}
        onStartCreateSession={onStartCreateSession}
        t={t}
      />,
    )

    await waitFor(() => {
      expect(onCancel).toHaveBeenCalledOnce()
      expect(onStartCreateSession).toHaveBeenCalledOnce()
    })
    expect(screen.queryByRole('heading', { name: '新建剧本' })).toBeNull()
  })

  it('edits an existing Scenario via shell.overlay modal and closes on save', async () => {
    const editTarget = createSnapshotStore<TavernScenarioEditTarget | null>({
      workspaceId: 'ws-1',
      displayTitle: '默认剧本',
    })
    const useEditTarget = bindSnapshotSelector(editTarget)
    const closeEdit = vi.fn(() => { editTarget.set(null) })

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = resolveRequestUrl(input)
      if (url.includes('api/tavern/cards')) return new Response(JSON.stringify({ cards: CARDS }), { status: 200 })
      if (url.includes('api/tavern/presets')) return new Response(JSON.stringify({ presets: PRESETS }), { status: 200 })
      if (url.includes('api/tavern/worldbooks')) return new Response(JSON.stringify({ books: [] }), { status: 200 })
      if (url.includes('api/tavern/regex')) return new Response(JSON.stringify({ rules: [] }), { status: 200 })
      if (url.includes('api/tavern/scripts')) return new Response(JSON.stringify({ scripts: [] }), { status: 200 })
      if (url.endsWith('api/tavern/scenarios/ws-1') && (init?.method === undefined || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            scenario: {
              workspaceId: 'ws-1',
              title: 'default-scenario',
              synopsis: '原始设定',
              directory: '/dsh/scenarios/default-scenario',
              worldInfoIds: [],
              regexIds: [],
              createdAt: 1,
              updatedAt: 1,
            },
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('api/tavern/scenarios/ws-1') && init?.method === 'POST') {
        const payload = parseRequestBody(init)
        expect(payload['synopsis']).toBe('修订后背景设定')
        return new Response(
          JSON.stringify({
            scenario: {
              workspaceId: 'ws-1',
              title: '默认剧本',
              synopsis: '修订后背景设定',
              directory: '/dsh/scenarios/default-scenario',
              worldInfoIds: [],
              regexIds: [],
              createdAt: 1,
              updatedAt: 2,
            },
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })

    render(
      <TavernScenarioEditOverlay
        useEditTarget={useEditTarget}
        closeEdit={closeEdit}
        t={t}
      />,
    )

    await waitFor(() => {
      expect(screen.getByLabelText<HTMLTextAreaElement>('剧情简介与背景设定（可选）').value).toBe('原始设定')
    })
    fireEvent.change(screen.getByLabelText('剧情简介与背景设定（可选）'), { target: { value: '修订后背景设定' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存设定' }))
    })
    await waitFor(() => {
      expect(closeEdit).toHaveBeenCalledOnce()
    })
  })

  it('renders bound card, preset, and synopsis on Scenario hover card without filesystem paths', () => {
    const scenariosStore = createSnapshotStore<readonly TavernScenarioProfile[]>([{
      workspaceId: 'ws-1',
      title: '苍白庄园',
      synopsis: '风暴笼罩古宅。',
      directory: 'C:\\secret\\local\\path',
      defaultCardId: 'card-iris',
      defaultPresetId: 'default-tavern-preset',
      worldInfoIds: [],
      regexIds: [],
      createdAt: 1,
      updatedAt: 1,
    }])
    const cardsStore = createSnapshotStore<readonly TavernCardSummary[]>(CARDS)
    const presetsStore = createSnapshotStore<readonly TavernPreset[]>(PRESETS)

    const { rerender } = render(
      <TavernScenarioHoverBadge
        workspaceId="ws-1"
        title="苍白庄园"
        useScenarios={bindSnapshotSelector(scenariosStore)}
        useCards={bindSnapshotSelector(cardsStore)}
        usePresets={bindSnapshotSelector(presetsStore)}
        t={t}
      />,
    )
    expect(screen.getByText('角色卡：Iris')).toBeTruthy()
    expect(screen.getByText('预设：Pure Tavern Default')).toBeTruthy()
    expect(screen.getByText('风暴笼罩古宅。')).toBeTruthy()
    expect(screen.queryByText(/secret/)).toBeNull()

    rerender(
      <TavernScenarioHoverBadge
        workspaceId="ws-unconfigured"
        title="默认剧本"
        useScenarios={bindSnapshotSelector(scenariosStore)}
        useCards={bindSnapshotSelector(cardsStore)}
        usePresets={bindSnapshotSelector(presetsStore)}
        t={t}
      />,
    )
    expect(screen.getByText('未配置剧本设定（右键可绑定默认卡与设定）')).toBeTruthy()
  })

  it('renders TavernScenariosNavIcon SVG with expected size', async () => {
    const runtime = await SlotTestRuntime.create()
    runtimes.push(runtime)
    await runtime.declare({ 'sidebar.panellist': { kind: 'list', scope: 'root' } })
    runtime.ctx.slots.inject('sidebar.panellist', () => runtime.ctx.slots.register({
      name: 'sidebar.panellist',
      id: SCENARIOS_PANEL_ID,
      order: 25,
      label: '剧本库',
    }, TavernScenariosNavIcon))
    const { container } = runtime.renderSlot('sidebar.panellist', { size: 16, active: false })
    const svg = container.querySelector('svg')
    expect(SCENARIOS_PANEL_ID).toBe('tavern-scenarios')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('width')).toBe('16')
  })

  it('renders Scenarios Library page with search filter, actions, and delete confirmation', async () => {
    const scenariosStore = createSnapshotStore<readonly TavernScenarioProfile[]>([
      {
        workspaceId: 'ws-default',
        title: 'default-scenario',
        synopsis: '',
        directory: 'C:\\tavern\\default-scenario',
        worldInfoIds: [],
        regexIds: [],
        createdAt: 100,
        updatedAt: 100,
      },
      {
        workspaceId: 'ws-manor',
        title: '苍白庄园',
        synopsis: '风暴夜降临神秘庄园。',
        directory: 'C:\\tavern\\scenarios\\manor',
        defaultCardId: 'card-iris',
        defaultPresetId: 'default-tavern-preset',
        worldInfoIds: ['wb-1', 'wb-2'],
        regexIds: ['rx-1'],
        createdAt: 200,
        updatedAt: 500,
      },
    ])
    const workspacesStore = createSnapshotStore({
      items: [
        {
          workspaceId: 'ws-default' as WorkspaceId,
          path: 'C:\\tavern\\default-scenario',
          title: 'default-scenario',
          sessionIds: [],
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
        {
          workspaceId: 'ws-manor' as WorkspaceId,
          path: 'C:\\tavern\\scenarios\\manor',
          title: '苍白庄园',
          sessionIds: ['s-1' as SessionId, 's-2' as SessionId],
          createdAt: '2026-01-02T00:00:00Z',
          updatedAt: '2026-01-02T00:00:00Z',
        },
        {
          workspaceId: 'ws-extra' as WorkspaceId,
          path: 'C:\\tavern\\scenarios\\extra',
          title: '亚朵夜谭',
          sessionIds: ['s-3' as SessionId],
          createdAt: '2026-01-03T00:00:00Z',
          updatedAt: '2026-01-03T00:00:00Z',
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      phase: 'ready',
      state: 'ready',
      message: null,
    } as never)
    const cardsStore = createSnapshotStore<readonly TavernCardSummary[]>(CARDS)
    const presetsStore = createSnapshotStore<readonly TavernPreset[]>(PRESETS)

    const onPlayScenario = vi.fn()
    const onEditScenario = vi.fn()
    const onCreateScenario = vi.fn()
    const onDeleteScenario = vi.fn(async () => {})
    const onRefresh = vi.fn(async () => {})
    const unusedHook = (): never => { throw new Error('unused slot hook') }

    const { container } = render(
      <TavernScenariosPage
        useWorkspaces={bindSnapshotSelector(workspacesStore)}
        useScenarios={bindSnapshotSelector(scenariosStore)}
        useCards={bindSnapshotSelector(cardsStore)}
        usePresets={bindSnapshotSelector(presetsStore)}
        useSessions={unusedHook as never}
        useSessionStatus={unusedHook}
        useSessionRetainInfo={unusedHook}
        usePanelInfo={unusedHook}
        useResource={unusedHook}
        useContextMenu={contextMenuHook()}
        {...allowAllAccess}
        defaultWorkspaceTitle="默认剧本"
        onPlayScenario={onPlayScenario}
        onEditScenario={onEditScenario}
        onCreateScenario={onCreateScenario}
        onDeleteScenario={onDeleteScenario}
        onRefresh={onRefresh}
        t={t}
      />,
    )

    expect(onRefresh).toHaveBeenCalledOnce()
    const cards = Array.from(container.querySelectorAll('article[data-scenario-id]'))
    expect(cards.map(el => el.getAttribute('data-scenario-id'))).toEqual(['ws-extra', 'ws-manor', 'ws-default'])
    expect(screen.getByText('自由工坊')).toBeTruthy()
    expect(screen.getByText('Iris')).toBeTruthy()
    expect(screen.getByText('2 本世界书')).toBeTruthy()
    expect(screen.getByText('2 个对话')).toBeTruthy()

    // 搜索过滤并清空
    const searchInput = screen.getByPlaceholderText('搜索剧本名称、简介、角色卡或预设…')
    fireEvent.change(searchInput, { target: { value: 'Iris' } })
    expect(container.querySelectorAll('article[data-scenario-id]').length).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }))
    expect(container.querySelectorAll('article[data-scenario-id]').length).toBe(3)

    // 卡片动作与顶部新建剧本
    fireEvent.click(screen.getByRole('button', { name: '制作剧本' }))
    expect(onCreateScenario).toHaveBeenCalledOnce()

    const manorCard = container.querySelector('article[data-scenario-id="ws-manor"]')!
    fireEvent.click(manorCard.querySelector('button')!)
    expect(onPlayScenario).toHaveBeenCalledWith('ws-manor')

    const settingsButtons = screen.getAllByRole('button', { name: '剧本设定' })
    fireEvent.click(settingsButtons[1]!)
    expect(onEditScenario).toHaveBeenCalledWith('ws-manor', '苍白庄园')

    // 默认工坊没有删除按钮，普通剧本弹窗二次勾选确认后才删除
    const defaultCard = container.querySelector('article[data-scenario-id="ws-default"]')!
    expect(defaultCard.querySelector('button[aria-label="删除"]')).toBeNull()

    fireEvent.click(manorCard.querySelector('button[aria-label="删除"]')!)
    expect(screen.getByText('删除剧本「苍白庄园」？')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('确认永久删除此剧本及其对话记录'))
    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    })
    await waitFor(() => {
      expect(onDeleteScenario).toHaveBeenCalledWith('ws-manor')
    })
  })
})
