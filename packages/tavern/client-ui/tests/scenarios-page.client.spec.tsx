// @vitest-environment jsdom
/**
 * The scenario library's remaining branches: the entry builder's fallbacks, the
 * avatar that marks itself broken, the delete confirmation's busy and failure
 * paths, and the empty states.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import {
  allowAllAccess,
  bindSnapshotSelector,
  contextMenuHook,
  makeTranslate,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernCardRecord,
  TavernCardSummary,
  TavernPreset,
  TavernScenarioProfile,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { zh } from '../src/client/locales.ts'
import {
  TavernScenariosPage,
  isDefaultWorkshopPath,
  type TavernRecentSessionItem,
} from '../src/client/TavernScenariosPage.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

/** One card summary. */
function card(overrides: Partial<TavernCardSummary> & Pick<TavernCardSummary, 'cardId' | 'name'>): TavernCardSummary {
  return {
    cardRevisionId: 'rev-1', creator: 'Tester', tags: [], greetingCount: 1,
    firstGreetingPreview: 'Hello!', hasAvatar: false, worldInfoCount: 0, regexCount: 0,
    createdAt: 100, updatedAt: 100, ...overrides,
  }
}

/** One stored scenario. */
function scenario(overrides: Partial<TavernScenarioProfile> & Pick<TavernScenarioProfile, 'workspaceId' | 'title'>): TavernScenarioProfile {
  return {
    synopsis: '', directory: 'C:\\tavern\\scenarios\\x', worldInfoIds: [], regexIds: [],
    createdAt: 0, updatedAt: 0, ...overrides,
  }
}

