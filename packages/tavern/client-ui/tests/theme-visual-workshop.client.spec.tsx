// @vitest-environment jsdom
/**
 * The visual theme workshop: Novel Reader Mode persistence, localized
 * atmosphere presets, and lazy-loaded curated backend presets.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { TavernThemeRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { ThemeVisualWorkshop } from '../src/client/studio/ThemeVisualWorkshop.tsx'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.documentElement.removeAttribute('style')
  delete document.documentElement.dataset['dshTavernAppliedThemeVariables']
  delete document.documentElement.dataset['tavernBubbleStyle']
  delete document.documentElement.dataset['tavernReaderMode']
  localStorage.removeItem('dsh:tavern:reader-mode')
  document.getElementById('dsh-tavern-theme-custom')?.remove()
})

/** A fetch stub whose calls carry the request init a test asserts on. */
type FetchCall = readonly [string | URL | Request, RequestInit | undefined]

/** Stub `fetch` with a response and return the spy plus its recorded calls. */
function stubFetch(respond: (url: string) => Promise<Response>): {
  readonly fetchMock: ReturnType<typeof vi.fn>
  readonly calls: FetchCall[]
} {
  const calls: FetchCall[] = []
  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    calls.push([input, init])
    return respond(input instanceof Request ? input.url : input.toString())
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

/** One stored theme preset. */
function theme(overrides: Partial<TavernThemeRecord> & Pick<TavernThemeRecord, 'id' | 'name'>): TavernThemeRecord {
  return { mode: 'dark', variables: { '--tavern-accent': '#d9a45c' }, updatedAt: 0, ...overrides }
}

/** Render the workshop with recording callbacks. */
function renderWorkshop(options: {
  readonly locale?: typeof zh | typeof en
  readonly activeTheme?: TavernThemeRecord | null
} = {}) {
  const t = makeTranslate(options.locale ?? zh)
  const onReload = vi.fn(() => Promise.resolve())
  const onStatus = vi.fn()
  const onError = vi.fn()
  const onThemeModeChange = vi.fn()
  const view = render(
    <ThemeVisualWorkshop
      activeTheme={options.activeTheme ?? null}
      t={t}
      busy={false}
      onBusyChange={() => {}}
      onThemeModeChange={onThemeModeChange}
      onReload={onReload}
      onStatus={onStatus}
      onError={onError}
    />,
  )
  return { ...view, onReload, onStatus, onError, onThemeModeChange }
}

/** Open the curated presets disclosure. */
function openCuratedFold(container: HTMLElement): HTMLDetailsElement {
  const fold = container.querySelector('[data-testid="curated-theme-presets-fold"]') as HTMLDetailsElement
  fireEvent.click(fold.querySelector('summary')!)
  return fold
}

describe('novel reader mode', () => {
  it('sets the document attribute and localStorage when enabled and clears both when disabled', () => {
    const { container } = renderWorkshop()
    const toggle = container.querySelector('[data-testid="novel-reader-mode-toggle"]') as HTMLInputElement
    expect(document.documentElement.dataset['tavernReaderMode']).toBeUndefined()
    expect(localStorage.getItem('dsh:tavern:reader-mode')).toBeNull()

    fireEvent.click(toggle)
    expect(toggle.checked).toBe(true)
    expect(document.documentElement.dataset['tavernReaderMode']).toBe('novel')
    expect(localStorage.getItem('dsh:tavern:reader-mode')).toBe('novel')

    fireEvent.click(toggle)
    expect(toggle.checked).toBe(false)
    expect(document.documentElement.dataset['tavernReaderMode']).toBeUndefined()
    expect(localStorage.getItem('dsh:tavern:reader-mode')).toBe('off')
  })

  it('restores a persisted novel preference on mount', () => {
    localStorage.setItem('dsh:tavern:reader-mode', 'novel')
    const { container } = renderWorkshop()
    expect((container.querySelector('[data-testid="novel-reader-mode-toggle"]') as HTMLInputElement).checked).toBe(true)
    expect(document.documentElement.dataset['tavernReaderMode']).toBe('novel')
  })
})

describe('localized atmosphere presets', () => {
  it('renders English preset labels without hardcoded Chinese when given the en locale', () => {
    const { container } = renderWorkshop({ locale: en })
    expect(container.textContent).toContain(en['themes.atmosphereBlush'])
    expect(container.textContent).toContain(en['themes.atmosphereObsidian'])
    expect(container.textContent).toContain(en['themes.atmosphereNovel'])
    for (const chinese of ['柔粉手账双框', '暗夜鎏金双框', '极简纯文流']) {
      expect(container.textContent).not.toContain(chinese)
    }
  })

  it('selecting a localized preset names the live preview with the translated label', () => {
    const { container } = renderWorkshop({ locale: en })
    const presetButton = Array.from(container.querySelectorAll('button'))
      .find(b => b.textContent === en['themes.atmosphereAtelier'])
    fireEvent.click(presetButton!)
    expect(container.querySelector('[class*="themePreviewCard"]')?.textContent).toContain(en['themes.atmosphereAtelier'])
  })
})

describe('curated backend presets', () => {
  it('loads presets lazily on open and applies one through upsertTheme and the document', async () => {
    const preset = theme({ id: 'preset-parchment-codex', name: 'Parchment Codex', mode: 'light', variables: {
      '--tavern-accent': '#8b5a2b',
      '--tavern-reader-mode': 'novel',
    } })
    const { fetchMock, calls } = stubFetch((url) => {
      if (url.includes('/themes/presets')) {
        return Promise.resolve(new Response(JSON.stringify({ presets: [preset] }), { status: 200 }))
      }
      return Promise.resolve(new Response(JSON.stringify({ theme: { ...preset, active: true } }), { status: 200 }))
    })
    const { container, onThemeModeChange, onReload, onStatus } = renderWorkshop()
    expect(fetchMock).not.toHaveBeenCalled()

    openCuratedFold(container)
    await waitFor(() => { expect(container.textContent).toContain('Parchment Codex') })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(calls[0]![0]).toContain('/themes/presets')

    const applyButton = Array.from(container.querySelectorAll('button'))
      .find(b => b.textContent?.includes(zh['themes.applyPreset']))
    await act(async () => {
      fireEvent.click(applyButton!)
      await Promise.resolve()
    })

    const upsertCall = calls.find(([url]) =>
      !(url instanceof Request ? url.url : String(url)).includes('/themes/presets'))
    expect(upsertCall).toBeDefined()
    expect(JSON.parse((upsertCall![1] as RequestInit).body as string) as Record<string, unknown>).toEqual({
      ...preset,
      active: true,
    })
    expect(document.documentElement.style.getPropertyValue('--tavern-accent')).toBe('#8b5a2b')
    expect(document.documentElement.dataset['tavernReaderMode']).toBe('novel')
    expect(onThemeModeChange).toHaveBeenCalledWith('light')
    expect(onStatus).toHaveBeenCalledWith('已应用主题：Parchment Codex')
    expect(onReload).toHaveBeenCalled()
  })

  it('forwards preset load failures through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"预设加载失败"}', { status: 500 })))
    const { container, onError } = renderWorkshop()

    await act(async () => {
      openCuratedFold(container)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('预设加载失败') })
  })
})
