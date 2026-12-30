// @vitest-environment jsdom
/** Responsive 390x844 CSS guards, prefers-reduced-motion rules, and JS scroll motion guard. */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TavernBookmarksSection } from '../src/client/TavernMvuExtras.tsx'
import { zh } from '../src/client/locales.ts'

const CLIENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../src/client')

const CSS_MODULES = [
  'tavern-ui.module.css',
  'TavernWorkbenchViews.module.css',
  'TavernDockControls.module.css',
  'TavernRightGuide.module.css',
  'TavernCardHistorySidebar.module.css',
] as const

const t = makeTranslate(zh)
const sessionId = 'sess-motion' as SessionId

function readClientFile(name: string): string {
  return readFileSync(resolve(CLIENT_DIR, name), 'utf8')
}

function stubBookmarksFetch(): void {
  vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({
    bookmarks: [
      { id: 'bm-1', label: '雨夜序幕', targetSeq: 42, floorNo: 3, createdAt: 1000 },
    ],
  }), { status: 200 })))
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('responsive 390x844 and prefers-reduced-motion CSS contracts', () => {
  it('contains zero unclamped >= 300px min-width or minmax rules across all 5 CSS Modules', () => {
    const unclampedMinWidth = /\bmin-width\s*:\s*(\d+)px\b/g
    const unclampedMinmax = /\bminmax\(\s*(\d+)px\b/g

    for (const file of CSS_MODULES) {
      const css = readClientFile(file)
      for (const match of css.matchAll(unclampedMinWidth)) {
        const px = Number(match[1])
        expect(px, `${file} has unclamped min-width: ${String(px)}px`).toBeLessThan(300)
      }
      for (const match of css.matchAll(unclampedMinmax)) {
        const px = Number(match[1])
        expect(px, `${file} has unclamped minmax(${String(px)}px, ...)`).toBeLessThan(300)
      }
    }
  })

  it('declares motion tokens and prefers-reduced-motion rules in tavern-tokens.css and all 5 CSS Modules', () => {
    const tokens = readClientFile('tavern-tokens.css')
    expect(tokens).toContain('--dsh-ui-motion-fast')
    expect(tokens).toContain('--dsh-ui-motion-base')
    expect(tokens).toContain('--dsh-ui-motion-slow')
    expect(tokens).toContain('--dsh-ui-motion-meter')
    expect(tokens).toContain('@media (prefers-reduced-motion: reduce)')
    expect(tokens).toContain('scroll-behavior: auto')
    expect(tokens).toContain("[data-tavern-floor-flash='true']")

    for (const file of CSS_MODULES) {
      const css = readClientFile(file)
      expect(css, `${file} missing prefers-reduced-motion media query`).toContain('@media (prefers-reduced-motion: reduce)')
    }

    const modalSource = readClientFile('TavernCardWorkbenchModal.tsx')
    expect(modalSource).not.toContain('gridTemplateColumns')
    expect(modalSource).toContain('workbenchSkillGridTwoCol')
  })

  it('respects prefers-reduced-motion in TavernBookmarksSection handleJump', async () => {
    stubBookmarksFetch()

    const anchor = document.createElement('div')
    anchor.setAttribute('data-tavern-floor-body-seq', '42')
    const scrollIntoView = vi.fn()
    anchor.scrollIntoView = scrollIntoView
    document.body.appendChild(anchor)

    const matchMediaMock = vi.fn().mockReturnValue({ matches: true })
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: matchMediaMock })

    const view = render(createElement(TavernBookmarksSection, {
      sessionId,
      latestFloorNo: 3,
      latestTargetSeq: 42,
      disabled: false,
      t,
    }))
    const details = view.getByTestId('mvu-bookmarks-fold') as HTMLDetailsElement
    details.open = true
    fireEvent(details, new Event('toggle'))

    const jumpBtn = await waitFor(() => view.getByText(zh['bookmarks.jumpBtn']))
    fireEvent.click(jumpBtn)
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'auto', block: 'center' })
    expect(anchor.getAttribute('data-tavern-floor-flash')).toBe('true')

    matchMediaMock.mockReturnValue({ matches: false })
    fireEvent.click(jumpBtn)
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'smooth', block: 'center' })
  })
})