/** One workspace view. */
function workspace(overrides: Partial<WorkspaceView> & Pick<WorkspaceView, 'workspaceId' | 'path' | 'title'>): WorkspaceView {
  return {
    sessionIds: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

/** Render the page with the given lists and recording callbacks. */
function renderPage(options: {
  readonly workspaces?: readonly WorkspaceView[]
  readonly scenarios?: readonly TavernScenarioProfile[]
  readonly cards?: readonly TavernCardSummary[]
  readonly presets?: readonly TavernPreset[]
  readonly onDeleteScenario?: (id: string) => Promise<void>
  readonly onStartCard?: (card: TavernCardRecord, greetingIndex: number, userName: string) => Promise<void>
  readonly onStartStudioWithPrompt?: (prompt: string) => void
  readonly onOpenSession?: (sessionId: SessionId) => void
  readonly listRecentSessions?: () => readonly TavernRecentSessionItem[]
} = {}) {
  const onPlayScenario = vi.fn()
  const onEditScenario = vi.fn()
  const onCreateScenario = vi.fn()
  const onDeleteScenario = options.onDeleteScenario ?? vi.fn(async () => {})
  const onRefresh = vi.fn(async () => {})
  const unusedHook = (): never => { throw new Error('unused slot hook') }

  const view = render(
    <TavernScenariosPage
      useWorkspaces={bindSnapshotSelector(createSnapshotStore({
        items: options.workspaces ?? [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        phase: 'ready',
        state: 'ready',
        message: null,
      } as never))}
      useScenarios={bindSnapshotSelector(createSnapshotStore(options.scenarios ?? []))}
      useCards={bindSnapshotSelector(createSnapshotStore(options.cards ?? []))}
      usePresets={bindSnapshotSelector(createSnapshotStore(options.presets ?? []))}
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
      {...(options.onStartCard !== undefined ? { onStartCard: options.onStartCard } : {})}
      {...(options.onStartStudioWithPrompt !== undefined ? { onStartStudioWithPrompt: options.onStartStudioWithPrompt } : {})}
      {...(options.onOpenSession !== undefined ? { onOpenSession: options.onOpenSession } : {})}
      {...(options.listRecentSessions !== undefined ? { listRecentSessions: options.listRecentSessions } : {})}
      t={t}
    />,
  )
  return { ...view, onPlayScenario, onEditScenario, onCreateScenario, onDeleteScenario, onRefresh }
}

describe('isDefaultWorkshopPath', () => {
  it('recognises each default directory form', () => {
    expect(isDefaultWorkshopPath('default-scenario')).toBe(true)
    expect(isDefaultWorkshopPath('default-workspace')).toBe(true)
    expect(isDefaultWorkshopPath('C:/tavern/default-scenario')).toBe(true)
    expect(isDefaultWorkshopPath('C:\\tavern\\default-scenario')).toBe(true)
    expect(isDefaultWorkshopPath('C:/tavern/default-workspace')).toBe(true)
    expect(isDefaultWorkshopPath('C:\\tavern\\default-workspace')).toBe(true)
    expect(isDefaultWorkshopPath('C:/tavern/manor')).toBe(false)
  })
})

describe('entry building', () => {
  it('titles a default workspace with the injected title', () => {
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-d' as WorkspaceId, path: 'C:/tavern/default-scenario', title: 'default-scenario' })],
    })
    expect(view.container.textContent).toContain('默认剧本')
    expect(view.container.textContent).toContain('自由工坊')
  })

  it('falls back through the workspace title, the profile title, and the id', () => {
    const view = renderPage({
      workspaces: [
        workspace({ workspaceId: 'ws-a' as WorkspaceId, path: 'p/a', title: '  工作区标题  ' }),
        workspace({ workspaceId: 'ws-b' as WorkspaceId, path: 'p/b', title: '   ' }),
      ],
      scenarios: [
        scenario({ workspaceId: 'ws-b', title: '  档案标题  ', directory: 'p/b' }),
        scenario({ workspaceId: 'ws-c', title: '   ', directory: 'p/c' }),
      ],
    })
    expect(view.container.textContent).toContain('工作区标题')
    expect(view.container.textContent).toContain('档案标题')
    // A blank workspace title, a blank profile title: the id is the last resort.
    expect(view.container.textContent).toContain('ws-c')
  })

  it('uses the profile timestamp when the workspace has none', () => {
    const view = renderPage({
      workspaces: [
        workspace({ workspaceId: 'ws-old' as WorkspaceId, path: 'p/old', title: '旧', updatedAt: '', createdAt: '' }),
        workspace({ workspaceId: 'ws-new' as WorkspaceId, path: 'p/new', title: '新', updatedAt: '', createdAt: '' }),
      ],
      scenarios: [
        scenario({ workspaceId: 'ws-old', title: '旧', directory: 'p/old', updatedAt: 1 }),
        scenario({ workspaceId: 'ws-new', title: '新', directory: 'p/new', updatedAt: 9 }),
      ],
    })
    // The newer profile sorts first.
    expect(view.container.querySelectorAll('article')[0]!.getAttribute('data-scenario-id')).toBe('ws-new')
  })

  it('breaks a timestamp tie by title', () => {
    const view = renderPage({
      workspaces: [
        workspace({ workspaceId: 'ws-b' as WorkspaceId, path: 'p/b', title: '乙', updatedAt: '', createdAt: '' }),
        workspace({ workspaceId: 'ws-a' as WorkspaceId, path: 'p/a', title: '甲', updatedAt: '', createdAt: '' }),
      ],
    })
    const ids = Array.from(view.container.querySelectorAll('article')).map(el => el.getAttribute('data-scenario-id'))
    expect(ids).toEqual(['ws-a', 'ws-b'])
  })

  it('counts sessions, world books, regex rules, and a script', () => {
    const view = renderPage({
      workspaces: [workspace({
        workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园',
        sessionIds: ['s1' as SessionId, 's2' as SessionId],
      })],
      scenarios: [scenario({
        workspaceId: 'ws-1', title: '庄园', directory: 'p/1',
        worldInfoIds: ['w1', 'w2'], regexIds: ['r1'], scriptId: 'script-1',
      })],
    })
    expect(view.container.textContent).toContain('2 个对话')
    expect(view.container.textContent).toContain('2 本世界书')
    expect(view.container.textContent).toContain('1 条正则')
    expect(view.container.textContent).toContain('含剧本正文')
  })

  it('shows the no-synopsis hint when a scenario carries none', () => {
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
      scenarios: [scenario({ workspaceId: 'ws-1', title: '庄园', directory: 'p/1', synopsis: '   ' })],
    })
    expect(view.container.textContent).toContain('暂无剧情简介')
  })

  it('shows the freeform label when a scenario binds no card', () => {
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
    })
    expect(view.container.textContent).toContain('未绑定角色卡')
  })

  it('lists a scenario that has no workspace yet', () => {
    const view = renderPage({
      scenarios: [scenario({ workspaceId: 'ws-orphan', title: '孤儿剧本', directory: 'p/orphan' })],
    })
    expect(view.container.textContent).toContain('孤儿剧本')
    expect(view.container.textContent).toContain('0 个对话')
  })
})

