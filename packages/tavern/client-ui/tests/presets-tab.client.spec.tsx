// @vitest-environment jsdom
/**
 * The studio's preset tab: the save form's validation and defaults, the slot
 * layout a save preserves, the preset's card summary, the edit and cancel
 * actions, and the delete action that only a non-default preset offers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { TavernPreset, TavernPresetPromptItem } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { PresetsTab, buildPresetOrder, buildPresetPrompts, presetJailbreakOf } from '../src/client/studio/PresetsTab.tsx'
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

/** One preset prompt item. */
function prompt(identifier: string, content: string, marker = false): TavernPresetPromptItem {
  return {
    identifier,
    name: identifier,
    role: 'system',
    content,
    enabled: true,
    marker,
  }
}

/** The ten-slot layout the default preset ships with. */
function tenSlotPreset(id = 'p1'): TavernPreset {
  return preset({
    id,
    name: '默认预设',
    isDefault: true,
    promptOrder: [
      'main',
      'worldInfoBefore',
      'charDescription',
      'charPersonality',
      'scenario',
      'personaDescription',
      'worldInfoAfter',
      'dialogueExamples',
      'chatHistory',
      'jailbreak',
    ],
    prompts: [
      prompt('main', '旧主提示词'),
      prompt('worldInfoBefore', '', true),
      prompt('charDescription', '', true),
      prompt('charPersonality', '', true),
      prompt('scenario', '', true),
      prompt('personaDescription', '', true),
      prompt('worldInfoAfter', '', true),
      prompt('dialogueExamples', '', true),
      prompt('chatHistory', '', true),
      prompt('jailbreak', '旧越狱词'),
    ],
  })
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

/** The first button inside a row whose text contains the label. */
function rowButton(container: HTMLElement, rowIndex: number, label: string): HTMLButtonElement {
  const row = container.querySelectorAll('[class*="cardRow"]')[rowIndex]!
  const found = Array.from(row.querySelectorAll('button')).find(b => b.textContent?.includes(label))
  if (found === undefined) throw new Error(`no button containing ${label} in row ${rowIndex}`)
  return found
}

describe('preset slot helpers', () => {
  it('keeps every slot and only replaces the main prompt', () => {
    const template = tenSlotPreset()
    const prompts = buildPresetPrompts(template, '主系统提示词', '新内容')
    expect(prompts).toHaveLength(10)
    expect(prompts[0]!.identifier).toBe('main')
    expect(prompts[0]!.content).toBe('新内容')
    expect(prompts[0]!.name).toBe('主系统提示词')
    expect(prompts[0]!.marker).toBe(false)
    expect(prompts[9]!.identifier).toBe('jailbreak')
    expect(prompts[9]!.content).toBe('旧越狱词')
    expect(prompts.filter(p => p.marker === true)).toHaveLength(8)
    // The template is copied, not mutated in place.
    expect(template.prompts[0]!.content).toBe('旧主提示词')
  })

  it('prepends a main prompt when the template has none', () => {
    const template = preset({ id: 'p1', name: '无主', prompts: [prompt('jailbreak', '旧越狱词')], promptOrder: ['jailbreak'] })
    const prompts = buildPresetPrompts(template, '主系统提示词', '新内容')
    expect(prompts).toHaveLength(2)
    expect(prompts[0]!.identifier).toBe('main')
    expect(prompts[1]!.identifier).toBe('jailbreak')
  })

  it('falls back to a single main prompt without a template', () => {
    const prompts = buildPresetPrompts(undefined, '主系统提示词', '新内容')
    expect(prompts).toEqual([expect.objectContaining({ identifier: 'main', content: '新内容', marker: false })])
  })

  it('keeps the template order and guarantees main is in it', () => {
    const template = tenSlotPreset()
    expect(buildPresetOrder(template)).toEqual([
      'main', 'worldInfoBefore', 'charDescription', 'charPersonality', 'scenario',
      'personaDescription', 'worldInfoAfter', 'dialogueExamples', 'chatHistory', 'jailbreak',
    ])
    expect(buildPresetOrder(preset({ id: 'p1', name: '无主', promptOrder: ['jailbreak'] }))).toEqual(['main', 'jailbreak'])
    expect(buildPresetOrder(undefined)).toEqual(['main'])
    expect(buildPresetOrder(preset({ id: 'p1', name: '空序', promptOrder: [] }))).toEqual(['main'])
  })
})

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

  it('a new preset inherits the template slots instead of collapsing to main', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"preset":{"id":"p"}}', { status: 200 })))
    const { container } = renderTab([tenSlotPreset()])

    const name = container.querySelector('input[type="text"]') as HTMLInputElement
    fireEvent.change(name, { target: { value: '新预设' } })
    fireEvent.change(container.querySelector('textarea')!, { target: { value: '新的主提示词' } })

    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      id?: string
      promptOrder: string[]
      prompts: { identifier: string; content: string }[]
    }
    expect(body.id).toBeUndefined()
    expect(body.promptOrder).toHaveLength(10)
    expect(body.prompts).toHaveLength(10)
    expect(body.prompts.find(p => p.identifier === 'main')!.content).toBe('新的主提示词')
    expect(body.prompts.find(p => p.identifier === 'jailbreak')!.content).toBe('旧越狱词')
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
    expect(body.sampling.maxTokens).toBe(16384)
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

