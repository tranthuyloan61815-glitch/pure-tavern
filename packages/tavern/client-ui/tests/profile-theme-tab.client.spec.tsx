// @vitest-environment jsdom
/**
 * The studio's profile, theme, and quick-reply tab: the profile's three-state
 * save and session freeze, the theme application that writes to the document,
 * and the quick-reply add and remove actions.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernQuickReply,
  TavernThemeRecord,
  TavernUserProfile,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { ProfileThemeTab } from '../src/client/studio/ProfileThemeTab.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.documentElement.removeAttribute('style')
  delete document.documentElement.dataset['dshTavernAppliedThemeVariables']
  delete document.documentElement.dataset['tavernBubbleStyle']
  document.getElementById('dsh-tavern-theme-custom')?.remove()
})

const t = makeTranslate(zh)
const sessionId = 'sess-profile' as SessionId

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

/** One stored profile. */
function profile(overrides: Partial<TavernUserProfile> = {}): TavernUserProfile {
  return {
    rawAnswers: [],
    draftText: '草稿',
    confirmedText: '确认',
    defaultEnabledNewGames: false,
    version: 1,
    updatedAt: 0,
    ...overrides,
  }
}

/** One stored theme. */
function theme(overrides: Partial<TavernThemeRecord> & Pick<TavernThemeRecord, 'id' | 'name'>): TavernThemeRecord {
  return { mode: 'dark', variables: { '--a': 'red' }, updatedAt: 0, ...overrides }
}

/** One stored quick reply. */
function quickReply(overrides: Partial<TavernQuickReply> & Pick<TavernQuickReply, 'id' | 'label'>): TavernQuickReply {
  return { message: '内容', order: 0, ...overrides }
}

