// @vitest-environment jsdom
/** Multi-character group cast director: lazy config load, save, next-speaker override, and errors. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernCardSummary, TavernGroupConfig } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { TavernGroupChatSection } from '../src/client/TavernGroupChatSection.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const t = makeTranslate(zh)
const sessionId = 'sess-group' as SessionId

/** Build one card summary fixture. */
function card(cardId: string, name: string): TavernCardSummary {
  return {
    cardId,
    cardRevisionId: `rev-${cardId}`,
    name,
    creator: 'tester',
    tags: [],
    greetingCount: 1,
    firstGreetingPreview: '',
    hasAvatar: false,
    worldInfoCount: 0,
    regexCount: 0,
    createdAt: 1,
    updatedAt: 1,
  }
}

/** Build one group config fixture with explicit overrides. */
function groupConfig(overrides: Partial<TavernGroupConfig> = {}): TavernGroupConfig {
  return {
    sessionId,
    enabled: false,
    memberCardIds: [],
    strategy: 'natural',
    talkativenessByCardId: {},
    mutedCardIds: [],
    allowSelfResponse: false,
    nextSpeakerCardId: null,
    lastSpeakerCardId: null,
    updatedAt: 1,
    ...overrides,
  }
}

interface RecordedCall {
  readonly url: string
  readonly method: string
  readonly body: Record<string, unknown>
}

/** Stub `fetch` with per-route handlers and record every call. */
function stubApi(handler: (call: RecordedCall) => Promise<Response>) {
  const calls: RecordedCall[] = []
  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const raw = typeof init?.body === 'string' ? init.body : '{}'
    const call: RecordedCall = {
      url,
      method: init?.method ?? 'GET',
      body: JSON.parse(raw) as Record<string, unknown>,
    }
    calls.push(call)
    return handler(call)
  })
  vi.stubGlobal('fetch', fetchMock)
  return calls
}

/** Default stub serving two cards and a customizable group config. */
function stubDefaults(config: TavernGroupConfig = groupConfig(), cards: readonly TavernCardSummary[] = [
  card('card-a', '艾琳'),
  card('card-b', '洛恩'),
]) {
  return stubApi(({ url, method, body }) => {
    if (url.endsWith('/cards') && method === 'GET') {
      return Promise.resolve(new Response(JSON.stringify({ cards }), { status: 200 }))
    }
    if (url.endsWith('/group') && method === 'GET') {
      return Promise.resolve(new Response(JSON.stringify({ group: config }), { status: 200 }))
    }
    if (url.endsWith('/group') && method === 'PUT') {
      return Promise.resolve(new Response(JSON.stringify({ group: { ...config, ...body } }), { status: 200 }))
    }
    if (url.endsWith('/group/next-speaker') && method === 'POST') {
      return Promise.resolve(new Response(JSON.stringify({
        group: { ...config, nextSpeakerCardId: body['cardId'] ?? null },
      }), { status: 200 }))
    }
    return Promise.resolve(new Response('{}', { status: 200 }))
  })
}

/** Expand the lazy group fold to trigger its initial load. */
async function expand(view: ReturnType<typeof render>): Promise<HTMLDetailsElement> {
  const details = view.getByTestId('mvu-group-chat-fold') as HTMLDetailsElement
  details.open = true
  fireEvent(details, new Event('toggle'))
  return details
}

/** Wait until the lazy load has populated the member checklist. */
async function waitForLoaded(view: ReturnType<typeof render>): Promise<void> {
  await waitFor(() => { expect(view.getByLabelText(zh['groupChat.enabled'])).toBeDefined() })
}