describe('search', () => {
  it('matches the synopsis, the card, and the preset', () => {
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
      scenarios: [scenario({
        workspaceId: 'ws-1', title: '庄园', directory: 'p/1',
        synopsis: '风暴夜', defaultCardId: 'card-1', defaultPresetId: 'preset-1',
      })],
      cards: [card({ cardId: 'card-1', name: 'Iris' })],
      presets: [{
        id: 'preset-1', name: '剑与魔法', isDefault: false,
        sampling: { temperature: 1, topP: 1, maxTokens: 1 }, promptOrder: [], prompts: [],
        createdAt: 0, updatedAt: 0,
      }],
    })
    const input = screen.getByPlaceholderText('搜索剧本名称、简介、角色卡或预设…')

    fireEvent.change(input, { target: { value: '风暴' } })
    expect(view.container.querySelectorAll('article')).toHaveLength(1)
    fireEvent.change(input, { target: { value: 'iris' } })
    expect(view.container.querySelectorAll('article')).toHaveLength(1)
    fireEvent.change(input, { target: { value: '剑与魔法' } })
    expect(view.container.querySelectorAll('article')).toHaveLength(1)

    fireEvent.change(input, { target: { value: '没有这样的' } })
    expect(view.container.querySelectorAll('article')).toHaveLength(0)
    expect(view.container.textContent).toContain('没有找到匹配的剧本')
    // A search with no match offers no create button.
    expect(view.container.querySelector('[class*="scenariosEmpty"] button')).toBeNull()
  })

  it('shows the empty library state and its create button', () => {
    const view = renderPage()
    expect(view.container.textContent).toContain('还没有自定义剧本')
    const create = view.container.querySelector('[class*="scenariosEmpty"] button') as HTMLButtonElement
    fireEvent.click(create)
    expect(view.onCreateScenario).toHaveBeenCalled()
  })

  it('keeps every entry for a whitespace-only search', () => {
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
    })
    fireEvent.change(screen.getByPlaceholderText('搜索剧本名称、简介、角色卡或预设…'), { target: { value: '   ' } })
    expect(view.container.querySelectorAll('article')).toHaveLength(1)
    // A blank search shows the library empty state, not the no-match one.
    expect(view.container.textContent).not.toContain('没有找到匹配的剧本')
  })
})

