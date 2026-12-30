// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh } from '../src/client/locales.ts'
import { TavernMvuPanel } from '../src/client/TavernMvuPanel.tsx'
import {
  t, sessionId, standardSession, tabInfo, stubFetch, rejectBare, settings, DEFAULTS,
  stubReload, renderPanel, rerenderPanel, buttonWith, settled,
} from './mvu-panel-fixture.client.tsx'

describe('developer tools', () => {
  /** Stub the two developer routes. */
  function stubDev(answers: { mvuPost?: () => Promise<Response>; slash?: () => Promise<Response> }) {
    return stubFetch((url, init) => {
      if (url.endsWith('/mvu') && init?.method === 'POST') {
        return answers.mvuPost?.() ?? Promise.resolve(new Response('{"variables":{},"summary":""}', { status: 200 }))
      }
      if (url.includes('/slash') && init?.method === 'POST') {
        return answers.slash?.() ?? Promise.resolve(new Response(JSON.stringify({
          result: { handled: true, output: '掷出 17', varOps: [] },
        }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
  }

  it('commits a variable script and clears the field', async () => {
    const fetchMock = stubDev({})
    const view = renderPanel()
    await settled(view.container)

    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '$.hp -= 10' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '执行更新提交'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(textarea.value).toBe('') })
    const post = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST' && String(c[0]).endsWith('/mvu'))
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ script: '$.hp -= 10' })
  })

  it('refuses a blank variable script', async () => {
    const fetchMock = stubDev({})
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length

    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '执行更新提交'))
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('reports a failed variable commit', async () => {
    stubDev({ mvuPost: () => Promise.resolve(new Response('{"error":"提交失败"}', { status: 500 })) })
    const view = renderPanel()
    await settled(view.container)
    fireEvent.change(view.container.querySelector('textarea')!, { target: { value: '$.hp -= 10' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '执行更新提交'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('提交失败') })
  })

  it('reports a variable commit rejection that is not an Error', async () => {
    stubDev({ mvuPost: () => rejectBare('裸提交错误') })
    const view = renderPanel()
    await settled(view.container)
    fireEvent.change(view.container.querySelector('textarea')!, { target: { value: '$.hp -= 10' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '执行更新提交'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸提交错误') })
  })

  it('runs a slash command and shows its output', async () => {
    stubDev({})
    const view = renderPanel()
    await settled(view.container)

    const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '/roll 1d20' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '运行命令'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('掷出 17') })
  })

  it('falls back to the handled and unhandled labels for an empty output', async () => {
    for (const [handled, label] of [[true, '已执行'], [false, '未识别命令']] as const) {
      cleanup()
      stubDev({
        slash: () => Promise.resolve(new Response(JSON.stringify({
          result: { handled, output: '', varOps: [] },
        }), { status: 200 })),
      })
      const view = renderPanel()
      await settled(view.container)
      const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
      fireEvent.change(input, { target: { value: '/noop' } })
      await act(async () => {
        fireEvent.click(buttonWith(view.container, '运行命令'))
        await Promise.resolve()
      })
      await waitFor(() => { expect(view.container.textContent, String(handled)).toContain(label) })
    }
  })

  it('re-reads when the command changed variables', async () => {
    const fetchMock = stubDev({
      slash: () => Promise.resolve(new Response(JSON.stringify({
        result: { handled: true, output: '已设置', varOps: [{ op: 'set', path: '$.hp', value: 1 }] },
      }), { status: 200 })),
    })
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length

    const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '/setvar $.hp=1' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '运行命令'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(fetchMock.mock.calls.length).toBeGreaterThan(before + 1) })
  })

  it('refuses a blank slash command', async () => {
    const fetchMock = stubDev({})
    const view = renderPanel()
    await settled(view.container)
    const before = fetchMock.mock.calls.length

    const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '运行命令'))
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('reports a failed slash command', async () => {
    stubDev({ slash: () => Promise.resolve(new Response('{"error":"命令失败"}', { status: 500 })) })
    const view = renderPanel()
    await settled(view.container)
    const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '/roll' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '运行命令'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('命令失败') })
  })

  it('reports a slash rejection that is not an Error', async () => {
    stubDev({ slash: () => rejectBare('裸命令错误') })
    const view = renderPanel()
    await settled(view.container)
    const input = view.container.querySelector('input[aria-label="输入 STscript 命令 (如 /roll 1d20 或 /getvar $.hp)"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '/roll' } })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, '运行命令'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('裸命令错误') })
  })
})

describe('background model picker', () => {
  const ROUTES = [
    { provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek / DeepSeek Chat' },
    { provider: 'deepseek', model: 'deepseek-reasoner', label: 'DeepSeek / DeepSeek Reasoner' },
  ]

  it('lists the model routes, saves the chosen route, and clears it back to the default', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') {
        const patch = JSON.parse(init.body as string) as Record<string, unknown>
        return Promise.resolve(new Response(JSON.stringify({ settings: settings(patch) }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(Response.json(DEFAULTS.background))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel({ listBackgroundModels: () => Promise.resolve(ROUTES) })
    await settled(view.container)

    const select = view.container.querySelector('select[aria-label="后台结算模型"]') as HTMLSelectElement
    expect(select).not.toBeNull()
    await waitFor(() => { expect(select.options).toHaveLength(3) })
    expect(select.options[0]!.textContent).toBe('默认（跟随全局设置）')
    expect(select.options[1]!.textContent).toBe('DeepSeek / DeepSeek Chat')

    await act(async () => {
      fireEvent.change(select, { target: { value: 'deepseek::deepseek-reasoner' } })
      await Promise.resolve()
    })
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'PATCH')
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({
        backgroundModel: { provider: 'deepseek', model: 'deepseek-reasoner' },
      })
    })

    await act(async () => {
      fireEvent.change(select, { target: { value: '' } })
      await Promise.resolve()
    })
    await waitFor(() => {
      const patches = fetchMock.mock.calls.filter(c => (c[1] as RequestInit | undefined)?.method === 'PATCH')
      expect(JSON.parse((patches[patches.length - 1]![1] as RequestInit).body as string)).toEqual({ backgroundModel: null })
    })
  })

  it('shows the stored background model even when the model list does not contain it', async () => {
    stubFetch((url, init) => {
      if (url.includes('/settings') && init?.method === 'PATCH') return Promise.resolve(new Response('{"error":"x"}', { status: 500 }))
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) {
        const config = settings({ backgroundModel: { provider: 'custom', model: 'm1' } })
        return Promise.resolve(Response.json({ settings: config, statuses: {}, posture: null }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel({ listBackgroundModels: () => Promise.resolve(ROUTES) })
    await settled(view.container)
    const select = view.container.querySelector('select[aria-label="后台结算模型"]') as HTMLSelectElement
    expect(select.value).toBe('custom::m1')
    await waitFor(() => { expect(select.options).toHaveLength(4) })
    expect([...select.options].map(o => o.textContent)).toContain('custom / m1')
  })

  it('offers only the default when the model directory is absent or fails', async () => {
    stubReload()
    const view = renderPanel()
    await settled(view.container)
    const select = view.container.querySelector('select[aria-label="后台结算模型"]') as HTMLSelectElement
    expect(select.options).toHaveLength(1)

    const rejecting = vi.fn(() => Promise.reject(new Error('catalog failed')))
    const failed = renderPanel({ listBackgroundModels: rejecting })
    await settled(failed.container)
    const failedSelect = failed.container.querySelector('select[aria-label="后台结算模型"]') as HTMLSelectElement
    expect(failedSelect.options).toHaveLength(1)
    expect(rejecting).toHaveBeenCalled()
  })
})

describe('MVU meter filtering and full prompt inspection', () => {
  it('renders meter bars only for explicit percentage-like gauges, never age or day counters', async () => {
    stubReload({ mvu: { variables: { hero: { hp: 80, 好感度: 62, 年龄: 18, 天数: 3, mp: 120 } } } })
    const view = renderPanel()
    await settled(view.container)
    await waitFor(() => { expect(view.container.textContent).toContain('62 / 100') })
    expect(view.container.textContent).toContain('80 / 100')
    expect(view.container.textContent).not.toContain('18 / 100')
    expect(view.container.textContent).not.toContain('3 / 100')
    expect(view.container.textContent).not.toContain('120 / 100')
  })

  it('searches story floors and opens full untruncated prompt details', async () => {
    stubFetch((url) => {
      if (url.includes('/history-search')) {
        return Promise.resolve(new Response(JSON.stringify({
          totalFloors: 12,
          matches: [{ floor: 4, seq: 20, role: 'assistant', snippet: '咖啡馆里的约定' }],
        }), { status: 200 }))
      }
      if (url.includes('/prompt-preview')) {
        const full = url.includes('previewLimit=0')
        return Promise.resolve(new Response(JSON.stringify({
          preview: {
            presetName: 'Preset', mergeSystemMessages: true, promptMode: 'full',
            provider: 'p', model: 'm', trailingSystemCount: 0, damperTriggered: false,
            activatedWorldInfoIds: [], sampling: {}, totalChars: full ? 30000 : 20000,
            breakdown: { userProfileChars: 0, cardSystemChars: 100, mesExampleChars: 0, postHistoryChars: 0, worldInfoChars: 0 },
            messages: [{ role: 'system', source: 'preset', chars: full ? 30000 : 20000, preview: full ? 'FULL-TEXT' : 'SHORT' }],
          },
        }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)

    fireEvent.change(view.container.querySelector(`input[placeholder="${zh['status.historySearchPlaceholder']}"]`)!, {
      target: { value: '约定' },
    })
    fireEvent.click(buttonWith(view.container, zh['status.historySearchBtn']))
    await waitFor(() => { expect(view.container.textContent).toContain('咖啡馆里的约定') })
    expect(view.container.textContent).toContain('第 4 楼')

    fireEvent.click(buttonWith(view.container, zh['status.promptPreviewBtn']))
    await waitFor(() => { expect(buttonWith(view.container, zh['status.promptInspectFull'])).toBeDefined() })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, zh['status.promptInspectFull']))
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('FULL-TEXT') })
  })

  /** Stub the history search and prompt preview routes for the next two tests. */
  function stubHistoryAndPreview() {
    return stubFetch((url) => {
      if (url.includes('/history-search')) {
        return Promise.resolve(new Response(JSON.stringify({
          totalFloors: 12,
          matches: [{ floor: 4, seq: 20, role: 'assistant', snippet: '咖啡馆里的约定' }],
        }), { status: 200 }))
      }
      if (url.includes('/prompt-preview')) {
        const full = url.includes('previewLimit=0')
        return Promise.resolve(new Response(JSON.stringify({
          preview: {
            presetName: 'Preset', mergeSystemMessages: true, promptMode: 'full',
            provider: 'p', model: 'm', trailingSystemCount: 0, damperTriggered: false,
            activatedWorldInfoIds: [], sampling: {}, totalChars: full ? 30000 : 20000,
            breakdown: { userProfileChars: 0, cardSystemChars: 100, mesExampleChars: 0, postHistoryChars: 0, worldInfoChars: 0 },
            messages: [{ role: 'system', source: 'preset', chars: full ? 30000 : 20000, preview: full ? 'FULL-TEXT' : 'SHORT' }],
          },
        }), { status: 200 }))
      }
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
  }

  it('clears stale history matches and prompt preview immediately on a session switch', async () => {
    stubHistoryAndPreview()
    const view = renderPanel()
    await settled(view.container)

    const searchInput = view.container.querySelector(`input[placeholder="${zh['status.historySearchPlaceholder']}"]`)!
    fireEvent.change(searchInput, { target: { value: '约定' } })
    fireEvent.click(buttonWith(view.container, zh['status.historySearchBtn']))
    await waitFor(() => { expect(view.container.textContent).toContain('咖啡馆里的约定') })

    fireEvent.click(buttonWith(view.container, zh['status.promptPreviewBtn']))
    await waitFor(() => { expect(buttonWith(view.container, zh['status.promptInspectFull'])).toBeDefined() })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, zh['status.promptInspectFull']))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('FULL-TEXT') })
    expect(view.container.textContent).toContain('第 4 楼')

    rerenderPanel(view, view.info, 'sess-mvu-other' as SessionId)
    expect(view.container.textContent).not.toContain('咖啡馆里的约定')
    expect(view.container.textContent).not.toContain('第 4 楼')
    expect(view.container.textContent).not.toContain('FULL-TEXT')
    expect(view.container.querySelector('[role="dialog"]')).toBeNull()
    expect((searchInput as HTMLInputElement).value).toBe('')
  })

  it('closes the full prompt preview dialog on Escape', async () => {
    stubHistoryAndPreview()
    const view = renderPanel()
    await settled(view.container)

    fireEvent.click(buttonWith(view.container, zh['status.promptPreviewBtn']))
    await waitFor(() => { expect(buttonWith(view.container, zh['status.promptInspectFull'])).toBeDefined() })
    await act(async () => {
      fireEvent.click(buttonWith(view.container, zh['status.promptInspectFull']))
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.textContent).toContain('FULL-TEXT') })
    expect(view.container.querySelector('[role="dialog"]')).not.toBeNull()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(view.container.querySelector('[role="dialog"]')).toBeNull()
  })
})

describe('scene radar', () => {
  const radar = {
    totalFloors: 24,
    lastSummarizedFloor: 10,
    unsummarizedFloors: 14,
    activeCast: [
      { id: 'c1', name: '守钟人', relationshipStage: '熟识', mood: '警惕', location: '钟楼' },
      { id: 'c2', name: '旅人' },
    ],
    activatedSkills: [
      { id: 'sk1', name: '慢节奏对话', sceneType: 'dialogue' },
    ],
  }

  it('renders floor counts, active cast chips, and activated skills when /radar answers', async () => {
    stubFetch((url) => {
      if (url.includes('/radar')) return Promise.resolve(new Response(JSON.stringify(radar), { status: 200 }))
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    await waitFor(() => { expect(view.container.querySelector('[data-testid="scene-radar"]')).not.toBeNull() })

    const section = view.container.querySelector('[data-testid="scene-radar"]') as HTMLElement
    expect(section.textContent).toContain('本场景雷达')
    expect(section.textContent).toContain('剧情 24 楼 · 已摘要至第 10 楼')
    expect(section.textContent).toContain('在场人物')
    expect(section.textContent).toContain('激活写作技巧')
    expect(section.textContent).toContain('守钟人')
    expect(section.textContent).toContain('旅人')
    expect(section.textContent).toContain('慢节奏对话')
    const chip = [...section.querySelectorAll('span')].find(s => s.textContent === '守钟人')
    expect(chip?.getAttribute('title')).toContain('警惕')
    expect(chip?.getAttribute('title')).toContain('钟楼')
  })

  it('hides the radar gracefully when /radar fails or answers without radar fields', async () => {
    stubFetch((url) => {
      if (url.includes('/radar')) return Promise.resolve(new Response('{"error":"radar failed"}', { status: 404 }))
      if (url.endsWith('/mvu')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.mvu), { status: 200 }))
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const view = renderPanel()
    await settled(view.container)
    expect(view.container.querySelector('[data-testid="scene-radar"]')).toBeNull()
    expect(view.container.textContent).not.toContain('radar failed')
    expect(view.container.textContent).not.toContain('本场景雷达')
  })

  it('places live MVU variables above collapsed session settings, guides, and history search', async () => {
    stubReload({
      mvu: { cardName: '苏雨萌', variables: { 好感: 25 }, summary: '好感 +2' },
    })
    const view = renderPanel()
    await settled(view.container)

    const liveVars = view.container.querySelector('[data-testid="mvu-live-vars"]') as HTMLElement
    const settingsFold = view.container.querySelector('[data-testid="mvu-session-settings-fold"]') as HTMLDetailsElement
    const guidesFold = view.container.querySelector('[data-testid="mvu-guides-fold"]') as HTMLDetailsElement
    const historyFold = view.container.querySelector('[data-testid="mvu-history-search-fold"]') as HTMLDetailsElement

    expect(liveVars).not.toBeNull()
    expect(settingsFold).not.toBeNull()
    expect(guidesFold).not.toBeNull()
    expect(historyFold).not.toBeNull()
    expect(liveVars.compareDocumentPosition(settingsFold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeGreaterThan(0)
    expect(settingsFold.open).toBe(false)
    expect(guidesFold.open).toBe(false)
    expect(historyFold.open).toBe(false)
  })

  it('auto-refreshes MVU projection when the session transitions from running to idle', async () => {
    let callCount = 0
    stubFetch((url) => {
      if (url.endsWith('/mvu')) {
        callCount += 1
        return Promise.resolve(new Response(JSON.stringify({
          variables: { hp: callCount === 1 ? 80 : 95 },
          summary: callCount === 1 ? '' : 'hp=95',
        }), { status: 200 }))
      }
      if (url.includes('/background')) return Promise.resolve(new Response(JSON.stringify(DEFAULTS.background), { status: 200 }))
      if (url.includes('/guide')) return Promise.resolve(new Response(JSON.stringify({ guides: [] }), { status: 200 }))
      if (url.includes('/player-name')) return Promise.resolve(new Response(JSON.stringify({ userName: '旅行者' }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const makeProps = (running: boolean) => ({
      ...standardSession,
      sessionId,
      useTabInfo: () => tabInfo({ sessionId }),
      useSessions: ((selector: (s: { ids: readonly SessionId[]; byId: Record<string, { running: boolean }>; phase: string }) => unknown) =>
        selector({ ids: [sessionId], byId: { [sessionId]: { running } }, phase: 'ready' })) as never,
      t,
    })

    const view = render(<TavernMvuPanel {...makeProps(true)} />)
    await settled(view.container)
    expect(view.container.textContent).toContain('80')

    view.rerender(<TavernMvuPanel {...makeProps(false)} />)
    await waitFor(() => { expect(view.container.textContent).toContain('95') })
    expect(callCount).toBeGreaterThanOrEqual(2)
  })
})
