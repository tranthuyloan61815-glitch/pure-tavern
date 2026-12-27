// @vitest-environment jsdom
/** The script progress card: three-chunk window, local inspection, and cursor commit. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { TavernScriptChunk, TavernScriptRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { TavernScriptProgressCard } from '../src/client/TavernScriptProgressCard.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

const CHUNKS: readonly TavernScriptChunk[] = [
  { index: 0, title: '第一章 起风', text: '雨落在旧码头上，风声渐紧。' },
  { index: 1, title: '第二章 灯影', text: '灯影摇晃，来人停在门前。' },
  { index: 2, title: '第三章 密信', text: '信封上只有一枚暗红色的蜡印。' },
  { index: 3, title: '第四章 渡口', text: '渡口的钟声敲了三下。' },
]

/** Build a script record with four chunks and the given cursor index. */
function makeScript(overrides: Partial<TavernScriptRecord> = {}): TavernScriptRecord {
  return {
    id: 'script-1',
    title: '雨夜迷城',
    chunks: CHUNKS,
    chunkCount: CHUNKS.length,
    cursorIndex: 1,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

/** Render the card over the four-chunk fixture. */
function renderCard(overrides: Partial<TavernScriptRecord> = {}, disabled = false) {
  const onSetCursor = vi.fn()
  const view = render(
    <TavernScriptProgressCard
      script={makeScript(overrides)}
      disabled={disabled}
      onSetCursor={onSetCursor}
      t={t}
    />,
  )
  return { ...view, onSetCursor }
}

/** Find a button by its exact localized text. */
function buttonByText(container: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(b => b.textContent === label)
  if (found === undefined) throw new Error(`no button with label ${label}`)
  return found
}

describe('TavernScriptProgressCard', () => {
  it('renders the 01 / 02 当前 / 03 window with chunk 2 expanded and the counter', () => {
    const { container } = renderCard()

    expect(container.textContent).toContain(zh['scriptProgress.title'])
    expect(container.textContent).toContain('雨夜迷城')
    expect(container.textContent).toContain('第 2 / 4 块')
    expect(Array.from(container.querySelectorAll('[data-script-chunk-index]'))
      .map(el => el.getAttribute('data-script-chunk-index'))).toEqual(['0', '2'])
    expect(Array.from(container.querySelectorAll('[data-script-chunk-index] button'))
      .length).toBe(0)
    expect(container.querySelector('[data-script-chunk-index="0"]')?.textContent).toContain('01')
    expect(container.querySelector('[data-script-chunk-index="0"]')?.textContent).toContain('第一章 起风')
    expect(container.querySelector('[data-script-chunk-index="2"]')?.textContent).toContain('03')
    expect(container.querySelector('[data-script-chunk-index="2"]')?.textContent).toContain('第三章 密信')
    const expanded = container.querySelector('[data-script-chunk-expanded="true"]')
    expect(expanded?.textContent).toContain('02')
    expect(expanded?.textContent).toContain(zh['scriptProgress.currentBadge'])
    expect(expanded?.textContent).toContain('第二章 灯影')
    expect(expanded?.textContent).toContain('灯影摇晃，来人停在门前。')
    expect(expanded?.textContent).toContain(zh['scriptProgress.continueHere'])
    expect(buttonByText(container, zh['scriptProgress.continueHere']).disabled).toBe(true)
  })

  it('switches the expanded view when clicking an adjacent chunk without mutating the cursor', () => {
    const { container, onSetCursor } = renderCard()

    fireEvent.click(container.querySelector('[data-script-chunk-index="2"]')!)
    expect(container.querySelector('[data-script-chunk-expanded="true"]')?.textContent).toContain('第三章 密信')
    expect(container.querySelector('[data-script-chunk-expanded="true"]')?.textContent)
      .toContain(zh['scriptProgress.continueHere'])
    expect(container.querySelector('[data-script-chunk-expanded="true"]')?.textContent)
      .not.toContain(zh['scriptProgress.currentBadge'])
    expect(container.textContent).toContain('第 2 / 4 块')
    expect(onSetCursor).not.toHaveBeenCalled()
  })

  it('commits the inspected chunk via the continue action', () => {
    const { container, onSetCursor } = renderCard()

    fireEvent.click(container.querySelector('[data-script-chunk-index="2"]')!)
    fireEvent.click(buttonByText(container, zh['scriptProgress.continueHere']))
    expect(onSetCursor).toHaveBeenCalledExactlyOnceWith(2)
  })

  it('pagers and jump input navigate locally and clamp at bounds', () => {
    const { container, onSetCursor } = renderCard()
    const prev = buttonByText(container, `< ${zh['scriptProgress.prevPage']}`)
    const next = buttonByText(container, `${zh['scriptProgress.nextPage']} >`)
    const back = buttonByText(container, zh['scriptProgress.backToCurrent'])
    const jump = container.querySelector('input[type="number"]') as HTMLInputElement
    expect(jump.min).toBe('1')
    expect(jump.max).toBe('4')

    fireEvent.click(prev)
    expect(container.querySelector('[data-script-chunk-expanded="true"]')?.textContent).toContain('01')
    expect(prev.disabled).toBe(true)
    expect(back.disabled).toBe(false)

    fireEvent.click(next)
    expect(container.querySelector('[data-script-chunk-expanded="true"]')?.textContent).toContain('02')
    expect(back.disabled).toBe(true)

    fireEvent.change(jump, { target: { value: '4' } })
    fireEvent.keyDown(jump, { key: 'Enter' })
    expect(container.querySelector('[data-script-chunk-expanded="true"]')?.textContent).toContain('第四章 渡口')
    expect(next.disabled).toBe(true)

    fireEvent.change(jump, { target: { value: '99' } })
    fireEvent.blur(jump)
    expect(container.querySelector('[data-script-chunk-expanded="true"]')?.textContent).toContain('第四章 渡口')

    fireEvent.change(jump, { target: { value: '0' } })
    fireEvent.keyDown(jump, { key: 'Enter' })
    expect(container.querySelector('[data-script-chunk-expanded="true"]')?.textContent).toContain('01')
    expect(onSetCursor).not.toHaveBeenCalled()
  })

  it('syncs the inspected view when script.cursorIndex changes', () => {
    const onSetCursor = vi.fn()
    const { container, rerender } = render(
      <TavernScriptProgressCard script={makeScript()} onSetCursor={onSetCursor} t={t} />,
    )
    fireEvent.click(container.querySelector('[data-script-chunk-index="2"]')!)
    expect(container.querySelector('[data-script-chunk-expanded="true"]')?.textContent).toContain('第三章 密信')

    rerender(
      <TavernScriptProgressCard script={makeScript({ cursorIndex: 3 })} onSetCursor={onSetCursor} t={t} />,
    )
    expect(container.querySelector('[data-script-chunk-expanded="true"]')?.textContent).toContain('第四章 渡口')
    expect(container.textContent).toContain('第 4 / 4 块')
    expect(onSetCursor).not.toHaveBeenCalled()
  })

  it('disables the continue action while the card is disabled', () => {
    const { container, onSetCursor } = renderCard({}, true)

    fireEvent.click(container.querySelector('[data-script-chunk-index="2"]')!)
    const continueBtn = buttonByText(container, zh['scriptProgress.continueHere'])
    expect(continueBtn.disabled).toBe(true)
    fireEvent.click(continueBtn)
    expect(onSetCursor).not.toHaveBeenCalled()
  })
})
