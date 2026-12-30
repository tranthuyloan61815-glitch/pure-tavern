// @vitest-environment jsdom
/**
 * The quick-start modal: the card it selects and loads, the multi-greeting
 * switcher, the player name, the import action, and the bind that starts play.
 * The overlay container is covered separately.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernCardRecord,
  TavernCardSummary,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import {
  TavernQuickStartModal,
  TavernQuickStartOverlay,
} from '../src/client/TavernQuickStartModal.tsx'
import { zh } from '../src/client/locales.ts'
import { tavernApi } from '../src/client/api.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)
const sessionId = 'sess-quickstart' as SessionId

/** A fetch stub whose calls carry the request init a test asserts on. */
type FetchCall = readonly [string | URL | Request, RequestInit | undefined]

/** Stub `fetch` with a response and return the recorded calls. */
function stubFetch(respond: (url: string) => Promise<Response>): ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } } {
  const fetchMock = vi.fn((input: string | URL | Request, _init?: RequestInit) =>
    respond(input instanceof Request ? input.url : input.toString()))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock as ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } }
}

/** Stub `fetch` to reject with a value that is not an Error. */
function stubFetchReject(reason: string): void {
  // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
  const fetchMock = vi.fn(() => Promise.reject(reason))
  vi.stubGlobal('fetch', fetchMock)
}

/** A successful remote result. */
const ok = <T,>(value: T): { ok: true; value: T } => ({ ok: true, value })

/** A failed remote result. */
const failure = (message: string): { ok: false; error: { message: string } } => ({ ok: false, error: { message } })

/** One card summary with the fields the modal reads. */
function summary(overrides: Partial<TavernCardSummary> & Pick<TavernCardSummary, 'cardId' | 'name'>): TavernCardSummary {
  return {
    cardRevisionId: 'rev-1', creator: '作者', tags: [], greetingCount: 2,
    firstGreetingPreview: '开场预览', hasAvatar: false, worldInfoCount: 0, regexCount: 0,
    createdAt: 0, updatedAt: 0, ...overrides,
  }
}

/** One full card record with the given greetings. */
function record(overrides: Partial<TavernCardRecord> & Pick<TavernCardRecord, 'cardId' | 'name'>): TavernCardRecord {
  return {
    cardRevisionId: 'rev-1', creator: '作者', tags: [], greetings: ['开场一', '开场二'],
    data: {
      name: overrides.name, description: '', personality: '', scenario: '', first_mes: '开场一',
      mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '',
      alternate_greetings: ['开场二'], tags: [], creator: '作者', character_version: '1.0',
      extensions: {},
    },
    worldInfoEntries: [], embeddedRegex: [], hasAvatar: false,
    createdAt: 0, updatedAt: 0, ...overrides,
  }
}

/** Render the modal with recording callbacks. */
function renderModal(options: {
  readonly open?: boolean
  readonly cards?: readonly TavernCardSummary[]
  readonly tavern?: unknown
  readonly onCardsChanged?: () => Promise<void> | void
} = {}) {
  const onClose = vi.fn()
  const view = render(
    <TavernQuickStartModal
      open={options.open ?? true}
      sessionId={sessionId}
      sessions={options.tavern === undefined ? {} : { tavern: options.tavern as never }}
      cards={options.cards ?? []}
      t={t}
      onClose={onClose}
      {...(options.onCardsChanged === undefined ? {} : { onCardsChanged: options.onCardsChanged })}
    />,
  )
  return { ...view, onClose }
}

/** The button whose text contains a label. */
function buttonWith(label: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes(label))
  if (found === undefined) throw new Error(`no button containing ${label}`)
  return found
}

/** A file whose reads a test controls. */
function makeFile(name: string, text: string): File {
  const file = new File([text], name, { type: 'application/octet-stream' })
  Object.defineProperty(file, 'arrayBuffer', {
    value: () => Promise.resolve(new TextEncoder().encode(text).buffer),
    configurable: true,
  })
  return file
}

describe('closed and empty states', () => {
  it('renders nothing while closed', () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    renderModal({ open: false, cards: [summary({ cardId: 'c1', name: 'Aria' })] })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows the empty hint when the library holds no card', () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    renderModal()
    expect(document.body.textContent).toContain('还没有角色卡')
  })
})

