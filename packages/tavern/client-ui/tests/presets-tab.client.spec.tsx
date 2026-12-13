// @vitest-environment jsdom
/**
 * The studio's preset tab: the save form's validation and defaults, the saved
 * preset's card summary, and the delete action that only a non-default preset
 * offers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { TavernPreset } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { PresetsTab } from '../src/client/studio/PresetsTab.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

/** One stored preset with the fields the tab reads. */
function preset(overrides: Partial<TavernPreset> & Pick<TavernPreset, 'id' | 'name'>): TavernPreset {
  return {
    sampling: { temperature: 0.8, topP: 0.95, maxTokens: 2048 },
    promptOrder: ['main'],
    prompts: [],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

/** Render the tab with recording callbacks. */
function renderTab(presets: readonly TavernPreset[]) {
  const onReload = vi.fn(() => Promise.resolve())
  const onStatus = vi.fn()
  const onError = vi.fn()
  const view = render(
    <PresetsTab presets={presets} t={t} onReload={onReload} onStatus={onStatus} onError={onError} />,
  )
  return { ...view, onReload, onStatus, onError }
}

/** A fetch stub whose calls carry the request init a test asserts on. */
type FetchCall = readonly [string | URL | Request, RequestInit | undefined]

/** Stub `fetch` with a response and return the recorded calls. */
function stubFetch(respond: () => Promise<Response>): ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } } {
  const fetchMock = vi.fn((_input: string | URL | Request, _init?: RequestInit) => respond())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock as ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } }
}

/** Stub `fetch` to reject with a value that is not an Error. */
function stubFetchReject(reason: string): ReturnType<typeof vi.fn> {
  // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the component's `String(error)` arm needs a non-Error rejection
  const fetchMock = vi.fn(() => Promise.reject(reason))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
describe('save form', () => {
  it('refuses a blank name without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container, onStatus } = renderTab([])

    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onStatus).not.toHaveBeenCalled()
  })

  it('saves a preset with the form values and reloads', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"preset":{"id":"p"}}', { status: 200 })))
    const { container, onReload, onStatus } = renderTab([])

    const name = container.querySelector('input[type="text"]') as HTMLInputElement
    const inputs = container.querySelectorAll('input[type="text"]')
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(name, { target: { value: '  新预设  ' } })
    fireEvent.change(inputs[1]!, { target: { value: '0.4' } })
    fireEvent.change(inputs[2]!, { target: { value: '0.7' } })
    fireEvent.change(inputs[3]!, { target: { value: '900' } })
    fireEvent.change(textarea, { target: { value: '主提示词正文' } })

    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      name: string
      sampling: { temperature: number; topP: number; maxTokens: number }
      prompts: { content: string; name: string }[]
    }
    expect(body.name).toBe('新预设')
    expect(body.sampling).toEqual({ temperature: 0.4, topP: 0.7, maxTokens: 900 })
    expect(body.prompts[0]!.content).toBe('主提示词正文')
    expect(body.prompts[0]!.name).toBe('主系统提示词')
    expect(onStatus).toHaveBeenCalledWith('预设已保存')
    expect(onReload).toHaveBeenCalled()
  })

  it('falls back to the defaults for an unusable sampling value', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"preset":{"id":"p"}}', { status: 200 })))
    const { container } = renderTab([])

    const inputs = container.querySelectorAll('input[type="text"]')
    fireEvent.change(inputs[0]!, { target: { value: '默认回退' } })
    fireEvent.change(inputs[1]!, { target: { value: 'abc' } })
    fireEvent.change(inputs[2]!, { target: { value: '' } })
    fireEvent.change(inputs[3]!, { target: { value: '1' } })

    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      sampling: { temperature: number; topP: number; maxTokens: number }
    }
    expect(body.sampling.temperature).toBe(0.8)
    expect(body.sampling.topP).toBe(0.95)
    // The floor is 64 tokens.
    expect(body.sampling.maxTokens).toBe(64)
  })

  it('falls back to the default token budget for a zero value', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"preset":{"id":"p"}}', { status: 200 })))
    const { container } = renderTab([])

    const inputs = container.querySelectorAll('input[type="text"]')
    fireEvent.change(inputs[0]!, { target: { value: '零上限' } })
    // A zero parses to a falsy number, so the default applies rather than the floor.
    fireEvent.change(inputs[3]!, { target: { value: '0' } })

    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      sampling: { maxTokens: number }
    }
    expect(body.sampling.maxTokens).toBe(2048)
  })

  it('reports a failed save through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"写入失败"}', { status: 500 })))
    const { container, onError, onStatus } = renderTab([])

    fireEvent.change(container.querySelector('input[type="text"]')!, { target: { value: '会失败的' } })
    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })

    expect(onError).toHaveBeenCalledWith('写入失败')
    expect(onStatus).not.toHaveBeenCalled()
  })

  it('reports a rejection that is not an Error through onError', async () => {
    stubFetchReject('裸字符串错误')
    const { container, onError } = renderTab([])

    fireEvent.change(container.querySelector('input[type="text"]')!, { target: { value: '裸错误' } })
    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })

    expect(onError).toHaveBeenCalledWith('裸字符串错误')
  })
})

describe('preset list', () => {
  it('marks the default preset and hides its delete action', () => {
    const { container } = renderTab([
      preset({ id: 'p1', name: '默认预设', isDefault: true }),
      preset({ id: 'p2', name: '普通预设' }),
    ])
    const rows = container.querySelectorAll('[class*="cardRow"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.textContent).toContain('（默认）')
    expect(rows[0]!.querySelector('button')).toBeNull()
    expect(rows[1]!.querySelector('button')).not.toBeNull()
  })

  it('summarizes a preset whose sampling omits every field', () => {
    const { container } = renderTab([
      preset({ id: 'p1', name: '空采样', sampling: {} }),
    ])
    expect(container.textContent).toContain('温度=- · topP=- · 上限=-')
  })

  it('deletes a non-default preset and reloads', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onReload } = renderTab([preset({ id: 'p2', name: '普通预设' })])

    await act(async () => {
      fireEvent.click(container.querySelectorAll('button')[1]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('DELETE')
  })

  it('reports a failed delete through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"删除失败"}', { status: 500 })))
    const { container, onError } = renderTab([preset({ id: 'p2', name: '普通预设' })])

    await act(async () => {
      fireEvent.click(container.querySelectorAll('button')[1]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('删除失败') })
  })

  it('reports a delete rejection that is not an Error', async () => {
    stubFetchReject('裸删除错误')
    const { container, onError } = renderTab([preset({ id: 'p2', name: '普通预设' })])

    await act(async () => {
      fireEvent.click(container.querySelectorAll('button')[1]!)
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸删除错误') })
  })
})
