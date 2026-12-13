// @vitest-environment jsdom
/**
 * The scenario modal's reachable behavior: the create-modal open transition,
 * the edit form's option loading and its stale-response guard, the inline card
 * import, the submit paths, and the hover badge.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  TavernCardSummary,
  TavernPreset,
  TavernRegexRule,
  TavernScenarioProfile,
  TavernScriptRecord,
  TavernWorldInfoBook,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { zh } from '../src/client/locales.ts'
import {
  TavernScenarioCreateModal,
  TavernScenarioEditOverlay,
  TavernScenarioFormModal,
  TavernScenarioHoverBadge,
  type TavernScenarioEditTarget,
} from '../src/client/TavernScenarioModal.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(zh)

/** A fetch stub whose calls carry the request init a test asserts on. */
type FetchCall = readonly [string | URL | Request, RequestInit | undefined]

/** Stub `fetch` with a response and return the recorded calls. */
function stubFetch(respond: (url: string, init?: RequestInit) => Promise<Response>):
  ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } } {
  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) =>
    respond(input instanceof Request ? input.url : input.toString(), init))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock as ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } }
}

/** A rejection whose reason is not an Error, for a handler's `String(error)` arm. */
function rejectBare(reason: string): Promise<never> {
  // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the form's `String(error)` arm needs a non-Error rejection
  return Promise.reject(reason)
}

/** One card summary. */
function card(overrides: Partial<TavernCardSummary> & Pick<TavernCardSummary, 'cardId' | 'name'>): TavernCardSummary {
  return {
    cardRevisionId: 'rev-1', creator: 'Tester', tags: [], greetingCount: 1,
    firstGreetingPreview: 'Hello!', hasAvatar: false, worldInfoCount: 0, regexCount: 0,
    createdAt: 0, updatedAt: 0, ...overrides,
  }
}

/** One preset. */
function preset(overrides: Partial<TavernPreset> & Pick<TavernPreset, 'id' | 'name'>): TavernPreset {
  return {
    isDefault: false, sampling: { temperature: 1, topP: 1, maxTokens: 1 },
    promptOrder: [], prompts: [], createdAt: 0, updatedAt: 0, ...overrides,
  }
}

/** One stored scenario. */
function scenario(overrides: Partial<TavernScenarioProfile> & Pick<TavernScenarioProfile, 'workspaceId' | 'title'>): TavernScenarioProfile {
  return {
    synopsis: '', directory: 'C:\\tavern\\scenarios\\x', worldInfoIds: [], regexIds: [],
    createdAt: 0, updatedAt: 0, ...overrides,
  }
}

/** The default asset answers every option route returns. */
const DEFAULT_ASSETS = {
  cards: [card({ cardId: 'card-1', name: 'Iris' })],
  presets: [preset({ id: 'preset-1', name: '标准', isDefault: true })],
  books: [{ id: 'book-1', name: '世界书一' }] as Partial<TavernWorldInfoBook>[],
  rules: [{ id: 'rule-1', scriptName: '正则一' }] as Partial<TavernRegexRule>[],
  scripts: [{ id: 'script-1', title: '剧本一' }] as Partial<TavernScriptRecord>[],
}

/** Every option list empty, for a stub that only answers one route. */
const EMPTY_OPTIONS = { cards: [], presets: [], books: [], rules: [], scripts: [], scenario: scenario({ workspaceId: 'ws-1', title: '庄园' }) }

/** Stub every option route with the given overrides. */
function stubOptions(overrides: {
  readonly cards?: unknown
  readonly presets?: unknown
  readonly books?: unknown
  readonly rules?: unknown
  readonly scripts?: unknown
  readonly scenario?: unknown
  readonly scenarioStatus?: number
  readonly imported?: unknown
} = {}): ReturnType<typeof vi.fn> & { mock: { calls: FetchCall[] } } {
  return stubFetch((url) => {
    // The import route lives under `/cards`, so it is matched first.
    if (url.includes('/cards/import')) {
      return Promise.resolve(new Response(JSON.stringify({ card: overrides.imported ?? card({ cardId: 'new', name: '新卡' }) }), { status: 200 }))
    }
    if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: overrides.cards ?? DEFAULT_ASSETS.cards }), { status: 200 }))
    if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: overrides.presets ?? DEFAULT_ASSETS.presets }), { status: 200 }))
    if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: overrides.books ?? DEFAULT_ASSETS.books }), { status: 200 }))
    if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: overrides.rules ?? DEFAULT_ASSETS.rules }), { status: 200 }))
    if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: overrides.scripts ?? DEFAULT_ASSETS.scripts }), { status: 200 }))
    if (url.includes('/scenarios/')) {
      if (overrides.scenarioStatus !== undefined) {
        return Promise.resolve(new Response('{"error":"读取失败"}', { status: overrides.scenarioStatus }))
      }
      return Promise.resolve(new Response(JSON.stringify({ scenario: overrides.scenario ?? scenario({ workspaceId: 'ws-1', title: '庄园' }) }), { status: 200 }))
    }
    return Promise.resolve(new Response('{}', { status: 200 }))
  })
}