describe('avatar', () => {
  it('renders the card avatar and falls back once it fails to load', async () => {
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
      scenarios: [scenario({ workspaceId: 'ws-1', title: '庄园', directory: 'p/1', defaultCardId: 'card-1' })],
      cards: [card({ cardId: 'card-1', name: 'Iris', hasAvatar: true })],
    })
    const img = view.container.querySelector('img') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('./api/tavern/cards/card-1/avatar')

    await act(async () => { fireEvent.error(img) })
    // The broken avatar is replaced by the initial fallback.
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('[class*="scenarioAvatarFallback"]')?.textContent).toBe('庄')
  })

  it('uses the fallback initial when no title source yields one', () => {
    // A profile with a blank title and no workspace falls back to its id, whose
    // first character is the initial; a blank id cannot occur.
    const view = renderPage({
      scenarios: [scenario({ workspaceId: 'ws-x', title: '   ', directory: 'p/x' })],
    })
    expect(view.container.querySelector('[class*="scenarioAvatarFallback"]')?.textContent).toBe('W')
  })

  it('sorts the default workshop last regardless of its timestamp', () => {
    const view = renderPage({
      workspaces: [
        workspace({ workspaceId: 'ws-d' as WorkspaceId, path: 'C:/tavern/default-scenario', title: 'default-scenario', updatedAt: '', createdAt: '' }),
        workspace({ workspaceId: 'ws-old' as WorkspaceId, path: 'p/old', title: '旧', updatedAt: '', createdAt: '' }),
      ],
      scenarios: [
        scenario({ workspaceId: 'ws-d', title: 'default-scenario', directory: 'C:/tavern/default-scenario', updatedAt: 999 }),
        scenario({ workspaceId: 'ws-old', title: '旧', directory: 'p/old', updatedAt: 1 }),
      ],
    })
    const ids = Array.from(view.container.querySelectorAll('article')).map(el => el.getAttribute('data-scenario-id'))
    // The newer default workshop still sorts after the ordinary scenario.
    expect(ids).toEqual(['ws-old', 'ws-d'])
  })

  it('uses the localized fallback initial for an empty workspace id', () => {
    // The entry title is the id when every title source is blank, and a blank
    // id leaves the initial empty, so the localized fallback shows.
    const view = renderPage({
      workspaces: [workspace({ workspaceId: '' as WorkspaceId, path: 'p/x', title: '   ' })],
    })
    expect(view.container.querySelector('[class*="scenarioAvatarFallback"]')?.textContent).toBe('剧')
  })

  it('marks a card broken once across two entries that share it', async () => {
    const view = renderPage({
      workspaces: [
        workspace({ workspaceId: 'ws-a' as WorkspaceId, path: 'p/a', title: '甲' }),
        workspace({ workspaceId: 'ws-b' as WorkspaceId, path: 'p/b', title: '乙' }),
      ],
      scenarios: [
        scenario({ workspaceId: 'ws-a', title: '甲', directory: 'p/a', defaultCardId: 'card-1' }),
        scenario({ workspaceId: 'ws-b', title: '乙', directory: 'p/b', defaultCardId: 'card-1' }),
      ],
      cards: [card({ cardId: 'card-1', name: 'Iris', hasAvatar: true })],
    })
    const images = Array.from(view.container.querySelectorAll('img'))
    expect(images).toHaveLength(2)

    // Both entries fire `onError` inside one React batch, so the second call
    // reaches the guard that leaves an already-marked card unchanged.
    await act(async () => {
      fireEvent.error(images[0]!)
      fireEvent.error(images[1]!)
    })
    expect(view.container.querySelectorAll('img')).toHaveLength(0)
  })

  it('sorts ordinary scenarios newest first and the default last', () => {
    // The default workshop comes last in the source list, so the sort compares
    // it as the left entry and pushes it down.
    const view = renderPage({
      workspaces: [
        workspace({ workspaceId: 'ws-a' as WorkspaceId, path: 'p/a', title: '甲', updatedAt: '', createdAt: '' }),
        workspace({ workspaceId: 'ws-b' as WorkspaceId, path: 'p/b', title: '乙', updatedAt: '', createdAt: '' }),
        workspace({ workspaceId: 'ws-d' as WorkspaceId, path: 'C:/tavern/default-workspace', title: 'default-workspace', updatedAt: '', createdAt: '' }),
      ],
      scenarios: [
        scenario({ workspaceId: 'ws-a', title: '甲', directory: 'p/a', updatedAt: 10 }),
        scenario({ workspaceId: 'ws-b', title: '乙', directory: 'p/b', updatedAt: 20 }),
        scenario({ workspaceId: 'ws-d', title: 'default-workspace', directory: 'C:/tavern/default-workspace', updatedAt: 500 }),
      ],
    })
    const ids = Array.from(view.container.querySelectorAll('article')).map(el => el.getAttribute('data-scenario-id'))
    expect(ids).toEqual(['ws-b', 'ws-a', 'ws-d'])
  })

  it('keeps a path of the profile directory when the workspace has none', () => {
    const view = renderPage({
      scenarios: [scenario({ workspaceId: 'ws-1', title: '庄园', directory: 'C:/tavern/default-scenario' })],
    })
    // With no workspace view, the profile directory decides the default flag.
    expect(view.container.textContent).toContain('默认剧本')
  })

  it('treats a scenario without a workspace or directory as ordinary', () => {
    const view = renderPage({
      scenarios: [scenario({ workspaceId: 'ws-1', title: '庄园', directory: undefined as never })],
    })
    expect(view.container.textContent).toContain('庄园')
    expect(view.container.textContent).not.toContain('自由工坊')
  })

  it('shows no avatar for a card without one', () => {
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
      scenarios: [scenario({ workspaceId: 'ws-1', title: '庄园', directory: 'p/1', defaultCardId: 'card-1' })],
      cards: [card({ cardId: 'card-1', name: 'Iris', hasAvatar: false })],
    })
    expect(view.container.querySelector('img')).toBeNull()
  })
})

