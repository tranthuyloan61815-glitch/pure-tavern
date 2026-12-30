// @vitest-environment jsdom
/** Embedded character-book editor: drafts, PUT payloads, promotion, and errors. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  TavernCardRecord,
  TavernWorldInfoEntry,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { CardEmbeddedBookSection } from '../src/client/studio/CardEmbeddedBookSection.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

/** One stored world-info entry with the fields the editor edits. */
function entry(overrides: Partial<TavernWorldInfoEntry> = {}): TavernWorldInfoEntry {
  return {
    id: 'wi-1',
    comment: '钟楼传说',
    keys: ['clocktower'],
    secondaryKeys: [],
    content: '午夜钟响十三次。',
    enabled: true,
    constant: false,
    selective: false,
    selectiveLogic: 0,
    order: 100,
    depth: 4,
    position: 'before_char',
    role: 'system',
    probability: 100,
    ...overrides,
  }
}

/** Minimal card record returned by the embedded-book route. */
function card(entries: readonly TavernWorldInfoEntry[]): TavernCardRecord {
  return {
    cardId: 'c-book',
    cardRevisionId: 'rev-1',
    name: 'Vesper',
    creator: '',
    tags: [],
    greetings: ['hello'],
    data: {
      name: 'Vesper',
      description: '',
      personality: '',
      scenario: '',
      first_mes: 'hello',
      mes_example: '',
      creator_notes: '',
      system_prompt: '',
      post_history_instructions: '',
      alternate_greetings: [],
      tags: [],
      creator: '',
      character_version: '',
      extensions: {},
    },
    worldInfoEntries: entries,
    embeddedRegex: [],
    hasAvatar: false,
    createdAt: 0,
    updatedAt: 0,
  }
}

/** Capture fetch calls while returning a fixed JSON body. */
function stubFetch(body: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: input instanceof Request ? input.url : input.toString(), init })
    return Promise.resolve(new Response(JSON.stringify(body), { status }))
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

/** Render the section with recording callbacks. */
function renderSection(options: {
  readonly initialEntries?: readonly TavernWorldInfoEntry[]
  readonly onSaved?: (card: TavernCardRecord) => void
  readonly onReload?: () => Promise<void>
  readonly onStatus?: (msg: string) => void
  readonly onError?: (msg: string) => void
} = {}) {
  const onSaved = options.onSaved ?? vi.fn()
  const onReload = options.onReload ?? vi.fn(() => Promise.resolve())
  const onStatus = options.onStatus ?? vi.fn()
  const onError = options.onError ?? vi.fn()
  const view = render(
    <CardEmbeddedBookSection
      cardId="c-book"
      initialEntries={options.initialEntries ?? []}
      busy={false}
      onSaved={onSaved}
      onReload={onReload}
      onStatus={onStatus}
      onError={onError}
      t={t}
    />,
  )
  return { ...view, onSaved, onReload, onStatus, onError }
}

/** Extract the JSON request body sent by the single PUT call. */
function sentBody(calls: Array<{ init: RequestInit | undefined }>): Record<string, unknown> {
  const body = calls[0]?.init?.body
  if (typeof body !== 'string') throw new Error('Expected a stringified JSON request body')
  return JSON.parse(body) as Record<string, unknown>
}

describe('CardEmbeddedBookSection', () => {
  it('shows the empty state and appends a blank enabled entry', () => {
    renderSection()
    const disclosure = screen.getByTestId('card-embedded-book')
    expect(disclosure.tagName).toBe('DETAILS')
    expect(disclosure.querySelector('summary')?.textContent).toBe(`${t('cardBook.title')} (0)`)
    expect(screen.getByText(t('cardBook.empty'))).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: t('cardBook.addEntry') }))
    expect(disclosure.querySelector('summary')?.textContent).toBe(`${t('cardBook.title')} (1)`)
    expect(screen.queryByText(t('cardBook.empty'))).toBeNull()
    const checkbox = screen.getByRole('checkbox', { name: t('world.entryEnabled') }) as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    const commentInput = screen.getByRole('textbox', { name: t('cardBook.commentPlaceholder') }) as HTMLInputElement
    expect(commentInput.value).toBe('')
    expect(screen.getByRole('button', { name: t('status.remove') })).toBeTruthy()
  })

  it('edits an entry and saves through PUT /cards/:id/worldbook', async () => {
    const savedCard = card([entry({ comment: '尖塔秘闻', keys: ['spire'], content: '新的正文' })])
    const { calls } = stubFetch({ card: savedCard })
    const onSaved = vi.fn()
    const onStatus = vi.fn()
    renderSection({ initialEntries: [entry()], onSaved, onStatus })

    fireEvent.change(screen.getByRole('textbox', { name: t('cardBook.commentPlaceholder') }), { target: { value: '尖塔秘闻' } })
    fireEvent.change(screen.getByRole('textbox', { name: t('cardBook.keysPlaceholder') }), { target: { value: ' spire, 钟楼 ' } })
    fireEvent.change(screen.getByRole('textbox', { name: t('cardBook.contentPlaceholder') }), { target: { value: '新的正文' } })
    fireEvent.click(screen.getByRole('checkbox', { name: t('world.entryEnabled') }))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: t('cardBook.saveBook') }))
      await Promise.resolve()
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('./api/tavern/cards/c-book/embedded-book')
    expect(calls[0]?.init?.method).toBe('PUT')
    const body = sentBody(calls)
    expect(body['promoteToGlobalBookName']).toBeUndefined()
    const sent = body['entries'] as Array<Record<string, unknown>>
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      id: 'wi-1',
      comment: '尖塔秘闻',
      keys: ['spire', '钟楼'],
      content: '新的正文',
      enabled: false,
      order: 100,
      position: 'before_char',
    })
    await waitFor(() => { expect(onSaved).toHaveBeenCalledWith(savedCard) })
    expect(onStatus).toHaveBeenCalledWith(t('cardBook.saved'))
  })

  it('promotes with promoteToGlobalBookName and reloads the parent', async () => {
    const savedCard = card([entry()])
    const { calls } = stubFetch({ card: savedCard, promotedBook: { name: t('studio.worldBookDefaultName') } })
    const onReload = vi.fn(() => Promise.resolve())
    const onStatus = vi.fn()
    renderSection({ initialEntries: [entry()], onReload, onStatus })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: t('cardBook.promoteBtn') }))
      await Promise.resolve()
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.init?.method).toBe('PUT')
    expect(sentBody(calls)['promoteToGlobalBookName']).toBe(t('studio.worldBookDefaultName'))
    await waitFor(() => { expect(onStatus).toHaveBeenCalledWith(t('cardBook.promoted')) })
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('forwards an API rejection to onError without notifying onSaved', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"error":"写入失败"}', { status: 400 }))))
    const onSaved = vi.fn()
    const onStatus = vi.fn()
    const onError = vi.fn()
    renderSection({ initialEntries: [entry()], onSaved, onStatus, onError })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: t('cardBook.saveBook') }))
      await Promise.resolve()
    })

    await waitFor(() => { expect(onError).toHaveBeenCalledWith('写入失败') })
    expect(onSaved).not.toHaveBeenCalled()
    expect(onStatus).not.toHaveBeenCalled()
  })
})
