// @vitest-environment jsdom
/**
 * Pure Tavern right-sidebar tool hub (`sidebar.right.tab.guide`): replaces coding
 * file/terminal defaults with 6 tavern tools, quick actions, and collapsed dev tools.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { allowAllAccess, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { TavernRightGuide } from '../src/client/TavernRightGuide.tsx'
import { tavernApi } from '../src/client/api.ts'
import { zh } from '../src/client/locales.ts'

const TAVERN_MVU_KIND = 'tavern-mvu'
const TAVERN_STUDIO_KIND = 'tavern-studio'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)
const SESSION_ID = 'sess-guide-1' as SessionId

function renderGuide() {
  const openTab = vi.fn()
  const close = vi.fn()
  const onOpenScenarios = vi.fn()
  const unused = (): never => { throw new Error('unused slot hook') }
  const view = render(
    <TavernRightGuide
      matched
      sessionId={SESSION_ID}
      onOpenScenarios={onOpenScenarios}
      useTabInfo={() => ({
        sidebar: { expanded: true, fullscreen: false },
        panel: { id: 'p1' as never, isFloating: false },
        tab: {
          id: 't1' as never,
          kind: 'guide',
          title: '',
          contentId: 'guide',
          visible: true,
          navigation: { address: 'guide', params: undefined, revision: 0 },
          signal: new AbortController().signal,
          actions: { bindCommands: vi.fn(), openResource: vi.fn(), openTab, close },
        },
      })}
      useSessions={unused as never}
      useSession={unused as never}
      useProjection={unused as never}
      useConversation={unused as never}
      useWorkspaces={unused as never}
      useSessionStatus={unused as never}
      useSessionRetainInfo={unused as never}
      useInput={unused as never}
      inputActions={unused as never}
      useChat={unused as never}
      useTrajectory={unused as never}
      usePanelInfo={unused as never}
      useResource={unused as never}
      useContextMenu={unused as never}
      {...allowAllAccess}
      t={t}
    />,
  )
  return { ...view, openTab, close, onOpenScenarios }
}

describe('TavernRightGuide', () => {
  it('opens MVU status and targeted Studio sub-tabs while replacing the guide tab', () => {
    const { openTab, close } = renderGuide()

    fireEvent.click(screen.getByText('酒馆状态与场景雷达'))
    expect(openTab).toHaveBeenCalledWith(TAVERN_MVU_KIND, { replaceTab: true, params: { sessionId: SESSION_ID } })
    expect(close).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText('世界书与正则美化'))
    expect(openTab).toHaveBeenCalledWith(TAVERN_STUDIO_KIND, {
      replaceTab: true,
      params: { sessionId: SESSION_ID, tab: 'world' },
    })
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('triggers chapter summarization and scenarios lobby quick actions', async () => {
    vi.spyOn(tavernApi, 'summarizeChapter').mockResolvedValue({
      memory: {
        id: 'm1',
        sessionId: SESSION_ID,
        kind: 'summary',
        title: '雨夜初遇',
        content: '摘要内容',
        pinned: false,
        createdAt: 0,
        updatedAt: 0,
      },
      totalFloors: 4,
      lastSummarizedFloor: 4,
    })
    const { onOpenScenarios } = renderGuide()

    fireEvent.click(screen.getByRole('button', { name: '立即生成章节摘要' }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('雨夜初遇') })

    fireEvent.click(screen.getByRole('button', { name: '打开剧本大厅' }))
    expect(onOpenScenarios).toHaveBeenCalledOnce()
  })

  it('keeps developer tools collapsed by default and opens files/terminal when requested', () => {
    const { openTab, close } = renderGuide()
    const details = screen.getByText('开发者工具（文件 / 终端）').closest('details')
    expect(details?.open).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '工作区文件' }))
    expect(openTab).toHaveBeenCalledWith('files', { replaceTab: true })
    expect(close).toHaveBeenCalledTimes(1)
  })
})
