// @vitest-environment jsdom
/**
 * The studio's card tab: the card and classic-chat file imports, the session
 * binding, the original restore, and the delete action. Each handler reaches a
 * different API, so each is driven against its own stub.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernCardSummary } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { CardsTab } from '../src/client/studio/CardsTab.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)
const sessionId = 'sess-cards' as SessionId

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

/** One card summary with the fields the tab reads. */
function card(overrides: Partial<TavernCardSummary> & Pick<TavernCardSummary, 'cardId' | 'name'>): TavernCardSummary {
  return {
    cardRevisionId: 'rev-1',
    creator: '作者',
    tags: [],
    greetingCount: 1,
    firstGreetingPreview: '开场预览',
    hasAvatar: false,
    worldInfoCount: 0,
    regexCount: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

/** Render the tab with recording callbacks. */
function renderTab(options: {
  readonly cards?: readonly TavernCardSummary[]
  readonly tavern?: unknown
} = {}) {
  const onReload = vi.fn(() => Promise.resolve())
  const onStatus = vi.fn()
  const onError = vi.fn()
  const view = render(
    <CardsTab
      sessionId={sessionId}
      sessions={options.tavern === undefined ? {} : { tavern: options.tavern as never }}
      cards={options.cards ?? []}
      t={t}
      onReload={onReload}
      onStatus={onStatus}
      onError={onError}
    />,
  )
  return { ...view, onReload, onStatus, onError }
}

/** Fire a file input's change with the given files. */
function pickFile(input: HTMLInputElement, file: File | undefined): void {
  Object.defineProperty(input, 'files', { value: file === undefined ? [] : [file], configurable: true })
  fireEvent.change(input)
}

/** A file whose reads a test controls. */
function makeFile(name: string, text: string): File {
  const file = new File([text], name, { type: 'application/octet-stream' })
  // jsdom's File lacks `arrayBuffer` and `text` in this lane.
  Object.defineProperty(file, 'arrayBuffer', {
    value: () => Promise.resolve(new TextEncoder().encode(text).buffer),
    configurable: true,
  })
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(text), configurable: true })
  return file
}

describe('card import', () => {
  it('imports a card file and reports its greeting count', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ card: { cardId: 'c1', name: 'Aria', greetings: ['a', 'b'] } }),
      { status: 200 },
    )))
    const { container, onStatus, onReload } = renderTab()
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[0] as HTMLInputElement, makeFile('aria.png', 'binary'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(onStatus).toHaveBeenCalledWith('Aria（2 条开场白）') })
    expect(onReload).toHaveBeenCalled()
  })

  it('does nothing when the picker is dismissed', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab()
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[0] as HTMLInputElement, undefined)
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a failed card import through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"解析失败"}', { status: 400 })))
    const { container, onError } = renderTab()
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[0] as HTMLInputElement, makeFile('bad.png', 'x'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('解析失败') })
  })

  it('reports a card import rejection that is not an Error', async () => {
    stubFetchReject('裸导入错误')
    const { container, onError } = renderTab()
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[0] as HTMLInputElement, makeFile('bad.png', 'x'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸导入错误') })
  })
})

