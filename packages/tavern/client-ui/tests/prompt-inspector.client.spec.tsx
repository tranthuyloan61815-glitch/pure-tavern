// @vitest-environment jsdom
/** The on-demand prompt inspector: lazy preview, breakdown bars, activation attribution, and errors. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernPromptPreview } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { PromptInspectorSection } from '../src/client/studio/PromptInspectorSection.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const t = makeTranslate({
  'inspector.tokensLabel': '~{tokens} tokens · {chars} chars · {count} messages',
  'inspector.trailingSystemOk': 'Role order OK (no trailing system)',
  'inspector.trailingSystemWarn': 'Warning: {count} trailing system message(s)',
}, zh)
const sessionId = 'sess-inspector' as SessionId

/** Build a prompt preview fixture with explicit overrides. */
function preview(overrides: Partial<TavernPromptPreview> = {}): TavernPromptPreview {
  return {
    presetId: 'preset-1',
    presetName: 'Default',
    mergeSystemMessages: false,
    promptMode: 'full',
    trailingSystemCount: 0,
    damperTriggered: false,
    sampling: {},
    activatedWorldInfoIds: [],
    activatedWorldInfoDetails: [],
    activatedWritingSkillIds: [],
    activatedWritingSkillDetails: [],
    breakdown: {
      userProfileChars: 0,
      cardSystemChars: 300,
      mesExampleChars: 100,
      postHistoryChars: 50,
      worldInfoChars: 200,
      castChars: 60,
      writingSkillsChars: 40,
      memoriesChars: 0,
      historyChars: 300,
    },
    totalChars: 1050,
    estimatedTokens: 350,
    messages: [
      { role: 'system', chars: 400, source: 'card' },
      { role: 'user', chars: 650, source: 'history' },
    ],
    ...overrides,
  }
}

