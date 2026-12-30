// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, waitFor } from '@testing-library/react'
import type { TavernSessionGuideItem } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { zh } from '../src/client/locales.ts'
import {
  tabInfo, stubFetch, rejectBare, settings, DEFAULTS, stubReload, renderPanel, rerenderPanel, buttonWith, settled,
} from './mvu-panel-fixture.client.tsx'

describe('session resolution', () => {
  it('reads the session named in the navigation params', async () => {
    const fetchMock = stubReload()
    const view = renderPanel({ params: { sessionId: 'sess-from-nav' } })
    await settled(view.container)
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/sessions/sess-from-nav/mvu'))).toBe(true)
  })

  it('falls back to the injected session for params that name none', async () => {
    const fetchMock = stubReload()
    const view = renderPanel({ params: { other: 'x' } })
    await settled(view.container)
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/sessions/sess-mvu/mvu'))).toBe(true)
  })

  it('falls back for params that are not an object', async () => {
    const fetchMock = stubReload()
    const view = renderPanel({ params: null })
    await settled(view.container)
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/sessions/sess-mvu/mvu'))).toBe(true)
  })

  it('falls back when the param is not a string', async () => {
    const fetchMock = stubReload()
    const view = renderPanel({ params: { sessionId: 7 } })
    await settled(view.container)
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/sessions/sess-mvu/mvu'))).toBe(true)
  })
})

