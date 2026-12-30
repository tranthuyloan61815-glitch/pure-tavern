// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react'
import {
  sessionId, stubFetch, rejectBare, settings, DEFAULTS, stubReload, renderPanel, buttonWith, settled,
} from './mvu-panel-fixture.client.tsx'

describe('posture', () => {
  it('shows the empty line when no posture is recorded', async () => {
    stubReload()
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('暂无人物姿势记录')
  })

  it('shows the summary and each character with its location and outfit', async () => {
    stubReload({
      background: {
        settings: settings(),
        statuses: {},
        posture: {
          summary: '雨夜对峙',
          characters: [
            { name: '守钟人', location: '钟楼', posture: '警戒', outfit: '旧斗篷' },
            { name: '旅人', location: '', posture: '疲惫', outfit: '' },
          ],
        },
      },
    })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('雨夜对峙')
    expect(view.container.textContent).toContain('守钟人 · 钟楼')
    expect(view.container.textContent).toContain('警戒 (旧斗篷)')
    expect(view.container.textContent).toContain('旅人')
    expect(view.container.textContent).toContain('疲惫')
  })
})

describe('variables and settlement', () => {
  it('shows the empty line for a projection without variables', async () => {
    stubReload({ mvu: { summary: '' } })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('暂无活跃 MVU 变量')
  })

  it('flattens nested variables and arrays', async () => {
    stubReload({
      mvu: {
        variables: {
          hero: { hp: 85, tags: ['a', 'b'] },
          mood: 'calm',
          flag: true,
          nothing: null,
        },
        summary: '',
      },
    })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('$.hero.hp')
    expect(view.container.textContent).toContain('85')
    expect(view.container.textContent).toContain('$.hero.tags')
    expect(view.container.textContent).toContain('["a","b"]')
    expect(view.container.textContent).toContain('$.mood')
    expect(view.container.textContent).toContain('"calm"')
    expect(view.container.textContent).toContain('$.flag')
    expect(view.container.textContent).toContain('true')
    expect(view.container.textContent).toContain('$.nothing')
    expect(view.container.textContent).toContain('null')
  })

  it('shows the receipt line for a non-empty summary', async () => {
    stubReload({ mvu: { variables: {}, summary: '变量已更新' } })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('本轮变量回执: 变量已更新')
  })

  it('shows each settlement status with its error', async () => {
    for (const [status, label] of [['running', '结算中…'], ['done', '结算完成'], ['failed', '结算失败']] as const) {
      cleanup()
      const settlement = { status, error: status === 'failed' ? '超时' : undefined }
      stubReload({ background: { settings: settings(), statuses: { settlement }, posture: null } })
      const view = renderPanel()
      await settled(view.container)
      expect(view.container.textContent, status).toContain(label)
      if (status === 'failed') expect(view.container.textContent).toContain('超时')
    }
  })

  it('retries the settlement and re-reads', async () => {
    let retried = 0
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/settlement/retry') && init?.method === 'POST') {
        retried += 1
        return Promise.resolve(new Response('{"ok":true}', { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '重试后台结算'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(retried).toBe(1) })
    expect(fetchMock.mock.calls.length).toBeGreaterThan(6)
  })

  it('reports a failed retry', async () => {
    stubFetch((url, init) => {
      if (url.includes('/settlement/retry') && init?.method === 'POST') {
        return Promise.resolve(new Response('{"error":"重试失败"}', { status: 500 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '重试后台结算'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('重试失败') })
  })

  it('reports a retry rejection that is not an Error', async () => {
    stubFetch((url, init) => {
      if (url.includes('/settlement/retry') && init?.method === 'POST') return rejectBare('裸重试错误')
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '重试后台结算'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸重试错误') })
  })
})

describe('script progress', () => {
  /** One stored script with two chunks. */
  const storedScript = {
    id: 'script-1', title: '长篇', chunks: [{ index: 0, title: 'S1', text: '一' }, { index: 1, title: 'S2', text: '二' }],
    chunkCount: 2, cursorIndex: 1, createdAt: 0, updatedAt: 0,
  }

  it('shows the script the session reads and moves its cursor back', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/scripts/script-1/cursor') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ script: { ...storedScript, cursorIndex: 0 } }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) {
        return Promise.resolve(new Response(JSON.stringify({ variables: {}, summary: '', scriptId: 'script-1' }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [storedScript] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    const card = view.container.querySelector('[data-testid="script-progress-card"]') as HTMLElement
    await waitFor(() => { expect(card.textContent).toContain('第 2 / 2 块') })
    expect(card.textContent).toContain('长篇')

    const continueBtn = buttonWith(card, '下一轮从这里继续')
    expect(continueBtn.disabled).toBe(true)
    fireEvent.click(card.querySelector('[data-script-chunk-index="0"]')!)
    await act(async () => {
      fireEvent.click(buttonWith(card, '下一轮从这里继续'))
      await Promise.resolve()
    })
    const post = fetchMock.mock.calls.find(c => String(c[0]).includes('/scripts/script-1/cursor'))
    expect(post).toBeDefined()
    expect(String(post![0])).toContain(`/api/tavern/sessions/${sessionId}/scripts/script-1/cursor`)
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ cursorIndex: 0 })
  })

  it('shows no script section when the session binds none', async () => {
    stubReload({ scripts: [storedScript] })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.querySelector('[data-testid="script-progress-card"]')).toBeNull()
    expect(view.container.textContent).not.toContain('剧本进度')
  })

  it('moves the cursor forward', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/scripts/script-1/cursor') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ script: storedScript }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) {
        return Promise.resolve(new Response(JSON.stringify({ variables: {}, summary: '', scriptId: 'script-1' }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) {
        return Promise.resolve(new Response(JSON.stringify({ scripts: [{ ...storedScript, cursorIndex: 0 }] }), { status: 200 }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await waitFor(() => { expect(view.container.textContent).toContain('第 1 / 2 块') })
    const card = view.container.querySelector('[data-testid="script-progress-card"]') as HTMLElement
    fireEvent.click(card.querySelector('[data-script-chunk-index="1"]')!)
    await act(async () => {
      fireEvent.click(buttonWith(card, '下一轮从这里继续'))
      await Promise.resolve()
    })
    const post = fetchMock.mock.calls.find(c => String(c[0]).includes('/scripts/script-1/cursor'))
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ cursorIndex: 1 })
  })

  it('renders the script progress card and commits a cursor jump', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/scripts/script-1/cursor') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ script: storedScript }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) {
        return Promise.resolve(new Response(JSON.stringify({ variables: {}, summary: '', scriptId: 'script-1' }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) {
        return Promise.resolve(new Response(JSON.stringify({ scripts: [{ ...storedScript, cursorIndex: 0 }] }), { status: 200 }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await waitFor(() => { expect(view.container.textContent).toContain('第 1 / 2 块') })
    const card = view.container.querySelector('[data-testid="script-progress-card"]') as HTMLElement
    expect(card.textContent).toContain('长篇')
    fireEvent.click(card.querySelector('[data-script-chunk-index="1"]')!)
    await act(async () => {
      fireEvent.click(buttonWith(card, '下一轮从这里继续'))
      await Promise.resolve()
    })
    const jump = fetchMock.mock.calls.find(c => String(c[0]).includes('/scripts/script-1/cursor'))
    expect(jump).toBeDefined()
    expect(String(jump![0])).toContain(`/api/tavern/sessions/${sessionId}/scripts/script-1/cursor`)
    expect(JSON.parse((jump![1] as RequestInit).body as string)).toEqual({ cursorIndex: 1 })
  })
})

describe('story export and debug', () => {
  it('downloads the exported story', async () => {
    const createObjectURL = vi.fn(() => 'blob:story')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    // The panel builds a detached anchor and clicks it, so the prototype spy
    // is what sees the download name it carries.
    const downloads: string[] = []
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function click(this: HTMLAnchorElement) {
        downloads.push(this.download)
      })

    stubFetch((url) => {
      if (url.includes('/export-story')) {
        return Promise.resolve(new Response(JSON.stringify({ filename: 'story.md', markdown: '# 故事' }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '导出纯净故事'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(downloads).toEqual(['story.md']) })
    expect(createObjectURL).toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:story')
    expect(clickSpy).toHaveBeenCalled()
  })

  it('reports a failed export through the error line', async () => {
    stubFetch((url) => {
      if (url.includes('/export-story')) return Promise.resolve(new Response('{"error":"导出失败"}', { status: 500 }))
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '导出纯净故事'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('导出失败') })
  })

  it('reports an export rejection that is not an Error', async () => {
    stubFetch((url) => {
      if (url.includes('/export-story')) return rejectBare('裸导出错误')
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '导出纯净故事'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸导出错误') })
  })

  it('offers the debug button only when the host injects it', async () => {
    stubReload()
    const onDebugSession = vi.fn()
    const view = renderPanel({ onDebugSession })
    await settled(view.container)
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '交给工作台 Agent 调试'))
    })
    expect(onDebugSession).toHaveBeenCalledWith(sessionId)
  })

  it('omits the debug button without a host callback', async () => {
    stubReload()
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).not.toContain('交给工作台 Agent 调试')
    expect(view.container.querySelector('[data-testid="mvu-debug-section"]')).toBeNull()
  })

  it('passes the selected floor to the debug callback', async () => {
    stubReload({
      mvu: {
        variables: {},
        summary: '',
        recentFloors: [{ floor: 7, seq: 33, role: 'assistant', preview: '钟楼的灯亮起' }],
      },
    })
    const onDebugSession = vi.fn()
    const view = renderPanel({ onDebugSession })
    await settled(view.container)
    expect(view.container.textContent).toContain('遇到显示或生成问题？')

    const floorSelect = view.container.querySelector('select[aria-label="选择要排查的对话轮次"]') as HTMLSelectElement
    expect(floorSelect).not.toBeNull()
    expect(floorSelect.options[0]!.textContent).toBe('最近一轮')
    expect(floorSelect.options[1]!.textContent).toContain('第 7 楼')
    fireEvent.change(floorSelect, { target: { value: '7' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '交给工作台 Agent 调试'))
    })
    expect(onDebugSession).toHaveBeenCalledWith(sessionId, 7)
  })

  it('renders the active card header and studio jump chips', async () => {
    stubReload({
      mvu: {
        variables: {},
        summary: '',
        cardId: 'card-1',
        cardName: '守钟人',
        cardTags: ['悬疑', '钟楼', '夜色', '旧城', '静谧', '第六个标签'],
        worldBookIds: ['book-1', 'book-2'],
      },
      background: {
        settings: settings(),
        statuses: { settlement: { status: 'done' } },
        posture: null,
      },
    })
    const onOpenStudio = vi.fn()
    const view = renderPanel({ onOpenStudio })
    await settled(view.container)
    const header = view.container.querySelector('[data-testid="mvu-card-header"]') as HTMLElement
    expect(header).not.toBeNull()
    expect(header.textContent).toContain('守钟人')
    for (const tag of header.querySelectorAll('span[class*="scenarioDefaultTag"]')) {
      expect(header.textContent).toContain(tag.textContent ?? '')
    }
    expect(header.textContent).toContain('悬疑')
    expect(header.textContent).toContain('旧城')
    expect(header.textContent).not.toContain('第六个标签')
    expect(header.querySelectorAll('span[class*="scenarioDefaultTag"]')).toHaveLength(5)
    expect(header.querySelector('[aria-hidden="true"]')).not.toBeNull()

    fireEvent.click(buttonWith(header, '打开人物卡 ↗'))
    fireEvent.click(buttonWith(header, '打开世界书 ↗'))
    expect(onOpenStudio).toHaveBeenCalledWith(sessionId, 'cards', 'card-1')
    expect(onOpenStudio).toHaveBeenCalledWith(sessionId, 'world', 'book-1')
  })
})