/** Render the edit overlay for one target. */
function renderEdit(target: TavernScenarioEditTarget | null, options: {
  readonly onScenariosChanged?: () => Promise<void> | void
} = {}) {
  const store = createSnapshotStore<TavernScenarioEditTarget | null>(target)
  const closeEdit = vi.fn(() => { store.set(null) })
  const onScenariosChanged = options.onScenariosChanged
  const view = render(
    <TavernScenarioEditOverlay
      useEditTarget={bindSnapshotSelector(store)}
      closeEdit={closeEdit}
      {...(onScenariosChanged === undefined ? {} : { onScenariosChanged })}
      t={t}
    />,
  )
  return { ...view, store, closeEdit, onScenariosChanged }
}

/** Render the form directly in create mode. */
function renderCreateForm(options: {
  readonly open?: boolean
  readonly busy?: boolean
  readonly initialTitle?: string
  readonly onSubmitted?: (result: { readonly directory: string; readonly workspaceId?: string | undefined }) => void | Promise<void>
  readonly onScenariosChanged?: () => Promise<void> | void
} = {}) {
  const onClose = vi.fn()
  const onSubmitted = options.onSubmitted ?? vi.fn()
  const onScenariosChanged = options.onScenariosChanged
  const view = render(
    <TavernScenarioFormModal
      mode="create"
      open={options.open ?? true}
      busy={options.busy ?? false}
      initialTitle={options.initialTitle ?? ''}
      t={t}
      onClose={onClose}
      onSubmitted={onSubmitted}
      {...(onScenariosChanged === undefined ? {} : { onScenariosChanged })}
    />,
  )
  return { ...view, onClose, onSubmitted, onScenariosChanged }
}

describe('create form', () => {
  it('starts blank and titles itself as a new scenario', async () => {
    stubOptions()
    renderCreateForm()
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('')
    })
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('新建剧本')
    // The default preset is preselected; every other selection starts empty.
    expect(screen.getByLabelText<HTMLSelectElement>('默认预设（采样与提示词编排）').value).toBe('preset-1')
    expect(screen.getByLabelText<HTMLSelectElement>('默认角色卡（新建会话自动绑定）').value).toBe('')
    expect(screen.getByLabelText<HTMLSelectElement>('绑定剧本正文（可选）').value).toBe('')
    expect(screen.getByLabelText<HTMLTextAreaElement>('剧情简介与背景设定（可选）').value).toBe('')
  })

  it('shows the initial title the caller supplies', async () => {
    stubOptions()
    renderCreateForm({ initialTitle: '预设标题' })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('预设标题')
    })
  })

  it('loads no options while closed', async () => {
    const fetchMock = stubOptions()
    renderCreateForm({ open: false })
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('creates the scenario with only the fields the user set', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.endsWith('/scenarios') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({
          scenario: scenario({ workspaceId: 'ws-new', title: '新剧本' }),
          workspace: { workspaceId: 'ws-new', path: 'C:\\tavern\\scenarios\\new', title: '新剧本' },
        }), { status: 200 }))
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const onSubmitted = vi.fn()
    renderCreateForm({ onSubmitted })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })

    fireEvent.change(screen.getByLabelText('例如：夜之城往事 / 苍白庄园谜案'), { target: { value: '  新剧本  ' } })
    fireEvent.change(screen.getByLabelText('剧情简介与背景设定（可选）'), { target: { value: '  简介  ' } })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入剧本' }))
      await Promise.resolve()
    })

    await waitFor(() => { expect(onSubmitted).toHaveBeenCalled() })
    const post = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST')
    // No card, preset, world book, regex, or script is selected, so each key
    // is absent rather than null.
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({
      title: '新剧本', synopsis: '简介', worldInfoIds: [], regexIds: [],
    })
    expect(onSubmitted.mock.calls[0]![0]).toEqual({ directory: 'C:\\tavern\\scenarios\\new', workspaceId: 'ws-new' })
  })

  it('sends every selected id and the pasted script', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.endsWith('/scenarios') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({
          scenario: scenario({ workspaceId: 'ws-new', title: '新剧本' }),
          workspace: { workspaceId: 'ws-new', path: 'C:\\p', title: '新剧本' },
        }), { status: 200 }))
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: DEFAULT_ASSETS.cards }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: DEFAULT_ASSETS.presets }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: DEFAULT_ASSETS.books }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: DEFAULT_ASSETS.rules }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: DEFAULT_ASSETS.scripts }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const onScenariosChanged = vi.fn(() => Promise.resolve())
    renderCreateForm({ onScenariosChanged })
    await waitFor(() => { expect(screen.getByRole('button', { name: '世界书一' })).toBeDefined() })

    fireEvent.change(screen.getByLabelText('例如：夜之城往事 / 苍白庄园谜案'), { target: { value: '新剧本' } })
    fireEvent.change(screen.getByLabelText('默认角色卡（新建会话自动绑定）'), { target: { value: 'card-1' } })
    fireEvent.change(screen.getByLabelText('默认预设（采样与提示词编排）'), { target: { value: 'preset-1' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '世界书一' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '正则一' })) })
    fireEvent.change(screen.getByLabelText('绑定剧本正文（可选）'), { target: { value: '__inline__' } })
    fireEvent.change(screen.getByLabelText('粘贴小说或故事全文，创建时自动切分并绑定至本剧本。'), { target: { value: '  正文  ' } })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入剧本' }))
      await Promise.resolve()
    })

    const post = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST')
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({
      title: '新剧本', synopsis: '',
      defaultCardId: 'card-1', defaultPresetId: 'preset-1',
      worldInfoIds: ['book-1'], regexIds: ['rule-1'],
      rawScriptText: '正文',
    })
    expect(onScenariosChanged).toHaveBeenCalled()
  })

  it('sends a stored script id when one is chosen', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.endsWith('/scenarios') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({
          scenario: scenario({ workspaceId: 'ws-new', title: '新剧本' }),
          workspace: { workspaceId: 'ws-new', path: 'C:\\p', title: '新剧本' },
        }), { status: 200 }))
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: DEFAULT_ASSETS.scripts }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    renderCreateForm()
    await waitFor(() => { expect(screen.getByLabelText<HTMLSelectElement>('绑定剧本正文（可选）')).toBeDefined() })
    fireEvent.change(screen.getByLabelText('例如：夜之城往事 / 苍白庄园谜案'), { target: { value: '新剧本' } })
    fireEvent.change(screen.getByLabelText('绑定剧本正文（可选）'), { target: { value: 'script-1' } })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入剧本' }))
      await Promise.resolve()
    })
    const post = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST')
    const sent = JSON.parse((post![1] as RequestInit).body as string) as { scriptId?: string }
    expect(sent.scriptId).toBe('script-1')
  })

  it('reports a failed create through the error line', async () => {
    stubFetch((url, init) => {
      if (init?.method === 'POST') return Promise.resolve(new Response('{"error":"创建失败"}', { status: 500 }))
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const onSubmitted = vi.fn()
    renderCreateForm({ onSubmitted })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })
    fireEvent.change(screen.getByLabelText('例如：夜之城往事 / 苍白庄园谜案'), { target: { value: '新剧本' } })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入剧本' }))
      await Promise.resolve()
    })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('创建失败') })
    expect(onSubmitted).not.toHaveBeenCalled()
  })

  it('reports a create rejection that is not an Error', async () => {
    stubFetch((url, init) => {
      if (init?.method === 'POST') return rejectBare('裸创建错误')
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    renderCreateForm()
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })
    fireEvent.change(screen.getByLabelText('例如：夜之城往事 / 苍白庄园谜案'), { target: { value: '新剧本' } })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入剧本' }))
      await Promise.resolve()
    })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('裸创建错误') })
  })

  it('labels the action as busy while the host reports it', async () => {
    stubOptions()
    renderCreateForm({ busy: true })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })
    const dialog = screen.getByRole('dialog')
    const creating = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes('正在创建剧本…'))
    expect(creating?.disabled).toBe(true)
  })
})

