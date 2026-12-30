// @vitest-environment jsdom
/**
 * Card Workbench modal: the four starting-task flows, grouped resource picking,
 * launch focus mapping, and target validation.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {
  TavernCardSummary,
  TavernPreset,
  TavernScriptRecord,
  TavernWorldInfoBook,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import {
  buildCardWorkbenchPrompt,
  TavernCardWorkbenchOverlay,
  type CardWorkbenchLaunchFocus,
} from '../src/client/TavernCardWorkbenchModal.tsx'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

const CARDS: readonly TavernCardSummary[] = [
  {
    cardId: 'card-1', cardRevisionId: 'rev-1', name: '伊丽丝', creator: '', tags: [],
    greetingCount: 1, firstGreetingPreview: '', createdAt: 0, updatedAt: 0,
    hasAvatar: false, worldInfoCount: 0, regexCount: 0,
  },
  {
    cardId: 'card-2', cardRevisionId: 'rev-2', name: '林见深', creator: '', tags: [],
    greetingCount: 1, firstGreetingPreview: '', createdAt: 0, updatedAt: 0,
    hasAvatar: false, worldInfoCount: 0, regexCount: 0,
  },
]

const SCRIPTS: readonly TavernScriptRecord[] = [
  { id: 'script-1', title: '雨夜庄园', chunks: [], chunkCount: 0, cursorIndex: 0, createdAt: 0, updatedAt: 0 },
]

const BOOKS: readonly TavernWorldInfoBook[] = [
  { id: 'book-1', name: '庄园设定', enabled: true, entries: [], createdAt: 0, updatedAt: 0 },
]

const PRESETS: readonly TavernPreset[] = [
  {
    id: 'preset-1', name: '克制叙事', isDefault: true, sampling: { temperature: 1, topP: 1, maxTokens: 1 },
    promptOrder: [], prompts: [], createdAt: 0, updatedAt: 0,
  },
]

/** Stub the three asset endpoints the modal loads on open. */
function stubAssets(overrides: {
  readonly scripts?: readonly TavernScriptRecord[]
  readonly books?: readonly TavernWorldInfoBook[]
  readonly presets?: readonly TavernPreset[]
} = {}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url.includes('/scripts')) {
      return Promise.resolve(new Response(JSON.stringify({ scripts: overrides.scripts ?? SCRIPTS }), { status: 200 }))
    }
    if (url.includes('/worldbooks')) {
      return Promise.resolve(new Response(JSON.stringify({ books: overrides.books ?? BOOKS }), { status: 200 }))
    }
    if (url.includes('/presets')) {
      return Promise.resolve(new Response(JSON.stringify({ presets: overrides.presets ?? PRESETS }), { status: 200 }))
    }
    return Promise.resolve(new Response('{}', { status: 200 }))
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** Render the host-injected overlay with the given open state. */
function renderOverlay(open = true, options: { readonly cards?: readonly TavernCardSummary[] } = {}) {
  const onClose = vi.fn()
  const onLaunch = vi.fn(async (_prompt: string, _focus?: CardWorkbenchLaunchFocus) => {})
  const view = render(
    <TavernCardWorkbenchOverlay
      useOpen={bindSnapshotSelector(createSnapshotStore(open))}
      useCards={bindSnapshotSelector(createSnapshotStore(options.cards ?? CARDS))}
      onClose={onClose}
      onLaunch={onLaunch}
      t={t}
    />,
  )
  return { ...view, onClose, onLaunch }
}

/** Select one of the four task cards. */
function pickTask(kind: string): void {
  fireEvent.click(document.querySelector<HTMLButtonElement>(`[data-workbench-task="${kind}"]`)!)
}

/** Click the primary submit button. */
async function submit(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: zh['cardWorkbench.startBtn'] }))
    await Promise.resolve()
  })
}