describe('card selection', () => {
  it('selects the first card on open and loads its full record', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria' }) }),
      { status: 200 },
    )))
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })] })
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览 (1 / 2)') })
    expect(document.body.textContent).toContain('开场一')
  })

  it('loads the card the user clicks', async () => {
    const fetchMock = stubFetch(url => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: url.includes('c2') ? 'c2' : 'c1', name: url.includes('c2') ? 'Bob' : 'Aria' }) }),
      { status: 200 },
    )))
    renderModal({
      cards: [summary({ cardId: 'c1', name: 'Aria' }), summary({ cardId: 'c2', name: 'Bob' })],
    })
    await waitFor(() => { expect(document.body.textContent).toContain('Aria') })

    await act(async () => {
      fireEvent.click(buttonWith('Bob'))
    })
    await waitFor(() => { expect(fetchMock.mock.calls.some(c => String(c[0]).includes('c2'))).toBe(true) })
  })

  it.each(['加载中', '加载失败'])('切换角色后，新卡%s时不能预览或绑定旧卡', async (state) => {
    const next = Promise.withResolvers<TavernCardRecord>()
    const first = record({ cardId: 'a', name: '旧角色' })
    const second = record({ cardId: 'b', name: '新角色', greetings: ['新卡开场', '新卡备选'] })
    const getCard = vi.spyOn(tavernApi, 'getCard').mockResolvedValueOnce(first).mockReturnValueOnce(next.promise)
    const bindCard = vi.fn(async () => ok({}))
    renderModal({ cards: [summary(first), summary(second)], tavern: { bindCard } })
    await screen.findByText('开场一')
    fireEvent.click(screen.getByLabelText(zh['quickstart.nextGreeting']))
    expect(screen.getByText('开场二')).toBeDefined()
    fireEvent.click(screen.getByText('新角色'))
    expect(getCard).toHaveBeenLastCalledWith('b')
    if (state === '加载失败') {
      await act(async () => { next.reject(new Error('新卡读取失败')) })
      expect(screen.getByText('新卡读取失败')).toBeDefined()
    }

    const submit = buttonWith(zh['quickstart.startPlay'])
    expect(submit.disabled).toBe(true)
    fireEvent.click(submit)
    expect(bindCard).not.toHaveBeenCalled()
    expect(screen.queryByText('开场二')).toBeNull()
    expect(screen.queryByLabelText(zh['quickstart.nextGreeting'])).toBeNull()

    if (state === '加载中') {
      await act(async () => { next.resolve(second) })
      expect(screen.getByText('新卡开场')).toBeDefined()
      await act(async () => { fireEvent.click(submit) })
      expect(bindCard).toHaveBeenCalledWith(expect.objectContaining({ cardId: 'b', initialGreetingIndex: 0 }))
    }
  })

  it('drops a load rejection that a later selection superseded', async () => {
    let rejectFirst: (reason: unknown) => void = () => {}
    let first = true
    const fetchMock = vi.fn((input: string | URL | Request) => {
      // The first request is the initial load; the second is the re-selection.
      void input
      if (first) {
        first = false
        return new Promise<Response>((_resolve, reject) => { rejectFirst = reject })
      }
      return Promise.resolve(new Response(
        JSON.stringify({ card: record({ cardId: 'c2', name: 'Bob' }) }),
        { status: 200 },
      ))
    })
    vi.stubGlobal('fetch', fetchMock)

    renderModal({
      cards: [summary({ cardId: 'c1', name: 'Aria' }), summary({ cardId: 'c2', name: 'Bob' })],
    })
    await act(async () => {
      fireEvent.click(buttonWith('Bob'))
    })
    // The first card's rejection lands after the second selection and is dropped.
    await act(async () => {
      rejectFirst(new Error('过期的失败'))
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain('过期的失败')
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
  })

  it('renders an avatar only for a card that has one', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: '带图' }) }),
      { status: 200 },
    )))
    renderModal({
      cards: [
        summary({ cardId: 'c1', name: '带图', hasAvatar: true }),
        summary({ cardId: 'c2', name: '无图', hasAvatar: false }),
      ],
    })
    await waitFor(() => { expect(document.body.textContent).toContain('带图') })
    const images = document.querySelectorAll('img')
    expect(images).toHaveLength(1)
    expect(images[0]!.getAttribute('src')).toBe('./api/tavern/cards/c1/avatar')
  })

  it('falls back to the greeting count when a card names no creator', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: '无作者' }) }),
      { status: 200 },
    )))
    renderModal({ cards: [summary({ cardId: 'c1', name: '无作者', creator: '', greetingCount: 3 })] })
    await waitFor(() => { expect(document.body.textContent).toContain('3 条开场白') })
  })

  it('reports a failed card load through the error line', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"读取失败"}', { status: 404 })))
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })] })
    await waitFor(() => { expect(document.body.textContent).toContain('读取失败') })
  })

  it('reports a card load rejection that is not an Error', async () => {
    stubFetchReject('裸读取错误')
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })] })
    await waitFor(() => { expect(document.body.textContent).toContain('裸读取错误') })
  })

  it('drops a load response that a later selection superseded', async () => {
    let resolveFirst: (value: Response) => void = () => {}
    let first = true
    const fetchMock = vi.fn((input: string | URL | Request) => {
      // The first request is the initial load; the second is the re-selection.
      void input
      if (first) {
        first = false
        return new Promise<Response>((resolve) => { resolveFirst = resolve })
      }
      return Promise.resolve(new Response(
        JSON.stringify({ card: record({ cardId: 'c2', name: 'Bob' }) }),
        { status: 200 },
      ))
    })
    vi.stubGlobal('fetch', fetchMock)

    renderModal({
      cards: [summary({ cardId: 'c1', name: 'Aria' }), summary({ cardId: 'c2', name: 'Bob' })],
    })
    await act(async () => {
      fireEvent.click(buttonWith('Bob'))
    })
    // The first card's response lands after the second selection and is dropped.
    await act(async () => {
      resolveFirst(new Response(JSON.stringify({ card: record({ cardId: 'c1', name: '过期的 Aria' }) }), { status: 200 }))
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain('过期的 Aria')
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
  })
})