describe('classic chat import', () => {
  const chat = [
    JSON.stringify({ user_name: 'Hero', character_name: 'Alice', chat_metadata: {} }),
    JSON.stringify({ name: 'Alice', is_user: false, is_system: false, mes: 'Hi' }),
  ].join('\n')

  it('imports a JSONL transcript and reports the imported count', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const importClassicChat = vi.fn((_request: { sessionId: SessionId; format: string }) =>
      Promise.resolve(ok({ importedCount: 1 })))
    const { container, onStatus } = renderTab({ tavern: { importClassicChat } })
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[1] as HTMLInputElement, makeFile('chat.jsonl', chat))
      await Promise.resolve()
    })

    await waitFor(() => { expect(onStatus).toHaveBeenCalledWith('已导入 1 条消息') })
    expect(importClassicChat.mock.calls[0]![0]).toMatchObject({ sessionId, format: 'jsonl' })
  })

  it('reads a `.json` transcript as the JSON format', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const importClassicChat = vi.fn((_request: { sessionId: SessionId; format: string }) =>
      Promise.resolve(ok({ importedCount: 1 })))
    const { container } = renderTab({ tavern: { importClassicChat } })
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[1] as HTMLInputElement, makeFile('chat.JSON', chat))
      await Promise.resolve()
    })
    await waitFor(() => { expect(importClassicChat).toHaveBeenCalled() })
    expect(importClassicChat.mock.calls[0]![0]).toMatchObject({ format: 'json' })
  })

  it('does nothing when no tavern session service is injected', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onStatus, onError } = renderTab()
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[1] as HTMLInputElement, makeFile('chat.jsonl', chat))
      await Promise.resolve()
    })
    expect(onStatus).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('does nothing when the picker is dismissed', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const importClassicChat = vi.fn(() => Promise.resolve(ok({ importedCount: 0 })))
    const { container } = renderTab({ tavern: { importClassicChat } })
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[1] as HTMLInputElement, undefined)
      await Promise.resolve()
    })
    expect(importClassicChat).not.toHaveBeenCalled()
  })

  it('reports an empty transcript through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const importClassicChat = vi.fn(() => Promise.resolve(ok({ importedCount: 0 })))
    const { container, onError } = renderTab({ tavern: { importClassicChat } })
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[1] as HTMLInputElement, makeFile('chat.jsonl', '   '))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('聊天记录文件为空') })
    expect(importClassicChat).not.toHaveBeenCalled()
  })

  it('reports a refused import through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const importClassicChat = vi.fn(() => Promise.resolve(failure('会话已关闭')))
    const { container, onError } = renderTab({ tavern: { importClassicChat } })
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[1] as HTMLInputElement, makeFile('chat.jsonl', chat))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('会话已关闭') })
  })

  it('reports a chat import rejection that is not an Error', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
    const importClassicChat = vi.fn(() => Promise.reject('裸聊天错误'))
    const { container, onError } = renderTab({ tavern: { importClassicChat } })
    const inputs = container.querySelectorAll('input[type="file"]')

    await act(async () => {
      pickFile(inputs[1] as HTMLInputElement, makeFile('chat.jsonl', chat))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸聊天错误') })
  })
})

describe('card list', () => {
  it('shows the empty state when the library holds no card', () => {
    const { container } = renderTab()
    expect(container.textContent).toContain('暂无角色卡')
  })

  it('renders an avatar only for a card that has one', () => {
    const { container } = renderTab({
      cards: [
        card({ cardId: 'c1', name: '带图', hasAvatar: true }),
        card({ cardId: 'c2', name: '无图', hasAvatar: false }),
      ],
    })
    const images = container.querySelectorAll('img')
    expect(images).toHaveLength(1)
    expect(images[0]!.getAttribute('src')).toBe('./api/tavern/cards/c1/avatar')
    expect(images[0]!.getAttribute('alt')).toBe('带图')
  })

  it('falls back through the preview, the creator, and the greeting count', () => {
    const { container } = renderTab({
      cards: [
        card({ cardId: 'c1', name: '有预览', firstGreetingPreview: '开场预览' }),
        card({ cardId: 'c2', name: '无预览', firstGreetingPreview: '  ', creator: '作者名' }),
        card({ cardId: 'c3', name: '都没有', firstGreetingPreview: '  ', creator: '', greetingCount: 3 }),
      ],
    })
    expect(container.textContent).toContain('开场预览')
    expect(container.textContent).toContain('作者名')
    expect(container.textContent).toContain('3 条开场白')
  })

  it('strips the preview markup a card embeds for display', () => {
    const { container } = renderTab({
      cards: [card({ cardId: 'c1', name: '带标记', firstGreetingPreview: '<style>x</style>正文' })],
    })
    expect(container.textContent).toContain('正文')
    expect(container.textContent).not.toContain('<style>')
  })

  it('labels a backfilled baseline and gives it a restore hint', () => {
    const { container } = renderTab({
      cards: [card({ cardId: 'c1', name: '回填', baselineKind: 'backfilled' })],
    })
    expect(container.textContent).toContain('恢复基线')
    const restore = Array.from(container.querySelectorAll('button'))
      .find(b => b.textContent?.includes('恢复基线'))
    expect(restore?.getAttribute('title')).toContain('此卡导入时未保存快照')
  })

  it('labels an imported baseline without a hint', () => {
    const { container } = renderTab({
      cards: [card({ cardId: 'c1', name: '导入', baselineKind: 'imported' })],
    })
    expect(container.textContent).toContain('恢复原版')
    const restore = Array.from(container.querySelectorAll('button'))
      .find(b => b.textContent?.includes('恢复原版'))
    expect(restore?.getAttribute('title')).toBeNull()
  })
})