describe('buildCardWorkbenchPrompt', () => {
  it.each([
    ['card', 'Character card'],
    ['script', 'Script'],
    ['worldbook', 'Worldbook'],
    ['preset', 'Preset'],
  ] as const)('使用当前语言标注 %s，并保留工具参数原值', (targetKind, label) => {
    const prompt = buildCardWorkbenchPrompt({ task: 'edit-resource', targetKind, targetId: 'item' }, makeTranslate(en))
    expect(prompt).toContain(`${label} "item"`)
    expect(prompt).toContain(`detailKind="${targetKind}"`)
    expect(prompt).not.toMatch(/[\u4e00-\u9fff\u300c\u300d]/u)
  })

  it.each([
    ['en', en],
    ['de', de],
    ['es', es],
    ['fr', fr],
    ['pt', pt],
    ['ru', ru],
  ] as const)('non-CJK locale %s produces coherent prompts without CJK characters', (_code, dict) => {
    const translate = makeTranslate(dict)
    for (const task of ['edit-card', 'from-script', 'edit-resource', 'blank'] as const) {
      const prompt = buildCardWorkbenchPrompt(
        { task, targetKind: 'worldbook', targetId: 'wb-1', targetName: 'Manor Lore', notes: 'keep tone calm' },
        translate,
      )
      expect(prompt).toContain('tavern_list_assets')
      expect(prompt).toContain('keep tone calm')
      expect(prompt).not.toMatch(/[\u4e00-\u9fff\u300c\u300d]/u)
    }
  })

  it('ja locale produces Japanese prompt with localized asset label', () => {
    const prompt = buildCardWorkbenchPrompt(
      { task: 'edit-resource', targetKind: 'worldbook', targetId: 'wb-1', targetName: '屋敷設定', notes: '簡潔に' },
      makeTranslate(ja),
    )
    expect(prompt).toContain('ワールドブック「屋敷設定」')
    expect(prompt).toContain('detailKind="worldbook"')
    expect(prompt).toContain('呼び出し')
    expect(prompt).toContain('簡潔に')
  })

  it('asks the Agent to read the target via tavern_list_assets and wait for confirmation', () => {
    const prompt = buildCardWorkbenchPrompt({
      task: 'edit-card', targetKind: 'card', targetId: 'card-1', targetName: '伊丽丝', notes: '语气更克制',
    }, t)
    expect(prompt).toContain('tavern_list_assets')
    expect(prompt).toContain('card-1')
    expect(prompt).toContain('最小')
    expect(prompt).toContain('确认')
    expect(prompt).toContain('语气更克制')
  })
})