/** A file whose reads a test controls. */
function makeFile(name: string, text: string): File {
  const file = new File([text], name, { type: 'application/octet-stream' })
  Object.defineProperty(file, 'arrayBuffer', {
    value: () => Promise.resolve(new TextEncoder().encode(text).buffer),
    configurable: true,
  })
  return file
}

describe('create modal', () => {
  it('starts a creator session and cancels once per open transition', () => {
    const onCancel = vi.fn()
    const onStartCreateSession = vi.fn()
    const view = render(
      <TavernScenarioCreateModal
        open
        busy={false}
        onPicked={vi.fn()}
        onError={vi.fn()}
        onCancel={onCancel}
        onStartCreateSession={onStartCreateSession}
        t={t}
      />,
    )
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onStartCreateSession).toHaveBeenCalledOnce()

    // A re-render with fresh closures must not start a second session.
    view.rerender(
      <TavernScenarioCreateModal
        open
        busy={false}
        onPicked={vi.fn()}
        onError={vi.fn()}
        onCancel={vi.fn()}
        onStartCreateSession={vi.fn()}
        t={t}
      />,
    )
    expect(onCancel).toHaveBeenCalledOnce()

    // Closing and reopening arms the transition again.
    view.rerender(
      <TavernScenarioCreateModal open={false} busy={false} onPicked={vi.fn()} onCancel={onCancel} onError={vi.fn()} t={t} />,
    )
    view.rerender(
      <TavernScenarioCreateModal
        open
        busy={false}
        onPicked={vi.fn()}
        onCancel={onCancel}
        onError={vi.fn()}
        onStartCreateSession={onStartCreateSession}
        t={t}
      />,
    )
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(onStartCreateSession).toHaveBeenCalledTimes(2)
  })

  it('renders nothing and stays idle while closed', () => {
    const onCancel = vi.fn()
    render(
      <TavernScenarioCreateModal open={false} busy={false} onPicked={vi.fn()} onCancel={onCancel} onError={vi.fn()} t={t} />,
    )
    expect(onCancel).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('cancels without a session starter', () => {
    const onCancel = vi.fn()
    render(
      <TavernScenarioCreateModal open busy={false} onPicked={vi.fn()} onCancel={onCancel} onError={vi.fn()} t={t} />,
    )
    expect(onCancel).toHaveBeenCalledOnce()
  })
})

describe('edit overlay', () => {
  it('renders nothing without a target', () => {
    stubOptions()
    renderEdit(null)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('fills the form from the stored scenario', async () => {
    stubOptions({
      scenario: scenario({
        workspaceId: 'ws-1', title: '苍白庄园', synopsis: '风暴夜。',
        defaultCardId: 'card-1', defaultPresetId: 'preset-1',
        worldInfoIds: ['book-1'], regexIds: ['rule-1'], scriptId: 'script-1',
      }),
    })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '显示标题' })

    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('显示标题')
    })
    expect(screen.getByLabelText<HTMLTextAreaElement>('剧情简介与背景设定（可选）').value).toBe('风暴夜。')
    expect(screen.getByLabelText<HTMLSelectElement>('默认角色卡（新建会话自动绑定）').value).toBe('card-1')
    expect(screen.getByLabelText<HTMLSelectElement>('默认预设（采样与提示词编排）').value).toBe('preset-1')
    expect(screen.getByLabelText<HTMLSelectElement>('绑定剧本正文（可选）').value).toBe('script-1')
    // The selected world book and regex rule are pressed.
    expect(screen.getByRole('button', { name: '世界书一' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '正则一' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('falls back to the scenario title when no display title is given', async () => {
    stubOptions({ scenario: scenario({ workspaceId: 'ws-1', title: '档案标题' }) })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('档案标题')
    })
  })

  it('starts a blank form when the scenario read fails', async () => {
    stubOptions({ scenarioStatus: 404 })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '显示标题' })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('显示标题')
    })
    // An unreadable scenario leaves every selection empty but the preset default.
    expect(screen.getByLabelText<HTMLTextAreaElement>('剧情简介与背景设定（可选）').value).toBe('')
    expect(screen.getByLabelText<HTMLSelectElement>('默认角色卡（新建会话自动绑定）').value).toBe('')
    expect(screen.getByLabelText<HTMLSelectElement>('默认预设（采样与提示词编排）').value).toBe('preset-1')
  })

  it('falls back to the first preset when none is the default', async () => {
    stubOptions({
      presets: [preset({ id: 'a', name: '甲' }), preset({ id: 'b', name: '乙' })],
      scenario: scenario({ workspaceId: 'ws-1', title: '庄园' }),
    })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>('默认预设（采样与提示词编排）').value).toBe('a')
    })
  })

  it('leaves the preset empty when the library has none', async () => {
    stubOptions({ presets: [], scenario: scenario({ workspaceId: 'ws-1', title: '庄园' }) })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>('默认预设（采样与提示词编排）').value).toBe('')
    })
  })

  it('labels a default preset with its tag', async () => {
    stubOptions()
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByRole('option', { name: /标准/ })).toBeDefined() })
    expect(screen.getByRole('option', { name: /标准/ }).textContent).toContain('（默认）')
  })

  it('reports a failed option load through the error line', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"资产加载失败"}', { status: 500 })))
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('资产加载失败') })
  })

  it('reports an option load rejection that is not an Error', async () => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the form's `String(error)` arm needs a non-Error rejection
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject('裸加载错误')))
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('裸加载错误') })
  })

  it('drops a load response that a newer target superseded', async () => {
    let resolveFirst: (value: Response) => void = () => {}
    let firstScenario = true
    stubFetch((url) => {
      if (url.includes('/scenarios/')) {
        if (firstScenario) {
          firstScenario = false
          return new Promise<Response>((resolve) => { resolveFirst = resolve })
        }
        return Promise.resolve(new Response(JSON.stringify({
          scenario: scenario({ workspaceId: 'ws-2', title: '第二个剧本', synopsis: '第二简介' }),
        }), { status: 200 }))
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })

    const store = createSnapshotStore<TavernScenarioEditTarget | null>({ workspaceId: 'ws-1', displayTitle: '' })
    render(
      <TavernScenarioEditOverlay
        useEditTarget={bindSnapshotSelector(store)}
        closeEdit={() => { store.set(null) }}
        t={t}
      />,
    )
    await act(async () => {
      store.set({ workspaceId: 'ws-2', displayTitle: '' })
    })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLTextAreaElement>('剧情简介与背景设定（可选）').value).toBe('第二简介')
    })

    // The first target's response lands after the switch and must not apply.
    await act(async () => {
      resolveFirst(new Response(JSON.stringify({
        scenario: scenario({ workspaceId: 'ws-1', title: '过期的剧本', synopsis: '过期简介' }),
      }), { status: 200 }))
      await Promise.resolve()
    })
    expect(screen.getByLabelText<HTMLTextAreaElement>('剧情简介与背景设定（可选）').value).toBe('第二简介')
  })

  it('drops an asset rejection that a newer target superseded', async () => {
    // `getScenario` rejects inside its own `.catch(() => null)`, so only an
    // asset route rejection reaches the outer catch and its sequence guard.
    let rejectFirst: (reason: unknown) => void = () => {}
    let firstCards = true
    stubFetch((url) => {
      if (url.includes('/cards')) {
        if (firstCards) {
          firstCards = false
          return new Promise<Response>((_resolve, reject) => { rejectFirst = reject })
        }
        return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      }
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify({
        scenario: scenario({ workspaceId: 'ws-2', title: '第二个剧本' }),
      }), { status: 200 }))
    })

    const store = createSnapshotStore<TavernScenarioEditTarget | null>({ workspaceId: 'ws-1', displayTitle: '' })
    render(
      <TavernScenarioEditOverlay
        useEditTarget={bindSnapshotSelector(store)}
        closeEdit={() => { store.set(null) }}
        t={t}
      />,
    )
    await act(async () => {
      store.set({ workspaceId: 'ws-2', displayTitle: '' })
    })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('第二个剧本')
    })

    await act(async () => {
      rejectFirst(new Error('过期的资产失败'))
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('drops a load rejection that a newer target superseded', async () => {
    let rejectFirst: (reason: unknown) => void = () => {}
    let firstScenario = true
    stubFetch((url) => {
      if (url.includes('/scenarios/')) {
        if (firstScenario) {
          firstScenario = false
          return new Promise<Response>((_resolve, reject) => { rejectFirst = reject })
        }
        return Promise.resolve(new Response(JSON.stringify({
          scenario: scenario({ workspaceId: 'ws-2', title: '第二个剧本' }),
        }), { status: 200 }))
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })

    const store = createSnapshotStore<TavernScenarioEditTarget | null>({ workspaceId: 'ws-1', displayTitle: '' })
    render(
      <TavernScenarioEditOverlay
        useEditTarget={bindSnapshotSelector(store)}
        closeEdit={() => { store.set(null) }}
        t={t}
      />,
    )
    await act(async () => {
      store.set({ workspaceId: 'ws-2', displayTitle: '' })
    })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('第二个剧本')
    })

    await act(async () => {
      rejectFirst(new Error('过期的失败'))
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('inline card import', () => {
  it('imports a card, refreshes the list, and selects it', async () => {
    const fetchMock = stubOptions({
      cards: [card({ cardId: 'card-1', name: 'Iris' }), card({ cardId: 'new', name: '新卡' })],
      imported: card({ cardId: 'new', name: '新卡' }),
    })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })

    const input = screen.getByLabelText('导入角色卡 (.png/.json)') as HTMLInputElement
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [makeFile('new.png', 'binary')], configurable: true })
      fireEvent.change(input)
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>('默认角色卡（新建会话自动绑定）').value).toBe('new')
    })
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/cards/import'))).toBe(true)
  })

  it('names the scenario after the imported card when the title is blank', async () => {
    stubOptions({
      cards: [card({ cardId: 'new', name: '新卡' })],
      imported: card({ cardId: 'new', name: '新卡' }),
      scenario: scenario({ workspaceId: 'ws-1', title: '' }),
    })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('') })

    const input = screen.getByLabelText('导入角色卡 (.png/.json)') as HTMLInputElement
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [makeFile('new.png', 'binary')], configurable: true })
      fireEvent.change(input)
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('新卡')
    })
  })

  it('keeps a title the scenario already carries when importing', async () => {
    stubOptions({
      cards: [card({ cardId: 'new', name: '新卡' })],
      imported: card({ cardId: 'new', name: '新卡' }),
    })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '已有标题' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('已有标题') })

    const input = screen.getByLabelText('导入角色卡 (.png/.json)') as HTMLInputElement
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [makeFile('new.png', 'binary')], configurable: true })
      fireEvent.change(input)
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>('默认角色卡（新建会话自动绑定）').value).toBe('new')
    })
    expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('已有标题')
  })

  it('does nothing when the picker is dismissed', async () => {
    const fetchMock = stubOptions()
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })
    const before = fetchMock.mock.calls.length

    const input = screen.getByLabelText('导入角色卡 (.png/.json)') as HTMLInputElement
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [], configurable: true })
      fireEvent.change(input)
      await Promise.resolve()
    })
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('reports a failed import through the error line', async () => {
    stubFetch(url => url.includes('/cards/import')
      ? Promise.resolve(new Response('{"error":"导入失败"}', { status: 400 }))
      : Promise.resolve(new Response(JSON.stringify(EMPTY_OPTIONS), { status: 200 })))
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })

    const input = screen.getByLabelText('导入角色卡 (.png/.json)') as HTMLInputElement
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [makeFile('bad.png', 'x')], configurable: true })
      fireEvent.change(input)
      await Promise.resolve()
    })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('导入失败') })
  })

  it('reports an import rejection that is not an Error', async () => {
    stubFetch(url => url.includes('/cards/import')
      ? rejectBare('裸导入错误')
      : Promise.resolve(new Response(JSON.stringify(EMPTY_OPTIONS), { status: 200 })))
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })

    const input = screen.getByLabelText('导入角色卡 (.png/.json)') as HTMLInputElement
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [makeFile('bad.png', 'x')], configurable: true })
      fireEvent.change(input)
      await Promise.resolve()
    })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('裸导入错误') })
  })
})