describe('delete confirmation', () => {
  /** Open the delete dialog for one scenario. */
  async function openDelete(view: ReturnType<typeof renderPage>): Promise<HTMLElement> {
    fireEvent.click(view.container.querySelector('button[aria-label="删除"]')!)
    await waitFor(() => { expect(screen.getByRole('dialog')).toBeDefined() })
    return screen.getByRole('dialog')
  }

  it('reports a failed delete and closes the dialog', async () => {
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
      onDeleteScenario: vi.fn(() => Promise.reject(new Error('磁盘已满'))),
    })
    const dialog = await openDelete(view)
    fireEvent.click(screen.getByLabelText('确认永久删除此剧本及其对话记录'))
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    })

    await waitFor(() => { expect(view.container.textContent).toContain('删除剧本失败：磁盘已满') })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reports a delete rejection that is not an Error', async () => {
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the page's `String(error)` arm needs a non-Error rejection
      onDeleteScenario: vi.fn(() => Promise.reject('裸删除错误')),
    })
    const dialog = await openDelete(view)
    fireEvent.click(screen.getByLabelText('确认永久删除此剧本及其对话记录'))
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    })

    await waitFor(() => { expect(view.container.textContent).toContain('删除剧本失败：裸删除错误') })
  })

  it('keeps the dialog open and disabled while the delete runs', async () => {
    let finish: () => void = () => {}
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
      onDeleteScenario: vi.fn(() => new Promise<void>((resolve) => { finish = resolve })),
    })
    const dialog = await openDelete(view)
    fireEvent.click(screen.getByLabelText('确认永久删除此剧本及其对话记录'))
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
      await Promise.resolve()
    })

    // The confirm button reports the busy state and the acknowledgement is
    // locked; cancel stays clickable and the page's own guard ignores it.
    const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
    expect(buttons.find(b => b.textContent?.includes('正在删除…'))?.disabled).toBe(true)
    expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled).toBe(true)
    expect(buttons.find(b => b.textContent?.includes('取消'))?.disabled).toBe(false)

    await act(async () => {
      finish()
      await Promise.resolve()
    })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('ignores a cancel while the delete runs', async () => {
    let finish: () => void = () => {}
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
      onDeleteScenario: vi.fn(() => new Promise<void>((resolve) => { finish = resolve })),
    })
    const dialog = await openDelete(view)
    fireEvent.click(screen.getByLabelText('确认永久删除此剧本及其对话记录'))
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
      await Promise.resolve()
    })

    // A cancel arriving mid-delete leaves the dialog in place.
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
      await Promise.resolve()
    })
    expect(screen.queryByRole('dialog')).not.toBeNull()

    await act(async () => {
      finish()
      await Promise.resolve()
    })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('cancels the dialog and clears the acknowledgement', async () => {
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
    })
    const dialog = await openDelete(view)
    const ack = screen.getByLabelText('确认永久删除此剧本及其对话记录')
    fireEvent.click(ack)
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    })
    expect(screen.queryByRole('dialog')).toBeNull()

    // Reopening starts unacknowledged.
    const reopened = await openDelete(view)
    expect(reopened.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false)
    const confirm = Array.from(reopened.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes('删除'))
    expect(confirm?.disabled).toBe(true)
  })

  it('clears a previous delete error when the next delete opens', async () => {
    let attempt = 0
    const view = renderPage({
      workspaces: [workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '庄园' })],
      onDeleteScenario: vi.fn(() => {
        attempt += 1
        return attempt === 1 ? Promise.reject(new Error('首次失败')) : Promise.resolve()
      }),
    })
    const dialog = await openDelete(view)
    fireEvent.click(screen.getByLabelText('确认永久删除此剧本及其对话记录'))
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    })
    await waitFor(() => { expect(view.container.textContent).toContain('首次失败') })

    await openDelete(view)
    expect(view.container.textContent).not.toContain('首次失败')
  })
})