/** Render the tab with recording callbacks. */
function renderTab(options: {
  readonly profile?: TavernUserProfile | null
  readonly themes?: readonly TavernThemeRecord[]
  readonly quickReplies?: readonly TavernQuickReply[]
} = {}) {
  const onReload = vi.fn(() => Promise.resolve())
  const onStatus = vi.fn()
  const onError = vi.fn()
  const view = render(
    <ProfileThemeTab
      sessionId={sessionId}
      profile={options.profile ?? null}
      themes={options.themes ?? []}
      quickReplies={options.quickReplies ?? []}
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

describe('profile save', () => {
  it('saves the three fields the form holds', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"profile":{}}', { status: 200 })))
    const { container, onStatus, onReload } = renderTab({ profile: profile() })
    const textareas = container.querySelectorAll('textarea')
    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement

    fireEvent.change(textareas[0]!, { target: { value: '新草稿' } })
    fireEvent.change(textareas[1]!, { target: { value: '新确认' } })
    fireEvent.click(checkbox)

    await act(async () => {
      fireEvent.click(buttonWith(container, '保存人设配置'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      draftText: string
      confirmedText: string
      defaultEnabledNewGames: boolean
    }
    expect(body).toEqual({ draftText: '新草稿', confirmedText: '新确认', defaultEnabledNewGames: true })
    expect(onStatus).toHaveBeenCalledWith('人设已更新')
    expect(onReload).toHaveBeenCalled()
  })

  it('starts empty when no profile is loaded', () => {
    const { container } = renderTab()
    const textareas = container.querySelectorAll('textarea')
    expect((textareas[0] as HTMLTextAreaElement).value).toBe('')
    expect((textareas[1] as HTMLTextAreaElement).value).toBe('')
    expect((container.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(false)
  })

  it('refills the form when a later profile arrives', async () => {
    const { container, rerender } = renderTab({ profile: profile() })
    await act(async () => {
      rerender(
        <ProfileThemeTab
          sessionId={sessionId}
          profile={profile({ draftText: '后来的草稿', confirmedText: '后来的确认', defaultEnabledNewGames: true })}
          themes={[]}
          quickReplies={[]}
          t={t}
          onReload={() => Promise.resolve()}
          onStatus={() => {}}
          onError={() => {}}
        />,
      )
    })
    const textareas = container.querySelectorAll('textarea')
    expect((textareas[0] as HTMLTextAreaElement).value).toBe('后来的草稿')
    expect((textareas[1] as HTMLTextAreaElement).value).toBe('后来的确认')
    expect((container.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true)
  })

  it('reports a failed save through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"写入失败"}', { status: 500 })))
    const { container, onError } = renderTab({ profile: profile() })

    await act(async () => {
      fireEvent.click(buttonWith(container, '保存人设配置'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('写入失败') })
  })

  it('reports a save rejection that is not an Error', async () => {
    stubFetchReject('裸保存错误')
    const { container, onError } = renderTab({ profile: profile() })

    await act(async () => {
      fireEvent.click(buttonWith(container, '保存人设配置'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸保存错误') })
  })
})

describe('profile freeze', () => {
  it('freezes the profile for the session and reports the version', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ snapshot: { sessionId: 'sess-profile', frozenVersion: 7, frozenText: '', enabled: true, frozenAt: 0 } }),
      { status: 200 },
    )))
    const { container, onStatus } = renderTab({ profile: profile() })

    await act(async () => {
      fireEvent.click(buttonWith(container, '冻结到当前会话'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(onStatus).toHaveBeenCalledWith('本局人设已冻结（v7）') })
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { enabled: boolean }
    expect(body.enabled).toBe(true)
  })

  it('reports a failed freeze through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"冻结失败"}', { status: 500 })))
    const { container, onError } = renderTab({ profile: profile() })

    await act(async () => {
      fireEvent.click(buttonWith(container, '冻结到当前会话'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('冻结失败') })
  })

  it('reports a freeze rejection that is not an Error', async () => {
    stubFetchReject('裸冻结错误')
    const { container, onError } = renderTab({ profile: profile() })

    await act(async () => {
      fireEvent.click(buttonWith(container, '冻结到当前会话'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸冻结错误') })
  })
})

describe('theme list', () => {
  it('marks the active theme and shows its mode', () => {
    const { container } = renderTab({
      themes: [
        theme({ id: 't1', name: '暗色', active: true }),
        theme({ id: 't2', name: '亮色', mode: 'light' }),
      ],
    })
    expect(container.textContent).toContain('暗色 ✓')
    expect(container.textContent).toContain('dark')
    expect(container.textContent).toContain('light')
  })

  it('applies a theme and writes its variables to the document', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ theme: theme({ id: 't1', name: '暗色', active: true, variables: { '--bg': 'black' } }) }),
      { status: 200 },
    )))
    const { container, onStatus, onReload } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '应用主题'))
      await Promise.resolve()
    })

    await waitFor(() => { expect(onStatus).toHaveBeenCalledWith('已应用主题：暗色') })
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('black')
    expect(onReload).toHaveBeenCalled()
  })

  it('reports a failed theme apply through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"主题写入失败"}', { status: 500 })))
    const { container, onError } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '应用主题'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('主题写入失败') })
  })

  it('reports a theme rejection that is not an Error', async () => {
    stubFetchReject('裸主题错误')
    const { container, onError } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '应用主题'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸主题错误') })
  })
})