describe('submit', () => {
  it('refuses a blank name', async () => {
    const fetchMock = stubOptions({ scenario: scenario({ workspaceId: 'ws-1', title: '   ' }) })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('   ') })

    // The save button is disabled while the name is blank, so the form's own
    // submit path is what reaches the guard.
    const dialog = screen.getByRole('dialog')
    const save = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('保存设定'))
    expect(save?.disabled).toBe(true)
    await act(async () => {
      fireEvent.submit(document.querySelector('form')!)
      await Promise.resolve()
    })
    expect(screen.getByRole('alert').textContent).toBe('请输入剧本名称')
    expect(fetchMock.mock.calls.some(c => (c[1] as RequestInit | undefined)?.method === 'POST')).toBe(false)
  })

  it('saves the edited scenario and closes', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url.endsWith('/scenarios/ws-1') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({
          scenario: scenario({ workspaceId: 'ws-1', title: '庄园', directory: 'C:\\tavern\\scenarios\\manor' }),
        }), { status: 200 }))
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: DEFAULT_ASSETS.cards }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: DEFAULT_ASSETS.presets }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: DEFAULT_ASSETS.books }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: DEFAULT_ASSETS.rules }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: DEFAULT_ASSETS.scripts }), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify({ scenario: scenario({ workspaceId: 'ws-1', title: '庄园' }) }), { status: 200 }))
    })
    const onScenariosChanged = vi.fn(() => Promise.resolve())
    const { closeEdit } = renderEdit({ workspaceId: 'ws-1', displayTitle: '庄园' }, { onScenariosChanged })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('庄园') })

    fireEvent.change(screen.getByLabelText('例如：夜之城往事 / 苍白庄园谜案'), { target: { value: '  新名称  ' } })
    fireEvent.change(screen.getByLabelText('剧情简介与背景设定（可选）'), { target: { value: '  新简介  ' } })
    fireEvent.click(screen.getByRole('button', { name: '世界书一' }))

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '保存设定' }))
      await Promise.resolve()
    })

    await waitFor(() => { expect(closeEdit).toHaveBeenCalled() })
    expect(onScenariosChanged).toHaveBeenCalled()
    const post = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST')
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({
      title: '新名称', synopsis: '新简介',
      defaultCardId: null, defaultPresetId: 'preset-1',
      worldInfoIds: ['book-1'], regexIds: [],
      scriptId: null,
    })
  })

  it('reports a failed save through the error line', async () => {
    stubFetch((url, init) => {
      if (init?.method === 'POST') return Promise.resolve(new Response('{"error":"保存失败"}', { status: 500 }))
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify({ scenario: scenario({ workspaceId: 'ws-1', title: '庄园' }) }), { status: 200 }))
    })
    const { closeEdit } = renderEdit({ workspaceId: 'ws-1', displayTitle: '庄园' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('庄园') })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '保存设定' }))
      await Promise.resolve()
    })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('保存失败') })
    expect(closeEdit).not.toHaveBeenCalled()
  })

  it('reports a save rejection that is not an Error', async () => {
    stubFetch((url, init) => {
      if (init?.method === 'POST') return rejectBare('裸保存错误')
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify({ scenario: scenario({ workspaceId: 'ws-1', title: '庄园' }) }), { status: 200 }))
    })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '庄园' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('庄园') })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '保存设定' }))
      await Promise.resolve()
    })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('裸保存错误') })
  })

  it('ignores the header close control while the save runs', async () => {
    let finish: (value: Response) => void = () => {}
    stubFetch((url, init) => {
      if (init?.method === 'POST') {
        return new Promise<Response>((resolve) => { finish = resolve })
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify({
        scenario: scenario({ workspaceId: 'ws-1', title: '庄园' }),
      }), { status: 200 }))
    })
    const { closeEdit } = renderEdit({ workspaceId: 'ws-1', displayTitle: '庄园' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('庄园') })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '保存设定' }))
      await Promise.resolve()
    })

    // The dialog's own close control is live while the save is in flight; the
    // guard keeps the dialog open.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '关闭' }))
      await Promise.resolve()
    })
    expect(closeEdit).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeNull()

    await act(async () => {
      finish(new Response(JSON.stringify({
        scenario: scenario({ workspaceId: 'ws-1', title: '庄园', directory: 'C:\\p' }),
      }), { status: 200 }))
      await Promise.resolve()
    })
    await waitFor(() => { expect(closeEdit).toHaveBeenCalledOnce() })
  })

  it('submits the form with the Enter key', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({
          scenario: scenario({ workspaceId: 'ws-1', title: '庄园', directory: 'C:\\p' }),
        }), { status: 200 }))
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify({ scenario: scenario({ workspaceId: 'ws-1', title: '庄园' }) }), { status: 200 }))
    })
    const { closeEdit } = renderEdit({ workspaceId: 'ws-1', displayTitle: '庄园' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案').value).toBe('庄园') })

    const form = document.querySelector('form')!
    await act(async () => {
      fireEvent.submit(form)
      await Promise.resolve()
    })
    await waitFor(() => { expect(closeEdit).toHaveBeenCalled() })
    expect(fetchMock.mock.calls.some(c => (c[1] as RequestInit | undefined)?.method === 'POST')).toBe(true)
  })
})

