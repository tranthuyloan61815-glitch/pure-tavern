// @vitest-environment jsdom
/**
 * The studio's world-book and regex tab: the entry save that appends to a named
 * book, the regex rule save, the live preview the browser-side regex engine
 * produces, and the two remove actions.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  TavernRegexRule,
  TavernWorldInfoBook,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { WorldRegexTab } from '../src/client/studio/WorldRegexTab.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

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

/** One stored world book with one entry. */
function book(overrides: Partial<TavernWorldInfoBook> & Pick<TavernWorldInfoBook, 'id' | 'name'>): TavernWorldInfoBook {
  return {
    enabled: true,
    entries: [{
      id: 'e1', comment: '旧词条', keys: ['旧'], secondaryKeys: [], content: '旧内容',
      enabled: true, constant: false, selective: false, selectiveLogic: 0,
      order: 100, depth: 4, position: 'before_char', role: 'system', probability: 100,
    }],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

/** One stored regex rule. */
function rule(overrides: Partial<TavernRegexRule> & Pick<TavernRegexRule, 'id' | 'scriptName'>): TavernRegexRule {
  return {
    findRegex: '/x/', replaceString: 'y', trimStrings: [], placement: [1, 2],
    disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: true,
    ...overrides,
  }
}

/** Render the tab with recording callbacks. */
function renderTab(options: {
  readonly worldBooks?: readonly TavernWorldInfoBook[]
  readonly regexRules?: readonly TavernRegexRule[]
} = {}) {
  const onReload = vi.fn(() => Promise.resolve())
  const onStatus = vi.fn()
  const onError = vi.fn()
  const view = render(
    <WorldRegexTab
      worldBooks={options.worldBooks ?? []}
      regexRules={options.regexRules ?? []}
      t={t}
      onReload={onReload}
      onStatus={onStatus}
      onError={onError}
    />,
  )
  return { ...view, onReload, onStatus, onError }
}

/** The button whose text contains a label. */
function buttonWith(container: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(label))
  if (found === undefined) throw new Error(`no button containing ${label}`)
  return found
}

/** The input whose aria-label matches. */
function inputWith(container: HTMLElement, label: string): HTMLInputElement {
  const found = container.querySelector(`input[aria-label="${label}"]`)
  if (found === null) throw new Error(`no input labelled ${label}`)
  return found as HTMLInputElement
}

describe('world book entry save', () => {
  it('creates a book with a keyword entry when no book matches', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const { container, onStatus, onReload } = renderTab()

    fireEvent.change(inputWith(container, '世界书名称'), { target: { value: '新书' } })
    fireEvent.change(inputWith(container, '触发关键词 (逗号分隔)'), { target: { value: ' 钥匙 , 钟楼 , ' } })
    fireEvent.change(container.querySelector('textarea')!, { target: { value: '词条正文' } })

    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      id?: string
      name: string
      enabled: boolean
      entries: { comment: string; keys: string[]; constant: boolean; content: string }[]
    }
    expect(body.id).toBeUndefined()
    expect(body.name).toBe('新书')
    expect(body.enabled).toBe(true)
    expect(body.entries).toHaveLength(1)
    expect(body.entries[0]!.keys).toEqual(['钥匙', '钟楼'])
    expect(body.entries[0]!.comment).toBe('钥匙')
    expect(body.entries[0]!.constant).toBe(false)
    expect(body.entries[0]!.content).toBe('词条正文')
    expect(onStatus).toHaveBeenCalledWith('世界书已保存')
    expect(onReload).toHaveBeenCalled()
    // The form clears after a successful save.
    expect(inputWith(container, '触发关键词 (逗号分隔)').value).toBe('')
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
  })

  it('appends to an existing book of the same name and marks a keyless entry constant', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const { container } = renderTab({ worldBooks: [book({ id: 'b1', name: '全局世界书' })] })

    fireEvent.change(inputWith(container, '触发关键词 (逗号分隔)'), { target: { value: '  ' } })
    fireEvent.change(container.querySelector('textarea')!, { target: { value: '常驻词条' } })

    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      id?: string
      enabled?: boolean
      entries: { comment: string; keys: string[]; constant: boolean }[]
    }
    expect(body.id).toBe('b1')
    // Appending to an existing book keeps its enabled flag.
    expect(body.enabled).toBe(true)
    // The existing entry is kept and the new one appended.
    expect(body.entries).toHaveLength(2)
    expect(body.entries[1]!.keys).toEqual([])
    expect(body.entries[1]!.constant).toBe(true)
    expect(body.entries[1]!.comment).toBe('词条')
  })

  it('appending to a disabled existing book keeps it disabled', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const { container } = renderTab({ worldBooks: [book({ id: 'b1', name: '停用书', enabled: false })] })

    fireEvent.change(inputWith(container, '世界书名称'), { target: { value: '停用书' } })
    fireEvent.change(inputWith(container, '触发关键词 (逗号分隔)'), { target: { value: '钥匙' } })
    fireEvent.change(container.querySelector('textarea')!, { target: { value: '新词条' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      id?: string
      enabled?: boolean
      entries: unknown[]
    }
    expect(body.id).toBe('b1')
    expect(body.enabled).toBe(false)
    expect(body.entries).toHaveLength(2)
  })

  it('falls back to the default book name when the field is blank', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const { container } = renderTab()

    fireEvent.change(inputWith(container, '世界书名称'), { target: { value: '   ' } })
    fireEvent.change(container.querySelector('textarea')!, { target: { value: '正文' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { name: string }
    expect(body.name).toBe('全局世界书')
  })

  it('refuses a blank entry without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onStatus } = renderTab()

    fireEvent.change(container.querySelector('textarea')!, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onStatus).not.toHaveBeenCalled()
  })

  it('reports a failed save through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"世界书写入失败"}', { status: 500 })))
    const { container, onError } = renderTab()

    fireEvent.change(container.querySelector('textarea')!, { target: { value: '正文' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('世界书写入失败') })
  })

  it('reports a save rejection that is not an Error', async () => {
    stubFetchReject('裸世界书错误')
    const { container, onError } = renderTab()

    fireEvent.change(container.querySelector('textarea')!, { target: { value: '正文' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸世界书错误') })
  })
})

describe('world book list', () => {
  it('shows the enabled state of each book and toggles it without resending entries', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{"id":"b1"}}', { status: 200 })))
    const { container, onReload } = renderTab({
      worldBooks: [
        book({ id: 'b1', name: '启用的书', enabled: true }),
        book({ id: 'b2', name: '停用的书', enabled: false }),
      ],
    })
    const boxes = [...container.querySelectorAll('input[aria-label="启用"]')] as HTMLInputElement[]
    expect(boxes).toHaveLength(2)
    expect(boxes[0]!.checked).toBe(true)
    expect(boxes[1]!.checked).toBe(false)

    await act(async () => {
      fireEvent.click(boxes[1]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('POST')
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<string, unknown>
    expect(body).toEqual({ id: 'b2', name: '停用的书', enabled: true })

    await act(async () => {
      fireEvent.click(boxes[0]!)
      await Promise.resolve()
    })
    const second = JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string) as Record<string, unknown>
    expect(second).toEqual({ id: 'b1', name: '启用的书', enabled: false })
  })

  it('reports a failed toggle through onError and does not reload', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"开关失败"}', { status: 500 })))
    const { container, onError, onReload } = renderTab({ worldBooks: [book({ id: 'b1', name: '第一本', enabled: false })] })

    await act(async () => {
      fireEvent.click(container.querySelector('input[aria-label="启用"]')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('开关失败') })
    expect(onReload).not.toHaveBeenCalled()
  })

  it('reports a toggle rejection that is not an Error', async () => {
    stubFetchReject('裸开关错误')
    const { container, onError } = renderTab({ worldBooks: [book({ id: 'b1', name: '第一本', enabled: false })] })

    await act(async () => {
      fireEvent.click(container.querySelector('input[aria-label="启用"]')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸开关错误') })
  })

  it('lists each book with its entry count and removes one', async () => {
    stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onReload } = renderTab({
      worldBooks: [book({ id: 'b1', name: '第一本' }), book({ id: 'b2', name: '第二本' })],
    })
    expect(container.textContent).toContain('第一本')
    expect(container.textContent).toContain('1 条目')

    await act(async () => {
      fireEvent.click(container.querySelectorAll('[aria-label="移除"]')[0]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
  })

  it('reports a failed remove through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"移除失败"}', { status: 500 })))
    const { container, onError } = renderTab({ worldBooks: [book({ id: 'b1', name: '第一本' })] })

    await act(async () => {
      fireEvent.click(container.querySelector('[aria-label="移除"]')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('移除失败') })
  })

  it('reports a remove rejection that is not an Error', async () => {
    stubFetchReject('裸移除错误')
    const { container, onError } = renderTab({ worldBooks: [book({ id: 'b1', name: '第一本' })] })

    await act(async () => {
      fireEvent.click(container.querySelector('[aria-label="移除"]')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸移除错误') })
  })
})

describe('regex rule save', () => {
  it('saves a rule with its fixed defaults and clears the form', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"rule":{}}', { status: 200 })))
    const { container, onStatus, onReload } = renderTab()

    fireEvent.change(inputWith(container, '规则名称'), { target: { value: '  状态栏  ' } })
    fireEvent.change(inputWith(container, '查找正则 (/pattern/flags)'), { target: { value: '  /x/  ' } })
    fireEvent.change(inputWith(container, '替换文本'), { target: { value: 'y' } })

    await act(async () => {
      fireEvent.click(buttonWith(container, '保存正则规则'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      scriptName: string
      findRegex: string
      replaceString: string
      placement: number[]
      runOnEdit: boolean
    }
    expect(body.scriptName).toBe('状态栏')
    expect(body.findRegex).toBe('/x/')
    expect(body.replaceString).toBe('y')
    expect(body.placement).toEqual([1, 2])
    expect(body.runOnEdit).toBe(true)
    expect(onStatus).toHaveBeenCalledWith('正则规则已保存')
    expect(onReload).toHaveBeenCalled()
    expect(inputWith(container, '规则名称').value).toBe('')
    expect(inputWith(container, '查找正则 (/pattern/flags)').value).toBe('')
    expect(inputWith(container, '替换文本').value).toBe('')
  })

  it('falls back to the default rule name when the field is blank', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"rule":{}}', { status: 200 })))
    const { container } = renderTab()

    fireEvent.change(inputWith(container, '查找正则 (/pattern/flags)'), { target: { value: '/x/' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存正则规则'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { scriptName: string }
    expect(body.scriptName).toBe('正则规则')
  })

  it('refuses a blank pattern without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onStatus } = renderTab()

    fireEvent.change(inputWith(container, '查找正则 (/pattern/flags)'), { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存正则规则'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onStatus).not.toHaveBeenCalled()
  })

  it('reports a failed rule save through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"规则写入失败"}', { status: 500 })))
    const { container, onError } = renderTab()

    fireEvent.change(inputWith(container, '查找正则 (/pattern/flags)'), { target: { value: '/x/' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存正则规则'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('规则写入失败') })
  })

  it('reports a rule rejection that is not an Error', async () => {
    stubFetchReject('裸规则错误')
    const { container, onError } = renderTab()

    fireEvent.change(inputWith(container, '查找正则 (/pattern/flags)'), { target: { value: '/x/' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存正则规则'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸规则错误') })
  })
})

describe('regex preview', () => {
  it('shows no preview line until a test input is typed', () => {
    const { container } = renderTab({ regexRules: [rule({ id: 'r1', scriptName: '规则' })] })
    expect(container.textContent).not.toContain('预览:')
  })

  it('applies the stored rules to the typed input', () => {
    const { container } = renderTab({
      regexRules: [rule({ id: 'r1', scriptName: '规则', findRegex: '/cat/gi', replaceString: 'dog' })],
    })
    fireEvent.change(inputWith(container, '输入待测文本实时预览替换效果'), { target: { value: 'a Cat here' } })
    expect(container.textContent).toContain('预览: a dog here')
  })

  it('lists each rule and removes one', async () => {
    stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onReload } = renderTab({
      regexRules: [rule({ id: 'r1', scriptName: '第一条' }), rule({ id: 'r2', scriptName: '第二条' })],
    })
    expect(container.textContent).toContain('第一条')
    expect(container.textContent).toContain('/x/ → y')

    await act(async () => {
      fireEvent.click(container.querySelectorAll('[aria-label="移除"]')[0]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
  })

  it('reports a failed rule remove through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"规则移除失败"}', { status: 500 })))
    const { container, onError } = renderTab({ regexRules: [rule({ id: 'r1', scriptName: '规则' })] })

    await act(async () => {
      fireEvent.click(container.querySelector('[aria-label="移除"]')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('规则移除失败') })
  })

  it('reports a rule remove rejection that is not an Error', async () => {
    stubFetchReject('裸规则移除错误')
    const { container, onError } = renderTab({ regexRules: [rule({ id: 'r1', scriptName: '规则' })] })

    await act(async () => {
      fireEvent.click(container.querySelector('[aria-label="移除"]')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸规则移除错误') })
  })
})
