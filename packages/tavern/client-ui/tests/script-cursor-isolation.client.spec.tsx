// @vitest-environment jsdom
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TavernScriptRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { StoryCastTab } from '../src/client/studio/StoryCastTab.tsx'
import { StoryScriptsSection } from '../src/client/studio/StoryScriptsSection.tsx'
import { TavernStudioPanel } from '../src/client/TavernStudioPanel.tsx'
import {
  buttonWith, renderPanel, rerenderPanel, sessionId, settled, standardSession, stubFetch, t, tabInfo,
} from './mvu-panel-fixture.client.tsx'

const script: TavernScriptRecord = {
  id: 'journey', title: '旅程', cursorIndex: 2, chunkCount: 4, createdAt: 0, updatedAt: 0,
  chunks: ['启程', '渡河', '过山', '入城'].map((title, index) => ({ title, index, text: title + '正文' })),
}

afterEach(() => { vi.unstubAllGlobals() })

describe('会话剧本导航', () => {
  it('状态栏使用导航目标的游标，跳转后读取同一会话的新进度', async () => {
    let current = script
    const writes: string[] = []
    const requests = stubFetch(async (url, init) => {
      if (init?.method === 'POST') {
        writes.push(url)
        if (typeof init.body !== 'string') throw new Error('未收到 JSON 请求体。')
        const { cursorIndex } = JSON.parse(init.body) as { cursorIndex: number }
        current = { ...current, cursorIndex }
        return Response.json({ script: current })
      }
      if (url.endsWith('/mvu')) return Response.json({ scriptId: current.id, activeScript: current, variables: {} })
      if (url.endsWith('/guide')) return Response.json({ guides: [] })
      return Response.json({})
    })
    const view = renderPanel({ params: { sessionId: 'session A' } })
    await settled(view.container)
    const card = view.getByTestId('script-progress-card')
    expect(card.textContent).toContain('第 3 / 4 块')
    fireEvent.click(card.querySelector('[data-script-chunk-index="3"]')!)
    fireEvent.click(buttonWith(card, '下一轮从这里继续'))
    await waitFor(() => { expect(card.textContent).toContain('第 4 / 4 块') })
    expect(writes).toEqual(['./api/tavern/sessions/session%20A/scripts/journey/cursor'])
    expect(requests.mock.calls.some(([url]) => String(url).endsWith('/scripts'))).toBe(false)
  })

  it('切换会话立即撤下旧进度，迟到的写入响应不会重新加载旧局', async () => {
    const pending = Promise.withResolvers<Response>()
    const requests = stubFetch(async (url, init) => {
      if (init?.method === 'POST') return pending.promise
      if (url.endsWith('/mvu')) {
        const activeScript = url.includes('/B/') ? { ...script, cursorIndex: 0 } : script
        return Response.json({ scriptId: script.id, activeScript, variables: {} })
      }
      if (url.endsWith('/guide')) return Response.json({ guides: [] })
      return Response.json({})
    })
    const view = renderPanel({ params: { sessionId: 'A' } })
    await settled(view.container)
    const card = view.getByTestId('script-progress-card')
    fireEvent.click(card.querySelector('[data-script-chunk-index="1"]')!)
    fireEvent.click(buttonWith(card, '下一轮从这里继续'))
    rerenderPanel(view, tabInfo({ sessionId: 'B' }))
    expect(view.queryByTestId('script-progress-card')).toBeNull()
    await settled(view.container)
    await act(async () => { pending.resolve(Response.json({ script: { ...script, cursorIndex: 1 } })) })
    expect(view.getByTestId('script-progress-card').textContent).toContain('第 1 / 4 块')
    expect(requests.mock.calls.filter(([url]) => String(url).endsWith('/A/mvu'))).toHaveLength(1)
  })

  it('工作室从演员表取得会话标识，向前和向后均写入本局', async () => {
    const requests = stubFetch(async () => Response.json({ script }))
    const onReload = vi.fn(async () => {})
    const view = render(
      <StoryCastTab
        sessionId={sessionId} scripts={[script]} cast={[]} memories={[]} t={t}
        onReload={onReload} onStatus={vi.fn()} onError={vi.fn()}
      />,
    )
    for (const [label, expected] of [['上一块', 1], ['下一块', 3]] as const) {
      fireEvent.click(buttonWith(view.container, label))
      await waitFor(() => { expect(onReload).toHaveBeenCalled() })
      expect(requests).toHaveBeenLastCalledWith(`./api/tavern/sessions/${sessionId}/scripts/journey/cursor`, expect.objectContaining({
        method: 'POST', body: JSON.stringify({ cursorIndex: expected }),
      }))
      onReload.mockClear()
    }
  })

  it('工作室首次加载、定位到指定分幕和保存后的刷新均使用导航目标的进度', async () => {
    const paths: string[] = []
    let current = script
    stubFetch(async (url, init) => {
      if (url.includes('/scripts')) paths.push(url)
      if (url.endsWith('/cursor') && init?.method === 'POST') {
        if (init.body === JSON.stringify({ cursorIndex: 3 })) current = { ...script, cursorIndex: 3 }
        return Response.json({ script: current })
      }
      if (url.endsWith('/scripts')) return Response.json({ scripts: [current] })
      return Response.json({ memories: [], cast: [], skills: [] })
    })
    const info = tabInfo({ sessionId: 'B', tab: 'story' })
    const view = render(
      <TavernStudioPanel
        {...standardSession} sessionId={sessionId} sessions={{}} onOpenSession={vi.fn()} useTabInfo={() => info} t={t}
      />,
    )
    await view.findByText('3 / 4')
    fireEvent.click(buttonWith(view.container, '查看/编辑分幕'))
    fireEvent.click(view.getAllByRole('button', { name: '定位到此幕' })[3]!)
    await view.findByText('4 / 4')
    const listPath = './api/tavern/sessions/B/scripts'
    expect(paths).toEqual([listPath, `${listPath}/journey/cursor`, listPath])
  })

  it('工作室切换会话后，旧局保存完成不能触发跨局刷新', async () => {
    const pendingSave = Promise.withResolvers<Response>()
    const pendingList = Promise.withResolvers<Response>()
    const requests = stubFetch(async (url, init) => {
      if (init?.method === 'POST') return pendingSave.promise
      if (url.endsWith('/B/scripts')) return pendingList.promise
      if (url.endsWith('/A/scripts')) return Response.json({ scripts: [script] })
      return Response.json({ memories: [], cast: [], skills: [] })
    })
    const studio = (sid: string) => (
      <TavernStudioPanel
        {...standardSession} sessionId={sessionId} sessions={{}} onOpenSession={vi.fn()}
        useTabInfo={() => tabInfo({ sessionId: sid, tab: 'story' })} t={t}
      />
    )
    const view = render(studio('A'))
    await view.findByText('3 / 4')
    fireEvent.click(buttonWith(view.container, '下一块'))
    view.rerender(studio('B'))
    expect(view.queryByText('3 / 4')).toBeNull()
    await act(async () => { pendingList.resolve(Response.json({ scripts: [{ ...script, cursorIndex: 0 }] })) })
    await view.findByText('1 / 4')
    await act(async () => { pendingSave.resolve(Response.json({ script: { ...script, cursorIndex: 3 } })) })
    expect(requests.mock.calls.filter(([url]) => String(url).endsWith('/A/scripts'))).toHaveLength(1)
    expect(view.getByText('1 / 4')).toBeDefined()
  })

  it('独立剧本库没有活动会话时仍可修改全局默认游标', async () => {
    const requests = stubFetch(async () => Response.json({ script }))
    const onSettle = vi.fn()
    const view = render(
      <StoryScriptsSection
        scripts={[script]} t={t} busy={false} onBusyChange={vi.fn()} onSettle={onSettle}
        onReload={async () => {}} onStatus={vi.fn()} onError={vi.fn()}
      />,
    )
    fireEvent.click(buttonWith(view.container, '上一块'))
    expect(requests).toHaveBeenCalledWith('./api/tavern/scripts/journey/cursor', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ cursorIndex: 1 }),
    }))
    await expect(onSettle.mock.calls[0]![0]).resolves.toEqual(script)
  })
})