describe('script binding', () => {

  it('sends the selected script id', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({
          scenario: scenario({ workspaceId: 'ws-1', title: '庄园', directory: 'C:\\p' }),
        }), { status: 200 }))
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: DEFAULT_ASSETS.scripts }), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify({
        scenario: scenario({ workspaceId: 'ws-1', title: '庄园', scriptId: 'script-1' }),
      }), { status: 200 }))
    })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '庄园' })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>('绑定剧本正文（可选）').value).toBe('script-1')
    })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '保存设定' }))
      await Promise.resolve()
    })
    const post = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST')
    const sent = JSON.parse((post![1] as RequestInit).body as string) as { scriptId?: string }
    expect(sent.scriptId).toBe('script-1')
  })

  it('shows the inline textarea and sends the pasted text', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({
          scenario: scenario({ workspaceId: 'ws-1', title: '庄园', directory: 'C:\\p' }),
        }), { status: 200 }))
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: [] }), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify({
        scenario: scenario({ workspaceId: 'ws-1', title: '庄园' }),
      }), { status: 200 }))
    })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '庄园' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLSelectElement>('绑定剧本正文（可选）')).toBeDefined() })

    fireEvent.change(screen.getByLabelText('绑定剧本正文（可选）'), { target: { value: '__inline__' } })
    const inline = screen.getByLabelText('粘贴小说或故事全文，创建时自动切分并绑定至本剧本。')
    fireEvent.change(inline, { target: { value: '  粘贴的正文  ' } })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '保存设定' }))
      await Promise.resolve()
    })
    const post = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST')
    const body = JSON.parse((post![1] as RequestInit).body as string) as { rawScriptText?: string; scriptId?: string | null }
    expect(body.rawScriptText).toBe('粘贴的正文')
    // An inline script clears the stored script id rather than keeping it.
    expect(body.scriptId).toBeUndefined()
  })

  it('clears the script when the choice goes back to none', async () => {
    const fetchMock = stubFetch((url, init) => {
      if (init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({
          scenario: scenario({ workspaceId: 'ws-1', title: '庄园', directory: 'C:\\p' }),
        }), { status: 200 }))
      }
      if (url.includes('/cards')) return Promise.resolve(new Response(JSON.stringify({ cards: [] }), { status: 200 }))
      if (url.includes('/presets')) return Promise.resolve(new Response(JSON.stringify({ presets: [] }), { status: 200 }))
      if (url.includes('/worldbooks')) return Promise.resolve(new Response(JSON.stringify({ books: [] }), { status: 200 }))
      if (url.includes('/regex')) return Promise.resolve(new Response(JSON.stringify({ rules: [] }), { status: 200 }))
      if (url.includes('/scripts')) return Promise.resolve(new Response(JSON.stringify({ scripts: DEFAULT_ASSETS.scripts }), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify({
        scenario: scenario({ workspaceId: 'ws-1', title: '庄园', scriptId: 'script-1' }),
      }), { status: 200 }))
    })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '庄园' })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>('绑定剧本正文（可选）').value).toBe('script-1')
    })
    fireEvent.change(screen.getByLabelText('绑定剧本正文（可选）'), { target: { value: '' } })

    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '保存设定' }))
      await Promise.resolve()
    })
    const post = fetchMock.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST')
    const sent = JSON.parse((post![1] as RequestInit).body as string) as { scriptId?: string | null }
    expect(sent.scriptId).toBeNull()
  })
})

