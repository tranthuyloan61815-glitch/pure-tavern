// @vitest-environment jsdom
/**
 * Sidebar New-Run replacement button and the two-mode New Run modal
 * (scenario default-card run vs explicit character-card run).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TavernCardRecord, TavernCardSummary, TavernScenarioProfile } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { TavernNewGameButton, TavernNewGameOverlay } from '../src/client/TavernNewGameModal.tsx'
import { zh } from '../src/client/locales.ts'
import { tavernApi } from '../src/client/api.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

const unusedHook = (): never => { throw new Error('unused slot hook') }
const standardProps = {
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
  useSession: unusedHook, useProjection: unusedHook, useConversation: unusedHook, useInput: unusedHook,
  useChat: unusedHook, useTrajectory: unusedHook, usePanelInfo: unusedHook, useSessionStatus: unusedHook,
  useSessionRetainInfo: unusedHook, useResource: unusedHook, useWorkspaces: unusedHook,
  useSessions: ((selector: (s: unknown) => unknown) => selector({
    ids: [], byId: {}, phase: 'ready',
  })) as never,
}

function summary(overrides: Partial<TavernCardSummary> & Pick<TavernCardSummary, 'cardId' | 'name'>): TavernCardSummary {
  return {
    cardRevisionId: 'r1', creator: '', tags: [], greetingCount: 1, firstGreetingPreview: '',
    createdAt: 0, updatedAt: 0, hasAvatar: false, worldInfoCount: 0, regexCount: 0, ...overrides,
  }
}

function fullCard(overrides: Partial<TavernCardRecord> & Pick<TavernCardRecord, 'cardId' | 'name'>): TavernCardRecord {
  return {
    cardRevisionId: 'r1', creator: '', tags: [], greetings: ['开场一', '开场二'],
    worldInfoEntries: [], embeddedRegex: [], hasAvatar: false, createdAt: 0, updatedAt: 0,
    data: {
      name: overrides.name, description: '', personality: '', scenario: '', first_mes: '开场一', mes_example: '',
      creator_notes: '', system_prompt: '', post_history_instructions: '', alternate_greetings: ['开场二'],
      tags: [], creator: '', character_version: '', extensions: {},
    },
    ...overrides,
  }
}

function scenario(
  overrides: Partial<TavernScenarioProfile> & Pick<TavernScenarioProfile, 'workspaceId' | 'title'>,
): TavernScenarioProfile {
  return {
    synopsis: '', directory: '/tmp/' + overrides.workspaceId, worldInfoIds: [], regexIds: [],
    createdAt: 0, updatedAt: 1, ...overrides,
  }
}

describe('TavernNewGameButton and TavernNewGameOverlay', () => {
  it('renders the wide and rail buttons and invokes onOpenNewGame on click', () => {
    const onOpenNewGame = vi.fn()
    const wide = render(<TavernNewGameButton {...standardProps} wide onOpenNewGame={onOpenNewGame} t={t} />)
    expect(wide.getByText('新开局')).toBeDefined()
    fireEvent.click(wide.getByLabelText('新开局'))
    expect(onOpenNewGame).toHaveBeenCalledTimes(1)
    wide.unmount()

    const rail = render(<TavernNewGameButton {...standardProps} wide={false} onOpenNewGame={onOpenNewGame} t={t} />)
    expect(rail.queryByText('新开局')).toBeNull()
    expect(rail.getByLabelText('新开局')).toBeDefined()
  })

  it('starts a fresh scenario run from the default scenario tab', async () => {
    const scenarios = [
      scenario({ workspaceId: 'ws-1', title: '雨夜庄园', defaultCardId: 'c1', updatedAt: 2 }),
      scenario({ workspaceId: 'ws-2', title: '森林小屋', defaultCardId: 'c2', updatedAt: 3 }),
    ]
    const onStartScenario = vi.fn(async () => {})
    const onClose = vi.fn()
    render(
      <TavernNewGameOverlay
        useOpen={bindSnapshotSelector(createSnapshotStore(true))}
        useScenarios={bindSnapshotSelector(createSnapshotStore(scenarios))}
        useCards={bindSnapshotSelector(createSnapshotStore([summary({ cardId: 'c1', name: '伊丽丝' })]))}
        sessions={{}}
        onClose={onClose}
        onStartScenario={onStartScenario}
        onStartCard={vi.fn(async () => {})}
        onOpenLibrary={vi.fn()}
        onCardsChanged={vi.fn(async () => {})}
        t={t}
      />,
    )
    // Most recently updated non-default scenario is preselected.
    await waitFor(() => { expect(document.body.textContent).toContain('森林小屋') })
    fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('雨夜庄园'))!)
    await act(async () => {
      fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('以此剧本开始新局'))!)
      await Promise.resolve()
    })
    expect(onStartScenario).toHaveBeenCalledWith('ws-1')
    expect(onClose).toHaveBeenCalled()
  })

  it('starts a card run with the chosen greeting index and player name', async () => {
    const card = fullCard({ cardId: 'c1', name: '伊丽丝' })
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ card }), { status: 200 }))))
    const onStartCard = vi.fn(async (_card: TavernCardRecord) => {})
    render(
      <TavernNewGameOverlay
        useOpen={bindSnapshotSelector(createSnapshotStore(true))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        useCards={bindSnapshotSelector(createSnapshotStore([summary({ cardId: 'c1', name: '伊丽丝' })]))}
        sessions={{ tavern: { bindCard: vi.fn() } as never }}
        onClose={vi.fn()}
        onStartScenario={vi.fn(async () => {})}
        onStartCard={onStartCard}
        onOpenLibrary={vi.fn()}
        onCardsChanged={vi.fn(async () => {})}
        t={t}
      />,
    )
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览 (1 / 2)') })
    fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '›')!)
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览 (2 / 2)') })

    fireEvent.change(document.querySelector('input[aria-label="如：Traveler / 林见深"]')!, { target: { value: '阿星' } })
    await act(async () => {
      fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('以所选角色卡开始新局'))!)
      await Promise.resolve()
    })
    expect(onStartCard).toHaveBeenCalledWith(expect.objectContaining({ cardId: 'c1' }), 1, '阿星')
  })

  it.each(['加载中', '加载失败'])('切换角色后，新卡%s时不能预览旧卡或用旧卡开局', async (state) => {
    const next = Promise.withResolvers<TavernCardRecord>()
    const first = fullCard({ cardId: 'a', name: '旧角色' })
    const second = fullCard({ cardId: 'b', name: '新角色', greetings: ['新卡开场', '新卡备选'] })
    const getCard = vi.spyOn(tavernApi, 'getCard').mockResolvedValueOnce(first).mockReturnValueOnce(next.promise)
    const onStartCard = vi.fn(async () => {})
    render(
      <TavernNewGameOverlay
        useOpen={bindSnapshotSelector(createSnapshotStore(true))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        useCards={bindSnapshotSelector(createSnapshotStore([summary(first), summary(second)]))}
        sessions={{ tavern: { bindCard: vi.fn() } as never }}
        onClose={vi.fn()}
        onStartScenario={vi.fn(async () => {})}
        onStartCard={onStartCard}
        onOpenLibrary={vi.fn()}
        onCardsChanged={vi.fn(async () => {})}
        t={t}
      />,
    )
    await screen.findByText('开场一')
    fireEvent.click(screen.getByLabelText(zh['quickstart.nextGreeting']))
    expect(screen.getByText('开场二')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: '新角色' }))
    expect(getCard).toHaveBeenLastCalledWith('b')
    if (state === '加载失败') {
      await act(async () => { next.reject(new Error('新卡读取失败')) })
      expect(screen.getByText('新卡读取失败')).toBeDefined()
    }

    const submit = screen.getByRole('button', { name: zh['newGame.startCard'] })
    expect(submit).toHaveProperty('disabled', true)
    fireEvent.click(submit)
    expect(onStartCard).not.toHaveBeenCalled()
    expect(screen.queryByText('开场二')).toBeNull()
    expect(screen.queryByLabelText(zh['quickstart.nextGreeting'])).toBeNull()

    if (state === '加载中') {
      await act(async () => { next.resolve(second) })
      expect(screen.getByText('新卡开场')).toBeDefined()
      await act(async () => { fireEvent.click(submit) })
      expect(onStartCard).toHaveBeenCalledWith(second, 0, zh['status.defaultPlayerName'])
    }
  })

  it('evaluates conditional greeting templates in the preview without altering the stored card', async () => {
    const rawGreeting = '{{#when::flag}}A{{:else}}欢迎，{{user}}，我是{{char}}{{/when}}'
    const card = fullCard({
      cardId: 'c1',
      name: '伊丽丝',
      greetings: [rawGreeting],
      data: {
        name: '伊丽丝', description: '', personality: '', scenario: '', first_mes: rawGreeting,
        mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '',
        alternate_greetings: [], tags: [], creator: '', character_version: '', extensions: {},
      },
    })
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ card }), { status: 200 }))))
    const onStartCard = vi.fn(async (_card: TavernCardRecord) => {})
    render(
      <TavernNewGameOverlay
        useOpen={bindSnapshotSelector(createSnapshotStore(true))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        useCards={bindSnapshotSelector(createSnapshotStore([summary({ cardId: 'c1', name: '伊丽丝', greetingCount: 1 })]))}
        sessions={{ tavern: { bindCard: vi.fn() } as never }}
        onClose={vi.fn()}
        onStartScenario={vi.fn(async () => {})}
        onStartCard={onStartCard}
        onOpenLibrary={vi.fn()}
        onCardsChanged={vi.fn(async () => {})}
        t={t}
      />,
    )
    await waitFor(() => { expect(document.body.textContent).toContain('欢迎，旅行者，我是伊丽丝') })
    expect(document.body.textContent).not.toContain('{{#when::flag}}')

    fireEvent.change(document.querySelector('input[aria-label="如：Traveler / 林见深"]')!, { target: { value: '阿星' } })
    await waitFor(() => { expect(document.body.textContent).toContain('欢迎，阿星，我是伊丽丝') })

    await act(async () => {
      fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('以所选角色卡开始新局'))!)
      await Promise.resolve()
    })
    expect(onStartCard).toHaveBeenCalledOnce()
    const passedCard = onStartCard.mock.calls[0]?.[0]
    expect(passedCard).toEqual(card)
    expect(passedCard?.greetings).toEqual([rawGreeting])
    expect(passedCard?.data.first_mes).toBe(rawGreeting)
  })

  it('auto-selects scenarios and cards that arrive asynchronously after the modal opens', async () => {
    const scenariosStore = createSnapshotStore<readonly TavernScenarioProfile[]>([])
    const cardsStore = createSnapshotStore<readonly TavernCardSummary[]>([])
    const onStartScenario = vi.fn(async () => {})
    render(
      <TavernNewGameOverlay
        useOpen={bindSnapshotSelector(createSnapshotStore(true))}
        useScenarios={bindSnapshotSelector(scenariosStore)}
        useCards={bindSnapshotSelector(cardsStore)}
        sessions={{}}
        onClose={vi.fn()}
        onStartScenario={onStartScenario}
        onStartCard={vi.fn(async () => {})}
        onOpenLibrary={vi.fn()}
        onCardsChanged={vi.fn(async () => {})}
        t={t}
      />,
    )

    // Initially empty -> card tab shown. Once scenarios arrive, modal switches to scenario tab and preselects the newest one.
    await act(async () => {
      scenariosStore.set([
        scenario({ workspaceId: 'ws-old', title: '旧剧本', updatedAt: 1 }),
        scenario({ workspaceId: 'ws-new', title: '新剧本', updatedAt: 5 }),
      ])
      cardsStore.set([summary({ cardId: 'c-late', name: '迟来角色' })])
    })

    await waitFor(() => { expect(document.body.textContent).toContain('新剧本') })
    await act(async () => {
      fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('以此剧本开始新局'))!)
      await Promise.resolve()
    })
    expect(onStartScenario).toHaveBeenCalledWith('ws-new')
  })

  it('supports roving tabindex and ArrowRight/ArrowLeft switching between scenario and card tabs', () => {
    render(
      <TavernNewGameOverlay
        useOpen={bindSnapshotSelector(createSnapshotStore(true))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([scenario({ workspaceId: 'ws-1', title: '剧本一' })]))}
        useCards={bindSnapshotSelector(createSnapshotStore([summary({ cardId: 'c1', name: '角色一' })]))}
        sessions={{}}
        onClose={vi.fn()}
        onStartScenario={vi.fn(async () => {})}
        onStartCard={vi.fn(async () => {})}
        onOpenLibrary={vi.fn()}
        onCardsChanged={vi.fn(async () => {})}
        t={t}
      />,
    )
    const scenarioTab = document.getElementById('tavern-new-game-tab-scenario')!
    const cardTab = document.getElementById('tavern-new-game-tab-card')!
    expect(scenarioTab.getAttribute('tabindex')).toBe('0')
    expect(cardTab.getAttribute('tabindex')).toBe('-1')

    fireEvent.keyDown(scenarioTab, { key: 'ArrowRight' })
    expect(cardTab.getAttribute('aria-selected')).toBe('true')
    expect(cardTab.getAttribute('tabindex')).toBe('0')
    expect(scenarioTab.getAttribute('tabindex')).toBe('-1')

    fireEvent.keyDown(cardTab, { key: 'ArrowLeft' })
    expect(scenarioTab.getAttribute('aria-selected')).toBe('true')
  })

  it('renders the dual-mode sidebar dock and switches between play and card CTAs', () => {
    const onOpenNewGame = vi.fn()
    const onModeChange = vi.fn()
    const onOpenCardWorkbench = vi.fn()
    const view = render(
      <TavernNewGameButton
        {...standardProps}
        wide
        onOpenNewGame={onOpenNewGame}
        onModeChange={onModeChange}
        onOpenCardWorkbench={onOpenCardWorkbench}
        t={t}
      />,
    )
    expect(view.getByRole('tablist', { name: '酒馆模式切换' })).toBeDefined()
    expect(view.getByRole('tab', { name: '游玩' }).getAttribute('aria-selected')).toBe('true')
    expect(view.getByRole('tab', { name: '卡片' }).getAttribute('aria-selected')).toBe('false')
    fireEvent.click(view.getByText('+ 选择人物卡·新开游玩'))
    expect(onOpenNewGame).toHaveBeenCalledTimes(1)
    expect(onOpenCardWorkbench).not.toHaveBeenCalled()

    fireEvent.click(view.getByRole('tab', { name: '卡片' }))
    expect(onModeChange).toHaveBeenCalledWith('card')
    expect(view.getByRole('tab', { name: '卡片' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(view.getByText('+ 新建卡片工作台对话'))
    expect(onOpenCardWorkbench).toHaveBeenCalledTimes(1)
    expect(onOpenNewGame).toHaveBeenCalledTimes(1)
  })

  it('renders the single legacy button in compact mode without the mode switcher', () => {
    const onOpenNewGame = vi.fn()
    const onModeChange = vi.fn()
    const onOpenCardWorkbench = vi.fn()
    const view = render(
      <TavernNewGameButton
        {...standardProps}
        wide={false}
        onOpenNewGame={onOpenNewGame}
        onModeChange={onModeChange}
        onOpenCardWorkbench={onOpenCardWorkbench}
        t={t}
      />,
    )
    expect(view.queryByRole('tablist')).toBeNull()
    expect(view.queryByText('新开局')).toBeNull()
    fireEvent.click(view.getByLabelText('新开局'))
    expect(onOpenNewGame).toHaveBeenCalledTimes(1)
    expect(onModeChange).not.toHaveBeenCalled()
    expect(onOpenCardWorkbench).not.toHaveBeenCalled()
  })

  it('filters the card picker by name, creator, and tags', async () => {
    const cards = [
      summary({ cardId: 'c1', name: '伊丽丝', creator: '月见', tags: ['吸血鬼'] }),
      summary({ cardId: 'c2', name: '林见深', creator: '星河', tags: ['赛博'] }),
      summary({ cardId: 'c3', name: '艾拉', creator: '风铃', tags: ['奇幻'] }),
    ]
    const card = fullCard({ cardId: 'c1', name: '伊丽丝' })
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ card }), { status: 200 }))))
    render(
      <TavernNewGameOverlay
        useOpen={bindSnapshotSelector(createSnapshotStore(true))}
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        useCards={bindSnapshotSelector(createSnapshotStore(cards))}
        sessions={{}}
        onClose={vi.fn()}
        onStartScenario={vi.fn(async () => {})}
        onStartCard={vi.fn(async () => {})}
        onOpenLibrary={vi.fn()}
        onCardsChanged={vi.fn(async () => {})}
        t={t}
      />,
    )
    const search = document.querySelector('input[aria-label="搜索角色名、作者或标签…"]')!
    expect(document.body.textContent).toContain('伊丽丝')
    expect(document.body.textContent).toContain('林见深')
    expect(document.body.textContent).toContain('艾拉')

    fireEvent.change(search, { target: { value: '赛博' } })
    expect(document.body.textContent).not.toContain('伊丽丝')
    expect(document.body.textContent).not.toContain('艾拉')
    expect(document.body.textContent).toContain('林见深')

    fireEvent.change(search, { target: { value: '月见' } })
    expect(document.body.textContent).toContain('伊丽丝')
    expect(document.body.textContent).not.toContain('林见深')

    fireEvent.change(search, { target: { value: '不存在' } })
    expect(document.body.textContent).toContain('暂无匹配的角色卡')
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览') })
  })
})