describe('后台任务轮询', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  function stubPolling(background: (url: string) => Promise<Response>) {
    const read = vi.fn(background)
    stubFetch((url) => {
      if (url.endsWith('/background')) return read(url)
      if (url.endsWith('/mvu')) return Promise.resolve(Response.json(DEFAULTS.mvu))
      if (url.endsWith('/guide')) return Promise.resolve(Response.json({ guides: [] }))
      if (url.endsWith('/player-name')) return Promise.resolve(Response.json({ userName: DEFAULTS.name }))
      return Promise.resolve(Response.json({}))
    })
    return read
  }

  function statusResponse(task: 'settlement' | 'candidates', status: 'running' | 'done'): Response {
    const updatedAt = status === 'running' ? 100 : 400
    return Response.json({ ...DEFAULTS.background, statuses: { [task]: { status, updatedAt } } })
  }

  async function advance(ms: number): Promise<void> {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  }

  it('相同时间戳的结算串行刷新，等慢请求完成后再计时，完成后停止', async () => {
    const slow = Promise.withResolvers<Response>()
    let count = 0
    const read = stubPolling(() => {
      count += 1
      if (count === 2) return slow.promise
      return Promise.resolve(statusResponse('settlement', count < 4 ? 'running' : 'done'))
    })
    const view = renderPanel()
    await advance(0)
    expect(view.container.textContent).toContain(zh['status.settlementRunning'])
    await advance(1500)
    expect(read).toHaveBeenCalledTimes(2)
    await advance(5000)
    expect(read).toHaveBeenCalledTimes(2)
    await act(async () => { slow.resolve(statusResponse('settlement', 'running')) })
    await advance(1499)
    expect(read).toHaveBeenCalledTimes(2)
    await advance(1)
    expect(read).toHaveBeenCalledTimes(3)
    await advance(1500)
    expect(view.container.textContent).toContain(zh['status.settlementDone'])
    await advance(30000)
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('只有候选项运行时也继续轮询，初次读取后最多重试十五次', async () => {
    const read = stubPolling(() => Promise.resolve(statusResponse('candidates', 'running')))
    renderPanel()
    await advance(0)
    await advance(30000)
    expect(read).toHaveBeenCalledTimes(16)
  })

  it('切换会话后忽略旧请求的运行状态，卸载后取消新会话的定时器', async () => {
    const late = Promise.withResolvers<Response>()
    let first = true
    const read = stubPolling((url) => {
      if (url.includes('/sess-a/') && !first) return late.promise
      first = false
      return Promise.resolve(statusResponse('settlement', 'running'))
    })
    const view = renderPanel({ params: { sessionId: 'sess-a' } })
    await advance(0)
    await advance(1500)
    expect(read).toHaveBeenCalledTimes(2)
    rerenderPanel(view, tabInfo({ sessionId: 'sess-b' }))
    await advance(0)
    await act(async () => { late.resolve(statusResponse('settlement', 'running')) })
    await advance(1500)
    expect(read.mock.calls.map(([url]) => url.includes('/sess-b/'))).toEqual([false, false, true, true])
    view.unmount()
    await advance(30000)
    expect(read).toHaveBeenCalledTimes(4)
  })
})

describe('reload', () => {
  it('reports a failed read through the error line', async () => {
    stubReload({ mvuStatus: 500 })
    const view = renderPanel()
    await waitFor(() => { expect(view.container.textContent).toContain('读取失败') })
  })

  it('reports a read rejection that is not an Error', async () => {
    vi.stubGlobal('fetch', vi.fn(() => rejectBare('裸读取错误')))
    const view = renderPanel()
    await waitFor(() => { expect(view.container.textContent).toContain('裸读取错误') })
  })

  it('keeps the panel usable when the background read fails', async () => {
    stubFetch((url) => {
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response('{"error":"后台失败"}', { status: 500 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    // A failed background read leaves the settings block absent and no error.
    expect(view.container.textContent).not.toContain('后台失败')
    expect(view.container.textContent).not.toContain('每轮自动生成行动候选项')
  })

  it('keeps the panel usable when the guides, name, and scripts reads fail', async () => {
    stubFetch((url) => {
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response('{"error":"x"}', { status: 500 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response('{"error":"x"}', { status: 500 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response('{"error":"x"}', { status: 500 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    expect((view.container.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('旅行者')
  })

  it('ignores a background answer that carries no settings', async () => {
    stubReload({ background: { statuses: {}, posture: null } })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).not.toContain('每轮自动生成行动候选项')
  })

  it('falls back to the default name for an empty stored name', async () => {
    stubReload({ name: '' })
    const view = renderPanel()
    await settled(view.container)
    expect((view.container.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('旅行者')
  })

  it('shows the stored player name', async () => {
    stubReload({ name: '林见深' })
    const view = renderPanel()
    await settled(view.container)
    expect((view.container.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('林见深')
  })

  it('drops a response that arrives after the panel unmounted', async () => {
    let resolveFirst: (value: Response) => void = () => {}
    stubFetch(() => new Promise<Response>((resolve) => { resolveFirst = resolve }))
    const view = renderPanel()
    view.unmount()

    // The response lands after unmount and must not touch state.
    await act(async () => {
      resolveFirst(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain('$.hero.hp')
  })

  it('drops a rejection that a newer session superseded', async () => {
    let rejectFirst: (reason: unknown) => void = () => {}
    let first = true
    stubFetch((url) => {
      if (url.endsWith('/mvu')) {
        if (first) {
          first = false
          return new Promise<Response>((_resolve, reject) => { rejectFirst = reject })
        }
        return Promise.resolve(new Response(JSON.stringify({ variables: { hero: { hp: 9 } }, summary: '' }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })

    const view = renderPanel({ params: { sessionId: 'sess-a' } })
    await act(async () => {
      rerenderPanel(view, tabInfo({ sessionId: 'sess-b' }))
    })
    await waitFor(() => { expect(view.container.textContent).toContain('$.hero.hp') })

    // The first session's rejection lands after the switch and is dropped.
    await act(async () => {
      rejectFirst(new Error('过期的失败'))
      await Promise.resolve()
    })
    expect(view.container.textContent).not.toContain('过期的失败')
  })

  it('drops a response that a newer session superseded', async () => {
    let resolveFirst: (value: Response) => void = () => {}
    let first = true
    stubFetch((url) => {
      if (url.endsWith('/mvu')) {
        if (first) {
          first = false
          return new Promise<Response>((resolve) => { resolveFirst = resolve })
        }
        return Promise.resolve(new Response(JSON.stringify({ variables: { hero: { hp: 9 } }, summary: '' }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })

    const view = renderPanel({ params: { sessionId: 'sess-a' } })
    await act(async () => {
      rerenderPanel(view, tabInfo({ sessionId: 'sess-b' }))
    })
    await waitFor(() => { expect(view.container.textContent).toContain('9') })

    // The first session's response lands after the switch and is dropped.
    await act(async () => {
      resolveFirst(new Response(JSON.stringify({ variables: { stale: 1 }, summary: '' }), { status: 200 }))
      await Promise.resolve()
    })
    expect(view.container.textContent).not.toContain('$.stale')
  })

  it('reloads from the refresh button', async () => {
    const fetchMock = stubReload()
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '刷新状态'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(fetchMock.mock.calls.length).toBeGreaterThan(before) })
  })
})

describe('player name', () => {
  it('saves the trimmed name and adopts the stored answer', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/player-name') && init?.method === 'PATCH') {
        return Promise.resolve(new Response(JSON.stringify({ userName: '林见深' }), { status: 200 }))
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

    const input = view.container.querySelector('input[type="text"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '  林见深  ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '更新称呼'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(input.value).toBe('林见深') })
    const patch = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'PATCH')
    expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ userName: '林见深' })
  })

  it('refuses a blank name without calling the API', async () => {
    const fetchMock = stubReload()
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length

    fireEvent.change(view.container.querySelector('input[type="text"]')!, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '更新称呼'))
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('reports a failed save through the error line', async () => {
    stubFetch((url, init) => {
      if (init?.method === 'PATCH') return Promise.resolve(new Response('{"error":"写入失败"}', { status: 500 }))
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
      fireEvent.click(buttonWith(view.container, '更新称呼'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('写入失败') })
  })

  it('reports a save rejection that is not an Error', async () => {
    stubFetch((url, init) => {
      if (init?.method === 'PATCH') return rejectBare('裸写入错误')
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
      fireEvent.click(buttonWith(view.container, '更新称呼'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸写入错误') })
  })
})

describe('settings', () => {
  /**
   * Stub the settings route with a PATCH answer, over the given initial settings.
   * The route answers `{ settings }`, which `updateSettings` unwraps.
   */
  function stubSettings(
    answer: (patch: Record<string, unknown>) => Record<string, unknown>,
    initial: Record<string, unknown> = {},
  ) {
    return stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') {
        const next = answer(JSON.parse(init.body as string) as Record<string, unknown>)
        return Promise.resolve(new Response(JSON.stringify({ settings: next }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) {
        return Promise.resolve(new Response(JSON.stringify({ settings: settings(initial), statuses: {}, posture: null }), { status: 200 }))
      }
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
  }

  it('toggles auto candidates', async () => {
    const fetchMock = stubSettings(patch => settings(patch))
    const view = renderPanel()
    await settled(view.container)

    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(c => String(c[0]).includes('/settings'))
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ autoCandidates: false })
    })
  })

  it('switches the MVU inject mode', async () => {
    const fetchMock = stubSettings(patch => settings(patch))
    const view = renderPanel()
    await settled(view.container)

    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[1]!)
      await Promise.resolve()
    })
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(c => String(c[0]).includes('/settings'))
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ mvuInjectMode: 'display-only' })
    })
  })

  it('switches back to the summary inject mode', async () => {
    const fetchMock = stubSettings(patch => settings(patch), { mvuInjectMode: 'display-only' })
    const view = renderPanel()
    await settled(view.container)

    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[1]!)
      await Promise.resolve()
    })
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(c => String(c[0]).includes('/settings'))
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ mvuInjectMode: 'summary' })
    })
  })

  it('changes the prompt mode and hides the fine switches for minimal', async () => {
    const fetchMock = stubSettings(patch => settings(patch))
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('精细模块开关')

    const select = view.container.querySelector('select') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'minimal' } })
    await waitFor(() => { expect(view.container.textContent).not.toContain('精细模块开关') })

    const patch = fetchMock.mock.calls.find(c => String(c[0]).includes('/settings'))
    expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ promptMode: 'minimal' })
  })

  it('toggles each fine inject switch', async () => {
    // The PATCH answer keeps the patch merged over the current settings, so a
    // later switch still reads the earlier ones back unchanged.
    let current = settings()
    const fetchMock = stubSettings((patch) => {
      current = settings({ ...current, ...patch })
      return current
    })
    const view = renderPanel()
    await settled(view.container)

    const labels = ['注入世界书', '注入预设条目', '注入人物姿势', '注入持续指引']
    for (const label of labels) {
      const box = Array.from(view.container.querySelectorAll('input[type="checkbox"]'))
        .find(b => b.closest('label')?.textContent?.includes(label))
      expect(box, label).toBeDefined()
      await act(async () => {
        fireEvent.click(box!)
        await Promise.resolve()
      })
    }
    const patches = fetchMock.mock.calls
      .filter(c => String(c[0]).includes('/settings'))
      .map(c => JSON.parse((c[1] as RequestInit).body as string) as Record<string, unknown>)
    expect(patches).toEqual([
      { injectWorldInfo: false }, { injectPreset: false },
      { injectPosture: false }, { injectGuides: false },
    ])
  })

  it('keeps the background absent when a settings write lands after it cleared', async () => {
    // The PATCH is in flight while a re-read answers without settings, so the
    // update finds no background to merge into.
    let resolvePatch: (value: Response) => void = () => {}
    let backgroundReads = 0
    stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') {
        return new Promise<Response>((resolve) => { resolvePatch = resolve })
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) {
        backgroundReads += 1
        // The second read answers a payload that carries no settings.
        const body = backgroundReads === 1 ? DEFAULTS.background : { statuses: {}, posture: null }
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
      }
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)

    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    // A refresh clears the background while the PATCH is still pending.
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '刷新状态'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).not.toContain('每轮自动生成行动候选项') })

    await act(async () => {
      resolvePatch(new Response(JSON.stringify({ settings: settings({ autoCandidates: false }) }), { status: 200 }))
      await Promise.resolve()
    })
    // The late answer finds no background, so the settings block stays absent.
    expect(view.container.textContent).not.toContain('每轮自动生成行动候选项')
  })

  it('reports a refused settings write and re-reads', async () => {
    let patchAttempts = 0
    stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') {
        patchAttempts += 1
        return Promise.resolve(new Response('{"error":"设置被拒"}', { status: 500 }))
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

    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    // The error survives the re-read that follows it.
    await waitFor(() => { expect(view.container.textContent).toContain('设置被拒') })
    expect(patchAttempts).toBe(1)
  })

  it('reports a settings rejection that is not an Error', async () => {
    stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') return rejectBare('裸设置错误')
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸设置错误') })
  })

  it('keeps the settings block absent when no background answer arrived', async () => {
    stubFetch((url) => {
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.reject(new Error('x'))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
  })
})

describe('guides', () => {
  /** Stub the guide route with a PUT answer. */
  function stubGuides(
    answer: (guides: readonly TavernSessionGuideItem[]) => Promise<Response>,
    initial: readonly TavernSessionGuideItem[] = [],
    read = () => Response.json({ guides: initial }),
  ) {
    return stubFetch((url, init) => {
      if (url.includes('/guide') && init?.method === 'PUT') {
        const sent = JSON.parse(init.body as string) as { guides: TavernSessionGuideItem[] }
        return answer(sent.guides)
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(read())
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
  }

  it('读取指引失败时禁止写入，刷新成功后追加到服务端完整列表', async () => {
    const initial = ['A', 'B'].map(text => ({ id: text, text, enabled: true, createdAt: 1 }))
    const save = vi.fn((guides: readonly TavernSessionGuideItem[]) => Promise.resolve(Response.json({ guides })))
    let failed = true
    stubGuides(save, initial, () => failed ? Response.json({ error: '指引读取失败' }, { status: 500 }) : Response.json({ guides: initial }))
    const view = renderPanel()
    await settled(view.container)
    const section = view.getByTestId('mvu-guides-fold')
    const add = buttonWith(section, zh['status.guideAdd'])
    fireEvent.change(view.getByLabelText(zh['status.guidePlaceholder']), { target: { value: 'C' } })
    fireEvent.click(add)
    expect(save).not.toHaveBeenCalled()
    expect(add.disabled).toBe(true)
    expect(section.querySelector('[role="alert"]')?.textContent).toContain(zh['mvu.refresh'])

    failed = false
    fireEvent.click(buttonWith(view.container, zh['mvu.refresh']))
    await settled(view.container)
    expect(section.querySelector('[role="alert"]')).toBeNull()
    await act(async () => { fireEvent.click(add) })
    expect(save).toHaveBeenCalledExactlyOnceWith([...initial, expect.objectContaining({ text: 'C' })])
  })

  it('刷新失败仅保留本会话上次的指引，禁止切换和删除', async () => {
    const initial = [{ id: 'g', text: '保留旧指引', enabled: true, createdAt: 1 }]
    const save = vi.fn(() => Promise.resolve(Response.json({ guides: [] })))
    const read = vi.fn(() => Response.json({}, { status: 500 })).mockReturnValueOnce(Response.json({ guides: initial }))
    stubGuides(save, initial, read)
    const view = renderPanel()
    await settled(view.container)
    fireEvent.click(buttonWith(view.container, zh['mvu.refresh']))
    await settled(view.container)
    const section = view.getByTestId('mvu-guides-fold')
    expect(section.textContent).toContain('保留旧指引')
    const toggle = section.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    const remove = buttonWith(section, zh['common.removeGlyph'])
    expect(toggle.disabled).toBe(true)
    expect(remove.disabled).toBe(true)
    fireEvent.click(toggle)
    fireEvent.click(remove)
    expect(save).not.toHaveBeenCalled()
    rerenderPanel(view, tabInfo({ sessionId: 'sess-next' }))
    await settled(view.container)
    expect(view.getByTestId('mvu-guides-fold').textContent).not.toContain('保留旧指引')
  })

  it('adds a guide and clears the input', async () => {
    const fetchMock = stubGuides(guides => Promise.resolve(new Response(JSON.stringify({ guides }), { status: 200 })))
    const view = renderPanel()
    await settled(view.container)

    const input = view.container.querySelector('input[aria-label="输入持续生效的文风或剧情指引（如：多写对话、节奏慢一点）"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '  多写对话  ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '添加指引'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(view.container.textContent).toContain('多写对话') })
    expect(input.value).toBe('')
    const put = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'PUT')
    const sent = JSON.parse((put![1] as RequestInit).body as string) as { guides: { text: string; enabled: boolean }[] }
    const added = sent.guides
    expect(added).toHaveLength(1)
    expect(added[0]!.text).toBe('多写对话')
    expect(added[0]!.enabled).toBe(true)
  })

  it('refuses a blank guide without calling the API', async () => {
    const fetchMock = stubGuides(guides => Promise.resolve(new Response(JSON.stringify({ guides }), { status: 200 })))
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length

    const input = view.container.querySelector('input[aria-label="输入持续生效的文风或剧情指引（如：多写对话、节奏慢一点）"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '添加指引'))
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('reports a failed add through the error line', async () => {
    stubGuides(() => Promise.resolve(new Response('{"error":"添加失败"}', { status: 500 })))
    const view = renderPanel()
    await settled(view.container)
    const input = view.container.querySelector('input[aria-label="输入持续生效的文风或剧情指引（如：多写对话、节奏慢一点）"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '多写对话' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '添加指引'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('添加失败') })
  })

  it('reports an add rejection that is not an Error', async () => {
    stubGuides(() => rejectBare('裸添加错误'))
    const view = renderPanel()
    await settled(view.container)
    const input = view.container.querySelector('input[aria-label="输入持续生效的文风或剧情指引（如：多写对话、节奏慢一点）"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '多写对话' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '添加指引'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸添加错误') })
  })

  it('toggles a guide and removes one', async () => {
    const stored: TavernSessionGuideItem[] = [
      { id: 'g1', text: '第一条', enabled: true, createdAt: 1 },
      { id: 'g2', text: '第二条', enabled: false, createdAt: 2 },
    ]
    const fetchMock = stubGuides(guides => Promise.resolve(new Response(JSON.stringify({ guides }), { status: 200 })), stored)
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.textContent).toContain('第一条')

    const boxes = Array.from(view.container.querySelectorAll('input[type="checkbox"]'))
      .filter(b => b.closest('label')?.querySelector('span[class*="cardPreview"]') !== null)
    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    let put = fetchMock.mock.calls.filter(c => (c[1] as RequestInit | undefined)?.method === 'PUT').at(-1)
    const toggled = JSON.parse((put![1] as RequestInit).body as string) as { guides: TavernSessionGuideItem[] }
    expect(toggled.guides[0]!.enabled).toBe(false)

    await act(async () => {
      fireEvent.click(view.container.querySelectorAll('[aria-label="移除"]')[0]!)
      await Promise.resolve()
    })
    put = fetchMock.mock.calls.filter(c => (c[1] as RequestInit | undefined)?.method === 'PUT').at(-1)
    const removed = JSON.parse((put![1] as RequestInit).body as string) as { guides: TavernSessionGuideItem[] }
    expect(removed.guides).toHaveLength(1)
  })

  it('reports a failed toggle and re-reads', async () => {
    const stored: TavernSessionGuideItem[] = [{ id: 'g1', text: '第一条', enabled: true, createdAt: 1 }]
    stubGuides(() => Promise.resolve(new Response('{"error":"切换失败"}', { status: 500 })), stored)
    const view = renderPanel()
    await settled(view.container)

    const box = Array.from(view.container.querySelectorAll('input[type="checkbox"]'))
      .find(b => b.closest('label')?.querySelector('span[class*="cardPreview"]') !== null)
    await act(async () => {
      fireEvent.click(box!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('切换失败') })
  })

  it('reports a toggle rejection that is not an Error', async () => {
    const stored: TavernSessionGuideItem[] = [{ id: 'g1', text: '第一条', enabled: true, createdAt: 1 }]
    stubGuides(() => rejectBare('裸切换错误'), stored)
    const view = renderPanel()
    await settled(view.container)

    const box = Array.from(view.container.querySelectorAll('input[type="checkbox"]'))
      .find(b => b.closest('label')?.querySelector('span[class*="cardPreview"]') !== null)
    await act(async () => {
      fireEvent.click(box!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸切换错误') })
  })
})
