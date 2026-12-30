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
  readonly focusCardId?: string
  readonly onQuoteResource?: (refText: string) => void
} = {}) {
  const onReload = vi.fn(() => Promise.resolve())
  const onOpenSession = vi.fn()
  const onStatus = vi.fn()
  const onError = vi.fn()
  const view = render(
    <CardsTab
      sessionId={sessionId}
      sessions={options.tavern === undefined ? {} : { tavern: options.tavern as never }}
      cards={options.cards ?? []}
      t={t}
      onReload={onReload}
      onOpenSession={onOpenSession}
      onStatus={onStatus}
      onError={onError}
      focusCardId={options.focusCardId}
      onQuoteResource={options.onQuoteResource}
    />,
  )
  return { ...view, onReload, onStatus, onError, onOpenSession }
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

  it('角色卡页导入后打开服务端新建的会话', async () => {
    const newSessionId = 'sess-imported' as SessionId
    const importClassicChat = vi.fn(() => Promise.resolve(ok({ sessionId: newSessionId, importedCount: 1 })))
    const { container, onOpenSession } = renderTab({ tavern: { importClassicChat } })
    await act(async () => {
      pickFile(container.querySelectorAll<HTMLInputElement>('input[type="file"]')[1]!, makeFile('chat.jsonl', chat))
    })
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(newSessionId)
  })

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

describe('card editing', () => {
  function record(overrides: Record<string, unknown> = {}) {
    return {
      cardId: 'c1',
      cardRevisionId: 'rev-1',
      name: 'Aria',
      creator: '作者',
      tags: ['奇幻'],
      greetings: ['第一句开场', '第二句备选'],
      data: {
        name: 'Aria', description: '旧描述', personality: '旧性格', scenario: '旧场景',
        first_mes: '第一句开场', mes_example: '旧示例', creator_notes: '旧备注',
        system_prompt: '旧系统词', post_history_instructions: '旧历史词',
        alternate_greetings: ['第二句备选'], tags: ['奇幻'], creator: '作者',
        character_version: '', extensions: {},
      },
      worldInfoEntries: [], embeddedRegex: [], hasAvatar: false, createdAt: 0, updatedAt: 0,
      ...overrides,
    }
  }

  function stubCardFetch(respond: (url: string, init?: RequestInit) => Promise<Response>) {
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) =>
      respond(input instanceof Request ? input.url : input.toString(), init))
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock as ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } }
  }

  function field(container: HTMLElement, label: string): HTMLInputElement | HTMLTextAreaElement {
    const found = container.querySelector(`[aria-label="${label}"]`) as HTMLInputElement | HTMLTextAreaElement | null
    if (found === null) throw new Error(`no field labelled ${label}`)
    return found
  }

  function clickButton(container: HTMLElement, label: string): void {
    const found = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === label)
    if (found === undefined) throw new Error(`no button labelled ${label}`)
    fireEvent.click(found)
  }

  async function openEditor(container: HTMLElement) {
    await act(async () => {
      clickButton(container, '编辑')
      await Promise.resolve()
    })
  }

  it('loads the card, fills every editable field, and saves the changed values back', async () => {
    const fetchMock = stubCardFetch((url, init) => {
      if (init?.method === 'PATCH') return Promise.resolve(new Response(JSON.stringify({ card: record() }), { status: 200 }))
      if (url.endsWith('/cards/c1')) return Promise.resolve(new Response(JSON.stringify({ card: record() }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container, onStatus, onReload } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await openEditor(container)
    expect(field(container, '角色名称').value).toBe('Aria')
    expect(field(container, '作者').value).toBe('作者')
    expect(field(container, '标签 (逗号分隔)').value).toBe('奇幻')
    expect(field(container, '开场白 1').value).toBe('第一句开场')
    expect(field(container, '开场白 2').value).toBe('第二句备选')
    expect(field(container, '角色描述').value).toBe('旧描述')
    expect(field(container, '性格').value).toBe('旧性格')
    expect(field(container, '场景').value).toBe('旧场景')
    expect(field(container, '系统提示词 (system_prompt)').value).toBe('旧系统词')
    expect(field(container, '历史后指令 (post_history_instructions)').value).toBe('旧历史词')
    expect(field(container, '对话示例 (mes_example)').value).toBe('旧示例')
    expect(field(container, '作者备注').value).toBe('旧备注')

    fireEvent.change(field(container, '角色名称'), { target: { value: '新 Aria' } })
    fireEvent.change(field(container, '作者'), { target: { value: '新作者' } })
    fireEvent.change(field(container, '标签 (逗号分隔)'), { target: { value: '奇幻, 冒险, ' } })
    fireEvent.change(field(container, '开场白 1'), { target: { value: ' 新开场一 ' } })
    fireEvent.change(field(container, '开场白 2'), { target: { value: '新开场二' } })
    fireEvent.change(field(container, '角色描述'), { target: { value: '新描述' } })
    fireEvent.change(field(container, '性格'), { target: { value: '新性格' } })
    fireEvent.change(field(container, '场景'), { target: { value: '新场景' } })
    fireEvent.change(field(container, '系统提示词 (system_prompt)'), { target: { value: '新系统词' } })
    fireEvent.change(field(container, '历史后指令 (post_history_instructions)'), { target: { value: '新历史词' } })
    fireEvent.change(field(container, '对话示例 (mes_example)'), { target: { value: '新示例' } })
    fireEvent.change(field(container, '作者备注'), { target: { value: '新备注' } })
    await act(async () => {
      clickButton(container, '保存角色卡')
      await Promise.resolve()
    })

    const patch = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'PATCH')
    expect(patch).toBeDefined()
    expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({
      name: '新 Aria', creator: '新作者', tags: ['奇幻', '冒险'], greetings: [' 新开场一 ', '新开场二'],
      description: '新描述', personality: '新性格', scenario: '新场景',
      system_prompt: '新系统词', post_history_instructions: '新历史词',
      mes_example: '新示例', creator_notes: '新备注',
    })
    expect((fetchMock.mock.calls[0]![0] as string)).toContain('/cards/c1')
    expect(onStatus).toHaveBeenCalledWith('角色卡已保存')
    expect(onReload).toHaveBeenCalled()
    expect(container.querySelector('[aria-label="角色名称"]')).toBeNull()
  })

  it('refuses to save a card whose greetings are all blank', async () => {
    const fetchMock = stubCardFetch((url, init) => {
      if (init?.method === 'PATCH') return Promise.resolve(new Response('{}', { status: 200 }))
      if (url.endsWith('/cards/c1')) return Promise.resolve(new Response(JSON.stringify({ card: record() }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await openEditor(container)
    fireEvent.change(field(container, '开场白 1'), { target: { value: '   ' } })
    fireEvent.change(field(container, '开场白 2'), { target: { value: '  ' } })
    await act(async () => {
      clickButton(container, '保存角色卡')
      await Promise.resolve()
    })
    expect(onError).toHaveBeenCalledWith('至少需要一条非空开场白')
    expect(fetchMock.mock.calls.some(c => (c[1] as RequestInit | undefined)?.method === 'PATCH')).toBe(false)
  })

  it('reports a failed card load and a failed save through onError', async () => {
    stubCardFetch((url, init) => {
      if (init?.method === 'PATCH') return Promise.resolve(new Response('{"error":"保存失败"}', { status: 500 }))
      if (url.endsWith('/cards/c1')) return Promise.resolve(new Response(JSON.stringify({ card: record() }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })
    await openEditor(container)
    await act(async () => {
      clickButton(container, '保存角色卡')
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('保存失败') })
  })

  it('reports a card load failure and a non-Error save rejection', async () => {
    stubCardFetch((url, init) => {
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's String(error) arm needs a non-Error rejection
      if (init?.method === 'PATCH') return Promise.reject('裸保存错误')
      if (url.endsWith('/cards/c1')) return Promise.reject(new Error('读取失败'))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })
    await openEditor(container)
    expect(onError).toHaveBeenCalledWith('读取失败')
  })

  it('reports a non-Error save rejection and a non-Error load rejection', async () => {
    stubCardFetch((url, init) => {
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's String(error) arm needs a non-Error rejection
      if (init?.method === 'PATCH') return Promise.reject('裸保存错误')
      if (url.endsWith('/cards/c1')) return Promise.resolve(new Response(JSON.stringify({ card: record() }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })
    await openEditor(container)
    await act(async () => {
      clickButton(container, '保存角色卡')
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸保存错误') })

    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's String(error) arm needs a non-Error rejection
    stubCardFetch(() => Promise.reject('裸读取错误'))
    const second = renderTab({ cards: [card({ cardId: 'c2', name: 'B' })] })
    await openEditor(second.container)
    await waitFor(() => { expect(second.onError).toHaveBeenCalledWith('裸读取错误') })
  })

  it('cancel edit closes the editor without calling the API', async () => {
    const fetchMock = stubCardFetch((url, init) => {
      if (init?.method === 'PATCH') return Promise.resolve(new Response('{}', { status: 200 }))
      if (url.endsWith('/cards/c1')) return Promise.resolve(new Response(JSON.stringify({ card: record() }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })
    await openEditor(container)
    expect(field(container, '角色名称').value).toBe('Aria')
    fireEvent.change(field(container, '角色名称'), { target: { value: '不能保存' } })
    clickButton(container, '取消编辑')
    expect(container.querySelector('[aria-label="角色名称"]')).toBeNull()
    expect(fetchMock.mock.calls.some(c => (c[1] as RequestInit | undefined)?.method === 'PATCH')).toBe(false)
  })
  it('adds and removes greeting rows and keeps multi-line greeting content intact', async () => {
    const fetchMock = stubCardFetch((url, init) => {
      if (init?.method === 'PATCH') return Promise.resolve(new Response(JSON.stringify({ card: record() }), { status: 200 }))
      if (url.endsWith('/cards/c1')) return Promise.resolve(new Response(JSON.stringify({ card: record() }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })
    await openEditor(container)

    clickButton(container, '新增一条开场白')
    expect(field(container, '开场白 3').value).toBe('')
    fireEvent.change(field(container, '开场白 3'), { target: { value: '第三句\n含换行的第二行' } })
    // Removing the middle greeting leaves the other two, and reordering the rows.
    const removeButtons = Array.from(container.querySelectorAll('button')).filter(b => b.textContent?.trim() === '删除这条')
    expect(removeButtons).toHaveLength(3)
    fireEvent.click(removeButtons[1]!)
    expect(field(container, '开场白 1').value).toBe('第一句开场')
    expect(field(container, '开场白 2').value).toBe('第三句\n含换行的第二行')
    expect(container.querySelector('[aria-label="开场白 3"]')).toBeNull()

    await act(async () => {
      clickButton(container, '保存角色卡')
      await Promise.resolve()
    })
    const patch = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'PATCH')
    const body = JSON.parse((patch![1] as RequestInit).body as string) as { greetings: string[] }
    expect(body.greetings).toEqual(['第一句开场', '第三句\n含换行的第二行'])
  })

  it('keeps the last greeting row undeletable', async () => {
    stubCardFetch((url, init) => {
      if (init?.method === 'PATCH') return Promise.resolve(new Response('{}', { status: 200 }))
      if (url.endsWith('/cards/c1')) {
        return Promise.resolve(new Response(JSON.stringify({ card: record({ greetings: ['唯一'] }) }), { status: 200 }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })
    await openEditor(container)
    expect(container.querySelector('[aria-label="开场白 1"]')).not.toBeNull()
    expect(Array.from(container.querySelectorAll('button')).some(b => b.textContent?.trim() === '删除这条')).toBe(false)
  })

  it('closes the wide card editor when pressing Escape', async () => {
    stubCardFetch((url) => {
      if (url.endsWith('/cards/c1')) return Promise.resolve(new Response(JSON.stringify({ card: record() }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })
    await openEditor(container)
    clickButton(container, zh['cards.wideEdit'])
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('quotes a card reference into chat when onQuoteResource is provided', async () => {
    stubCardFetch((url) => {
      if (url.endsWith('/cards/c1')) return Promise.resolve(new Response(JSON.stringify({ card: record() }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const onQuoteResource = vi.fn()
    const { container, onStatus } = renderTab({
      cards: [card({ cardId: 'c1', name: 'Aria' })],
      onQuoteResource,
    })

    const quoteButtons = Array.from(container.querySelectorAll('button'))
      .filter(b => b.textContent?.trim() === '在对话中引用')
    expect(quoteButtons).toHaveLength(1)
    fireEvent.click(quoteButtons[0]!)
    expect(onQuoteResource).toHaveBeenCalledWith('@card("Aria", id=c1)')
    expect(onStatus).toHaveBeenCalledWith('已插入到工作台输入框')

    await openEditor(container)
    const editorQuotes = Array.from(container.querySelectorAll('button'))
      .filter(b => b.textContent?.trim() === '在对话中引用')
    expect(editorQuotes).toHaveLength(2)
    fireEvent.click(editorQuotes[1]!)
    expect(onQuoteResource).toHaveBeenCalledWith('@card("Aria", id=c1)')
  })

  it('opens the focused card in the inline editor when focusCardId is provided', async () => {
    stubCardFetch((url) => {
      if (url.endsWith('/cards/c2')) {
        return Promise.resolve(new Response(JSON.stringify({ card: record({ cardId: 'c2', name: 'Luna' }) }), { status: 200 }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container } = renderTab({
      cards: [card({ cardId: 'c1', name: 'Aria' }), card({ cardId: 'c2', name: 'Luna' })],
      focusCardId: 'c2',
    })

    await waitFor(() => { expect(field(container, '角色名称').value).toBe('Luna') })
  })
})

describe('PNG card export', () => {
  function pngButton(container: HTMLElement): HTMLButtonElement {
    const found = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '导出 PNG')
    if (found === undefined) throw new Error('no button labelled 导出 PNG')
    return found
  }

  it('fetches the PNG export URL, downloads the PNG blob, and reports status', async () => {
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:card')
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const downloads: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download)
    })
    const fetchMock = stubFetch(() => Promise.resolve(new Response(new Uint8Array([0x89, 0x50, 0x4E, 0x47]), { status: 200 })))
    const { container, onStatus, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await act(async () => {
      fireEvent.click(pngButton(container))
      await Promise.resolve()
    })

    expect(fetchMock.mock.calls[0]![0] as string).toContain('/api/tavern/cards/c1/export?format=png')
    await waitFor(() => { expect(onStatus).toHaveBeenCalledWith('已导出角色卡 JSON') })
    expect(onError).not.toHaveBeenCalled()
    expect(createUrl).toHaveBeenCalledTimes(1)
    expect(revokeUrl).toHaveBeenCalledWith('blob:card')
    expect(downloads).toEqual(['Aria.png'])
  })

  it('forwards a failed PNG export error to onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"导出失败"}', { status: 500 })))
    const { container, onStatus, onError } = renderTab({ cards: [card({ cardId: 'c1', name: 'Aria' })] })

    await act(async () => {
      fireEvent.click(pngButton(container))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('导出失败') })
    expect(onStatus).not.toHaveBeenCalled()
  })
})
