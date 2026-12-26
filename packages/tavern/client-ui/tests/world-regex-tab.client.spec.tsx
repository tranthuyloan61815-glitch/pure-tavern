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
import { WorldRegexTab, parseImportedWorldEntries } from '../src/client/studio/WorldRegexTab.tsx'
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

describe('world entry fields, edit and delete', () => {
  it('saves the entry fields the form now holds', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const { container } = renderTab()

    fireEvent.change(inputWith(container, '世界书名称'), { target: { value: '新书' } })
    fireEvent.change(inputWith(container, '词条备注'), { target: { value: ' 守门人 ' } })
    fireEvent.change(inputWith(container, '触发关键词 (逗号分隔)'), { target: { value: '钥匙, 门' } })
    fireEvent.change(inputWith(container, '次要关键词 (逗号分隔)'), { target: { value: '钟楼, 夜' } })
    fireEvent.change(container.querySelector('textarea[aria-label="词条内容 (支持 [initvar] 初始化变量)"]')!, { target: { value: '词条正文' } })
    fireEvent.click(inputWith(container, '启用词条'))
    fireEvent.click(inputWith(container, '选择性匹配'))
    fireEvent.change(inputWith(container, '顺序'), { target: { value: '42' } })
    fireEvent.change(inputWith(container, '深度'), { target: { value: '6' } })
    fireEvent.change(inputWith(container, '概率 %'), { target: { value: '75' } })
    fireEvent.change(container.querySelector('select[aria-label="注入位置"]')!, { target: { value: 'at_depth' } })
    fireEvent.change(container.querySelector('select[aria-label="角色"]')!, { target: { value: 'assistant' } })
    fireEvent.click(inputWith(container, '区分大小写'))
    fireEvent.click(inputWith(container, '整词匹配'))
    fireEvent.click(inputWith(container, '禁止递归'))
    fireEvent.click(inputWith(container, '不参与递归'))

    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      entries: Record<string, unknown>[]
    }
    expect(body.entries).toHaveLength(1)
    expect(body.entries[0]).toMatchObject({
      comment: '守门人', keys: ['钥匙', '门'], secondaryKeys: ['钟楼', '夜'], content: '词条正文',
      enabled: false, constant: false, selective: true, order: 42, depth: 6, probability: 75,
      position: 'at_depth', role: 'assistant', caseSensitive: true, matchWholeWords: true,
      preventRecursion: true, excludeRecursion: true,
    })
  })

  it('falls back to default numbers for unusable numeric fields', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const { container } = renderTab()

    fireEvent.change(inputWith(container, '触发关键词 (逗号分隔)'), { target: { value: '钥匙' } })
    fireEvent.change(container.querySelector('textarea[aria-label="词条内容 (支持 [initvar] 初始化变量)"]')!, { target: { value: '正文' } })
    fireEvent.change(inputWith(container, '顺序'), { target: { value: 'abc' } })
    fireEvent.change(inputWith(container, '深度'), { target: { value: ' ' } })
    fireEvent.change(inputWith(container, '概率 %'), { target: { value: 'x' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      entries: Record<string, unknown>[]
    }
    expect(body.entries[0]).toMatchObject({ order: 100, depth: 4, probability: 100 })
  })

  it('expands a book entries, edits one keeping its stored fields, and saves the whole book', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const stored = book({
      id: 'b1', name: '旧书', enabled: false,
      entries: [{
        id: 'e1', comment: '旧词条', keys: ['旧'], secondaryKeys: [], content: '旧内容',
        enabled: true, constant: false, selective: false, selectiveLogic: 2,
        order: 100, depth: 4, position: 'before_char', role: 'system', probability: 100,
        sticky: 5, cooldown: 3, scanDepth: 2,
      }],
    })
    const { container, onReload, onStatus } = renderTab({ worldBooks: [stored] })

    fireEvent.click(buttonWith(container, '词条列表'))
    expect(container.textContent).toContain('旧词条')
    fireEvent.click(buttonWith(container, '编辑词条'))
    expect(inputWith(container, '词条备注').value).toBe('旧词条')
    expect(inputWith(container, '触发关键词 (逗号分隔)').value).toBe('旧')
    expect((container.querySelector('textarea[aria-label="词条内容 (支持 [initvar] 初始化变量)"]') as HTMLTextAreaElement).value).toBe('旧内容')

    fireEvent.change(container.querySelector('textarea[aria-label="词条内容 (支持 [initvar] 初始化变量)"]')!, { target: { value: '新内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '更新词条'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      id: string
      name: string
      enabled: boolean
      entries: Record<string, unknown>[]
    }
    expect(body.id).toBe('b1')
    expect(body.name).toBe('旧书')
    expect(body.enabled).toBe(false)
    expect(body.entries).toHaveLength(1)
    expect(body.entries[0]).toMatchObject({
      id: 'e1', comment: '旧词条', content: '新内容', selectiveLogic: 2, sticky: 5, cooldown: 3, scanDepth: 2,
    })
    expect(onStatus).toHaveBeenCalledWith('世界书已保存')
    expect(onReload).toHaveBeenCalled()
    // The edit ends and the form clears.
    expect(inputWith(container, '词条备注').value).toBe('')
  })

  it('cancels a world entry edit without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab({ worldBooks: [book({ id: 'b1', name: '旧书' })] })

    fireEvent.click(buttonWith(container, '词条列表'))
    fireEvent.click(buttonWith(container, '编辑词条'))
    fireEvent.click(buttonWith(container, '取消编辑'))
    expect(inputWith(container, '词条备注').value).toBe('')
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses an update whose book or entry vanished from the list', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const stored = book({ id: 'b1', name: '旧书' })
    const { container, rerender, onReload, onError } = renderTab({ worldBooks: [stored] })

    fireEvent.click(buttonWith(container, '词条列表'))
    fireEvent.click(buttonWith(container, '编辑词条'))
    rerender(
      <WorldRegexTab worldBooks={[]} regexRules={[]} t={t} onReload={onReload} onStatus={vi.fn()} onError={onError} />,
    )
    await act(async () => {
      fireEvent.click(buttonWith(container, '更新词条'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses an update with blank content', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab({ worldBooks: [book({ id: 'b1', name: '旧书' })] })

    fireEvent.click(buttonWith(container, '词条列表'))
    fireEvent.click(buttonWith(container, '编辑词条'))
    fireEvent.change(container.querySelector('textarea[aria-label="词条内容 (支持 [initvar] 初始化变量)"]')!, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '更新词条'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a failed entry update through onError', async () => {
    stubFetchReject('裸更新错误')
    const { container, onError } = renderTab({ worldBooks: [book({ id: 'b1', name: '旧书' })] })

    fireEvent.click(buttonWith(container, '词条列表'))
    fireEvent.click(buttonWith(container, '编辑词条'))
    fireEvent.change(container.querySelector('textarea[aria-label="词条内容 (支持 [initvar] 初始化变量)"]')!, { target: { value: '新内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '更新词条'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸更新错误') })
  })

  it('reports a 500 entry update through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"更新被拒绝"}', { status: 500 })))
    const { container, onError } = renderTab({ worldBooks: [book({ id: 'b1', name: '旧书' })] })

    fireEvent.click(buttonWith(container, '词条列表'))
    fireEvent.click(buttonWith(container, '编辑词条'))
    fireEvent.change(container.querySelector('textarea[aria-label="词条内容 (支持 [initvar] 初始化变量)"]')!, { target: { value: '新内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '更新词条'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('更新被拒绝') })
  })

  it('keeps sibling entries untouched when one is edited', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const stored = book({
      id: 'b1', name: '旧书',
      entries: [
        { id: 'e1', comment: '第一条', keys: ['a'], secondaryKeys: [], content: '一', enabled: true, constant: false, selective: false, selectiveLogic: 0, order: 1, depth: 1, position: 'before_char', role: 'system', probability: 100 },
        { id: 'e2', comment: '第二条', keys: ['b'], secondaryKeys: [], content: '二', enabled: true, constant: false, selective: false, selectiveLogic: 0, order: 2, depth: 1, position: 'before_char', role: 'system', probability: 100 },
      ],
    })
    const { container } = renderTab({ worldBooks: [stored] })

    fireEvent.click(buttonWith(container, '词条列表'))
    const editButtons = [...container.querySelectorAll('button')].filter(b => b.textContent?.includes('编辑词条'))
    fireEvent.click(editButtons[0]!)
    fireEvent.change(container.querySelector('textarea[aria-label="词条内容 (支持 [initvar] 初始化变量)"]')!, { target: { value: '改过的一' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '更新词条'))
      await Promise.resolve()
    })
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { entries: { id: string; content: string }[] }
    expect(body.entries.map(e => e.id)).toEqual(['e1', 'e2'])
    expect(body.entries[0]!.content).toBe('改过的一')
    expect(body.entries[1]!.content).toBe('二')
  })

  it('deleting the entry being edited also resets the form', async () => {
    stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const { container } = renderTab({ worldBooks: [book({ id: 'b1', name: '旧书' })] })

    fireEvent.click(buttonWith(container, '词条列表'))
    fireEvent.click(buttonWith(container, '编辑词条'))
    expect(inputWith(container, '词条备注').value).toBe('旧词条')
    await act(async () => {
      fireEvent.click(buttonWith(container, '删除词条'))
      await Promise.resolve()
    })
    expect(inputWith(container, '词条备注').value).toBe('')
    expect(buttonWith(container, '添加并保存词条')).toBeTruthy()
  })

  it('toggles constant and changes role to user and back to system', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const { container } = renderTab()

    fireEvent.change(inputWith(container, '触发关键词 (逗号分隔)'), { target: { value: '钥匙' } })
    fireEvent.change(container.querySelector('textarea[aria-label="词条内容 (支持 [initvar] 初始化变量)"]')!, { target: { value: '正文' } })
    // Keys are present so the auto constant flag is false; the click sets it explicitly true.
    fireEvent.click(inputWith(container, '常驻 (无需关键词)'))
    fireEvent.change(container.querySelector('select[aria-label="角色"]')!, { target: { value: 'user' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })
    const first = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      entries: { constant: boolean; role: string }[]
    }
    expect(first.entries[0]).toMatchObject({ constant: true, role: 'user' })

    fireEvent.change(inputWith(container, '触发关键词 (逗号分隔)'), { target: { value: '门' } })
    fireEvent.change(container.querySelector('textarea[aria-label="词条内容 (支持 [initvar] 初始化变量)"]')!, { target: { value: '正文2' } })
    fireEvent.change(container.querySelector('select[aria-label="角色"]')!, { target: { value: 'system' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加并保存词条'))
      await Promise.resolve()
    })
    const second = JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string) as { entries: { role: string }[] }
    expect(second.entries[0]!.role).toBe('system')
  })

  it('deletes one entry keeping the book and its enabled flag', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const stored = book({
      id: 'b1', name: '旧书', enabled: false,
      entries: [
        { id: 'e1', comment: '第一条', keys: ['a'], secondaryKeys: [], content: '一', enabled: true, constant: false, selective: false, selectiveLogic: 0, order: 1, depth: 1, position: 'before_char', role: 'system', probability: 100 },
        { id: 'e2', comment: '第二条', keys: ['b'], secondaryKeys: [], content: '二', enabled: true, constant: false, selective: false, selectiveLogic: 0, order: 2, depth: 1, position: 'before_char', role: 'system', probability: 100 },
      ],
    })
    const { container, onReload } = renderTab({ worldBooks: [stored] })

    fireEvent.click(buttonWith(container, '词条列表'))
    const deleteBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('删除词条'))!
    await act(async () => {
      fireEvent.click(deleteBtn)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      id: string
      name: string
      enabled: boolean
      entries: { id: string }[]
    }
    expect(body.id).toBe('b1')
    expect(body.enabled).toBe(false)
    expect(body.entries.map(e => e.id)).toEqual(['e2'])
  })

  it('reports a failed entry delete through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"删词条失败"}', { status: 500 })))
    const { container, onError } = renderTab({ worldBooks: [book({ id: 'b1', name: '旧书' })] })

    fireEvent.click(buttonWith(container, '词条列表'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '删除词条'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('删词条失败') })
  })

  it('reports a non-Error entry delete rejection through onError', async () => {
    stubFetchReject('裸删词条错误')
    const { container, onError } = renderTab({ worldBooks: [book({ id: 'b1', name: '旧书' })] })

    fireEvent.click(buttonWith(container, '词条列表'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '删除词条'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸删词条错误') })
  })

  it('collapses an expanded book', () => {
    const { container } = renderTab({ worldBooks: [book({ id: 'b1', name: '旧书' })] })
    fireEvent.click(buttonWith(container, '词条列表'))
    expect(container.textContent).toContain('编辑词条')
    fireEvent.click(buttonWith(container, '收起'))
    expect(container.textContent).not.toContain('编辑词条')
  })
})