describe('quick replies', () => {
  it('adds a quick reply with its trimmed label, message, and order', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"quickReply":{}}', { status: 200 })))
    const { container, onStatus, onReload } = renderTab({
      quickReplies: [quickReply({ id: 'q1', label: '已有' })],
    })
    const inputs = container.querySelectorAll('input[type="text"]')

    fireEvent.change(inputs[0]!, { target: { value: '  新按钮  ' } })
    fireEvent.change(inputs[1]!, { target: { value: '  /echo 你好  ' } })

    await act(async () => {
      fireEvent.click(buttonWith(container, '添加快捷按钮'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      label: string
      message: string
      executeOnClick: boolean
      order: number
    }
    expect(body).toEqual({ label: '新按钮', message: '/echo 你好', executeOnClick: true, order: 1 })
    expect(onStatus).toHaveBeenCalledWith('快捷回复已添加')
    expect(onReload).toHaveBeenCalled()
    // The form clears after a successful add.
    expect((inputs[0] as HTMLInputElement).value).toBe('')
    expect((inputs[1] as HTMLInputElement).value).toBe('')
  })

  it('refuses a blank label or message without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onStatus } = renderTab()
    const inputs = container.querySelectorAll('input[type="text"]')

    fireEvent.change(inputs[0]!, { target: { value: '   ' } })
    fireEvent.change(inputs[1]!, { target: { value: '内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加快捷按钮'))
      await Promise.resolve()
    })

    fireEvent.change(inputs[0]!, { target: { value: '按钮' } })
    fireEvent.change(inputs[1]!, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加快捷按钮'))
      await Promise.resolve()
    })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(onStatus).not.toHaveBeenCalled()
  })

  it('reports a failed add through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"添加失败"}', { status: 500 })))
    const { container, onError } = renderTab()
    const inputs = container.querySelectorAll('input[type="text"]')

    fireEvent.change(inputs[0]!, { target: { value: '按钮' } })
    fireEvent.change(inputs[1]!, { target: { value: '内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加快捷按钮'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('添加失败') })
  })

  it('reports an add rejection that is not an Error', async () => {
    stubFetchReject('裸添加错误')
    const { container, onError } = renderTab()
    const inputs = container.querySelectorAll('input[type="text"]')

    fireEvent.change(inputs[0]!, { target: { value: '按钮' } })
    fireEvent.change(inputs[1]!, { target: { value: '内容' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '添加快捷按钮'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸添加错误') })
  })

  it('lists each quick reply and removes one', async () => {
    stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onReload } = renderTab({
      quickReplies: [
        quickReply({ id: 'q1', label: '第一个', message: '内容一' }),
        quickReply({ id: 'q2', label: '第二个', message: '内容二' }),
      ],
    })
    expect(container.textContent).toContain('第一个')
    expect(container.textContent).toContain('内容二')

    await act(async () => {
      fireEvent.click(container.querySelectorAll('[aria-label="移除"]')[0]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
  })

  it('reports a failed remove through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"移除失败"}', { status: 500 })))
    const { container, onError } = renderTab({ quickReplies: [quickReply({ id: 'q1', label: '按钮' })] })

    await act(async () => {
      fireEvent.click(container.querySelector('[aria-label="移除"]')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('移除失败') })
  })

  it('reports a remove rejection that is not an Error', async () => {
    stubFetchReject('裸移除错误')
    const { container, onError } = renderTab({ quickReplies: [quickReply({ id: 'q1', label: '按钮' })] })

    await act(async () => {
      fireEvent.click(container.querySelector('[aria-label="移除"]')!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸移除错误') })
  })
})

describe('theme edit and delete', () => {
  it('fills the theme form and saves an edited theme by id', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ theme: theme({ id: 't1', name: '新名字', mode: 'light', variables: { '--bg': 'white' }, customCss: 'body{}' }) }),
      { status: 200 },
    )))
    const stored = theme({ id: 't1', name: '暗色', active: false, customCss: 'old{}' })
    const { container, onStatus, onReload } = renderTab({ themes: [stored] })

    fireEvent.click(buttonWith(container, '编辑'))
    const name = container.querySelector('input[aria-label="主题名称"]') as HTMLInputElement
    expect(name.value).toBe('暗色')
    const vars = container.querySelector('textarea[aria-label="变量 (JSON 对象，值必须是字符串)"]') as HTMLTextAreaElement
    expect(JSON.parse(vars.value)).toEqual({ '--a': 'red' })
    expect((container.querySelector('textarea[aria-label="自定义 CSS"]') as HTMLTextAreaElement).value).toBe('old{}')

    fireEvent.change(name, { target: { value: '新名字' } })
    fireEvent.change(container.querySelector('select[aria-label="明暗模式"]')!, { target: { value: 'light' } })
    fireEvent.change(vars, { target: { value: '{"--bg":"white"}' } })
    fireEvent.change(container.querySelector('textarea[aria-label="自定义 CSS"]')!, { target: { value: 'body{}' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存主题'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<string, unknown>
    expect(body).toEqual({ id: 't1', name: '新名字', mode: 'light', variables: { '--bg': 'white' }, customCss: 'body{}' })
    expect(onStatus).toHaveBeenCalledWith('主题已保存')
    expect(onReload).toHaveBeenCalled()
    // The edit form closes.
    expect(container.querySelector('input[aria-label="主题名称"]')).toBeNull()
  })

  it('rejects variables that are not valid JSON without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onError } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    fireEvent.click(buttonWith(container, '编辑'))
    fireEvent.change(container.querySelector('textarea[aria-label="变量 (JSON 对象，值必须是字符串)"]')!, { target: { value: '{bad' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存主题'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith('变量必须是以 -- 开头的 CSS 变量名到字符串值的 JSON 对象')
  })

  it('rejects variables that are not an object or hold wrong names and values', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onError } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    fireEvent.click(buttonWith(container, '编辑'))
    const vars = container.querySelector('textarea[aria-label="变量 (JSON 对象，值必须是字符串)"]')!
    for (const bad of ['[]', '"str"', '{"color":"red"}', '{"--a":5}']) {
      fireEvent.change(vars, { target: { value: bad } })
      await act(async () => {
        fireEvent.click(buttonWith(container, '保存主题'))
        await Promise.resolve()
      })
    }
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(4)
  })

  it('refuses a blank theme name and cancels edit without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    fireEvent.click(buttonWith(container, '编辑'))
    fireEvent.change(container.querySelector('input[aria-label="主题名称"]')!, { target: { value: '   ' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存主题'))
      await Promise.resolve()
    })
    fireEvent.click(buttonWith(container, '取消编辑'))
    expect(container.querySelector('input[aria-label="主题名称"]')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a failed theme save through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"主题保存失败"}', { status: 500 })))
    const { container, onError } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    fireEvent.click(buttonWith(container, '编辑'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存主题'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('主题保存失败') })
  })

  it('reports a theme save rejection that is not an Error', async () => {
    stubFetchReject('裸主题保存错误')
    const { container, onError } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    fireEvent.click(buttonWith(container, '编辑'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存主题'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸主题保存错误') })
  })

  it('deletes a theme and reloads', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onStatus, onReload } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '删除'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('DELETE')
    expect((fetchMock.mock.calls[0]![0] as string)).toContain('/themes/t1')
    expect(onStatus).toHaveBeenCalledWith('主题已删除')
  })

  it('deleting the active theme clears the applied variables and custom style from the document', async () => {
    stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container } = renderTab({ themes: [theme({ id: 't1', name: '暗色', active: true })] })

    // First apply it so the document holds its variables and style.
    const applyFetch = stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ theme: theme({ id: 't1', name: '暗色', active: true, variables: { '--bg': 'black' } }) }),
      { status: 200 },
    )))
    await act(async () => {
      fireEvent.click(buttonWith(container, '应用主题'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.documentElement.style.getPropertyValue('--bg')).toBe('black') })
    expect(applyFetch).toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(buttonWith(container, '删除'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.documentElement.style.getPropertyValue('--bg')).toBe('') })
    expect(document.documentElement.dataset['dshTavernAppliedThemeVariables'] ?? '').toBe('')
  })

  it('reports a failed theme delete through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"主题删除失败"}', { status: 500 })))
    const { container, onError } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '删除'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('主题删除失败') })
  })

  it('reports a theme delete rejection that is not an Error', async () => {
    stubFetchReject('裸主题删除错误')
    const { container, onError } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    await act(async () => {
      fireEvent.click(buttonWith(container, '删除'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸主题删除错误') })
  })
})
describe('theme save application branches', () => {
  it('applies a theme that a save returns as active and writes its variables to the document', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ theme: theme({ id: 't1', name: '暗色', active: true, variables: { '--bg': 'black' }, customCss: '.x{}' }) }),
      { status: 200 },
    )))
    const { container } = renderTab({ themes: [theme({ id: 't1', name: '暗色', active: true })] })

    fireEvent.click(buttonWith(container, '编辑'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存主题'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(document.documentElement.style.getPropertyValue('--bg')).toBe('black') })
    expect(document.getElementById('dsh-tavern-theme-custom')?.textContent).toBe('.x{}')
  })

  it('leaves the document alone when a save returns an inactive theme', async () => {
    stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ theme: theme({ id: 't1', name: '暗色', active: false, variables: { '--bg': 'black' } }) }),
      { status: 200 },
    )))
    const { container } = renderTab({ themes: [theme({ id: 't1', name: '暗色' })] })

    fireEvent.click(buttonWith(container, '编辑'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存主题'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(container.querySelector('input[aria-label="主题名称"]')).toBeNull() })
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('')
  })

  it('writes the dark mode when the mode is switched back to dark', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response(
      JSON.stringify({ theme: theme({ id: 't1', name: '暗色', active: false }) }),
      { status: 200 },
    )))
    const { container } = renderTab({ themes: [theme({ id: 't1', name: '暗色', mode: 'light' })] })

    fireEvent.click(buttonWith(container, '编辑'))
    expect((container.querySelector('select[aria-label="明暗模式"]') as HTMLSelectElement).value).toBe('light')
    fireEvent.change(container.querySelector('select[aria-label="明暗模式"]')!, { target: { value: 'dark' } })
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存主题'))
      await Promise.resolve()
    })
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { mode: string }
    expect(body.mode).toBe('dark')
  })
})

