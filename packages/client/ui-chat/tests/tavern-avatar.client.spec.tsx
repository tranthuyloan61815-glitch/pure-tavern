// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { TavernCardAvatar, invalidateCardAvatarCache, resetCardAvatarCache } from '../src/client/chat/TavernNodes.tsx'

interface CardSummaryStub {
  readonly cardId: string
  readonly hasAvatar: boolean
}

function jsonCardsResponse(cards: readonly CardSummaryStub[], status = 200): Response {
  return new Response(JSON.stringify({ cards }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  cleanup()
  resetCardAvatarCache()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('TavernCardAvatar avatar availability lookup', () => {
  it('合并同轮挂载的不同卡片，按去除首尾空白的 ID 处理命中、缺失和图片错误', async () => {
    const fetchMock = vi.fn(async () => jsonCardsResponse([{ cardId: '  a/b ', hasAvatar: true }]))
    vi.stubGlobal('fetch', fetchMock)
    const view = render(
      <>
        <TavernCardAvatar cardId=" a/b " cardName="甲" size="sm" />
        <TavernCardAvatar cardId="a/b" cardName="乙" size="md" />
        <TavernCardAvatar cardId=" missing " cardName="丙" size="md" />
      </>,
    )
    expect(fetchMock).not.toHaveBeenCalled()
    await act(async () => { await Promise.resolve() })
    expect(view.getByAltText('甲').getAttribute('src')).toBe('./api/tavern/cards/a%2Fb/avatar')
    expect(view.getByAltText('乙').getAttribute('src')).toBe('./api/tavern/cards/a%2Fb/avatar')
    expect(view.queryByAltText('丙')).toBeNull()
    fireEvent.error(view.getByAltText('甲'))
    expect(view.queryAllByRole('img')).toHaveLength(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('从同一份列表预热其他角色，切换到已知卡片时无需重新发请求', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonCardsResponse([
      { cardId: 'a', hasAvatar: false },
      { cardId: ' b ', hasAvatar: true },
    ])))
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<TavernCardAvatar cardId="a" cardName="甲" size="sm" />)
    await act(async () => { await Promise.resolve() })
    view.rerender(<TavernCardAvatar cardId=" b " cardName="乙" size="sm" />)
    expect(view.getByAltText('乙').getAttribute('src')).toBe('./api/tavern/cards/b/avatar')
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('使用同一个请求函数重置时，取消旧请求并忽略无视取消信号的迟到响应', async () => {
    const first = Promise.withResolvers<Response>()
    const fetchMock = vi.fn<typeof fetch>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(jsonCardsResponse([{ cardId: 'a', hasAvatar: true }]))
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<TavernCardAvatar cardId="a" cardName="甲" size="sm" />)
    await act(async () => { await Promise.resolve() })
    const signal = fetchMock.mock.calls[0]?.[1]?.signal
    expect(signal?.aborted).toBe(false)
    await act(async () => { resetCardAvatarCache() })
    expect(signal?.aborted).toBe(true)
    const src = './api/tavern/cards/a/avatar'
    expect(view.getByAltText('甲').getAttribute('src')).toBe(src)
    await act(async () => { first.resolve(jsonCardsResponse([{ cardId: 'a', hasAvatar: false }])) })
    expect(view.getByAltText('甲').getAttribute('src')).toBe(src)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('失败只影响发出请求的那一批，随后排队的新卡片仍能取得头像', async () => {
    const first = Promise.withResolvers<Response>()
    const fetchMock = vi.fn<typeof fetch>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(jsonCardsResponse([{ cardId: 'b', hasAvatar: true }]))
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<TavernCardAvatar cardId="a" cardName="甲" size="sm" />)
    await act(async () => { await Promise.resolve() })
    view.rerender(<TavernCardAvatar cardId="b" cardName="乙" size="sm" />)
    await act(async () => { first.reject(new Error('无法读取角色卡列表')) })
    expect(view.getByAltText('乙').getAttribute('src')).toBe('./api/tavern/cards/b/avatar')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('上传事件立即刷新已挂载的单卡与失败头像，全局失效才改变其他卡片的 URL', async () => {
    let hasAvatar = false
    const fetchMock = vi.fn(() => Promise.resolve(jsonCardsResponse([
      { cardId: 'a', hasAvatar },
      { cardId: 'b', hasAvatar: true },
    ])))
    vi.stubGlobal('fetch', fetchMock)
    const view = render(
      <>
        <TavernCardAvatar cardId=" a " cardName="甲" size="sm" />
        <TavernCardAvatar cardId=" b " cardName="乙" size="sm" />
        <TavernCardAvatar cardId="a" cardName="显式头像" size="md" hasAvatar />
      </>,
    )
    await act(async () => { await Promise.resolve() })
    expect(view.queryByAltText('甲')).toBeNull()
    fireEvent.error(view.getByAltText('显式头像'))
    expect(view.queryByAltText('显式头像')).toBeNull()
    hasAvatar = true
    await act(async () => { window.dispatchEvent(new CustomEvent('tavern:card-avatar-changed', { detail: ' a ' })) })
    expect(view.getByAltText('甲').getAttribute('src')).toBe('./api/tavern/cards/a/avatar?v=1')
    expect(view.getByAltText('显式头像').getAttribute('src')).toBe('./api/tavern/cards/a/avatar?v=1')
    expect(view.getByAltText('乙').getAttribute('src')).toBe('./api/tavern/cards/b/avatar')
    await act(async () => { invalidateCardAvatarCache('a') })
    expect(view.getByAltText('甲').getAttribute('src')).toBe('./api/tavern/cards/a/avatar?v=2')
    await act(async () => { invalidateCardAvatarCache() })
    expect(view.getByAltText('甲').getAttribute('src')).toBe('./api/tavern/cards/a/avatar?v=3')
    expect(view.getByAltText('乙').getAttribute('src')).toBe('./api/tavern/cards/b/avatar?v=3')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('列表不再包含旧卡片时清掉旧头像，且超过 512 张的批次不会反复请求', async () => {
    const cards = Array.from({ length: 513 }, (_, id) => ({ cardId: String(id), hasAvatar: true }))
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonCardsResponse(cards))
      .mockResolvedValueOnce(jsonCardsResponse([{ cardId: '0', hasAvatar: true }]))
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<>{cards.map(({ cardId }) => (
      <TavernCardAvatar key={cardId} cardId={cardId} cardName={cardId} size="sm" />
    ))}</>)
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(view.container.querySelectorAll('img')).toHaveLength(512)
    expect(view.queryByAltText('0')).toBeNull()
    expect(view.queryByAltText('512')).not.toBeNull()
    const again = render(<TavernCardAvatar cardId="0" cardName="新卡" size="sm" />)
    await act(async () => { await Promise.resolve() })
    expect(again.queryByAltText('新卡')).not.toBeNull()
    expect(view.queryByAltText('512')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('未提供浏览器请求能力时显示首字并跳过查询', async () => {
    vi.stubGlobal('fetch', undefined)
    const view = render(<TavernCardAvatar cardId="a" cardName="甲" size="sm" />)
    await act(async () => { await Promise.resolve() })
    expect(view.container.querySelector('[data-avatar-initial="甲"]')).not.toBeNull()
  })

  it('renders initial badge without ever mounting <img> for avatarless JSON cards', async () => {
    let resolveCards!: (res: Response) => void
    const fetchMock = vi.fn<typeof fetch>(() => new Promise<Response>((resolve) => { resolveCards = resolve }))
    vi.stubGlobal('fetch', fetchMock)

    const host = document.createElement('div')
    document.body.appendChild(host)
    let imgEverMounted = false
    const observer = new MutationObserver(() => {
      if (host.querySelector('img') !== null) imgEverMounted = true
    })
    observer.observe(host, { childList: true, subtree: true })

    try {
      const view = render(<TavernCardAvatar cardId="json-card" cardName="Elena" size="md" />, { container: host })
      expect(view.container.querySelector('img')).toBeNull()
      expect(view.container.querySelector('[data-avatar-initial="E"]')).not.toBeNull()

      await act(async () => { await Promise.resolve() })
      await act(async () => {
        resolveCards(jsonCardsResponse([{ cardId: 'json-card', hasAvatar: false }]))
        await Promise.resolve()
      })

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0]?.[0]).toBe('./api/tavern/cards')
      expect(fetchMock.mock.calls[0]?.[1]?.credentials).toBe('include')
      expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
      expect(view.container.querySelector('img')).toBeNull()
      expect(view.container.querySelector('[data-avatar-initial="E"]')).not.toBeNull()
      expect(imgEverMounted).toBe(false)
    } finally {
      observer.disconnect()
      host.remove()
    }
  })

  it('mounts <img> for cards with hasAvatar=true and falls back to initial badge on error', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonCardsResponse([
      { cardId: 'png-card', hasAvatar: true },
    ])))
    vi.stubGlobal('fetch', fetchMock)

    const view = render(<TavernCardAvatar cardId="png-card" cardName="Lyra" size="md" />)
    await waitFor(() => {
      expect(view.container.querySelector('img')?.getAttribute('src')).toBe('./api/tavern/cards/png-card/avatar')
    })

    // A second mount for the same card hits the warm cache without a duplicate /cards fetch.
    const second = render(<TavernCardAvatar cardId="png-card" cardName="Lyra" size="sm" />)
    expect(second.container.querySelector('img')?.getAttribute('src')).toBe('./api/tavern/cards/png-card/avatar')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const img = view.container.querySelector('img') as HTMLImageElement
    fireEvent.error(img)
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('[data-avatar-initial="L"]')).not.toBeNull()
  })

  it('deduplicates concurrent mounts including cards absent from /api/tavern/cards', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonCardsResponse([])))
    vi.stubGlobal('fetch', fetchMock)

    const view = render(
      <>
        <TavernCardAvatar cardId="deleted-card" cardName="Ghost" size="sm" />
        <TavernCardAvatar cardId="deleted-card" cardName="Ghost" size="md" />
      </>,
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelectorAll('[data-avatar-initial="G"]')).toHaveLength(2)
  })

  it('refreshes immediately when switching to a newly imported card ID without stale cache leaks', async () => {
    let cards: readonly CardSummaryStub[] = [{ cardId: 'card-json', hasAvatar: false }]
    const fetchMock = vi.fn(() => Promise.resolve(jsonCardsResponse(cards)))
    vi.stubGlobal('fetch', fetchMock)

    const view = render(<TavernCardAvatar cardId="card-json" cardName="Alice" size="sm" />)
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(1) })
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('[data-avatar-initial="A"]')).not.toBeNull()

    // Import a brand-new PNG card and switch to it immediately.
    cards = [
      { cardId: 'card-json', hasAvatar: false },
      { cardId: 'card-new-png', hasAvatar: true },
    ]
    view.rerender(<TavernCardAvatar cardId="card-new-png" cardName="Bob" size="sm" />)
    await waitFor(() => {
      expect(view.container.querySelector('img')?.getAttribute('src')).toBe('./api/tavern/cards/card-new-png/avatar')
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Switch to another newly imported avatarless JSON card: must never mount <img>.
    cards = [...cards, { cardId: 'card-new-json', hasAvatar: false }]
    view.rerender(<TavernCardAvatar cardId="card-new-json" cardName="林晚照" size="md" />)
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(3) })
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('[data-avatar-initial="林"]')).not.toBeNull()
  })

  it('re-checks stale hasAvatar=false entries after TTL so uploaded avatars appear without reload', async () => {
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    let hasAvatar = false
    const fetchMock = vi.fn(() => Promise.resolve(jsonCardsResponse([{ cardId: 'card-reimport', hasAvatar }])))
    vi.stubGlobal('fetch', fetchMock)

    const first = render(<TavernCardAvatar cardId="card-reimport" cardName="Mira" size="sm" />)
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(1) })
    expect(first.container.querySelector('img')).toBeNull()
    first.unmount()

    // Within the 15s TTL, reuse cached false without refetching.
    now = 5_000
    const cached = render(<TavernCardAvatar cardId="card-reimport" cardName="Mira" size="sm" />)
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(cached.container.querySelector('img')).toBeNull()
    cached.unmount()

    // After the 15s TTL, re-fetch discovers the newly uploaded avatar.
    now = 20_000
    hasAvatar = true
    const refreshed = render(<TavernCardAvatar cardId="card-reimport" cardName="Mira" size="sm" />)
    await waitFor(() => {
      expect(refreshed.container.querySelector('img')?.getAttribute('src')).toBe('./api/tavern/cards/card-reimport/avatar')
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('fetches again when a new card arrives while an earlier /api/tavern/cards request is in flight', async () => {
    let resolveFirst!: (res: Response) => void
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(() => Promise.resolve(jsonCardsResponse([
        { cardId: 'card-a', hasAvatar: false },
        { cardId: 'card-b', hasAvatar: true },
      ])))
    vi.stubGlobal('fetch', fetchMock)

    const view = render(<TavernCardAvatar cardId="card-a" cardName="A" size="sm" />)
    await act(async () => { await Promise.resolve() })
    // 第一批请求发出后再切换卡片，确保第二张卡在请求期间排队。
    view.rerender(<TavernCardAvatar cardId="card-b" cardName="B" size="sm" />)

    await act(async () => {
      resolveFirst(jsonCardsResponse([{ cardId: 'card-a', hasAvatar: false }]))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(view.container.querySelector('img')?.getAttribute('src')).toBe('./api/tavern/cards/card-b/avatar')
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('respects explicit hasAvatar prop, blank cardId, URL encoding, and network error backoff', async () => {
    let now = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fetchMock = vi.fn(() => Promise.resolve(new Response('oops', { status: 500 })))
    vi.stubGlobal('fetch', fetchMock)

    // Explicit hasAvatar=false skips fetch and never mounts <img>.
    const noAvatar = render(<TavernCardAvatar cardId="explicit-none" cardName="Zero" size="sm" hasAvatar={false} />)
    expect(noAvatar.container.querySelector('img')).toBeNull()
    expect(noAvatar.container.querySelector('[data-avatar-initial="Z"]')).not.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    noAvatar.unmount()

    // Explicit hasAvatar=true renders encoded URL immediately and falls back on error.
    const withAvatar = render(<TavernCardAvatar cardId="dir/card 1" cardName="Slash" size="md" hasAvatar={true} />)
    const img = withAvatar.container.querySelector('img') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('./api/tavern/cards/dir%2Fcard%201/avatar')
    expect(fetchMock).not.toHaveBeenCalled()
    fireEvent.error(img)
    expect(withAvatar.container.querySelector('img')).toBeNull()
    expect(withAvatar.container.querySelector('[data-avatar-initial="S"]')).not.toBeNull()
    withAvatar.unmount()

    // Blank cardId renders fallback without fetching.
    const blank = render(<TavernCardAvatar cardId="   " cardName="Empty" size="sm" />)
    expect(blank.container.querySelector('img')).toBeNull()
    expect(blank.container.querySelector('[data-avatar-initial="E"]')).not.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    blank.unmount()

    // Network/HTTP 500 error falls back quietly and recovers after backoff window.
    const errView = render(<TavernCardAvatar cardId="flaky" cardName="Flaky" size="sm" />)
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(1) })
    await act(async () => { await Promise.resolve() })
    expect(errView.container.querySelector('img')).toBeNull()
    errView.unmount()

    // Within 5s backoff, do not spam /api/tavern/cards.
    now = 12_000
    const backoffView = render(<TavernCardAvatar cardId="flaky" cardName="Flaky" size="sm" />)
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    backoffView.unmount()

    // Past 5s backoff, server recovers and <img> mounts cleanly.
    now = 16_000
    fetchMock.mockImplementation(() => Promise.resolve(jsonCardsResponse([{ cardId: 'flaky', hasAvatar: true }])))
    const recovered = render(<TavernCardAvatar cardId="flaky" cardName="Flaky" size="sm" />)
    await waitFor(() => {
      expect(recovered.container.querySelector('img')?.getAttribute('src')).toBe('./api/tavern/cards/flaky/avatar')
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('invalidates cached avatar entry when change event fires while no avatars are mounted', async () => {
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    let hasAvatar = true
    const fetchMock = vi.fn(() => Promise.resolve(jsonCardsResponse([{ cardId: 'studio-edited', hasAvatar }])))
    vi.stubGlobal('fetch', fetchMock)

    const first = render(<TavernCardAvatar cardId="studio-edited" cardName="Mira" size="sm" />)
    await waitFor(() => {
      expect(first.container.querySelector('img')?.getAttribute('src')).toBe('./api/tavern/cards/studio-edited/avatar')
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    first.unmount()

    // While all chat avatars are unmounted (listeners.size === 0), avatar changes in Studio.
    now = 5_000
    hasAvatar = false
    window.dispatchEvent(new CustomEvent('tavern:card-avatar-changed', { detail: ' studio-edited ' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Remounting well inside the 300s present TTL must refetch immediately and reflect the removal.
    const remounted = render(<TavernCardAvatar cardId="studio-edited" cardName="Mira" size="sm" />)
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(2) })
    expect(remounted.container.querySelector('img')).toBeNull()
    expect(remounted.container.querySelector('[data-avatar-initial="M"]')).not.toBeNull()
    remounted.unmount()

    // Uploading a new avatar while unmounted must bump ?v= and refetch immediately on remount.
    now = 6_000
    hasAvatar = true
    window.dispatchEvent(new CustomEvent('tavern:card-avatar-changed', { detail: 'studio-edited' }))
    const reloaded = render(<TavernCardAvatar cardId="studio-edited" cardName="Mira" size="sm" />)
    await waitFor(() => {
      expect(reloaded.container.querySelector('img')?.getAttribute('src'))
        .toBe('./api/tavern/cards/studio-edited/avatar?v=2')
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('replaces the previous global avatar change listener across module reloads (HMR safety)', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const key = Symbol.for('dsh.tavern.cardAvatarChangedListener')
    const prevListener = (globalThis as Record<symbol, EventListener | undefined>)[key]
    expect(typeof prevListener).toBe('function')

    vi.resetModules()
    await import('../src/client/chat/TavernNodes.tsx')

    const nextListener = (globalThis as Record<symbol, EventListener | undefined>)[key]
    expect(typeof nextListener).toBe('function')
    expect(nextListener).not.toBe(prevListener)
    expect(removeSpy).toHaveBeenCalledWith('tavern:card-avatar-changed', prevListener)
    expect(addSpy).toHaveBeenCalledWith('tavern:card-avatar-changed', nextListener)
  })
})