describe('editing a preset', () => {
  it('fills the form from the clicked preset and saves it by id keeping its slots', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"preset":{"id":"p2"}}', { status: 200 })))
    const stored = preset({
      id: 'p2',
      name: '哥特悬疑',
      sampling: { temperature: 0.6, topP: 0.9, maxTokens: 1024 },
      promptOrder: ['main', 'worldInfoBefore', 'chatHistory'],
      prompts: [prompt('main', '旧文案'), prompt('worldInfoBefore', '', true), prompt('chatHistory', '', true)],
    })
    const { container, onReload, onStatus } = renderTab([stored])

    fireEvent.click(rowButton(container, 0, '编辑'))

    const name = container.querySelector('input[aria-label="预设名称"]') as HTMLInputElement
    const inputs = container.querySelectorAll<HTMLInputElement>('input[type="text"]')
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(name.value).toBe('哥特悬疑')
    expect(inputs[1]!.value).toBe('0.6')
    expect(inputs[2]!.value).toBe('0.9')
    expect(inputs[3]!.value).toBe('1024')
    expect(textarea.value).toBe('旧文案')

    fireEvent.change(textarea, { target: { value: '改过的文案' } })
    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      id: string
      name: string
      promptOrder: string[]
      prompts: { identifier: string; content: string }[]
    }
    expect(body.id).toBe('p2')
    expect(body.name).toBe('哥特悬疑')
    expect(body.promptOrder).toEqual(['main', 'worldInfoBefore', 'chatHistory'])
    expect(body.prompts).toHaveLength(3)
    expect(body.prompts.find(p => p.identifier === 'main')!.content).toBe('改过的文案')
    expect(onStatus).toHaveBeenCalledWith('预设已保存')
    expect(onReload).toHaveBeenCalled()
  })

  it('falls back to the form defaults when the edited preset omits its sampling fields', () => {
    const stored = preset({
      id: 'p2',
      name: '空采样',
      sampling: {},
      promptOrder: ['jailbreak'],
      prompts: [prompt('jailbreak', '旧越狱词')],
    })
    const { container } = renderTab([stored])

    fireEvent.click(rowButton(container, 0, '编辑'))
    const inputs = container.querySelectorAll<HTMLInputElement>('input[type="text"]')
    expect(inputs[1]!.value).toBe('0.8')
    expect(inputs[2]!.value).toBe('0.95')
    expect(inputs[3]!.value).toBe('16384')
    // The preset has no main slot, so the form starts empty.
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
  })

  it('cancel edit clears the form without calling the API', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{}', { status: 200 })))
    const { container } = renderTab([tenSlotPreset()])

    fireEvent.click(rowButton(container, 0, '编辑'))
    expect((container.querySelector('input[aria-label="预设名称"]') as HTMLInputElement).value).toBe('默认预设')
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('旧主提示词')

    fireEvent.click(container.querySelectorAll('button')[1]!)
    expect((container.querySelector('input[aria-label="预设名称"]') as HTMLInputElement).value).toBe('')
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('preset list', () => {
  it('marks the default preset with an edit action but no delete action', () => {
    const { container } = renderTab([
      preset({ id: 'p1', name: '默认预设', isDefault: true }),
      preset({ id: 'p2', name: '普通预设' }),
    ])
    const rows = container.querySelectorAll('[class*="cardRow"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.textContent).toContain('（默认）')
    expect(rows[0]!.textContent).toContain('编辑')
    expect(rows[0]!.textContent).not.toContain('删除')
    expect(rows[1]!.textContent).toContain('编辑')
    expect(rows[1]!.textContent).toContain('删除')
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
      fireEvent.click(rowButton(container, 0, '删除'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onReload).toHaveBeenCalled() })
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('DELETE')
  })

  it('reports a failed delete through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"删除失败"}', { status: 500 })))
    const { container, onError } = renderTab([preset({ id: 'p2', name: '普通预设' })])

    await act(async () => {
      fireEvent.click(rowButton(container, 0, '删除'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('删除失败') })
  })

  it('reports a delete rejection that is not an Error', async () => {
    stubFetchReject('裸删除错误')
    const { container, onError } = renderTab([preset({ id: 'p2', name: '普通预设' })])

    await act(async () => {
      fireEvent.click(rowButton(container, 0, '删除'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(onError).toHaveBeenCalledWith('裸删除错误') })
  })
})

describe('extended preset fields', () => {
  it('editing fills the jailbreak, sampling penalties, stop words and world info fields and saves them back', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"preset":{}}', { status: 200 })))
    const stored = preset({
      id: 'p2', name: '扩展预设',
      sampling: { temperature: 0.6, topP: 0.9, maxTokens: 1024, presencePenalty: 0.3, frequencyPenalty: -0.2, stop: ['END', 'STOP'] },
      promptOrder: ['main', 'jailbreak'],
      prompts: [prompt('main', '旧文案'), prompt('jailbreak', '旧越狱词')],
      wiDepth: 2, wiScanDepth: 6, wiRecursive: true,
    })
    const { container, onReload } = renderTab([stored])

    fireEvent.click(rowButton(container, 0, '编辑'))
    expect((container.querySelector('textarea[aria-label="越狱提示词 (Jailbreak)"]') as HTMLTextAreaElement).value).toBe('旧越狱词')
    // Presence/frequency/stop/WI inputs are wrapped in labels without aria-label; read them by position instead.
    const textInputs = [...container.querySelectorAll('input[type="text"]')] as HTMLInputElement[]
    expect(textInputs.map(i => i.value)).toContain('0.3')
    expect(textInputs.map(i => i.value)).toContain('-0.2')
    expect(textInputs.map(i => i.value)).toContain('END, STOP')
    expect(textInputs.map(i => i.value)).toContain('2')
    expect(textInputs.map(i => i.value)).toContain('6')

    fireEvent.change(container.querySelector('textarea[aria-label="越狱提示词 (Jailbreak)"]')!, { target: { value: '新越狱词' } })
    const wiInputs = [...container.querySelectorAll('label')].filter(l => l.textContent?.includes('世界书'))
    for (const label of wiInputs) {
      const input = label.querySelector('input')!
      if (label.textContent?.includes('递归扫描')) fireEvent.click(input)
      else fireEvent.change(input, { target: { value: label.textContent?.includes('注入深度') ? '3' : '8' } })
    }
    const penaltyLabels = [...container.querySelectorAll('label')].filter(l => /存在惩罚|频率惩罚|停止词/.test(l.textContent ?? ''))
    for (const label of penaltyLabels) {
      const input = label.querySelector('input')!
      const text = label.textContent ?? ''
      if (text.includes('存在惩罚')) fireEvent.change(input, { target: { value: '0.5' } })
      if (text.includes('频率惩罚')) fireEvent.change(input, { target: { value: '0.1' } })
      if (text.includes('停止词')) fireEvent.change(input, { target: { value: 'END, STOP, NEW' } })
    }

    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<string, unknown> & {
      sampling: Record<string, unknown>
      prompts: { identifier: string; content: string }[]
    }
    expect(body.id).toBe('p2')
    expect(body.sampling).toEqual({
      temperature: 0.6, topP: 0.9, maxTokens: 1024, presencePenalty: 0.5, frequencyPenalty: 0.1, stop: ['END', 'STOP', 'NEW'],
    })
    expect(body.prompts.find(p => p.identifier === 'jailbreak')!.content).toBe('新越狱词')
    expect(body.wiDepth).toBe(3)
    expect(body.wiScanDepth).toBe(8)
    expect(body.wiRecursive).toBeUndefined()
    expect(onReload).toHaveBeenCalled()
  })

  it('new preset with a jailbreak typed replaces the template jailbreak', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"preset":{}}', { status: 200 })))
    const { container } = renderTab([tenSlotPreset()])

    fireEvent.change(container.querySelector('input[aria-label="预设名称"]')!, { target: { value: '带越狱的新预设' } })
    fireEvent.change(container.querySelector('textarea[aria-label="越狱提示词 (Jailbreak)"]')!, { target: { value: '新越狱词' } })
    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      prompts: { identifier: string; content: string }[]
      promptOrder: string[]
    }
    expect(body.prompts.find(p => p.identifier === 'jailbreak')!.content).toBe('新越狱词')
    expect(body.promptOrder).toHaveLength(10)
  })

  it('a preset with an unusable numeric penalty emits zero and omits blank world info fields', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"preset":{}}', { status: 200 })))
    const { container } = renderTab([])

    fireEvent.change(container.querySelector('input[aria-label="预设名称"]')!, { target: { value: '零惩罚' } })
    for (const label of [...container.querySelectorAll('label')]) {
      const text = label.textContent ?? ''
      const input = label.querySelector('input[type="text"]') as HTMLInputElement | null
      if (input === null) continue
      if (text.includes('存在惩罚')) fireEvent.change(input, { target: { value: 'abc' } })
      if (text.includes('频率惩罚')) fireEvent.change(input, { target: { value: '0' } })
      if (text.includes('世界书注入深度')) fireEvent.change(input, { target: { value: 'abc' } })
      if (text.includes('世界书扫描深度')) fireEvent.change(input, { target: { value: '0' } })
    }
    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      sampling: Record<string, unknown>
      wiDepth?: number
      wiScanDepth?: number
      wiRecursive?: boolean
    }
    expect(body.sampling).toMatchObject({ presencePenalty: 0, frequencyPenalty: 0 })
    expect(body.wiDepth).toBe(0)
    expect(body.wiScanDepth).toBe(0)
    expect(body.wiRecursive).toBeUndefined()
  })

  it('presetJailbreakOf reads the jailbreak slot or an empty string', () => {
    expect(presetJailbreakOf(tenSlotPreset())).toBe('旧越狱词')
    expect(presetJailbreakOf(preset({ id: 'p1', name: '无越狱' }))).toBe('')
    expect(presetJailbreakOf(undefined)).toBe('')
  })
})
describe('wiRecursive save', () => {
  it('sends wiRecursive true when the checkbox is ticked', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"preset":{}}', { status: 200 })))
    const stored = preset({ id: 'p2', name: '递归预设', promptOrder: ['main'], prompts: [prompt('main', '旧文案')] })
    const { container } = renderTab([stored])

    fireEvent.click(rowButton(container, 0, '编辑'))
    const labels = [...container.querySelectorAll('label')]
    const recursiveLabel = labels.find(l => l.textContent?.includes('递归扫描'))!
    fireEvent.click(recursiveLabel.querySelector('input')!)
    await act(async () => {
      fireEvent.click(container.querySelector('button')!)
      await Promise.resolve()
    })
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as { wiRecursive?: boolean }
    expect(body.wiRecursive).toBe(true)
  })
})


describe('wide prompt manager keyboard close', () => {
  it('closes the wide prompt manager modal when pressing Escape', () => {
    const { container } = renderTab([tenSlotPreset()])
    const wideBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(zh['presets.wideEdit']))!
    fireEvent.click(wideBtn)
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })
})