/** Stub `fetch` with a JSON response and return the recorded calls. */
function stubFetch(respond: () => Promise<Response>) {
  const fetchMock = vi.fn((_input: string | URL | Request, _init?: RequestInit) => respond())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** Resolve a JSON response for a prompt preview. */
function jsonResponse(value: TavernPromptPreview): Promise<Response> {
  return Promise.resolve(new Response(JSON.stringify({ preview: value }), { status: 200 }))
}

/** Find a button by its exact localized label. */
function buttonByText(container: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(b => b.textContent === label)
  if (found === undefined) throw new Error(`no button with label ${label}`)
  return found
}

/** Render the section with an optional error callback. */
function renderSection(onError?: (msg: string) => void) {
  return render(<PromptInspectorSection sessionId={sessionId} t={t} onError={onError} />)
}

describe('PromptInspectorSection', () => {
  it('does not fetch on initial mount', () => {
    const fetchMock = stubFetch(() => jsonResponse(preview()))
    const { container } = renderSection()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain(zh['inspector.breakdownTitle'])
    expect(container.querySelector('[aria-label="' + zh['inspector.draftPlaceholder'] + '"]')).not.toBeNull()
  })

  it('sends the typed draft and previewLimit=4000 when Simulate is clicked', async () => {
    const fetchMock = stubFetch(() => jsonResponse(preview()))
    const { container } = renderSection()

    fireEvent.change(container.querySelector('input')!, { target: { value: '  打开那扇门  ' } })
    await act(async () => {
      fireEvent.click(buttonByText(container, zh['inspector.simulateBtn']))
      await Promise.resolve()
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toBe(
      './api/tavern/sessions/sess-inspector/prompt-preview?draft=%E6%89%93%E5%BC%80%E9%82%A3%E6%89%87%E9%97%A8&previewLimit=4000',
    )
    await waitFor(() => { expect(container.textContent).toContain(zh['inspector.breakdownTitle']) })
  })

  it('refreshes the snapshot with the current draft when Refresh is clicked', async () => {
    const fetchMock = stubFetch(() => jsonResponse(preview()))
    const { container } = renderSection()

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['inspector.refreshBtn']))
      await Promise.resolve()
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toBe('./api/tavern/sessions/sess-inspector/prompt-preview?previewLimit=4000')
  })

  it('renders token, char and message counts plus the role order badge', async () => {
    stubFetch(() => jsonResponse(preview()))
    const { container } = renderSection()

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['inspector.simulateBtn']))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(container.textContent).toContain('~350 tokens · 1050 chars · 2 messages')
      expect(container.textContent).toContain(t('inspector.trailingSystemOk'))
    })
    expect(container.textContent).not.toContain('Warning:')
  })

  it('falls back to estimated tokens and shows a warning when trailing system messages exist', async () => {
    stubFetch(() => jsonResponse(preview({ estimatedTokens: undefined, trailingSystemCount: 2 })))
    const { container } = renderSection()

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['inspector.simulateBtn']))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(container.textContent).toContain('~350 tokens · 1050 chars · 2 messages')
      expect(container.textContent).toContain('Warning: 2 trailing system message(s)')
    })
    expect(container.textContent).not.toContain('Role order OK')
  })

  it('renders breakdown progressbars only for non-zero buckets', async () => {
    stubFetch(() => jsonResponse(preview()))
    const { container } = renderSection()

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['inspector.simulateBtn']))
      await Promise.resolve()
    })

    await waitFor(() => { expect(container.textContent).toContain(zh['inspector.breakdownTitle']) })
    const bars = Array.from(container.querySelectorAll('[role="progressbar"]'))
    expect(bars.map(bar => bar.getAttribute('aria-label'))).toEqual([
      zh['inspector.bucketCard'],
      zh['inspector.bucketWorld'],
      zh['inspector.bucketCast'],
      zh['inspector.bucketSkills'],
      zh['inspector.bucketHistory'],
      zh['inspector.bucketPostHistory'],
    ])
    expect(container.textContent).not.toContain(zh['inspector.bucketMemories'])
    expect(bars.every(bar => Number(bar.getAttribute('aria-valuenow')) > 0)).toBe(true)
  })

  it('renders World Info and Writing Skill activation details', async () => {
    stubFetch(() => jsonResponse(preview({
      activatedWorldInfoDetails: [
        { id: 'wi-1', comment: '雨夜档案', reason: 'keyword', matchedKey: '雨夜', chars: 120 },
        { id: 'wi-2', comment: '', reason: 'constant', chars: 80 },
      ],
      activatedWritingSkillDetails: [
        { id: 'sk-1', name: '悬疑递进', sceneType: 'mystery', matchedTriggers: ['线索', '沉默'] },
      ],
    })))
    const { container } = renderSection()

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['inspector.simulateBtn']))
      await Promise.resolve()
    })

    await waitFor(() => { expect(container.textContent).toContain('雨夜档案') })
    expect(container.textContent).toContain(zh['inspector.reasonKeyword'])
    expect(container.textContent).toContain('雨夜')
    expect(container.textContent).toContain('120')
    expect(container.textContent).toContain('wi-2')
    expect(container.textContent).toContain(zh['inspector.reasonConstant'])
    expect(container.textContent).toContain('悬疑递进')
    expect(container.textContent).toContain('mystery')
    expect(container.textContent).toContain('线索')
    expect(container.textContent).toContain('沉默')
    expect(container.textContent).not.toContain(zh['inspector.noHits'])
  })

  it('shows the localized empty message for both activation lists when nothing activated', async () => {
    stubFetch(() => jsonResponse(preview()))
    const { container } = renderSection()

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['inspector.simulateBtn']))
      await Promise.resolve()
    })

    await waitFor(() => {
      const emptyLabels = Array.from(container.querySelectorAll('div[class*="controlLabel"]'))
        .filter(el => el.textContent === zh['inspector.noHits'])
      expect(emptyLabels).toHaveLength(2)
    })
  })

  it('displays API failures inline and forwards them to onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"预览失败"}', { status: 500 })))
    const onError = vi.fn()
    const { container } = renderSection(onError)

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['inspector.simulateBtn']))
      await Promise.resolve()
    })

    await waitFor(() => { expect(onError).toHaveBeenCalledWith('预览失败') })
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('预览失败')
    expect(container.textContent).not.toContain(zh['inspector.breakdownTitle'])
  })

  it('renders budget progress bar and Author\'s Note active badge when budgetSummary is returned', async () => {
    stubFetch(() => jsonResponse(preview({
      authorsNoteInjected: true,
      budgetSummary: {
        maxContextTokens: 4096,
        availableInputTokens: 3072,
        usedTokens: 1536,
        utilization: 0.5,
        trimmedFloorsCount: 4,
        droppedWorldInfoIds: ['wi-low-1', 'wi-low-2'],
        droppedMemoryIds: [],
        authorsNoteInjected: true,
      },
    })))
    const { container } = renderSection()

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['inspector.simulateBtn']))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(container.querySelector('[data-testid="inspector-budget-bar"]')).not.toBeNull()
    })
    expect(container.querySelector('[data-testid="inspector-an-active"]')?.textContent).toBe(zh['inspector.authorsNoteActive'])
    expect(container.textContent).toContain('1536')
    expect(container.textContent).toContain('3072')
    expect(container.textContent).toContain('50%')
    expect(container.textContent).toContain('4')
    expect(container.textContent).toContain('2')
  })

  it('clears stale preview and ignores in-flight responses when sessionId changes', async () => {
    let resolveFirst!: (res: Response) => void
    stubFetch(() => new Promise<Response>((resolve) => { resolveFirst = resolve }))
    const { container, rerender } = render(
      <PromptInspectorSection sessionId={'sess-old' as SessionId} t={t} />,
    )

    fireEvent.click(buttonByText(container, zh['inspector.simulateBtn']))
    rerender(<PromptInspectorSection sessionId={'sess-new' as SessionId} t={t} />)

    await act(async () => {
      resolveFirst(await jsonResponse(preview({ totalChars: 999 })))
      await Promise.resolve()
    })

    expect(container.textContent).not.toContain('999')
    expect(container.textContent).not.toContain(zh['inspector.breakdownTitle'])
  })
})