describe('selection pills and dialog controls', () => {
  it('toggles a world book and a regex rule on and off', async () => {
    stubOptions()
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByRole('button', { name: '世界书一' })).toBeDefined() })

    const book = screen.getByRole('button', { name: '世界书一' })
    expect(book.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { fireEvent.click(book) })
    expect(screen.getByRole('button', { name: '世界书一' }).getAttribute('aria-pressed')).toBe('true')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '世界书一' })) })
    expect(screen.getByRole('button', { name: '世界书一' }).getAttribute('aria-pressed')).toBe('false')

    const rule = screen.getByRole('button', { name: '正则一' })
    await act(async () => { fireEvent.click(rule) })
    expect(screen.getByRole('button', { name: '正则一' }).getAttribute('aria-pressed')).toBe('true')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '正则一' })) })
    expect(screen.getByRole('button', { name: '正则一' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('omits the pill rows when no world book or regex rule exists', async () => {
    stubOptions({ books: [], rules: [] })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })
    expect(screen.queryByText('剧本专属世界书')).toBeNull()
    expect(screen.queryByText('剧本专属正则脚本')).toBeNull()
  })

  it('closes from the cancel button and the header close button', async () => {
    stubOptions()
    const { closeEdit } = renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })

    const dialog = screen.getByRole('dialog')
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '取消' })) })
    expect(closeEdit).toHaveBeenCalledOnce()
  })

  it('closes from the header close control while idle', async () => {
    stubOptions()
    const { closeEdit } = renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('例如：夜之城往事 / 苍白庄园谜案')).toBeDefined() })

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '关闭' })) })
    expect(closeEdit).toHaveBeenCalledOnce()
  })

  it('selects a card and a preset from their dropdowns', async () => {
    stubOptions({
      cards: [card({ cardId: 'card-1', name: 'Iris' }), card({ cardId: 'card-2', name: 'Bob' })],
      presets: [preset({ id: 'p1', name: '甲' }), preset({ id: 'p2', name: '乙' })],
      scenario: scenario({ workspaceId: 'ws-1', title: '庄园' }),
    })
    renderEdit({ workspaceId: 'ws-1', displayTitle: '' })
    await waitFor(() => { expect(screen.getByLabelText<HTMLSelectElement>('默认角色卡（新建会话自动绑定）')).toBeDefined() })

    fireEvent.change(screen.getByLabelText('默认角色卡（新建会话自动绑定）'), { target: { value: 'card-2' } })
    expect(screen.getByLabelText<HTMLSelectElement>('默认角色卡（新建会话自动绑定）').value).toBe('card-2')
    fireEvent.change(screen.getByLabelText('默认预设（采样与提示词编排）'), { target: { value: 'p2' } })
    expect(screen.getByLabelText<HTMLSelectElement>('默认预设（采样与提示词编排）').value).toBe('p2')
  })
})

