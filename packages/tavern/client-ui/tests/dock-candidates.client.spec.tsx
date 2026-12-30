// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { TavernNextStepSuggestions } from '../src/client/TavernDockControls.tsx'
import {
  t, standardSession, sessionsSeat, stubFetch, backgroundResponse,
} from './dock-controls-fixture.client.tsx'

/** Mirror the locale runtime's `{{param}}` interpolation over the test `t` stub. */
const tLocale = (key: 'candidates.focusCastPrompt', params: Record<string, unknown>): string =>
  t(key, params).replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match)

/** The `/cast` route answer a test controls. */
function castResponse(members: readonly Record<string, unknown>[]): Response {
  return new Response(JSON.stringify({ cast: members }), { status: 200 })
}

describe('candidate panel (TavernNextStepSuggestions in composer toolbar)', () => {
  const dockElement = (options: {
    readonly preset?: string
    readonly running?: boolean
    readonly fillDraft?: (id: SessionId, text: string) => boolean
    readonly prompt?: (content: unknown, mode: string) => Promise<{ ok: true; value: { accepted: true } }>
  } = {}) => (
    <TavernNextStepSuggestions
      {...standardSession}
      useSessions={sessionsSeat(options.preset, options.running)}
      locked={false}
      sessionId={'sess-dock' as SessionId}
      sessions={{ binding: () => (options.prompt === undefined ? undefined : { session: { prompt: options.prompt } }) }}
      {...(options.fillDraft === undefined ? {} : { fillDraft: options.fillDraft })}
      t={t}
    />
  )

  const renderWithCandidates = (options: Parameters<typeof dockElement>[0] = {}) => render(dockElement(options))

  const candidates = [
    { id: 'cand-1', kind: 'action', text: '推开门' },
    { id: 'cand-2', kind: 'scene', text: '灯灭了' },
  ]

  const chipButton = (): HTMLButtonElement => {
    const found = Array.from(document.querySelectorAll('button')).find(b => b.getAttribute('aria-haspopup') === 'dialog')
    if (!found) throw new Error('next-step trigger chip not found')
    return found
  }

  it('renders nothing and fetches nothing when there are no candidates', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates: [] })))
    renderWithCandidates()
    await waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
    expect(document.querySelector('[aria-haspopup="dialog"]')).toBeNull()
  })

  it('loads the candidates and toggles the portal panel open and closed', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })

    const toggle = chipButton()
    expect(toggle.textContent).toContain('下一步推荐')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { fireEvent.click(toggle) })
    expect(document.body.textContent).toContain('推开门')
    expect(document.body.textContent).toContain('场景')

    await act(async () => { fireEvent.click(toggle) })
    expect(document.body.textContent).not.toContain('推开门')
  })

  it('polls again while the background task is running', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates, candidatesRunning: true })))
      renderWithCandidates()
      await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
      const before = fetchMock.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
      expect(fetchMock.mock.calls.length).toBeGreaterThan(before)
      expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops polling after a turn ends and the follow-up window passes', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
      renderWithCandidates()
      await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
      const settled = fetchMock.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(3200) })
      expect(fetchMock.mock.calls.length).toBe(settled)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps polling for a few rounds after a turn ends', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
      const view = renderWithCandidates({ running: true })
      await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
      const before = fetchMock.mock.calls.length

      await act(async () => { view.rerender(dockElement({ running: false })) })
      await act(async () => { await vi.advanceTimersByTimeAsync(1600) })

      expect(fetchMock.mock.calls.length).toBeGreaterThan(before)
      expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ends the follow-up window after its three rounds', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
      const view = renderWithCandidates({ running: true })
      await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
      await act(async () => { view.rerender(dockElement({ running: false })) })
      for (let round = 0; round < 4; round += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
      }
      const ended = fetchMock.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(9000) })
      expect(fetchMock.mock.calls.length).toBe(ended)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops a poll response that arrives after unmount', async () => {
    let resolveFirst: (value: Response) => void = () => {}
    stubFetch(() => new Promise<Response>((resolve) => { resolveFirst = resolve }))
    const view = renderWithCandidates()
    view.unmount()

    await act(async () => {
      resolveFirst(backgroundResponse({ candidates }))
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain('推开门')
  })

  it('keeps the candidate list when a poll fails', async () => {
    vi.useFakeTimers()
    try {
      let call = 0
      stubFetch(() => {
        call += 1
        return call === 1
          ? Promise.resolve(backgroundResponse({ candidates, candidatesRunning: true }))
          : Promise.reject(new Error('轮询失败'))
      })
      renderWithCandidates()
      await vi.waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')?.textContent).toContain('2') })
      await act(async () => { await vi.advanceTimersByTimeAsync(1600) })

      expect(chipButton().textContent).toContain('2')
      await act(async () => { fireEvent.click(chipButton()) })
      expect(document.body.textContent).toContain('推开门')
    } finally {
      vi.useRealTimers()
    }
  })

  it('loads nothing in creator mode', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    render(dockElement({ preset: 'scenario-creator' }))
    await waitFor(() => { expect(fetchMock).not.toHaveBeenCalled() })
    expect(document.querySelector('[aria-haspopup="dialog"]')).toBeNull()
  })

  it('regenerates the candidates and closes the guidance row', async () => {
    const fetchMock = stubFetch(url => url.includes('/candidates')
      ? Promise.resolve(new Response(JSON.stringify({ candidates: [{ id: 'c2', kind: 'action', text: '新的候选' }] }), { status: 200 }))
      : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })

    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '按意见重生成')!) })
    expect(document.querySelector('input[aria-label="输入对候选项的方向要求…"]')).not.toBeNull()

    const refreshes = Array.from(document.querySelectorAll('button'))
      .filter(b => b.textContent === '换一批候选')
    expect(refreshes).toHaveLength(2)
    expect(refreshes[1]!.disabled).toBe(true)
    await act(async () => {
      fireEvent.click(refreshes[0]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('新的候选') })
    expect(document.querySelector('input[aria-label="输入对候选项的方向要求…"]')).toBeNull()
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/candidates'))).toBe(true)
  })

  it('regenerates with the guidance the user typed', async () => {
    const fetchMock = stubFetch(url => url.includes('/candidates')
      ? Promise.resolve(new Response(JSON.stringify({ candidates: [] }), { status: 200 }))
      : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })

    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '按意见重生成')!) })
    const guidance = document.querySelector('input[aria-label="输入对候选项的方向要求…"]') as HTMLInputElement
    fireEvent.change(guidance, { target: { value: '  更冒险  ' } })

    const guided = Array.from(document.querySelectorAll('button'))
      .filter(b => b.textContent === '换一批候选').at(-1)!
    await act(async () => {
      fireEvent.click(guided)
      await Promise.resolve()
    })
    await waitFor(() => { expect(fetchMock).toHaveBeenCalled() })
    const post = fetchMock.mock.calls.find(c => String(c[0]).includes('/candidates'))
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ guidance: '更冒险' })
  })

  it('reports a failed regeneration through the status line', async () => {
    stubFetch(url => url.includes('/candidates')
      ? Promise.resolve(new Response('{"error":"生成失败"}', { status: 500 }))
      : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => {
      fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '换一批候选')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('生成失败') })
  })

  it('reports a regeneration rejection that is not an Error', async () => {
    stubFetch(url => url.includes('/candidates')
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
      ? Promise.reject('裸生成错误')
      : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => {
      fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '换一批候选')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('裸生成错误') })
  })

  it('closes the panel from its close button or an outside click', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => {
      fireEvent.click(document.querySelector('[aria-label="关闭"]')!)
    })
    expect(document.body.textContent).not.toContain('推开门')

    await act(async () => { fireEvent.click(chipButton()) })
    expect(document.body.textContent).toContain('推开门')
    await act(async () => { fireEvent.mouseDown(document.body) })
    expect(document.body.textContent).not.toContain('推开门')
  })

  it('fills the draft with the candidate the user picks', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    const fillDraft = vi.fn(() => true)
    renderWithCandidates({ fillDraft })
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    expect(fillDraft).toHaveBeenCalledWith('sess-dock', '推开门')
    expect(document.body.textContent).not.toContain('推开门')
  })

  it('keeps the panel open when the composer blocks the draft', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates({ fillDraft: () => false })
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    expect(document.body.textContent).toContain('正在发送上一条消息')
    expect(document.body.textContent).toContain('推开门')
  })

  it('prompts the session when no draft filler is injected', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    const prompt = vi.fn((_content: unknown, _mode: string) => Promise.resolve({ ok: true as const, value: { accepted: true as const } }))
    renderWithCandidates({ prompt })
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    await waitFor(() => { expect(prompt).toHaveBeenCalled() })
    expect((prompt.mock.calls[0]![0] as { text: string }[])[0]!.text).toBe('推开门')
  })

  it('reports a blocked candidate when no session is bound', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    expect(document.body.textContent).toContain('正在发送上一条消息')
  })

  it('reports a refused candidate prompt', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates({ prompt: (_content: unknown, _mode: string) => Promise.reject(new Error('发送被拒')) })
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    await waitFor(() => { expect(document.body.textContent).toContain('发送被拒') })
  })

  it('reports a candidate prompt rejection that is not an Error', async () => {
    stubFetch(() => Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates({
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
      prompt: (_content: unknown, _mode: string) => Promise.reject('裸发送错误'),
    })
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })
    await act(async () => { fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '推开门')!) })

    await waitFor(() => { expect(document.body.textContent).toContain('裸发送错误') })
  })

  it('renders focus chips only for cast members present in the scene', async () => {
    stubFetch(url => url.includes('/cast')
      ? Promise.resolve(castResponse([
        { id: 'npc-1', name: '林晚', roleSummary: '酒馆老板', presentInScene: true },
        { id: 'npc-2', name: '路人甲', roleSummary: '远处路人', presentInScene: false },
        { id: 'npc-3', name: '沈砚', roleSummary: '剑客', presentInScene: true, currentState: { mood: '警惕' } },
      ]))
      : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })

    await waitFor(() => { expect(document.body.textContent).toContain(t('candidates.focusCastLabel')) })
    const panel = document.querySelector('[role="dialog"]')!
    const buttons = Array.from(panel.querySelectorAll('button'))
    const focusChips = buttons.filter(b => b.textContent === '林晚' || b.textContent === '沈砚' || b.textContent === '路人甲')
    expect(focusChips.map(b => b.textContent)).toEqual(['林晚', '沈砚'])
    expect(panel.querySelector('button[title="警惕"]')?.textContent).toBe('沈砚')
    expect(panel.querySelector('button[title="酒馆老板"]')?.textContent).toBe('林晚')
  })

  it('regenerates candidates with the focused character name when a focus chip is clicked', async () => {
    const fetchMock = stubFetch(url => url.includes('/cast')
      ? Promise.resolve(castResponse([
        { id: 'npc-1', name: '林晚', roleSummary: '酒馆老板', presentInScene: true },
      ]))
      : url.includes('/candidates')
        ? Promise.resolve(new Response(JSON.stringify({ candidates: [{ id: 'c3', kind: 'action', text: '与林晚攀谈' }] }), { status: 200 }))
        : Promise.resolve(backgroundResponse({ candidates })))
    renderWithCandidates()
    await waitFor(() => { expect(document.querySelector('[aria-haspopup="dialog"]')).not.toBeNull() })
    await act(async () => { fireEvent.click(chipButton()) })

    const expected = tLocale('candidates.focusCastPrompt', { name: '林晚' })
    const panel = document.querySelector('[role="dialog"]')!
    await waitFor(() => {
      expect(Array.from(panel.querySelectorAll('button')).some(b => b.textContent === '林晚')).toBe(true)
    })
    const chip = Array.from(panel.querySelectorAll('button')).find(b => b.textContent === '林晚')!
    await act(async () => {
      fireEvent.click(chip)
      await Promise.resolve()
    })

    const post = fetchMock.mock.calls.find(c =>
      String(c[0]).includes('/candidates') && (c[1] as RequestInit | undefined)?.method === 'POST')
    expect(post).toBeDefined()
    expect(String(post![0])).toContain('/api/tavern/sessions/sess-dock/candidates')
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ guidance: expected })
    await waitFor(() => { expect(document.body.textContent).toContain('与林晚攀谈') })
  })
})
