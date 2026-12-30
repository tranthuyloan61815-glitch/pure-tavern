// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernBackgroundView } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { restorePersistedReaderMode, togglePersistedReaderMode } from '../src/client/boot-helpers.ts'
import {
  MAX_POLLS,
  POLL_DELAY_MS,
  useSessionActivating,
  useSessionBinding,
  useSettlementPolling,
  type SessionBindingSource,
  type SessionOpenStateSource,
} from '../src/client/mvu-polling.ts'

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

function createOpenStateSource(initial: 'cold' | 'loading' | 'open' | 'error') {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => ({ openState: state }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next: 'cold' | 'loading' | 'open' | 'error'): void {
      state = next
      for (const listener of listeners) listener()
    },
  }
}

function createBindingManager(sessionId: SessionId) {
  let current: SessionOpenStateSource | undefined
  let referenceCount = 0
  const retainListeners = new Set<() => void>()
  const emit = () => {
    for (const listener of retainListeners) listener()
  }
  const source = {
    getSnapshot() {
      return { referenceCount }
    },
    subscribe(listener: () => void) {
      retainListeners.add(listener)
      return () => { retainListeners.delete(listener) }
    },
  }
  const sessions: SessionBindingSource = {
    binding(id) {
      if (id !== sessionId || current === undefined) return undefined
      return { session: current }
    },
    retainInfo(id) {
      if (id !== sessionId) throw new Error(`unexpected session id ${id}`)
      return source
    },
  }
  return {
    sessions,
    listenerCount: () => retainListeners.size,
    bind(next: SessionOpenStateSource, count = 1): void {
      current = next
      referenceCount = count
      emit()
    },
    retire(): void {
      current = undefined
      referenceCount = 0
      emit()
    },
  }
}

describe('useSessionBinding and useSessionActivating', () => {
  afterEach(() => {
    cleanup()
  })

  it('reacts when binding(id) transitions undefined -> cold -> loading -> open -> retired', () => {
    const sid = 'sess-bind-lifecycle' as SessionId
    const manager = createBindingManager(sid)
    const snapshots: boolean[] = []

    function Harness() {
      const activating = useSessionActivating(useSessionBinding(manager.sessions, sid))
      snapshots.push(activating)
      return <span data-testid="state">{String(activating)}</span>
    }

    const view = render(<Harness />)
    expect(view.getByTestId('state').textContent).toBe('false')
    expect(manager.listenerCount()).toBe(1)

    const session = createOpenStateSource('cold')
    act(() => { manager.bind(session) })
    expect(view.getByTestId('state').textContent).toBe('true')

    act(() => { session.set('loading') })
    expect(view.getByTestId('state').textContent).toBe('true')

    act(() => { session.set('open') })
    expect(view.getByTestId('state').textContent).toBe('false')

    act(() => { manager.retire() })
    expect(view.getByTestId('state').textContent).toBe('false')

    view.unmount()
    expect(manager.listenerCount()).toBe(0)
    expect(snapshots).toContain(true)
  })

  it('observes binding replacement even when referenceCount stays unchanged', () => {
    const sid = 'sess-bind-replace' as SessionId
    const manager = createBindingManager(sid)
    const first = createOpenStateSource('open')
    const second = createOpenStateSource('loading')
    manager.bind(first, 1)

    function Harness() {
      const activating = useSessionActivating(useSessionBinding(manager.sessions, sid))
      return <span data-testid="state">{String(activating)}</span>
    }

    const view = render(<Harness />)
    expect(view.getByTestId('state').textContent).toBe('false')

    act(() => { manager.bind(second, 1) })
    expect(view.getByTestId('state').textContent).toBe('true')

    act(() => { second.set('open') })
    expect(view.getByTestId('state').textContent).toBe('false')
  })

  it('preserves method receiver (`this`) when calling retainInfo', () => {
    const sid = 'sess-bind-this' as SessionId
    const session = createOpenStateSource('loading')
    const listeners = new Set<() => void>()
    const retainSource = {
      tag: 'retain-ok',
      getSnapshot() { return { referenceCount: this.tag === 'retain-ok' ? 1 : 0 } },
      subscribe(listener: () => void) {
        if (this.tag !== 'retain-ok') throw new Error('lost retainSource receiver')
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    const manager = {
      tag: 'sessions-ok',
      binding(id: SessionId) {
        return id === sid ? { session } : undefined
      },
      retainInfo(id: SessionId) {
        if (this.tag !== 'sessions-ok' || id !== sid) throw new Error('lost sessions receiver')
        return retainSource
      },
    }

    function Harness() {
      const activating = useSessionActivating(useSessionBinding(manager, sid))
      return <span data-testid="state">{String(activating)}</span>
    }

    const view = render(<Harness />)
    expect(view.getByTestId('state').textContent).toBe('true')
    act(() => { session.set('open') })
    expect(view.getByTestId('state').textContent).toBe('false')
  })

  it('falls back safely when retainInfo is absent on a minimal mock', () => {
    const sid = 'sess-bind-minimal' as SessionId
    const session = createOpenStateSource('cold')
    const minimal: SessionBindingSource = {
      binding: id => (id === sid ? { session } : undefined),
    }

    function Harness() {
      const activating = useSessionActivating(useSessionBinding(minimal, sid))
      return <span data-testid="state">{String(activating)}</span>
    }

    const view = render(<Harness />)
    expect(view.getByTestId('state').textContent).toBe('true')
    act(() => { session.set('open') })
    expect(view.getByTestId('state').textContent).toBe('false')
  })
})

describe('reader-mode persistence precedence', () => {
  afterEach(() => {
    delete document.documentElement.dataset.tavernReaderMode
    localStorage.clear()
  })

  it('explicit off overrides a theme default of novel', () => {
    localStorage.setItem('dsh:tavern:reader-mode', 'off')
    document.documentElement.dataset.tavernReaderMode = 'novel'
    restorePersistedReaderMode()
    expect(document.documentElement.dataset.tavernReaderMode).toBeUndefined()
  })

  it('novel restores reader mode when the active theme does not enable it', () => {
    localStorage.setItem('dsh:tavern:reader-mode', 'novel')
    delete document.documentElement.dataset.tavernReaderMode
    restorePersistedReaderMode()
    expect(document.documentElement.dataset.tavernReaderMode).toBe('novel')
  })

  it('unset preference leaves the active theme default untouched', () => {
    localStorage.removeItem('dsh:tavern:reader-mode')
    document.documentElement.dataset.tavernReaderMode = 'novel'
    restorePersistedReaderMode()
    expect(document.documentElement.dataset.tavernReaderMode).toBe('novel')

    delete document.documentElement.dataset.tavernReaderMode
    restorePersistedReaderMode()
    expect(document.documentElement.dataset.tavernReaderMode).toBeUndefined()
  })

  it('toggling off persists explicit off so a theme default cannot re-enable it', () => {
    document.documentElement.dataset.tavernReaderMode = 'novel'
    expect(togglePersistedReaderMode()).toBe(false)
    expect(localStorage.getItem('dsh:tavern:reader-mode')).toBe('off')
    expect(document.documentElement.dataset.tavernReaderMode).toBeUndefined()

    // Simulate reload applying a theme with --tavern-reader-mode: novel.
    document.documentElement.dataset.tavernReaderMode = 'novel'
    restorePersistedReaderMode()
    expect(document.documentElement.dataset.tavernReaderMode).toBeUndefined()
  })
})
