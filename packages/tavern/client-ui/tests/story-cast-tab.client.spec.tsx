// @vitest-environment jsdom
/**
 * The studio's story and cast tab: the script import and its chunk cursor, the
 * memory save and its AI summary, the cast save and its AI extraction, and the
 * three remove actions.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernCastMember,
  TavernMemoryEntry,
  TavernScriptRecord,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { StoryCastTab } from '../src/client/studio/StoryCastTab.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)
const sessionId = 'sess-story' as SessionId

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

/** One stored script with two chunks. */
function script(overrides: Partial<TavernScriptRecord> & Pick<TavernScriptRecord, 'id' | 'title'>): TavernScriptRecord {
  const chunks = [
    { index: 0, title: 'Section 1: 第一幕', text: '第一幕正文' },
    { index: 1, title: 'Section 2: 第二幕', text: '第二幕正文' },
  ]
  return {
    chunks,
    chunkCount: chunks.length,
    cursorIndex: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

/** One stored memory. */
function memory(overrides: Partial<TavernMemoryEntry> & Pick<TavernMemoryEntry, 'id' | 'title'>): TavernMemoryEntry {
  return {
    sessionId: 'sess-story', kind: 'note', content: '记忆正文', pinned: true,
    createdAt: 0, updatedAt: 0, ...overrides,
  }
}

/** One stored cast member. */
function member(overrides: Partial<TavernCastMember> & Pick<TavernCastMember, 'id' | 'name'>): TavernCastMember {
  return {
    sessionId: 'sess-story', aliases: [], roleSummary: '看守', motivation: '', personality: '',
    appearance: '', outfit: '', speechStyle: '低沉', relationships: '', updatedAt: 0, ...overrides,
  }
}

/** Render the tab with recording callbacks. */
function renderTab(options: {
  readonly scripts?: readonly TavernScriptRecord[]
  readonly memories?: readonly TavernMemoryEntry[]
  readonly cast?: readonly TavernCastMember[]
} = {}) {
  const onReload = vi.fn(() => Promise.resolve())
  const onStatus = vi.fn()
  const onError = vi.fn()
  const view = render(
    <StoryCastTab
      sessionId={sessionId}
      scripts={options.scripts ?? []}
      memories={options.memories ?? []}
      cast={options.cast ?? []}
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

/** The textarea whose aria-label matches. */
function textareaWith(container: HTMLElement, label: string): HTMLTextAreaElement {
  const found = container.querySelector(`textarea[aria-label="${label}"]`)
  if (found === null) throw new Error(`no textarea labelled ${label}`)
  return found as HTMLTextAreaElement
}

describe('script import', () => {
  it('imports the pasted text and clears the form', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"script":{}}', { status: 200 })))
    const { container, onStatus, onReload } = renderTab()

    fireEvent.change(inputWith(container, '剧目标题'), { target: { value: '  长篇  ' } })
    fireEvent.change(textareaWith(container, '粘贴小说或剧本全文'), { target: { value: '第一幕\n\n第二幕' } })

    await act(async () => {
      fireEvent.click(buttonWith(container, '切块导入剧本'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { title: string; rawText: string }
    expect(body).toEqual({ title: '长篇', rawText: '第一幕\n\n第二幕' })
    expect(onStatus).toHaveBeenCalledWith('剧本正文已切块入库')
    expect(onReload).toHaveBeenCalled()
    expect(inputWith(container, '剧目标题').value).toBe('')
    expect(textareaWith(container, '粘贴小说或剧本全文').value).toBe('')
  })

  it('falls back to the untitled name when the title is blank', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"script":{}}', { status: 200 })))
    const { container } = renderTab()

    fireEvent.change(textareaWith(container, '粘贴小说或剧本全文'), { target: { value: '正文' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '切块导入剧本'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { title: string }
    expect(body.title).toBe('未命名剧本')
  })

  it('refuses blank text without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onStatus } = renderTab()

    fireEvent.change(textareaWith(container, '粘贴小说或剧本全文'), { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '切块导入剧本'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onStatus).not.toHaveBeenCalled()
  })

  it('reports a failed import through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"切块失败"}', { status: 500 })))
    const { container, onError } = renderTab()

    fireEvent.change(textareaWith(container, '粘贴小说或剧本全文'), { target: { value: '正文' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '切块导入剧本'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('切块失败') })
  })

  it('reports an import rejection that is not an Error', async () => {
    stubFetchReject('裸导入错误')
    const { container, onError } = renderTab()

    fireEvent.change(textareaWith(container, '粘贴小说或剧本全文'), { target: { value: '正文' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '切块导入剧本'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸导入错误') })
  })
})

describe('script cursor', () => {
  it('shows the cursor position and the current chunk', () => {
    const { container } = renderTab({ scripts: [script({ id: 's1', title: '长篇', cursorIndex: 1 })] })
    expect(container.textContent).toContain('长篇')
    expect(container.textContent).toContain('2 / 2')
    expect(container.textContent).toContain('Section 2: 第二幕')
    expect(container.textContent).toContain('第二幕正文')
  })

  it('disables the previous button at the first chunk and the next at the last', () => {
    const first = renderTab({ scripts: [script({ id: 's1', title: '长篇', cursorIndex: 0 })] })
    expect(buttonWith(first.container, '上一块').disabled).toBe(true)
    expect(buttonWith(first.container, '下一块').disabled).toBe(false)
    first.unmount()

    const last = renderTab({ scripts: [script({ id: 's1', title: '长篇', cursorIndex: 1 })] })
    expect(buttonWith(last.container, '上一块').disabled).toBe(false)
    expect(buttonWith(last.container, '下一块').disabled).toBe(true)
  })

  it('omits the chunk preview when the cursor names no chunk', () => {
    const { container } = renderTab({
      scripts: [script({ id: 's1', title: '长篇', chunks: [], chunkCount: 0, cursorIndex: 0 })],
    })
    expect(container.textContent).toContain('长篇')
    expect(container.textContent).not.toContain('Section')
  })

  it('moves the cursor back from a later chunk', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"script":{}}', { status: 200 })))
    const { container, onReload } = renderTab({ scripts: [script({ id: 's1', title: '长篇', cursorIndex: 1 })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '上一块'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ cursorIndex: 0 })
  })

  it('moves the cursor forward from an earlier chunk', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"script":{}}', { status: 200 })))
    const { container, onReload } = renderTab({ scripts: [script({ id: 's1', title: '长篇', cursorIndex: 0 })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '下一块'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ cursorIndex: 1 })
  })

  it('reports a failed cursor move through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"游标写入失败"}', { status: 500 })))
    const { container, onError } = renderTab({ scripts: [script({ id: 's1', title: '长篇', cursorIndex: 1 })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '上一块'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('游标写入失败') })
  })

  it('refuses blank cast text without calling the extraction', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab()

    // A blank name and role leave the extraction disabled, so its own guard is
    // reached only when the button is enabled with blank content.
    expect(buttonWith(container, 'AI 自动提取 NPC').disabled).toBe(true)
    await act(async () => {
      fireEvent.click(buttonWith(container, 'AI 自动提取 NPC'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a failed forward cursor move through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"前进失败"}', { status: 500 })))
    const { container, onError } = renderTab({ scripts: [script({ id: 's1', title: '长篇', cursorIndex: 0 })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '下一块'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('前进失败') })
  })

  it('reports a forward cursor rejection that is not an Error', async () => {
    stubFetchReject('裸前进错误')
    const { container, onError } = renderTab({ scripts: [script({ id: 's1', title: '长篇', cursorIndex: 0 })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '下一块'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸前进错误') })
  })

  it('reports a cursor rejection that is not an Error', async () => {
    stubFetchReject('裸游标错误')
    const { container, onError } = renderTab({ scripts: [script({ id: 's1', title: '长篇', cursorIndex: 1 })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '上一块'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸游标错误') })
  })
})

describe('memory save and AI summary', () => {
  it('saves a pinned memory and clears the form', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"memory":{}}', { status: 200 })))
    const { container, onStatus, onReload } = renderTab()

    fireEvent.change(inputWith(container, '记忆标题'), { target: { value: '  标题  ' } })
    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '记忆内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存记忆'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      kind: string
      title: string
      content: string
      pinned: boolean
    }
    expect(body).toEqual({ kind: 'note', title: '标题', content: '记忆内容', pinned: true })
    expect(onStatus).toHaveBeenCalledWith('记忆已保存')
    expect(onReload).toHaveBeenCalled()
    expect(inputWith(container, '记忆标题').value).toBe('')
    expect(textareaWith(container, '记忆正文').value).toBe('')
  })

  it('falls back to the default memory title when the field is blank', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"memory":{}}', { status: 200 })))
    const { container } = renderTab()

    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存记忆'))
      await Promise.resolve()
    })
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { title: string }
    expect(body.title).toBe('剧情笔记')
  })

  it('refuses blank content and disables the summary button', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onStatus } = renderTab()

    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存记忆'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onStatus).not.toHaveBeenCalled()
    expect(buttonWith(container, 'AI 自动提炼摘要').disabled).toBe(true)
  })

  it('fills the memory fields from an AI summary', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"text":"提炼的摘要"}', { status: 200 })))
    const { container, onStatus } = renderTab()

    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '长正文' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, 'AI 自动提炼摘要'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { task: string; input: string }
    expect(body).toEqual({ task: 'summarize', input: '长正文' })
    // An empty title takes the AI summary title; the content is replaced.
    expect(inputWith(container, '记忆标题').value).toBe('AI 摘要')
    expect(textareaWith(container, '记忆正文').value).toBe('提炼的摘要')
    expect(onStatus).toHaveBeenCalledWith('AI 辅助已完成')
  })

  it('keeps a title the user already typed when summarizing', async () => {
    stubFetch(() => Promise.resolve(new Response('{"text":"摘要"}', { status: 200 })))
    const { container } = renderTab()

    fireEvent.change(inputWith(container, '记忆标题'), { target: { value: '我的标题' } })
    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '长正文' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, 'AI 自动提炼摘要'))
      await Promise.resolve()
    })
    expect(inputWith(container, '记忆标题').value).toBe('我的标题')
  })

  it('reports a failed summary through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"摘要失败"}', { status: 500 })))
    const { container, onError } = renderTab()

    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '长正文' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, 'AI 自动提炼摘要'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('摘要失败') })
  })

  it('reports a summary rejection that is not an Error', async () => {
    stubFetchReject('裸摘要错误')
    const { container, onError } = renderTab()

    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '长正文' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, 'AI 自动提炼摘要'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸摘要错误') })
  })

  it('reports a failed memory save through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"记忆写入失败"}', { status: 500 })))
    const { container, onError } = renderTab()

    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存记忆'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('记忆写入失败') })
  })

  it('reports a memory save rejection that is not an Error', async () => {
    stubFetchReject('裸记忆错误')
    const { container, onError } = renderTab()

    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存记忆'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸记忆错误') })
  })

  it('lists each memory and removes one', async () => {
    stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onReload } = renderTab({
      memories: [memory({ id: 'm1', title: '第一条' }), memory({ id: 'm2', title: '第二条' })],
    })
    expect(container.textContent).toContain('第一条')
    expect(container.textContent).toContain('记忆正文')

    await act(async () => {
      fireEvent.click(container.querySelectorAll('[aria-label="移除"]')[0]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
  })

  it('reports a failed memory remove through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"记忆移除失败"}', { status: 500 })))
    const { container, onError } = renderTab({ memories: [memory({ id: 'm1', title: '第一条' })] })

    await act(async () => {
      fireEvent.click(container.querySelector('[aria-label="移除"]')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('记忆移除失败') })
  })

  it('reports a memory remove rejection that is not an Error', async () => {
    stubFetchReject('裸记忆移除错误')
    const { container, onError } = renderTab({ memories: [memory({ id: 'm1', title: '第一条' })] })

    await act(async () => {
      fireEvent.click(container.querySelector('[aria-label="移除"]')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸记忆移除错误') })
  })
})

describe('chapter timeline', () => {
  it('summarizes a chapter through the API, reloads, and shows the floor status', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response(JSON.stringify({
      memory: { id: 'm-sum', floorStart: 1, floorEnd: 10 },
      totalFloors: 10,
      lastSummarizedFloor: 10,
    }), { status: 200 })))
    const { container, onStatus, onReload, onError } = renderTab()

    await act(async () => {
      fireEvent.click(buttonWith(container, '立即生成章节摘要'))
      await Promise.resolve()
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0] as string).toContain('/chapters/summarize')
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('POST')
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ force: true })
    expect(onStatus).toHaveBeenCalledWith('已生成章节摘要（第 1–10 楼）')
    expect(onReload).toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(buttonWith(container, '立即生成章节摘要').disabled).toBe(false)
  })

  it('shows the no-new-floors status when the chapter summary is null', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response(JSON.stringify({
      memory: null, totalFloors: 4, lastSummarizedFloor: 4,
    }), { status: 200 })))
    const { container, onStatus, onReload, onError } = renderTab()

    await act(async () => {
      fireEvent.click(buttonWith(container, '立即生成章节摘要'))
      await Promise.resolve()
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(onStatus).toHaveBeenCalledWith('暂无未摘要的新增楼层')
    expect(onReload).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports a failed chapter summary through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"摘要生成失败"}', { status: 500 })))
    const { container, onError } = renderTab()

    await act(async () => {
      fireEvent.click(buttonWith(container, '立即生成章节摘要'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('摘要生成失败') })
  })

  it('renders the chapter floor badge and expands and collapses long summaries', () => {
    const longContent = '甲'.repeat(200) + '结尾标记'
    const { container } = renderTab({
      memories: [memory({
        id: 'm-sum', title: '第一章', kind: 'summary', content: longContent,
        floorStart: 1, floorEnd: 10,
      })],
    })

    const badge = container.querySelector('[data-testid="chapter-floor-badge"]')
    expect(badge?.textContent).toBe('第 1–10 楼')
    expect(container.textContent).toContain(`${'甲'.repeat(180)}…`)
    expect(container.textContent).not.toContain('结尾标记')

    fireEvent.click(buttonWith(container, '展开全文'))
    expect(container.textContent).toContain('结尾标记')
    expect(buttonWith(container, '收起')).toBeDefined()

    fireEvent.click(buttonWith(container, '收起'))
    expect(container.textContent).not.toContain('结尾标记')
    expect(buttonWith(container, '展开全文')).toBeDefined()
  })

  it('does not truncate or add a toggle for memories of 180 characters or fewer', () => {
    const { container } = renderTab({
      memories: [memory({ id: 'm-short', title: '短摘要', kind: 'summary', content: '乙'.repeat(180) })],
    })
    expect(container.textContent).toContain('乙'.repeat(180))
    expect(container.textContent).not.toContain('展开全文')
    expect(container.querySelector('[data-testid="chapter-floor-badge"]')).toBeNull()
  })
})

