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
  TavernCardSummary,
  TavernPreset,
  TavernScenarioProfile,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { zh } from '../src/client/locales.ts'
import {
  TavernScenariosPage,
  isDefaultWorkshopPath,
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