describe('TavernCardWorkbenchOverlay', () => {
  it('edit-card selects a card, appends notes, and launches with the cards focus', async () => {
    stubAssets()
    const { onLaunch, onClose } = renderOverlay()
    await waitFor(() => { expect(screen.getByLabelText<HTMLSelectElement>(zh['cardWorkbench.selectCardLabel'])).toBeDefined() })

    fireEvent.change(screen.getByLabelText(zh['cardWorkbench.selectCardLabel']), { target: { value: 'card-2' } })
    fireEvent.change(screen.getByLabelText(zh['cardWorkbench.extraNotesLabel']), { target: { value: '补充 MVU 状态栏' } })
    await submit()

    expect(onLaunch).toHaveBeenCalledOnce()
    const [prompt, focus] = onLaunch.mock.calls[0]!
    expect(prompt).toContain('tavern_list_assets')
    expect(prompt).toContain('detailKind="card"')
    expect(prompt).toContain('card-2')
    expect(prompt).toContain('林见深')
    expect(prompt).toContain('补充 MVU 状态栏')
    expect(prompt).toContain('确认')
    expect(focus).toEqual({ tab: 'cards', resourceId: 'card-2' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('from-script selects a script and launches with the story focus', async () => {
    stubAssets()
    const { onLaunch, onClose } = renderOverlay()
    pickTask('from-script')
    await waitFor(() => { expect(screen.getByRole('option', { name: '雨夜庄园' })).toBeDefined() })

    fireEvent.change(screen.getByLabelText(zh['cardWorkbench.selectScriptLabel']), { target: { value: 'script-1' } })
    await submit()

    const [prompt, focus] = onLaunch.mock.calls[0]!
    expect(prompt).toContain('tavern_list_assets')
    expect(prompt).toContain('detailKind="script"')
    expect(prompt).toContain('script-1')
    expect(prompt).toContain('确认')
    expect(focus).toEqual({ tab: 'story', resourceId: 'script-1' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('edit-resource renders three optgroups and maps each group to its studio tab', async () => {
    stubAssets()
    const { onLaunch } = renderOverlay()
    pickTask('edit-resource')
    await waitFor(() => { expect(screen.getByRole('option', { name: '庄园设定' })).toBeDefined() })

    const picker = screen.getByLabelText<HTMLSelectElement>(zh['cardWorkbench.selectResourceLabel'])
    const groups = within(picker).getAllByRole('group')
    expect(groups.map(group => group.getAttribute('label'))).toEqual([
      zh['cardWorkbench.groupScripts'],
      zh['cardWorkbench.groupWorldBooks'],
      zh['cardWorkbench.groupPresets'],
    ])

    fireEvent.change(picker, { target: { value: 'worldbook:book-1' } })
    await submit()
    expect(onLaunch.mock.calls[0]![1]).toEqual({ tab: 'world', resourceId: 'book-1' })
    expect(onLaunch.mock.calls[0]![0]).toContain('detailKind="worldbook"')

    onLaunch.mockClear()
    pickTask('edit-resource')
    fireEvent.change(picker, { target: { value: 'preset:preset-1' } })
    await submit()
    expect(onLaunch.mock.calls[0]![1]).toEqual({ tab: 'presets', resourceId: 'preset-1' })
    expect(onLaunch.mock.calls[0]![0]).toContain('detailKind="preset"')
  })

  it('blank submits immediately without a target selector or focus', async () => {
    const fetchMock = stubAssets()
    const { onLaunch, onClose } = renderOverlay()
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(3)

    pickTask('blank')
    expect(screen.queryByLabelText(zh['cardWorkbench.selectCardLabel'])).toBeNull()
    expect(screen.queryByLabelText(zh['cardWorkbench.selectResourceLabel'])).toBeNull()
    await submit()

    expect(onLaunch).toHaveBeenCalledOnce()
    const [prompt, focus] = onLaunch.mock.calls[0]!
    expect(prompt).toContain('tavern_list_assets')
    expect(prompt).toContain('确认')
    expect(focus).toBeUndefined()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('shows the needTarget alert and does not launch when a non-blank task has no target', async () => {
    stubAssets()
    const { onLaunch, onClose } = renderOverlay()
    await waitFor(() => { expect(screen.getByRole('option', { name: '伊丽丝' })).toBeDefined() })

    await submit()
    expect(screen.getByRole('alert').textContent).toBe(zh['cardWorkbench.needTarget'])
    expect(onLaunch).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    pickTask('from-script')
    await submit()
    expect(screen.getByRole('alert').textContent).toBe(zh['cardWorkbench.needTarget'])

    pickTask('edit-resource')
    await submit()
    expect(screen.getByRole('alert').textContent).toBe(zh['cardWorkbench.needTarget'])
    expect(onLaunch).not.toHaveBeenCalled()
  })

  it('survives failed asset loads and shows the empty hints', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    renderOverlay(true, { cards: [] })
    await waitFor(() => { expect(screen.getByText(zh['cardWorkbench.emptyCards'])).toBeDefined() })
    pickTask('from-script')
    expect(screen.getByText(zh['cardWorkbench.emptyScripts'])).toBeDefined()
    pickTask('edit-resource')
    expect(screen.getByText(zh['cardWorkbench.emptyResources'])).toBeDefined()
  })

  it('uses role="group" for aria-pressed task buttons', async () => {
    stubAssets()
    renderOverlay()
    await waitFor(() => { expect(screen.getByRole('group', { name: zh['cardWorkbench.title'] })).toBeDefined() })
    expect(screen.queryByRole('radiogroup')).toBeNull()
    const editBtn = document.querySelector<HTMLButtonElement>('[data-workbench-task="edit-card"]')!
    expect(editBtn.getAttribute('aria-pressed')).toBe('true')
  })

  it('disables controls and ignores close while launching', async () => {
    stubAssets()
    const deferred = Promise.withResolvers<undefined>()
    const onClose = vi.fn()
    const onLaunch = vi.fn(() => deferred.promise)
    render(
      <TavernCardWorkbenchOverlay
        useOpen={bindSnapshotSelector(createSnapshotStore(true))}
        useCards={bindSnapshotSelector(createSnapshotStore(CARDS))}
        onClose={onClose}
        onLaunch={onLaunch}
        t={t}
      />,
    )
    await waitFor(() => { expect(screen.getByRole('option', { name: '伊丽丝' })).toBeDefined() })
    fireEvent.change(screen.getByLabelText(zh['cardWorkbench.selectCardLabel']), { target: { value: 'card-1' } })

    fireEvent.click(screen.getByRole('button', { name: zh['cardWorkbench.startBtn'] }))
    expect(onLaunch).toHaveBeenCalledOnce()

    expect(screen.getByLabelText<HTMLSelectElement>(zh['cardWorkbench.selectCardLabel']).disabled).toBe(true)
    expect(screen.getByLabelText<HTMLTextAreaElement>(zh['cardWorkbench.extraNotesLabel']).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh['cardWorkbench.startBtn'] }).disabled).toBe(true)
    expect(document.querySelector<HTMLButtonElement>('[data-workbench-task="blank"]')!.disabled).toBe(true)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      deferred.resolve(undefined)
      await Promise.resolve()
    })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('ignores stale launch resolution after the modal closes and reopens', async () => {
    stubAssets()
    const openStore = createSnapshotStore(true)
    const deferred = Promise.withResolvers<undefined>()
    const onClose = vi.fn()
    const onLaunch = vi.fn(() => deferred.promise)
    render(
      <TavernCardWorkbenchOverlay
        useOpen={bindSnapshotSelector(openStore)}
        useCards={bindSnapshotSelector(createSnapshotStore(CARDS))}
        onClose={onClose}
        onLaunch={onLaunch}
        t={t}
      />,
    )
    await waitFor(() => { expect(screen.getByRole('option', { name: '伊丽丝' })).toBeDefined() })
    fireEvent.change(screen.getByLabelText(zh['cardWorkbench.selectCardLabel']), { target: { value: 'card-1' } })
    fireEvent.click(screen.getByRole('button', { name: zh['cardWorkbench.startBtn'] }))

    act(() => { openStore.set(false) })
    act(() => { openStore.set(true) })
    await waitFor(() => { expect(screen.getByRole('option', { name: '伊丽丝' })).toBeDefined() })

    await act(async () => {
      deferred.resolve(undefined)
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
  })
})
