// @vitest-environment jsdom
/**
 * Dedicated Card Workbench History sidebar: filters strictly to `scenario-creator`
 * sessions, hides play sessions, shows published scenario badges, and supports search.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { allowAllAccess, bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernCardSummary, TavernScenarioProfile } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { TavernCardHistorySidebar } from '../src/client/TavernCardHistorySidebar.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

function renderSidebar(options: {
  readonly wide?: boolean
  readonly scenarios?: readonly TavernScenarioProfile[]
  readonly cards?: readonly TavernCardSummary[]
  readonly sessions?: Record<string, { readonly displayTitle: string; readonly agentPreset?: string; readonly updatedAt: number }>
  readonly archived?: readonly SessionId[]
} = {}) {
  const onOpenSession = vi.fn()
  const onOpenLibrary = vi.fn()
  const onOpenNewWorkbench = vi.fn()
  const entries = options.sessions ?? {
    'sess-play': { displayTitle: '林绵绵游玩记录', agentPreset: 'standard', updatedAt: 300 },
    'sess-card-1': { displayTitle: '让林澄更有个性', agentPreset: 'scenario-creator', updatedAt: 200 },
    'sess-card-2': { displayTitle: '新卡草稿', agentPreset: 'scenario-creator', updatedAt: 100 },
  }
  const ids = Object.keys(entries) as SessionId[]
  const byId = Object.fromEntries(
    ids.map(id => [id, {
      id,
      displayTitle: entries[id]!.displayTitle,
      updatedAt: entries[id]!.updatedAt,
      projectionValues: { agentPreset: entries[id]!.agentPreset },
    }]),
  )
  const unused = (): never => { throw new Error('unused slot hook') }
  const view = render(
    <TavernCardHistorySidebar
      wide={options.wide ?? true}
      expandSidebar={vi.fn()}
      useSectionScroller={unused as never}
      useSessions={bindSnapshotSelector(createSnapshotStore({ ids, byId, phase: 'ready' } as never))}
      useWorkspaces={bindSnapshotSelector(createSnapshotStore({
        items: [],
        archivedSessionIds: options.archived ?? [],
        pinnedSessionIds: [],
        phase: 'ready',
      } as never))}
      useScenarios={bindSnapshotSelector(createSnapshotStore(options.scenarios ?? []))}
      useCards={bindSnapshotSelector(createSnapshotStore(options.cards ?? []))}
      useSessionStatus={unused as never}
      useSessionRetainInfo={unused as never}
      usePanelInfo={unused as never}
      useResource={unused as never}
      useContextMenu={unused as never}
      {...allowAllAccess}
      onOpenSession={onOpenSession}
      onOpenLibrary={onOpenLibrary}
      onOpenNewWorkbench={onOpenNewWorkbench}
      t={t}
    />,
  )
  return { ...view, onOpenSession, onOpenLibrary, onOpenNewWorkbench }
}

describe('TavernCardHistorySidebar', () => {
  it('shows only scenario-creator sessions and hides play sessions', () => {
    const { onOpenSession } = renderSidebar({
      scenarios: [{
        workspaceId: 'ws-1',
        title: '灯塔小镇·雨夜来信',
        synopsis: '',
        directory: 'p/1',
        worldInfoIds: [],
        regexIds: [],
        creatorSessionId: 'sess-card-1',
        createdAt: 0,
        updatedAt: 0,
      }],
    })

    expect(screen.queryByText('林绵绵游玩记录')).toBeNull()
    expect(screen.getByText('让林澄更有个性')).toBeDefined()
    expect(screen.getByText('已创建：灯塔小镇·雨夜来信')).toBeDefined()
    expect(screen.getByText('新卡草稿')).toBeDefined()

    fireEvent.click(screen.getByText('让林澄更有个性'))
    expect(onOpenSession).toHaveBeenCalledWith('sess-card-1')
  })

  it('filters card workbench chats by search query and hides archived ones', () => {
    renderSidebar({ archived: ['sess-card-2' as SessionId] })
    expect(screen.queryByText('新卡草稿')).toBeNull()
    fireEvent.change(screen.getByPlaceholderText('搜索卡片工作台对话…'), { target: { value: '不存在' } })
    expect(screen.getByText('暂无卡片工作台对话，点上方按钮新建制卡或改卡会话。')).toBeDefined()
  })

  it('renders empty state when only play sessions exist', () => {
    const { onOpenNewWorkbench, onOpenLibrary } = renderSidebar({
      sessions: { 'sess-play': { displayTitle: '纯游玩', agentPreset: 'standard', updatedAt: 100 } },
    })
    expect(screen.queryByText('纯游玩')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '+ 新建卡片工作台对话' }))
    expect(onOpenNewWorkbench).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '管理' }))
    expect(onOpenLibrary).toHaveBeenCalledOnce()
  })
})