describe('regex rule edit and placement fields', () => {
  it('fills the rule form from a rule and updates it by id keeping placement values the form hides', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"rule":{}}', { status: 200 })))
    const stored = rule({
      id: 'r1', scriptName: '旧规则', findRegex: '/cat/g', replaceString: 'dog',
      placement: [1, 2, 5], markdownOnly: true, promptOnly: false, runOnEdit: true, disabled: false,
    })
    const { container, onReload, onStatus } = renderTab({ regexRules: [stored] })

    fireEvent.click(buttonWith(container, '编辑规则'))
    expect(inputWith(container, '规则名称').value).toBe('旧规则')
    expect(inputWith(container, '查找正则 (/pattern/flags)').value).toBe('/cat/g')
    expect(inputWith(container, '替换文本').value).toBe('dog')
    expect(inputWith(container, '用户输入').checked).toBe(true)
    expect(inputWith(container, 'AI 输出').checked).toBe(true)
    expect(inputWith(container, '提示词组装阶段').checked).toBe(false)
    expect(inputWith(container, '仅显示侧').checked).toBe(true)

    fireEvent.click(inputWith(container, '用户输入'))
    fireEvent.click(inputWith(container, '提示词组装阶段'))
    fireEvent.click(inputWith(container, '仅提示词侧'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '更新正则规则'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<string, unknown>
    expect(body).toMatchObject({
      id: 'r1', scriptName: '旧规则', findRegex: '/cat/g', replaceString: 'dog',
      placement: [2, 5, 100], markdownOnly: true, promptOnly: true, runOnEdit: true, disabled: false,
    })
    expect(onStatus).toHaveBeenCalledWith('正则规则已保存')
    expect(onReload).toHaveBeenCalled()
    // Edit mode ends: the button goes back to adding and the form clears.
    expect(inputWith(container, '规则名称').value).toBe('')
    expect(buttonWith(container, '保存正则规则')).toBeTruthy()
  })

  it('cancels a rule edit without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab({ regexRules: [rule({ id: 'r1', scriptName: '旧规则' })] })

    fireEvent.click(buttonWith(container, '编辑规则'))
    fireEvent.click(buttonWith(container, '取消编辑'))
    expect(inputWith(container, '规则名称').value).toBe('')
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存正则规则'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('falls back to the default placement when every placement box is cleared', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"rule":{}}', { status: 200 })))
    const { container } = renderTab()

    fireEvent.change(inputWith(container, '查找正则 (/pattern/flags)'), { target: { value: '/x/' } })
    fireEvent.click(inputWith(container, '用户输入'))
    fireEvent.click(inputWith(container, 'AI 输出'))
    fireEvent.click(inputWith(container, '仅显示侧'))
    fireEvent.click(inputWith(container, '编辑时运行'))
    fireEvent.click(inputWith(container, '停用'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存正则规则'))
      await Promise.resolve()
    })
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<string, unknown>
    expect(body).toMatchObject({ placement: [1, 2], disabled: true, runOnEdit: false, markdownOnly: true, promptOnly: false })
  })

  it('reports a failed rule update through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"规则更新失败"}', { status: 500 })))
    const { container, onError } = renderTab({ regexRules: [rule({ id: 'r1', scriptName: '旧规则' })] })

    fireEvent.click(buttonWith(container, '编辑规则'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '更新正则规则'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('规则更新失败') })
  })
})