describe('DSH workbench views', () => {
  it('filters scenarios, opens the right-hand preview drawer, and resumes recent sessions', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      card: {
        cardId: 'card-1',
        cardRevisionId: 'rev-1',
        name: '林绵绵',
        creator: 'Tester',
        description: '雨夜酒馆的少女',
        personality: '',
        scenario: '',
        tags: ['雨夜'],
        greetings: ['欢迎，{{user}}，我是{{char}}', '第二条开场白'],
        hasAvatar: false,
        worldInfoCount: 0,
        regexCount: 0,
        createdAt: 100,
        updatedAt: 100,
      },
    }), { status: 200 })))
    vi.stubGlobal('fetch', fetchMock)

    const onOpenSession = vi.fn()
    const view = renderPage({
      workspaces: [
        workspace({ workspaceId: 'ws-1' as WorkspaceId, path: 'p/1', title: '雨夜酒馆' }),
        workspace({ workspaceId: 'ws-2' as WorkspaceId, path: 'p/2', title: '无卡剧本' }),
      ],
      scenarios: [
        scenario({ workspaceId: 'ws-1', title: '雨夜酒馆', directory: 'p/1', defaultCardId: 'card-1', scriptId: 'sc-1' }),
        scenario({ workspaceId: 'ws-2', title: '无卡剧本', directory: 'p/2' }),
      ],
      cards: [card({ cardId: 'card-1', name: '林绵绵', greetingCount: 2 })],
      onOpenSession,
      listRecentSessions: () => [
        {
          sessionId: 'sess-play-1' as SessionId,
          title: '雨夜初遇',
          workspaceTitle: '雨夜酒馆',
          mode: 'play',
          updatedAt: Date.now() - 60_000,
        },
      ],
    })

    // Filter to scenarios with bound card.
    fireEvent.click(screen.getByRole('button', { name: '已绑角色卡' }))
    expect(view.container.querySelectorAll('article')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '全部' }))
    expect(view.container.querySelectorAll('article')).toHaveLength(2)

    // Click scenario card header to open the right-hand preview pane with rendered ST template.
    const cardTop = view.container.querySelector('article[data-scenario-id="ws-1"] [class*="scenarioCardTop"]')!
    await act(async () => { fireEvent.click(cardTop) })
    const preview = await screen.findByTestId('workbench-scenario-preview')
    await waitFor(() => {
      expect(preview.textContent).toContain('欢迎，旅行者，我是林绵绵')
    })

    // Switch opening inside preview drawer.
    fireEvent.change(within(preview).getByLabelText('切换开场白'), { target: { value: '1' } })
    expect(preview.textContent).toContain('第二条开场白')

    // Resume a recent session.
    fireEvent.click(screen.getByRole('button', { name: /雨夜初遇/ }))
    expect(onOpenSession).toHaveBeenCalledWith('sess-play-1')
  })

  it('switches to Card Launcher lobby and starts a fresh card session with selected greeting and name', async () => {
    const fullRecord: TavernCardRecord = {
      cardId: 'card-1',
      cardRevisionId: 'rev-1',
      name: '林绵绵',
      creator: 'Tester',
      tags: ['雨夜'],
      greetings: ['你好，{{user}}', '第二幕：{{user}}推开门'],
      data: {
        name: '林绵绵',
        description: '雨夜酒馆的少女',
        personality: '',
        scenario: '',
        first_mes: '你好，{{user}}',
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: ['第二幕：{{user}}推开门'],
        tags: ['雨夜'],
        creator: 'Tester',
        character_version: '1.0',
        extensions: {},
      },
      worldInfoEntries: [],
      embeddedRegex: [],
      hasAvatar: false,
      createdAt: 100,
      updatedAt: 100,
    }
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(
      new Response(JSON.stringify({ card: fullRecord }), { status: 200 }),
    )))

    const onStartCard = vi.fn(async () => {})
    renderPage({
      cards: [card({ cardId: 'card-1', name: '林绵绵', tags: ['雨夜'], greetingCount: 2 })],
      onStartCard,
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: /角色卡开局/ }))
    })

    const lobby = await screen.findByTestId('workbench-card-lobby')
    await waitFor(() => {
      expect(lobby.textContent).toContain('你好，旅行者')
    })

    fireEvent.change(within(lobby).getByLabelText('故事里怎么称呼你？'), { target: { value: '林见深' } })
    fireEvent.change(within(lobby).getByLabelText('切换开场白'), { target: { value: '1' } })
    expect(lobby.textContent).toContain('第二幕：林见深推开门')

    await act(async () => {
      fireEvent.click(within(lobby).getByRole('button', { name: '开始游玩' }))
    })
    expect(onStartCard).toHaveBeenCalledWith(fullRecord, 1, '林见深')
  })

  it('switches to Creator Studio view and launches contextual AI skills', async () => {
    const onStartStudioWithPrompt = vi.fn()
    renderPage({
      cards: [card({ cardId: 'card-1', name: '林绵绵' })],
      onStartStudioWithPrompt,
      listRecentSessions: () => [
        {
          sessionId: 'sess-play-9' as SessionId,
          title: '第十四轮对话',
          workspaceTitle: '雨夜酒馆',
          mode: 'play',
          updatedAt: Date.now(),
        },
      ],
    })

    fireEvent.click(screen.getByRole('tab', { name: /制卡与剧本工坊/ }))
    const studio = screen.getByTestId('workbench-studio-view')
    fireEvent.change(
      within(studio).getByLabelText('创作灵感 / 改卡指令 / 故障现象（可选）'),
      { target: { value: '增加好感度与心情字段' } },
    )
    fireEvent.click(within(studio).getByRole('button', { name: /老卡转 MVU/ }))

    expect(onStartStudioWithPrompt).toHaveBeenCalledOnce()
    const prompt = onStartStudioWithPrompt.mock.calls[0]![0] as string
    expect(prompt).toContain('cardId=card-1')
    expect(prompt).toContain('增加好感度与心情字段')
  })
})