describe('visual theme workshop and mode switching', () => {
  it('calls onThemeModeChange when applying a visual theme so light presets switch the base palette', async () => {
    stubFetch(() => Promise.resolve(new Response(JSON.stringify({
      theme: theme({ id: 't-light', name: '暖羊皮纸琥珀', active: true, mode: 'light' }),
    }), { status: 200 })))
    const onThemeModeChange = vi.fn()
    render(
      <ProfileThemeTab
        sessionId={sessionId}
        profile={null}
        themes={[]}
        quickReplies={[]}
        t={t}
        onThemeModeChange={onThemeModeChange}
        onReload={() => Promise.resolve()}
        onStatus={() => {}}
        onError={() => {}}
      />,
    )
    // Select the light preset button and save.
    fireEvent.click(buttonWith(document.body, '暖羊皮纸琥珀'))
    await act(async () => {
      fireEvent.click(buttonWith(document.body, '保存并应用视觉方案'))
      await Promise.resolve()
    })
    expect(onThemeModeChange).toHaveBeenCalledWith('light')
  })

  it('saves and applies customizable double-frame bubble variables from the Blush Diary preset', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response(JSON.stringify({
      theme: theme({
        id: 't-blush',
        name: '柔粉手账双框',
        active: true,
        mode: 'light',
        variables: {
          '--tavern-bubble-style': 'double-frame',
          '--tavern-assistant-bg': '#fff8fa',
          '--tavern-assistant-inner-border': '#ebd98c',
          '--tavern-user-bg': '#fff0f4',
          '--tavern-font-size': '16px',
          '--tavern-bubble-radius': '18px',
        },
      }),
    }), { status: 200 })))
    const onThemeModeChange = vi.fn()
    const { container } = render(
      <ProfileThemeTab
        sessionId={sessionId}
        profile={null}
        themes={[]}
        quickReplies={[]}
        t={t}
        onThemeModeChange={onThemeModeChange}
        onReload={() => Promise.resolve()}
        onStatus={() => {}}
        onError={() => {}}
      />,
    )

    fireEvent.click(buttonWith(container, '柔粉手账双框'))
    await act(async () => {
      fireEvent.click(buttonWith(container, '保存并应用视觉方案'))
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      mode: string
      variables: Record<string, string>
    }
    expect(body.mode).toBe('light')
    expect(body.variables['--tavern-bubble-style']).toBe('double-frame')
    expect(body.variables['--tavern-assistant-bg']).toBe('#fff8fa')
    expect(body.variables['--tavern-assistant-inner-border']).toBe('#ebd98c')
    expect(body.variables['--tavern-user-bg']).toBe('#fff0f4')
    expect(body.variables['--tavern-font-size']).toBe('16px')
    expect(body.variables['--tavern-bubble-radius']).toBe('18px')
    expect(document.documentElement.dataset['tavernBubbleStyle']).toBe('double-frame')
    expect(onThemeModeChange).toHaveBeenCalledWith('light')
  })
})