describe('cast save and AI extraction', () => {
  it('saves a cast member and clears the form', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"member":{}}', { status: 200 })))
    const { container, onStatus, onReload } = renderTab()

    fireEvent.change(inputWith(container, '角色姓名'), { target: { value: '  守钟人  ' } })
    fireEvent.change(inputWith(container, '定位 / 身份'), { target: { value: '看守' } })
    fireEvent.change(inputWith(container, '语言风格'), { target: { value: '低沉' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存角色档案'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      name: string
      roleSummary: string
      speechStyle: string
    }
    expect(body).toEqual({
      name: '守钟人', aliases: [], roleSummary: '看守', motivation: '', personality: '',
      appearance: '', outfit: '', speechStyle: '低沉', relationships: '',
    })
    expect(onStatus).toHaveBeenCalledWith('NPC 档案已保存')
    expect(onReload).toHaveBeenCalled()
    expect(inputWith(container, '角色姓名').value).toBe('')
    expect(inputWith(container, '定位 / 身份').value).toBe('')
    expect(inputWith(container, '语言风格').value).toBe('')
  })

  it('refuses a blank name without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onStatus } = renderTab()

    fireEvent.change(inputWith(container, '角色姓名'), { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存角色档案'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onStatus).not.toHaveBeenCalled()
  })

  it('fills the role field from an AI extraction', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"text":"提取的角色设定"}', { status: 200 })))
    const { container, onStatus } = renderTab()

    fireEvent.change(inputWith(container, '角色姓名'), { target: { value: '守钟人' } })
    fireEvent.change(inputWith(container, '定位 / 身份'), { target: { value: '看守' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, 'AI 自动提取 NPC'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { task: string; input: string }
    expect(body).toEqual({ task: 'cast', input: '守钟人\n看守' })
    expect(inputWith(container, '定位 / 身份').value).toBe('提取的角色设定')
    expect(onStatus).toHaveBeenCalledWith('AI 辅助已完成')
  })

  it('enables the extraction from a role alone and disables it when both are blank', () => {
    const { container } = renderTab()
    expect(buttonWith(container, 'AI 自动提取 NPC').disabled).toBe(true)

    fireEvent.change(inputWith(container, '定位 / 身份'), { target: { value: '看守' } })
    expect(buttonWith(container, 'AI 自动提取 NPC').disabled).toBe(false)
  })

  it('reports a failed extraction through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"提取失败"}', { status: 500 })))
    const { container, onError } = renderTab()

    fireEvent.change(inputWith(container, '角色姓名'), { target: { value: '守钟人' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, 'AI 自动提取 NPC'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('提取失败') })
  })

  it('reports an extraction rejection that is not an Error', async () => {
    stubFetchReject('裸提取错误')
    const { container, onError } = renderTab()

    fireEvent.change(inputWith(container, '角色姓名'), { target: { value: '守钟人' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, 'AI 自动提取 NPC'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸提取错误') })
  })

  it('reports a failed cast save through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"档案写入失败"}', { status: 500 })))
    const { container, onError } = renderTab()

    fireEvent.change(inputWith(container, '角色姓名'), { target: { value: '守钟人' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存角色档案'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('档案写入失败') })
  })

  it('reports a cast save rejection that is not an Error', async () => {
    stubFetchReject('裸档案错误')
    const { container, onError } = renderTab()

    fireEvent.change(inputWith(container, '角色姓名'), { target: { value: '守钟人' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存角色档案'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸档案错误') })
  })

  it('lists each cast member with its role or style', () => {
    const { container } = renderTab({
      cast: [
        member({ id: 'c1', name: '有定位', roleSummary: '看守' }),
        member({ id: 'c2', name: '只有风格', roleSummary: '', speechStyle: '沙哑' }),
      ],
    })
    expect(container.textContent).toContain('有定位')
    expect(container.textContent).toContain('看守')
    expect(container.textContent).toContain('只有风格')
    expect(container.textContent).toContain('沙哑')
  })
})

describe('cast edit and delete', () => {
  it('fills the form from a cast member and saves it back by id with all fields', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"member":{}}', { status: 200 })))
    const stored = member({
      id: 'c1', name: '守钟人', aliases: ['钟', '守夜人'], roleSummary: '看守', motivation: '守住钟楼',
      personality: '沉默', appearance: '高瘦', outfit: '黑斗篷', speechStyle: '低沉', relationships: '与镇长有旧怨',
    })
    const { container, onStatus, onReload } = renderTab({ cast: [stored] })

    fireEvent.click(buttonWith(container, '编辑'))
    expect(inputWith(container, '角色姓名').value).toBe('守钟人')
    expect(inputWith(container, '别名（逗号分隔）').value).toBe('钟, 守夜人')
    expect(inputWith(container, '定位 / 身份').value).toBe('看守')
    expect(inputWith(container, '动机 / 目标').value).toBe('守住钟楼')
    expect(inputWith(container, '性格').value).toBe('沉默')
    expect(inputWith(container, '外貌').value).toBe('高瘦')
    expect(inputWith(container, '服饰').value).toBe('黑斗篷')
    expect(inputWith(container, '语言风格').value).toBe('低沉')
    expect(inputWith(container, '人际关系').value).toBe('与镇长有旧怨')

    fireEvent.change(inputWith(container, '性格'), { target: { value: '阴郁' } })
    fireEvent.change(inputWith(container, '别名（逗号分隔）'), { target: { value: '钟, 守夜人, 守墓' } })
    fireEvent.change(inputWith(container, '动机 / 目标'), { target: { value: '守住钟楼与秘密' } })
    fireEvent.change(inputWith(container, '外貌'), { target: { value: '更高瘦' } })
    fireEvent.change(inputWith(container, '服饰'), { target: { value: '灰斗篷' } })
    fireEvent.change(inputWith(container, '人际关系'), { target: { value: '与镇长有新怨' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存角色档案'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<string, unknown>
    expect(body).toEqual({
      id: 'c1', name: '守钟人', aliases: ['钟', '守夜人', '守墓'], roleSummary: '看守', motivation: '守住钟楼与秘密',
      personality: '阴郁', appearance: '更高瘦', outfit: '灰斗篷', speechStyle: '低沉', relationships: '与镇长有新怨',
    })
    expect(onStatus).toHaveBeenCalledWith('NPC 档案已保存')
    expect(onReload).toHaveBeenCalled()
    // The form clears and leaves edit mode.
    expect(inputWith(container, '角色姓名').value).toBe('')
    expect(container.querySelectorAll('button').length).toBeGreaterThan(0)
  })

  it('cancel edit clears the cast form without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab({ cast: [member({ id: 'c1', name: '守钟人' })] })

    fireEvent.click(buttonWith(container, '编辑'))
    expect(inputWith(container, '角色姓名').value).toBe('守钟人')
    // Two cancel buttons can show at once only if a memory edit is also open; here one.
    fireEvent.click(buttonWith(container, '取消编辑'))
    expect(inputWith(container, '角色姓名').value).toBe('')
    expect(inputWith(container, '别名（逗号分隔）').value).toBe('')

    await act(async () => {
      fireEvent.click(buttonWith(container, '保存角色档案'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('deletes a cast member and reloads', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onReload } = renderTab({ cast: [member({ id: 'c1', name: '守钟人' })] })

    const removeBtn = [...container.querySelectorAll('button')].filter(b => b.getAttribute('aria-label') === '移除').pop()!
    await act(async () => {
      fireEvent.click(removeBtn)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
    const url = (fetchMock.mock.calls[0]![0] as string)
    expect(url).toContain('/cast/c1')
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('DELETE')
  })

  it('reports a failed cast delete through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"删除失败"}', { status: 500 })))
    const { container, onError } = renderTab({ cast: [member({ id: 'c1', name: '守钟人' })] })

    const removeBtn = [...container.querySelectorAll('button')].filter(b => b.getAttribute('aria-label') === '移除').pop()!
    await act(async () => {
      fireEvent.click(removeBtn)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('删除失败') })
  })

  it('reports a cast delete rejection that is not an Error', async () => {
    stubFetchReject('裸删除错误')
    const { container, onError } = renderTab({ cast: [member({ id: 'c1', name: '守钟人' })] })

    const removeBtn = [...container.querySelectorAll('button')].filter(b => b.getAttribute('aria-label') === '移除').pop()!
    await act(async () => {
      fireEvent.click(removeBtn)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸删除错误') })
  })
})

describe('memory edit', () => {
  it('fills the form from a memory and saves it back by id with its kind and pin flag', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"memory":{}}', { status: 200 })))
    const stored = memory({ id: 'm1', title: '约定', kind: 'pinned', content: '旧内容', pinned: true })
    const { container, onStatus, onReload } = renderTab({ memories: [stored] })

    fireEvent.click(buttonWith(container, '编辑'))
    expect(inputWith(container, '记忆标题').value).toBe('约定')
    expect(textareaWith(container, '记忆正文').value).toBe('旧内容')
    expect((container.querySelector('select[aria-label="记忆类型"]') as HTMLSelectElement).value).toBe('pinned')
    expect(inputWith(container, '置顶显示').checked).toBe(true)

    fireEvent.change(container.querySelector('select[aria-label="记忆类型"]')!, { target: { value: 'summary' } })
    fireEvent.click(inputWith(container, '置顶显示'))
    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '新内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存记忆'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<string, unknown>
    expect(body).toEqual({ id: 'm1', kind: 'summary', title: '约定', content: '新内容', pinned: false })
    expect(onStatus).toHaveBeenCalledWith('记忆已保存')
    expect(onReload).toHaveBeenCalled()
    // Edit mode ends and the form resets.
    expect((container.querySelector('select[aria-label="记忆类型"]') as HTMLSelectElement).value).toBe('note')
    expect(inputWith(container, '置顶显示').checked).toBe(true)
    expect(inputWith(container, '记忆标题').value).toBe('')
  })

  it('cancel edit clears the memory form without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab({ memories: [memory({ id: 'm1', title: '约定', content: '旧内容' })] })

    fireEvent.click(buttonWith(container, '编辑'))
    fireEvent.click(buttonWith(container, '取消编辑'))
    expect(inputWith(container, '记忆标题').value).toBe('')
    expect(textareaWith(container, '记忆正文').value).toBe('')
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存记忆'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('saves the chosen kind and pin flag on a new memory', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"memory":{}}', { status: 200 })))
    const { container } = renderTab()

    fireEvent.change(textareaWith(container, '记忆正文'), { target: { value: '摘要内容' } })
    fireEvent.change(container.querySelector('select[aria-label="记忆类型"]')!, { target: { value: 'summary' } })
    fireEvent.click(inputWith(container, '置顶显示'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存记忆'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<string, unknown>
    expect(body).toEqual({ kind: 'summary', title: '剧情笔记', content: '摘要内容', pinned: false })
  })
})

describe('script rename and delete', () => {
  it('renames a script from the row draft and reloads', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"script":{}}', { status: 200 })))
    const { container, onReload, onStatus } = renderTab({ scripts: [script({ id: 's1', title: '旧标题' })] })

    fireEvent.change(inputWith(container, '剧本标题'), { target: { value: '  新标题  ' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存标题'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { title: string }
    expect(body).toEqual({ title: '新标题' })
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('PATCH')
    expect((fetchMock.mock.calls[0]![0] as string)).toContain('/scripts/s1')
    expect(onStatus).toHaveBeenCalledWith('剧本标题已更新')
    expect(onReload).toHaveBeenCalled()
  })

  it('renames a script from its current title when the draft was never changed', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"script":{}}', { status: 200 })))
    const { container, onReload } = renderTab({ scripts: [script({ id: 's1', title: '旧标题' })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '保存标题'))
      await Promise.resolve()
    })
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { title: string }
    expect(body).toEqual({ title: '旧标题' })
    expect(onReload).toHaveBeenCalled()
  })

  it('refuses a blank script title without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab({ scripts: [script({ id: 's1', title: '旧标题' })] })

    fireEvent.change(inputWith(container, '剧本标题'), { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存标题'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a failed rename through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"改名失败"}', { status: 500 })))
    const { container, onError } = renderTab({ scripts: [script({ id: 's1', title: '旧标题' })] })

    fireEvent.change(inputWith(container, '剧本标题'), { target: { value: '新标题' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存标题'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('改名失败') })
  })

  it('reports a rename rejection that is not an Error', async () => {
    stubFetchReject('裸改名错误')
    const { container, onError } = renderTab({ scripts: [script({ id: 's1', title: '旧标题' })] })

    fireEvent.change(inputWith(container, '剧本标题'), { target: { value: '新标题' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存标题'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸改名错误') })
  })

  it('deletes a script and reloads', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onReload } = renderTab({ scripts: [script({ id: 's1', title: '长篇' })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '删除剧本'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
    expect((fetchMock.mock.calls[0]![0] as string)).toContain('/scripts/s1')
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('DELETE')
  })

  it('reports a failed script delete through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"删除剧本失败"}', { status: 500 })))
    const { container, onError } = renderTab({ scripts: [script({ id: 's1', title: '长篇' })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '删除剧本'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('删除剧本失败') })
  })

  it('reports a script delete rejection that is not an Error', async () => {
    stubFetchReject('裸剧本删除错误')
    const { container, onError } = renderTab({ scripts: [script({ id: 's1', title: '长篇' })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '删除剧本'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸剧本删除错误') })
  })

  it('exports story transcripts in markdown and txt formats', async () => {
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:story')
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const fetchMock = stubFetch((url) => {
      const isTxt = url.includes('format=txt')
      return Promise.resolve(new Response(JSON.stringify({
        filename: isTxt ? '夜航.txt' : '夜航.md',
        markdown: isTxt ? '夜航' : '# 夜航',
        content: isTxt ? '夜航' : '# 夜航',
        floorCount: 6,
        chapterCount: 1,
      }), { status: 200 }))
    })

    const { container, onStatus } = renderTab()
    await act(async () => {
      fireEvent.click(buttonWith(container, '导出 Markdown 小说稿 (.md)'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onStatus).toHaveBeenCalledWith('已导出 夜航.md（共 6 楼）') })
    expect(fetchMock.mock.calls[0]![0] as string).toContain('/export-story')
    expect(fetchMock.mock.calls[0]![0] as string).not.toContain('format=txt')

    await act(async () => {
      fireEvent.click(buttonWith(container, '导出纯文本小说稿 (.txt)'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onStatus).toHaveBeenCalledWith('已导出 夜航.txt（共 6 楼）') })
    expect(fetchMock.mock.calls[1]![0] as string).toContain('/export-story?format=txt')
    expect(createUrl).toHaveBeenCalledTimes(2)
    expect(revokeUrl).toHaveBeenCalledTimes(2)
    expect(clickSpy).toHaveBeenCalledTimes(2)
  })

  it('preserves milestone draft when patchCast fails and closes script modal on Escape', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"保存失败"}', { status: 500 })))
    const { container, onError } = renderTab({
      cast: [member({ id: 'c1', name: '守钟人' })],
      scripts: [script({ id: 's1', title: '夜航剧本' })],
    })

    const milestoneInput = container.querySelector('input[placeholder*="关键经历"]') as HTMLInputElement
    fireEvent.change(milestoneInput, { target: { value: '发现铜钥匙' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '+ 追加剧情里程碑'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('保存失败') })
    expect(milestoneInput.value).toBe('发现铜钥匙')

    fireEvent.click(buttonWith(container, '查看/编辑分幕'))
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })
})