describe('global library backup', () => {
  it('exports the whole library backup and imports a selected JSON file, then refreshes', async () => {
    const backup = { version: 1, presets: [] }
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('api/tavern/library/export')) {
        return Promise.resolve(new Response(JSON.stringify({
          filename: 'tavern-library.json', backup,
        }), { status: 200 }))
      }
      if (url.includes('api/tavern/library/import') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({
          presets: 2, worldBooks: 3, regexRules: 4, themes: 1,
          quickReplies: 5, writingSkills: 6, profileUpdated: false,
        }), { status: 200 }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    vi.stubGlobal('fetch', fetchMock)
    const createObjectURL = vi.fn(() => 'blob:tavern-library')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))

    const view = renderPage()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh['profile.exportLibrary'] }))
    })
    const urlOf = (input: string | URL | Request): string =>
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    expect(fetchMock.mock.calls.some(([input]) => urlOf(input).includes('api/tavern/library/export'))).toBe(true)
    expect(createObjectURL).toHaveBeenCalledOnce()
    expect(view.container.textContent).toContain(zh['profile.libraryExported'])

    const inputs = Array.from(view.container.querySelectorAll<HTMLInputElement>('input[type="file"]'))
    const backupInput = inputs.find(input => input.accept === '.json,application/json')!
    const file = new File([JSON.stringify(backup)], 'tavern-library.json', { type: 'application/json' })
    await act(async () => {
      fireEvent.change(backupInput, { target: { files: [file] } })
    })
    expect(fetchMock.mock.calls.some(([input, init]) => urlOf(input).includes('api/tavern/library/import')
      && init?.method === 'POST')).toBe(true)
    expect(view.container.textContent).toContain('已导入备份（预设 2 / 世界书 3 / 正则 4 / 技巧 6）')
    expect(view.onRefresh).toHaveBeenCalledTimes(2)
  })
})