describe('imported worldbook mapping and overwrite safety', () => {
  it('maps SillyTavern numeric positions, string roles and duplicate ids safely', () => {
    const entries = parseImportedWorldEntries({
      entries: {
        0: { uid: 10, key: ['a'], content: 'before char', position: 0, role: 0, disable: false },
        1: { uid: 11, key: ['b'], content: 'after char', position: 1, role: 1 },
        2: { uid: 12, key: ['c'], content: 'before an', position: 2, role: 2 },
        3: { id: 'dup', key: ['d'], content: 'after an', position: 3 },
        4: { id: 'dup', key: ['e'], content: 'at depth', position: '4' },
        5: { id: 'keep-me', key: ['f'], content: 'kept', position: 'at_depth' },
        6: { key: ['g'], content: 'unknown pos', position: 99 },
      },
    }, 'Entry')
    expect(entries.map(e => e.position)).toEqual([
      'before_char', 'after_char', 'before_an', 'after_an', 'at_depth', 'at_depth', 'before_char',
    ])
    expect(entries.map(e => e.role)).toEqual(['system', 'user', 'assistant', 'system', 'system', 'system', 'system'])
    expect(new Set(entries.map(e => e.id)).size).toBe(entries.length)
  })

  it('overwrites a matching book only after user confirmation and passes its id', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    let postedBody: Record<string, unknown> | undefined
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation((_input, init) => {
      if (typeof init?.body === 'string') postedBody = JSON.parse(init.body) as Record<string, unknown>
      const body = JSON.stringify({ book: { id: postedBody?.['id'] ?? 'saved', name: postedBody?.['name'] ?? 'x' } })
      return Promise.resolve(new Response(body, { status: 200 }))
    })

    const { container, onStatus } = renderTab({
      worldBooks: [book({ id: 'existing-book-id', name: '奇幻世界' })],
    })
    const payload = { name: '奇幻世界', entries: [{ key: ['龙'], content: '龙族设定', position: 1 }] }
    const file = new File([JSON.stringify(payload)], 'lore.json', { type: 'application/json' })
    const input = container.querySelector('input[accept=".json,application/json"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => { expect(postedBody).toBeDefined() })
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(postedBody!['id']).toBe('existing-book-id')
    expect(postedBody!['name']).toBe('奇幻世界')
    const entries = postedBody!['entries'] as Array<{ position: string }>
    expect(entries[0]!.position).toBe('after_char')
    await waitFor(() => { expect(onStatus).toHaveBeenCalled() })
  })

  it('saves under a fresh copy name without touching the original when confirmation is declined', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    let postedBody: Record<string, unknown> | undefined
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === 'string') postedBody = JSON.parse(init.body) as Record<string, unknown>
      return Promise.resolve(new Response(JSON.stringify({ book: { id: postedBody?.['id'] ?? 'new', name: postedBody?.['name'] ?? 'x' } }), { status: 200 }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const { container } = renderTab({
      worldBooks: [book({ id: 'fantasy-world', name: '奇幻世界' }), book({ id: 'other', name: '奇幻世界 (2)' })],
    })
    const file = new File([JSON.stringify({ name: '奇幻世界', entries: [{ key: ['a'], content: 'b', position: 0 }] })], 'copy.json')
    const input = container.querySelector('input[accept=".json,application/json"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => { expect(postedBody).toBeDefined() })
    expect(postedBody!['name']).toBe('奇幻世界 (3)')
    expect(postedBody!['id']).not.toBe('fantasy-world')
    expect(String(postedBody!['id'])).toMatch(/^wi-import-/u)
  })
})

describe('world entry filtering, batch toggles, ReDoS warning and wide editor Escape', () => {
  /** Three entries covering comment, primary key, secondary key and content matches. */
  function multiEntryBook(): TavernWorldInfoBook {
    return book({
      id: 'b-filter', name: '筛选书', enabled: false,
      entries: [
        { id: 'e1', comment: '守门人', keys: ['钥匙'], secondaryKeys: ['钟楼'], content: '第一条正文', enabled: true, constant: false, selective: false, selectiveLogic: 0, order: 1, depth: 4, position: 'before_char', role: 'system', probability: 100 },
        { id: 'e2', comment: '摆渡人', keys: ['渡口'], secondaryKeys: ['夜色'], content: '第二条正文', enabled: false, constant: false, selective: false, selectiveLogic: 0, order: 2, depth: 4, position: 'before_char', role: 'system', probability: 100 },
        { id: 'e3', comment: '记录者', keys: ['档案'], secondaryKeys: ['密室'], content: '第三条正文', enabled: true, constant: false, selective: false, selectiveLogic: 0, order: 3, depth: 4, position: 'before_char', role: 'system', probability: 100 },
      ],
    })
  }

  /** The entry rows inside an expanded book (excluding the filter input and batch buttons). */
  function entryRows(container: HTMLElement): HTMLElement[] {
    return Array.from(container.querySelectorAll('button')).filter(b => b.textContent?.includes('编辑词条'))
      .map(b => b.closest('div')!.parentElement!)
  }

  it('filters expanded entries by comment, key, secondary key and content case-insensitively', () => {
    const { container } = renderTab({ worldBooks: [multiEntryBook()] })
    fireEvent.click(buttonWith(container, '词条列表'))
    const filter = inputWith(container, '按备注、关键词或正文筛选词条…')
    expect(entryRows(container)).toHaveLength(3)

    fireEvent.change(filter, { target: { value: '守门' } })
    expect(entryRows(container)).toHaveLength(1)
    expect(entryRows(container)[0]!.textContent).toContain('守门人')

    fireEvent.change(filter, { target: { value: 'DUKOU' } })
    expect(entryRows(container)).toHaveLength(0)

    fireEvent.change(filter, { target: { value: '渡口' } })
    expect(entryRows(container)).toHaveLength(1)
    expect(entryRows(container)[0]!.textContent).toContain('摆渡人')

    fireEvent.change(filter, { target: { value: '密室' } })
    expect(entryRows(container)).toHaveLength(1)
    expect(entryRows(container)[0]!.textContent).toContain('记录者')

    fireEvent.change(filter, { target: { value: '第二条正文' } })
    expect(entryRows(container)).toHaveLength(1)
    expect(entryRows(container)[0]!.textContent).toContain('摆渡人')

    fireEvent.change(filter, { target: { value: '' } })
    expect(entryRows(container)).toHaveLength(3)
  })

  it('disables and re-enables every entry of an expanded book via POST /api/tavern/worldbooks', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"book":{}}', { status: 200 })))
    const { container, onReload } = renderTab({ worldBooks: [multiEntryBook()] })
    fireEvent.click(buttonWith(container, '词条列表'))

    await act(async () => {
      fireEvent.click(buttonWith(container, '全部停用'))
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls[0]![0]).toContain('/api/tavern/worldbooks')
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('POST')
    const disabledBody = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      id: string
      name: string
      enabled: boolean
      entries: { id: string; enabled: boolean }[]
    }
    expect(disabledBody).toMatchObject({ id: 'b-filter', name: '筛选书', enabled: false })
    expect(disabledBody.entries.map(e => e.enabled)).toEqual([false, false, false])
    expect(disabledBody.entries.map(e => e.id)).toEqual(['e1', 'e2', 'e3'])
    expect(onReload).toHaveBeenCalledTimes(1)

    await act(async () => {
      fireEvent.click(buttonWith(container, '全部启用'))
      await Promise.resolve()
    })
    const enabledBody = JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string) as {
      entries: { enabled: boolean }[]
    }
    expect(enabledBody.entries.map(e => e.enabled)).toEqual([true, true, true])
    expect(onReload).toHaveBeenCalledTimes(2)
  })

  it('warns live about catastrophic backtracking patterns and clears the warning for safe patterns', () => {
    const warning = '警告：该正则可能存在灾难性回溯风险，运行时将被自动跳过'
    const { container } = renderTab()
    const find = inputWith(container, '查找正则 (/pattern/flags)')
    expect(container.querySelector('[role="alert"]')).toBeNull()

    fireEvent.change(find, { target: { value: '/(a+)+$/' } })
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(warning)

    fireEvent.change(find, { target: { value: '/(a+)/' } })
    expect(container.querySelector('[role="alert"]')).toBeNull()

    fireEvent.change(find, { target: { value: '/(a+)+$/' } })
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(warning)

    fireEvent.change(find, { target: { value: '' } })
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('closes the wide world-entry editor when Escape is pressed', () => {
    const { container } = renderTab()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    fireEvent.click(buttonWith(container, '宽屏编辑'))
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })
})
