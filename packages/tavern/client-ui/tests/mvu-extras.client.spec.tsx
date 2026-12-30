// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh } from '../src/client/locales.ts'
import {
  TavernBookmarksSection,
  TavernBudgetRecallSection,
  TavernMvuTimelineSection,
} from '../src/client/TavernMvuExtras.tsx'
import { TavernSandboxCard } from '../src/client/TavernSandboxCard.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const t = makeTranslate(zh)
const sessionId = 'sess-extras' as SessionId

describe('TavernMvuExtras & TavernSandboxCard', () => {
  it('loads MVU timeline lazily and reverts snapshot after two-step confirmation', async () => {
    const reverted = vi.fn()
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/mvu/timeline')) {
        return Promise.resolve(new Response(JSON.stringify({
          timeline: [
            { seq: 12, targetSeq: 11, floorNo: 3, summary: '好感=40', changes: [], variables: { 好感: 40 } },
          ],
        }), { status: 200 }))
      }
      if (url.includes('/mvu/revert') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({
          revertedFromSeq: 12,
          variables: { 好感: 40 },
          summary: 'reverted',
        }), { status: 200 }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const view = render(
      <TavernMvuTimelineSection sessionId={sessionId} disabled={false} onReverted={reverted} t={t} />,
    )
    expect(fetchMock).not.toHaveBeenCalled()

    const details = view.getByTestId('mvu-timeline-fold') as HTMLDetailsElement
    details.open = true
    fireEvent(details, new Event('toggle'))

    await waitFor(() => { expect(view.getByText('好感=40')).toBeDefined() })
    fireEvent.click(view.getByText('回滚至此'))
    fireEvent.click(view.getByText('确认回滚'))
    await waitFor(() => { expect(reverted).toHaveBeenCalledTimes(1) })
    expect(view.getByText('已回滚至 #12 快照')).toBeDefined()
  })

  it('creates and deletes named story bookmarks', async () => {
    let stored = [
      {
        id: 'bm-1',
        sessionId: 'sess-extras',
        name: '雨夜初遇',
        note: '第一幕转折',
        floorNo: 2,
        targetSeq: 4,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/bookmarks/bm-1') && init?.method === 'DELETE') {
        stored = stored.filter(item => item.id !== 'bm-1')
        return Promise.resolve(new Response(JSON.stringify({ deleted: true }), { status: 200 }))
      }
      if (url.includes('/bookmarks') && init?.method === 'POST') {
        const raw = typeof init.body === 'string' ? init.body : '{}'
        const body = JSON.parse(raw) as { name: string; note?: string; floorNo: number; targetSeq: number }
        const created = {
          id: 'bm-2',
          sessionId: 'sess-extras',
          name: body.name,
          note: body.note ?? '',
          floorNo: body.floorNo,
          targetSeq: body.targetSeq,
          createdAt: 2,
          updatedAt: 2,
        }
        stored = [...stored, created]
        return Promise.resolve(new Response(JSON.stringify({ bookmark: created }), { status: 200 }))
      }
      return Promise.resolve(new Response(JSON.stringify({ bookmarks: stored }), { status: 200 }))
    }))

    const view = render(
      <TavernBookmarksSection
        sessionId={sessionId}
        latestFloorNo={5}
        latestTargetSeq={10}
        mvuSummary="好感=50"
        disabled={false}
        t={t}
      />,
    )
    const details = view.getByTestId('mvu-bookmarks-fold') as HTMLDetailsElement
    details.open = true
    fireEvent(details, new Event('toggle'))
    await waitFor(() => { expect(view.getByText('雨夜初遇')).toBeDefined() })

    fireEvent.change(view.getByLabelText(zh['bookmarks.namePlaceholder']), { target: { value: '钟楼摊牌' } })
    fireEvent.click(view.getByText('标记当前进度'))
    await waitFor(() => { expect(view.getByText('钟楼摊牌')).toBeDefined() })

    const deleteButtons = view.getAllByLabelText('移除')
    fireEvent.click(deleteButtons[0] as HTMLButtonElement)
    await waitFor(() => { expect(view.queryByText('雨夜初遇')).toBeNull() })
  })

  it('书签优先滚动并高亮正文，跳过同楼层的隐藏推理行和工具栏', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
      bookmarks: [{ id: 'bm', sessionId, name: '回到正文', note: '', floorNo: 2, targetSeq: 4, createdAt: 1, updatedAt: 1 }],
    }))))
    const view = render(
      <>
        <div hidden data-tavern-floor-seq="4" />
        <div data-tavern-floor-seq="4" data-tavern-floor-body-seq="4" />
        <div data-tavern-floor-seq="4" />
        <TavernBookmarksSection sessionId={sessionId} latestFloorNo={5} latestTargetSeq={10} disabled={false} t={t} />
      </>,
    )
    const rows = Array.from(view.container.querySelectorAll<HTMLElement>('[data-tavern-floor-seq="4"]'))
    const scrolls = rows.map(() => vi.fn())
    rows.forEach((row, index) => { row.scrollIntoView = scrolls[index]! })
    const details = view.getByTestId('mvu-bookmarks-fold') as HTMLDetailsElement
    details.open = true
    fireEvent(details, new Event('toggle'))
    fireEvent.click(await view.findByRole('button', { name: zh['bookmarks.jumpBtn'] }))
    expect(scrolls[1]).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' })
    expect(scrolls[0]).not.toHaveBeenCalled()
    expect(scrolls[2]).not.toHaveBeenCalled()
    expect(rows.filter(row => row.hasAttribute('data-tavern-floor-flash'))).toEqual([rows[1]])
  })

  it('jumps a bookmark to its matching floor and flashes it, or reports a missing floor', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      bookmarks: [
        {
          id: 'bm-jump', sessionId: 'sess-extras', name: '雨夜初遇', note: '',
          floorNo: 2, targetSeq: 4, createdAt: 1, updatedAt: 1,
        },
      ],
    }), { status: 200 }))))
    const floor = document.createElement('div')
    floor.setAttribute('data-tavern-floor-seq', '4')
    const scrollIntoView = vi.fn()
    floor.scrollIntoView = scrollIntoView
    document.body.append(floor)

    const view = render(
      <TavernBookmarksSection
        sessionId={sessionId}
        latestFloorNo={5}
        latestTargetSeq={10}
        disabled={false}
        t={t}
      />,
    )
    const details = view.getByTestId('mvu-bookmarks-fold') as HTMLDetailsElement
    details.open = true
    fireEvent(details, new Event('toggle'))
    await waitFor(() => { expect(view.getByText('雨夜初遇')).toBeDefined() })

    fireEvent.click(view.getByRole('button', { name: zh['bookmarks.jumpBtn'] }))
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' })
    expect(floor.getAttribute('data-tavern-floor-flash')).toBe('true')
    await waitFor(() => { expect(floor.hasAttribute('data-tavern-floor-flash')).toBe(false) }, { timeout: 2500 })

    floor.remove()
    fireEvent.click(view.getByRole('button', { name: zh['bookmarks.jumpBtn'] }))
    expect(view.getByText(zh['bookmarks.floorNotVisible'])).toBeDefined()
  })

  it('forks a branch at the bookmark target sequence and reports rejection', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      bookmarks: [
        {
          id: 'bm-fork', sessionId: 'sess-extras', name: '钟楼摊牌', note: '',
          floorNo: 3, targetSeq: 7, createdAt: 1, updatedAt: 1,
        },
      ],
    }), { status: 200 }))))
    const onForkAtSeq = vi.fn(() => Promise.resolve())

    const view = render(
      <TavernBookmarksSection
        sessionId={sessionId}
        latestFloorNo={5}
        latestTargetSeq={10}
        disabled={false}
        onForkAtSeq={onForkAtSeq}
        t={t}
      />,
    )
    const details = view.getByTestId('mvu-bookmarks-fold') as HTMLDetailsElement
    details.open = true
    fireEvent(details, new Event('toggle'))
    await waitFor(() => { expect(view.getByText('钟楼摊牌')).toBeDefined() })

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: zh['bookmarks.forkBtn'] }))
    })
    expect(onForkAtSeq).toHaveBeenCalledWith(7)
    expect(view.getByText(zh['bookmarks.forked'])).toBeDefined()
  })

  it('shows a fork rejection as an alert', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      bookmarks: [
        {
          id: 'bm-fork-err', sessionId: 'sess-extras', name: '失败分叉', note: '',
          floorNo: 3, targetSeq: 9, createdAt: 1, updatedAt: 1,
        },
      ],
    }), { status: 200 }))))
    const onForkAtSeq = vi.fn(() => Promise.reject(new Error('分支创建失败')))

    const view = render(
      <TavernBookmarksSection
        sessionId={sessionId}
        latestFloorNo={5}
        latestTargetSeq={10}
        disabled={false}
        onForkAtSeq={onForkAtSeq}
        t={t}
      />,
    )
    const details = view.getByTestId('mvu-bookmarks-fold') as HTMLDetailsElement
    details.open = true
    fireEvent(details, new Event('toggle'))
    await waitFor(() => { expect(view.getByText('失败分叉')).toBeDefined() })

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: zh['bookmarks.forkBtn'] }))
    })
    expect(onForkAtSeq).toHaveBeenCalledWith(9)
    expect(view.getByRole('alert').textContent).toBe('分支创建失败')
  })

  it('loads and saves context budget and BM25 auto-recall config', async () => {
    const patches: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/context-budget')) {
        if (init?.method === 'PATCH') {
          const raw = typeof init.body === 'string' ? init.body : '{}'
          patches.push(`budget:${raw}`)
          const parsed = JSON.parse(raw) as Record<string, unknown>
          return Promise.resolve(new Response(JSON.stringify({
            contextBudget: {
              maxContextTokens: 8192,
              reserveResponseTokens: 1024,
              worldInfoBudgetRatio: 0.25,
              memoryBudgetRatio: 0.15,
              trimStrategy: 'keep_greeting_and_tail',
              ...parsed,
            },
          }), { status: 200 }))
        }
        return Promise.resolve(new Response(JSON.stringify({
          contextBudget: {
            maxContextTokens: 8192,
            reserveResponseTokens: 1024,
            worldInfoBudgetRatio: 0.25,
            memoryBudgetRatio: 0.15,
            trimStrategy: 'keep_greeting_and_tail',
          },
        }), { status: 200 }))
      }
      if (url.includes('/auto-recall')) {
        if (init?.method === 'PATCH') {
          const raw = typeof init.body === 'string' ? init.body : '{}'
          patches.push(`recall:${raw}`)
          const parsed = JSON.parse(raw) as Record<string, unknown>
          return Promise.resolve(new Response(JSON.stringify({
            autoRecallRelevantFloors: true,
            autoRecallTopK: 4,
            ...parsed,
          }), { status: 200 }))
        }
        return Promise.resolve(new Response(JSON.stringify({
          autoRecallRelevantFloors: false,
          autoRecallTopK: 3,
        }), { status: 200 }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    }))

    const view = render(<TavernBudgetRecallSection sessionId={sessionId} disabled={false} t={t} />)
    const details = view.getByTestId('mvu-budget-recall-fold') as HTMLDetailsElement
    details.open = true
    fireEvent(details, new Event('toggle'))

    await waitFor(() => {
      const input = view.getByLabelText(zh['budget.maxTokens']) as HTMLInputElement
      expect(input.value).toBe('8192')
    })
    fireEvent.click(view.getByLabelText(zh['budget.autoRecall']))
    fireEvent.click(view.getByText('保存预算与回忆配置'))
    await waitFor(() => { expect(view.getByText('已保存上下文预算与自动回忆配置')).toBeDefined() })
    expect(patches.some(p => p.includes('"autoRecallRelevantFloors":true'))).toBe(true)
  })

  it('evaluates read-only templates in TavernSandboxCard and renders regex traces', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      result: {
        mode: 'display-template',
        expandedText: 'Hello Alice',
        finalText: 'Hello **Alice**',
        varOps: [],
        durationMs: 2,
        regexTrace: [
          { id: 'r1', scriptName: 'Bold Name', matched: true, skippedRedos: false, durationMs: 1 },
          { id: 'r2', scriptName: 'Bad ReDoS', matched: false, skippedRedos: true, durationMs: 0 },
        ],
      },
    }), { status: 200 }))))

    const view = render(<TavernSandboxCard sessionId={sessionId} t={t} />)
    fireEvent.change(view.getByLabelText(zh['sandbox.inputPlaceholder']), {
      target: { value: 'Hello {{char}}' },
    })
    fireEvent.click(view.getByText('只读运行'))

    await waitFor(() => {
      expect(view.getByTestId('tavern-sandbox-output').textContent).toBe('Hello **Alice**')
    })
    expect(view.getByText('Bold Name: ✓')).toBeDefined()
    expect(view.getByText(`Bad ReDoS: ${zh['regex.redosWarning']}`)).toBeDefined()
  })
})