describe('TavernGroupChatSection', () => {
  it('loads group config and card list lazily when expanded', async () => {
    const calls = stubDefaults(groupConfig({ memberCardIds: ['card-a'], strategy: 'round_robin' }))

    const view = render(<TavernGroupChatSection sessionId={sessionId} disabled={false} t={t} />)
    expect(view.getByText(zh['groupChat.title'])).toBeDefined()
    expect(calls).toHaveLength(0)
    expect(view.queryByText(zh['groupChat.enabled'])).toBeNull()

    await expand(view)

    await waitForLoaded(view)
    expect(calls.map(call => call.url)).toEqual([
      `./api/tavern/sessions/${sessionId}/group`,
      './api/tavern/cards',
    ])
    expect((view.getByLabelText(zh['groupChat.enabled']) as HTMLInputElement).checked).toBe(false)
    expect((view.getByLabelText(zh['groupChat.strategyLabel']) as HTMLSelectElement).value).toBe('round_robin')
    expect((view.getByLabelText('艾琳') as HTMLInputElement).checked).toBe(true)
    expect((view.getByLabelText('洛恩') as HTMLInputElement).checked).toBe(false)
  })

  it('shows the empty-cards hint when fewer than two cards exist', async () => {
    stubDefaults(groupConfig(), [card('only-one', '独角')])

    const view = render(<TavernGroupChatSection sessionId={sessionId} disabled={false} t={t} />)
    await expand(view)

    await waitFor(() => { expect(view.getByText(zh['groupChat.emptyCards'])).toBeDefined() })
    expect(view.getByText('独角')).toBeDefined()
  })

  it('toggles enabled, strategy, members and mute, then saves via PUT /group', async () => {
    const calls = stubDefaults()
    const view = render(<TavernGroupChatSection sessionId={sessionId} disabled={false} t={t} />)
    await expand(view)
    await waitForLoaded(view)

    fireEvent.click(view.getByLabelText(zh['groupChat.enabled']))
    fireEvent.change(view.getByLabelText(zh['groupChat.strategyLabel']), { target: { value: 'random' } })
    fireEvent.click(view.getByLabelText('艾琳'))
    fireEvent.click(view.getByLabelText('洛恩'))
    fireEvent.click(view.getByLabelText(`${zh['groupChat.muted']} · 艾琳`))
    fireEvent.click(view.getByText(zh['groupChat.saveBtn']))

    await waitFor(() => { expect(view.getByText(zh['groupChat.saved'])).toBeDefined() })
    const put = calls.find(call => call.url.endsWith('/group') && call.method === 'PUT')
    expect(put).toBeDefined()
    expect(put?.body).toEqual({
      enabled: true,
      strategy: 'random',
      memberCardIds: ['card-a', 'card-b'],
      mutedCardIds: ['card-a'],
    })
    expect((view.getByLabelText(zh['groupChat.nextSpeakerLabel']) as HTMLSelectElement).textContent)
      .toContain('洛恩')
    expect((view.getByLabelText(zh['groupChat.nextSpeakerLabel']) as HTMLSelectElement).textContent)
      .not.toContain('艾琳')
  })

  it('sets next speaker override immediately via POST /group/next-speaker', async () => {
    const calls = stubDefaults(groupConfig({
      enabled: true,
      memberCardIds: ['card-a', 'card-b'],
    }))
    const view = render(<TavernGroupChatSection sessionId={sessionId} disabled={false} t={t} />)
    await expand(view)
    await waitForLoaded(view)

    fireEvent.change(view.getByLabelText(zh['groupChat.nextSpeakerLabel']), { target: { value: 'card-b' } })

    await waitFor(() => {
      expect(calls.some(call => call.url.endsWith('/group/next-speaker') && call.method === 'POST')).toBe(true)
    })
    expect(calls.find(call => call.url.endsWith('/group/next-speaker'))?.body).toEqual({ cardId: 'card-b' })
    expect((view.getByLabelText(zh['groupChat.nextSpeakerLabel']) as HTMLSelectElement).value).toBe('card-b')

    fireEvent.change(view.getByLabelText(zh['groupChat.nextSpeakerLabel']), { target: { value: '' } })
    await waitFor(() => {
      expect(calls.filter(call => call.url.endsWith('/group/next-speaker'))).toHaveLength(2)
    })
    expect(calls.filter(call => call.url.endsWith('/group/next-speaker'))[1]?.body).toEqual({ cardId: null })
  })

  it('shows an error alert on failed requests and clears stale state on session switch', async () => {
    let resolveFirst: ((res: Response) => void) | undefined
    const calls = stubApi(({ url, method }) => {
      if (url.includes('/sess-old/group') && method === 'GET') {
        return new Promise<Response>((resolve) => { resolveFirst = resolve })
      }
      if (url.endsWith('/cards') && method === 'GET') {
        return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      }
      if (url.includes('/sess-new/group') && method === 'GET') {
        return Promise.resolve(new Response('{"error":"配置读取失败"}', { status: 500 }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })

    const view = render(<TavernGroupChatSection sessionId={'sess-old' as SessionId} disabled={false} t={t} />)
    await expand(view)
    view.rerender(<TavernGroupChatSection sessionId={'sess-new' as SessionId} disabled={false} t={t} />)
    const nextDetails = view.getByTestId('mvu-group-chat-fold') as HTMLDetailsElement
    nextDetails.open = true
    fireEvent(nextDetails, new Event('toggle'))

    await act(async () => {
      resolveFirst?.(new Response(JSON.stringify({
        group: groupConfig({ enabled: true }),
      }), { status: 200 }))
      await Promise.resolve()
    })

    await waitFor(() => { expect(view.getByRole('alert').textContent).toBe('配置读取失败') })
    expect(view.queryByLabelText(zh['groupChat.enabled'])).toBeNull()
    expect(calls.some(call => call.url.includes('/sess-new/group'))).toBe(true)
  })

  it('ignores stale responses from a previous session after switching', async () => {
    let resolveOld: ((res: Response) => void) | undefined
    const calls = stubApi(({ url, method }) => {
      if (url.includes('/sess-old/group') && method === 'GET') {
        return new Promise<Response>((resolve) => { resolveOld = resolve })
      }
      if (url.endsWith('/cards') && method === 'GET') {
        return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      }
      return Promise.resolve(new Response(JSON.stringify({ group: groupConfig() }), { status: 200 }))
    })

    const view = render(<TavernGroupChatSection sessionId={'sess-old' as SessionId} disabled={false} t={t} />)
    await expand(view)
    view.rerender(<TavernGroupChatSection sessionId={'sess-new' as SessionId} disabled={false} t={t} />)
    const nextDetails = view.getByTestId('mvu-group-chat-fold') as HTMLDetailsElement
    nextDetails.open = true
    fireEvent(nextDetails, new Event('toggle'))

    await act(async () => {
      resolveOld?.(new Response(JSON.stringify({ group: groupConfig({ enabled: true }) }), { status: 200 }))
      await Promise.resolve()
    })

    await waitForLoaded(view)
    expect((view.getByLabelText(zh['groupChat.enabled']) as HTMLInputElement).checked).toBe(false)
    expect(calls.some(call => call.url.includes('/sess-old/group'))).toBe(true)
    expect(calls.some(call => call.url.includes('/sess-new/group'))).toBe(true)
  })
})