describe('greeting switcher', () => {
  it('steps forward and back and clamps at both ends', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria', greetings: ['开场一', '开场二'] }) }),
      { status: 200 },
    )))
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })] })
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览 (1 / 2)') })

    const prev = document.querySelector('[aria-label="上一条开场白"]') as HTMLButtonElement
    const next = document.querySelector('[aria-label="下一条开场白"]') as HTMLButtonElement
    expect(prev.disabled).toBe(true)
    expect(next.disabled).toBe(false)

    await act(async () => { fireEvent.click(next) })
    expect(document.body.textContent).toContain('开场白预览 (2 / 2)')
    expect(document.body.textContent).toContain('开场二')
    expect(next.disabled).toBe(true)

    await act(async () => { fireEvent.click(prev) })
    expect(document.body.textContent).toContain('开场白预览 (1 / 2)')
  })

  it('omits the switcher for a card with no greeting and shows the hint', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria', greetings: [] }) }),
      { status: 200 },
    )))
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })] })
    await waitFor(() => { expect(document.body.textContent).toContain('该角色卡暂未设置开场白') })
    expect(document.querySelector('[aria-label="上一条开场白"]')).toBeNull()
  })

  it('strips the preview markup a greeting embeds', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria', greetings: ['<style>x</style>正文'] }) }),
      { status: 200 },
    )))
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })] })
    await waitFor(() => { expect(document.body.textContent).toContain('正文') })
    expect(document.body.textContent).not.toContain('<style>')
  })

  it('shows the hint for a greeting that is only markup', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria', greetings: ['<style>x</style>'] }) }),
      { status: 200 },
    )))
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })] })
    await waitFor(() => { expect(document.body.textContent).toContain('该角色卡暂未设置开场白') })
  })
})

describe('card import', () => {
  it('imports a file, refreshes the library, and selects the new card', async () => {
    // The import answers the new card, and the re-read the selection triggers
    // answers the same card by its id.
    const fetchMock = stubFetch(url => Promise.resolve(new Response(
      JSON.stringify({
        card: url.includes('import') || url.includes('/cards/new')
          ? record({ cardId: 'new', name: '新卡', greetings: ['新开场'] })
          : record({ cardId: 'c1', name: 'Aria' }),
      }),
      { status: 200 },
    )))
    const onCardsChanged = vi.fn(() => Promise.resolve())
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })], onCardsChanged })
    await waitFor(() => { expect(document.body.textContent).toContain('Aria') })

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [makeFile('new.png', 'binary')], configurable: true })
      fireEvent.change(input)
      await Promise.resolve()
    })

    await waitFor(() => { expect(onCardsChanged).toHaveBeenCalled() })
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('import'))).toBe(true)
    // The imported card's greeting is previewed once the re-read settles.
    await waitFor(() => { expect(document.body.textContent).toContain('新开场') })
  })

  it('does nothing when the picker is dismissed', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    renderModal()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      Object.defineProperty(input, 'files', { value: [], configurable: true })
      fireEvent.change(input)
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a failed import through the error line', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"导入失败"}', { status: 400 })))
    renderModal()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      Object.defineProperty(input, 'files', { value: [makeFile('bad.png', 'x')], configurable: true })
      fireEvent.change(input)
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('导入失败') })
  })

  it('reports an import rejection that is not an Error', async () => {
    stubFetchReject('裸导入错误')
    renderModal()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement

    await act(async () => {
      Object.defineProperty(input, 'files', { value: [makeFile('bad.png', 'x')], configurable: true })
      fireEvent.change(input)
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('裸导入错误') })
  })

  it('opens the hidden file input from the import button', () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    renderModal()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const click = vi.fn()
    Object.defineProperty(input, 'click', { value: click, configurable: true })

    fireEvent.click(buttonWith('+ 导入新角色卡'))
    expect(click).toHaveBeenCalled()
  })
})