describe('hover badge', () => {
  it('shows the card, the preset, and the synopsis', () => {
    render(
      <TavernScenarioHoverBadge
        workspaceId="ws-1"
        title="庄园"
        useScenarios={bindSnapshotSelector(createSnapshotStore([
          scenario({
            workspaceId: 'ws-1', title: '庄园', synopsis: '  风暴夜。  ',
            defaultCardId: 'card-1', defaultPresetId: 'preset-1',
          }),
        ]))}
        useCards={bindSnapshotSelector(createSnapshotStore([card({ cardId: 'card-1', name: 'Iris' })]))}
        usePresets={bindSnapshotSelector(createSnapshotStore([preset({ id: 'preset-1', name: '标准' })]))}
        t={t}
      />,
    )
    expect(screen.getByText('角色卡：Iris')).toBeDefined()
    expect(screen.getByText('预设：标准')).toBeDefined()
    expect(screen.getByText('风暴夜。')).toBeDefined()
  })

  it('shows the hint for a workspace with no scenario', () => {
    render(
      <TavernScenarioHoverBadge
        workspaceId="ws-missing"
        title="庄园"
        useScenarios={bindSnapshotSelector(createSnapshotStore([]))}
        useCards={bindSnapshotSelector(createSnapshotStore([]))}
        usePresets={bindSnapshotSelector(createSnapshotStore([]))}
        t={t}
      />,
    )
    expect(screen.getByText('未配置剧本设定（右键可绑定默认卡与设定）')).toBeDefined()
  })

  it('omits a line for a card or preset that the library no longer holds', () => {
    render(
      <TavernScenarioHoverBadge
        workspaceId="ws-1"
        title="庄园"
        useScenarios={bindSnapshotSelector(createSnapshotStore([
          scenario({ workspaceId: 'ws-1', title: '庄园', synopsis: '', defaultCardId: 'gone', defaultPresetId: 'gone' }),
        ]))}
        useCards={bindSnapshotSelector(createSnapshotStore([]))}
        usePresets={bindSnapshotSelector(createSnapshotStore([]))}
        t={t}
      />,
    )
    expect(screen.queryByText(/角色卡：/)).toBeNull()
    expect(screen.queryByText(/预设：/)).toBeNull()
  })

  it('omits the synopsis line when it is blank', () => {
    const { container } = render(
      <TavernScenarioHoverBadge
        workspaceId="ws-1"
        title="庄园"
        useScenarios={bindSnapshotSelector(createSnapshotStore([
          scenario({ workspaceId: 'ws-1', title: '庄园', synopsis: '   ' }),
        ]))}
        useCards={bindSnapshotSelector(createSnapshotStore([]))}
        usePresets={bindSnapshotSelector(createSnapshotStore([]))}
        t={t}
      />,
    )
    expect(container.querySelector('[class*="hoverSynopsis"]')).toBeNull()
  })
})