describe('bind to session', () => {
  it('reads the full card and binds it to the session', async () => {
    stubFetch(() => Promise.resolve(new Response(JSON.stringify({
      card: { cardId: 'c1', name: 'Aria', cardRevisionId: 'rev-9', greetings: ['a', 'b'] },
    }), { status: 200 })))
    const bindCard = vi.fn((_request: {
      sessionId: SessionId
      cardId: string
      cardName: string
      cardRevisionId: string
      greetings: readonly string[]
      rebindGreeting: boolean
    }) => Promise.resolve(ok({})))
    const { container, onStatus } = renderTab({
      cards: [card({ cardId: 'c1', name: 'Aria' })],
      tavern: { bindCard },
    })

    await act(async () => {
      fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('绑定'))!)
      await Promise.resolve()
    })

    await waitFor(() => { expect(onStatus).toHaveBeenCalledWith('角色卡已绑定至当前会话') })
    expect(bindCard.mock.calls[0]![0]).toMatchObject({
      sessionId, cardId: 'c1', cardName: 'Aria', cardRevisionId: 'rev-9',
      greetings: ['a', 'b'], rebindGreeting: true,
    })
  })

  it('does nothing when no tavern session service is injected', async () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onStatus, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await act(async () => {
      fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('绑定'))!)
      await Promise.resolve()
    })
    expect(onStatus).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports a refused bind through onError', async () => {
    stubFetch(() => Promise.resolve(new Response(JSON.stringify({
      card: { cardId: 'c1', name: 'Aria', cardRevisionId: 'r', greetings: [] },
    }), { status: 200 })))
    const bindCard = vi.fn(() => Promise.resolve(failure('会话不存在')))
    const { container, onError } = renderTab({
      cards: [card({ cardId: 'c1', name: 'Aria' })],
      tavern: { bindCard },
    })

    await act(async () => {
      fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('绑定'))!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('会话不存在') })
  })

  it('reports a bind rejection that is not an Error', async () => {
    stubFetch(() => Promise.resolve(new Response(JSON.stringify({
      card: { cardId: 'c1', name: 'Aria', cardRevisionId: 'r', greetings: [] },
    }), { status: 200 })))
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
    const bindCard = vi.fn(() => Promise.reject('裸绑定错误'))
    const { container, onError } = renderTab({
      cards: [card({ cardId: 'c1', name: 'Aria' })],
      tavern: { bindCard },
    })

    await act(async () => {
      fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('绑定'))!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸绑定错误') })
  })
})

describe('restore and delete', () => {
  it('restores a card and reloads', async () => {
    stubFetch(() => Promise.resolve(new Response('{"card":{}}', { status: 200 })))
    const { container, onStatus, onReload } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await act(async () => {
      fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('恢复'))!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onStatus).toHaveBeenCalledWith('已恢复为首次导入原版') })
    expect(onReload).toHaveBeenCalled()
  })

  it('reports a failed restore through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"无原版快照"}', { status: 404 })))
    const { container, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await act(async () => {
      fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('恢复'))!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('无原版快照') })
  })

  it('reports a restore rejection that is not an Error', async () => {
    stubFetchReject('裸恢复错误')
    const { container, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await act(async () => {
      fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('恢复'))!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸恢复错误') })
  })

  it('deletes a card and reloads', async () => {
    stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onReload } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await act(async () => {
      fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('删除'))!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
  })

  it('reports a failed delete through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"删除失败"}', { status: 500 })))
    const { container, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await act(async () => {
      fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('删除'))!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('删除失败') })
  })

  it('reports a delete rejection that is not an Error', async () => {
    stubFetchReject('裸删除错误')
    const { container, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await act(async () => {
      fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('删除'))!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸删除错误') })
  })
})

describe('import buttons', () => {
  it('opens the hidden file inputs', () => {
    stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab()
    const inputs = container.querySelectorAll('input[type="file"]')
    const clickFirst = vi.fn()
    const clickSecond = vi.fn()
    Object.defineProperty(inputs[0]!, 'click', { value: clickFirst, configurable: true })
    Object.defineProperty(inputs[1]!, 'click', { value: clickSecond, configurable: true })

    const buttons = container.querySelectorAll('button')
    fireEvent.click(buttons[0]!)
    expect(clickFirst).toHaveBeenCalled()
    fireEvent.click(buttons[1]!)
    expect(clickSecond).toHaveBeenCalled()
  })
})
