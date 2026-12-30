// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import type { TavernBackgroundView } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { MAX_POLLS, POLL_DELAY_MS, useSettlementPolling } from '../src/client/mvu-polling.ts'

type Statuses = TavernBackgroundView['statuses'] | undefined

const RUNNING: Statuses = { settlement: { targetSeq: 1, task: 'settlement', status: 'running', updatedAt: 100 } }
const DONE: Statuses = { settlement: { targetSeq: 1, task: 'settlement', status: 'done', updatedAt: 200 } }

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
  document.dispatchEvent(new Event('visibilitychange'))
}

function mountPolling(read: () => Promise<Statuses>) {
  const handle: { reload: () => Promise<void> } = { reload: async () => {} }
  function Harness() {
    handle.reload = useSettlementPolling(read)
    return null
  }
  const view = render(<Harness />)
  return {
    reload: async () => {
      await act(async () => { await handle.reload() })
    },
    unmount: () => {
      view.unmount()
    },
  }
}

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

describe('useSettlementPolling visibility-aware controller', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    vi.useRealTimers()
  })

  it('pauses scheduled polling when the tab is hidden', async () => {
    const read = vi.fn<() => Promise<Statuses>>(() => Promise.resolve(RUNNING))
    const { reload, unmount } = mountPolling(read)
    await reload()
    expect(read).toHaveBeenCalledTimes(1)

    setVisibility('hidden')
    await advance(POLL_DELAY_MS * 10)
    expect(read).toHaveBeenCalledTimes(1)

    unmount()
  })

  it('polls immediately when returning visible after >= POLL_DELAY_MS', async () => {
    const read = vi.fn<() => Promise<Statuses>>(() => Promise.resolve(RUNNING))
    const { reload, unmount } = mountPolling(read)
    await reload()
    expect(read).toHaveBeenCalledTimes(1)

    setVisibility('hidden')
    await advance(POLL_DELAY_MS * 2)
    expect(read).toHaveBeenCalledTimes(1)

    await act(async () => {
      setVisibility('visible')
      await Promise.resolve()
    })
    expect(read).toHaveBeenCalledTimes(2)

    unmount()
  })

  it('schedules only the remaining delay when returning visible before POLL_DELAY_MS', async () => {
    const read = vi.fn<() => Promise<Statuses>>(() => Promise.resolve(RUNNING))
    const { reload, unmount } = mountPolling(read)
    await reload()
    expect(read).toHaveBeenCalledTimes(1)

    await advance(500)
    setVisibility('hidden')
    await advance(400)
    expect(read).toHaveBeenCalledTimes(1)

    setVisibility('visible')
    await advance(POLL_DELAY_MS - 900 - 1)
    expect(read).toHaveBeenCalledTimes(1)

    await advance(1)
    expect(read).toHaveBeenCalledTimes(2)

    unmount()
  })

  it('transitions to paused when hidden during an in-flight request and resumes on visible', async () => {
    const inflight = Promise.withResolvers<Statuses>()
    let call = 0
    const read = vi.fn<() => Promise<Statuses>>(() => {
      call += 1
      if (call === 2) return inflight.promise
      return Promise.resolve(RUNNING)
    })
    const { reload, unmount } = mountPolling(read)
    await reload()
    expect(read).toHaveBeenCalledTimes(1)

    await advance(POLL_DELAY_MS)
    expect(read).toHaveBeenCalledTimes(2)

    setVisibility('hidden')
    await act(async () => {
      inflight.resolve(RUNNING)
      await Promise.resolve()
    })
    await advance(POLL_DELAY_MS * 10)
    expect(read).toHaveBeenCalledTimes(2)

    await act(async () => {
      setVisibility('visible')
      await Promise.resolve()
    })
    expect(read).toHaveBeenCalledTimes(3)

    unmount()
  })

  it('removes visibilitychange listeners cleanly across all four exit paths', async () => {
    const addSpy = vi.spyOn(document, 'addEventListener')
    const removeSpy = vi.spyOn(document, 'removeEventListener')
    const countVisibility = (spy: typeof addSpy) =>
      spy.mock.calls.filter(([type]) => type === 'visibilitychange').length

    // 1. Natural convergence (status no longer running)
    const readConverge = vi.fn<() => Promise<Statuses>>(() => Promise.resolve(DONE))
    const h1 = mountPolling(readConverge)
    await h1.reload()
    expect(countVisibility(addSpy)).toBe(1)
    expect(countVisibility(removeSpy)).toBe(1)
    h1.unmount()

    // 2. Max polls exhausted
    const readMax = vi.fn<() => Promise<Statuses>>(() => Promise.resolve(RUNNING))
    const h2 = mountPolling(readMax)
    await h2.reload()
    await advance(POLL_DELAY_MS * (MAX_POLLS + 2))
    expect(readMax).toHaveBeenCalledTimes(MAX_POLLS + 1)
    expect(countVisibility(addSpy)).toBe(2)
    expect(countVisibility(removeSpy)).toBe(2)
    h2.unmount()

    // 3. Superseded reload()
    const readSupersede = vi.fn<() => Promise<Statuses>>(() => Promise.resolve(RUNNING))
    const h3 = mountPolling(readSupersede)
    await h3.reload()
    await h3.reload()
    expect(countVisibility(addSpy)).toBe(4)
    expect(countVisibility(removeSpy)).toBe(3)

    // 4. Unmount cleanup
    h3.unmount()
    expect(countVisibility(addSpy)).toBe(4)
    expect(countVisibility(removeSpy)).toBe(4)
  })

  it('guards cleanly when document is unavailable (SSR / non-DOM)', async () => {
    let calls = 0
    const read = vi.fn<() => Promise<Statuses>>(() => {
      calls += 1
      return Promise.resolve(calls < 3 ? RUNNING : DONE)
    })
    const { reload, unmount } = mountPolling(read)

    vi.stubGlobal('document', undefined)
    try {
      await reload()
      expect(read).toHaveBeenCalledTimes(1)
      await advance(POLL_DELAY_MS)
      expect(read).toHaveBeenCalledTimes(2)
      await advance(POLL_DELAY_MS)
      expect(read).toHaveBeenCalledTimes(3)
      await advance(POLL_DELAY_MS * 5)
      expect(read).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllGlobals()
      unmount()
    }
  })
})