describe('bind and start', () => {
  it('binds the selected card with the greeting and name, then closes', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria', cardRevisionId: 'rev-9', greetings: ['开场一', '开场二'] }) }),
      { status: 200 },
    )))
    const bindCard = vi.fn((_request: {
      sessionId: SessionId
      cardId: string
      cardName: string
      cardRevisionId: string
      greetings: readonly string[]
      initialGreetingIndex: number
      userName?: string
      rebindGreeting: boolean
    }) => Promise.resolve(ok({})))
    const { onClose } = renderModal({
      cards: [summary({ cardId: 'c1', name: 'Aria' })],
      tavern: { bindCard },
    })
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览 (1 / 2)') })

    const next = document.querySelector('[aria-label="下一条开场白"]') as HTMLButtonElement
    await act(async () => { fireEvent.click(next) })
    const nameInput = document.querySelector('input[aria-label="如：Traveler / 林见深"]') as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: '  林见深  ' } })

    await act(async () => {
      fireEvent.click(buttonWith('绑定并开始游玩'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(onClose).toHaveBeenCalled() })
    expect(bindCard.mock.calls[0]![0]).toMatchObject({
      sessionId, cardId: 'c1', cardName: 'Aria', cardRevisionId: 'rev-9',
      greetings: ['开场一', '开场二'], initialGreetingIndex: 1,
      userName: '林见深', rebindGreeting: true,
    })
  })

  it('omits the player name when the field is blank', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria' }) }),
      { status: 200 },
    )))
    const bindCard = vi.fn((_request: { userName?: string }) => Promise.resolve(ok({})))
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })], tavern: { bindCard } })
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览') })

    const nameInput = document.querySelector('input[aria-label="如：Traveler / 林见深"]') as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith('绑定并开始游玩'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(bindCard).toHaveBeenCalled() })
    expect(bindCard.mock.calls[0]![0]).not.toHaveProperty('userName')
  })

  it('disables start until a card and a session service are both present', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria' }) }),
      { status: 200 },
    )))
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })] })
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览') })
    // No session service is injected, so start stays disabled.
    expect(buttonWith('绑定并开始游玩').disabled).toBe(true)
  })

  it('does nothing when the session service is absent', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria' }) }),
      { status: 200 },
    )))
    const { onClose } = renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })] })
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览') })
    await act(async () => {
      fireEvent.click(buttonWith('绑定并开始游玩'))
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('reports a refused bind through the error line', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria' }) }),
      { status: 200 },
    )))
    const bindCard = vi.fn(() => Promise.resolve(failure('会话已关闭')))
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })], tavern: { bindCard } })
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览') })

    await act(async () => {
      fireEvent.click(buttonWith('绑定并开始游玩'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('会话已关闭') })
  })

  it('reports a bind rejection that is not an Error', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria' }) }),
      { status: 200 },
    )))
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
    const bindCard = vi.fn(() => Promise.reject('裸绑定错误'))
    renderModal({ cards: [summary({ cardId: 'c1', name: 'Aria' })], tavern: { bindCard } })
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览') })

    await act(async () => {
      fireEvent.click(buttonWith('绑定并开始游玩'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.body.textContent).toContain('裸绑定错误') })
  })

  it('closes on the cancel button', () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { onClose } = renderModal()
    fireEvent.click(buttonWith('取消'))
    expect(onClose).toHaveBeenCalled()
  })
})

describe('overlay container', () => {
  it('renders nothing when no target is open', () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    render(
      <TavernQuickStartOverlay
        useTarget={selector => selector(null)}
        useCards={selector => selector([])}
        sessions={{}}
        onClose={() => {}}
        onCardsChanged={() => Promise.resolve()}
        t={t}
      />,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renders the modal for an open target', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: record({ cardId: 'c1', name: 'Aria' }) }),
      { status: 200 },
    )))
    render(
      <TavernQuickStartOverlay
        useTarget={selector => selector({ sessionId })}
        useCards={selector => selector([summary({ cardId: 'c1', name: 'Aria' })])}
        sessions={{}}
        onClose={() => {}}
        onCardsChanged={() => Promise.resolve()}
        t={t}
      />,
    )
    expect(screen.getByRole('dialog')).toBeDefined()
    await waitFor(() => { expect(document.body.textContent).toContain('开场白预览') })
  })
})
