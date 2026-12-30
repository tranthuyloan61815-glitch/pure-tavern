// @vitest-environment jsdom
/**
 * The client plugin's `apply` inside the assembled web client: every slot the
 * plugin registers, the boot-time fetches it starts, the stores it publishes,
 * the host subscriptions it keeps, and the faces it injects.
 */
import { createClientTest, type TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { ClientWorkspaceModel } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, expect, vi } from 'vitest'
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import type { TavernDockInjected } from '../src/client/TavernDockControls.tsx'
import type { TavernMvuInjected } from '../src/client/TavernMvuPanel.tsx'
import type { TavernQuickStartTarget } from '../src/client/TavernQuickStartModal.tsx'
import type { TavernScenarioEditTarget } from '../src/client/TavernScenarioModal.tsx'
import { SCENARIOS_PANEL_ID, type TavernScenariosInjected } from '../src/client/TavernScenariosPage.tsx'
import type { TavernStudioInjected } from '../src/client/TavernStudioPanel.tsx'

const SELF = '@deepseek-ai/dsh-tavern-client-ui'
const it = createClientTest({ roster: webApp.closure([SELF]) })
/** The first client boot pays the cold module transform of the cone. */
const COLD_BOOT_TIMEOUT_MS = 60_000

const sessionId = 'sess-tavern' as SessionId
const workspaceId = 'ws-1' as WorkspaceId

afterEach(() => {
  vi.restoreAllMocks()
  // A stubbed fetch would otherwise answer the next test's routes.
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('style')
  delete document.documentElement.dataset.tavernReaderMode
  delete document.documentElement.dataset.dshTavernAppliedThemeVariables
  localStorage.removeItem('dsh:tavern:reader-mode')
})

/** Every entry the client ledger holds under a slot name. */
function entriesOf(client: TestClient, name: string): readonly StoredEntry[] {
  // The public slots face keys its entries by a slot-name literal; the names
  // this spec walks are the same ledger read as strings.
  return (client.ctx.slots.entries as (key: string) => readonly StoredEntry[])(name)
}

/** The entry registered under a slot name with the given id or key. */
function entryOf(client: TestClient, name: string, wanted: { id?: string; key?: string }): StoredEntry {
  const found = entriesOf(client, name)
    .find(row => (wanted.id === undefined || row.options.id === wanted.id)
      && (wanted.key === undefined || row.options.key === wanted.key))
  if (found === undefined) {
    throw new Error(`no ${name} entry ${JSON.stringify(wanted)}`)
  }
  return found
}

/** The injected face of one slot entry; a call site names the face it expects. */
function injected(client: TestClient, name: string, wanted: { id?: string; key?: string } = {}): unknown {
  const found = entryOf(client, name, wanted)
  if (found.inject === undefined) throw new Error(`${name} declares no inject face`)
  // The declaration types the inject parameters as never; the session a
  // session-scoped slot renders for is what this spec passes.
  return (found.inject as (sessionId: SessionId) => unknown)(sessionId)
}

/** What the stubbed tavern routes answer for a boot-time read. */
interface TavernAnswers {
  readonly quickReplies?: readonly unknown[]
  readonly themes?: readonly unknown[]
  readonly scenarios?: readonly unknown[]
  readonly cards?: readonly unknown[]
  readonly presets?: readonly unknown[]
  readonly fail?: readonly string[]
}

/**
 * Stub the relative tavern routes the plugin's API calls through
 * `globalThis.fetch`. A boot-time read fires during `apply`, so a test that
 * covers one stubs before it starts the client.
 */
function stubTavernFetch(answers: TavernAnswers = {}): { calls: string[] } {
  const calls: string[] = []
  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push(url)
    if (answers.fail?.some(segment => url.includes(segment)) === true) {
      return Promise.resolve(new Response('{"error":"读取失败"}', { status: 500 }))
    }
    const body = url.includes('/quick-replies')
      ? { quickReplies: answers.quickReplies ?? [] }
      : url.includes('/themes')
        ? { themes: answers.themes ?? [] }
        : url.includes('/scenarios')
          ? { scenarios: answers.scenarios ?? [] }
          : url.includes('/cards')
            ? { cards: answers.cards ?? [] }
            : url.includes('/presets')
              ? { presets: answers.presets ?? [] }
              : {}
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
  })
  return { calls }
}

/** One workspace view the tests install into the list. */
function view(overrides: Partial<WorkspaceView> = {}): WorkspaceView {
  return {
    workspaceId,
    path: '/p/ws-1',
    title: '庄园',
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

/** Let a fire-and-forget launcher chain settle before a synchronous assertion. */
async function settle(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, 20) })
}

/** Record the workspace sessions the plugin starts, without reaching the Remote. */
function spyStartSession(client: TestClient) {
  return vi.spyOn(client.ctx.uiWorkspace, 'startSession').mockImplementation(() => undefined)
}

/** Install one workspace view into the list the plugin reads. */
function installView(client: TestClient, workspace: WorkspaceView): void {
  // The service exposes the list as a bare source; the model behind it is what
  // accepts a decoded row from a follow frame.
  const list = client.ctx.workspaces.list
  if (!(list instanceof ClientWorkspaceModel)) {
    throw new Error('the workspace list is not the client model')
  }
  list.upsertView(workspace)
}

/** Replace the session list the plugin subscribes to. */
function publishSessions(
  client: TestClient,
  rows: Record<string, boolean | { readonly running: boolean; readonly agentPreset?: string }>,
): void {
  const ids: SessionId[] = []
  const byId: Record<SessionId, SessionSummary> = {}
  for (const [id, entry] of Object.entries(rows)) {
    const sessionId = id as SessionId
    const running = typeof entry === 'boolean' ? entry : entry.running
    const agentPreset = typeof entry === 'boolean' ? undefined : entry.agentPreset
    ids.push(sessionId)
    byId[sessionId] = {
      id: sessionId,
      displayTitle: id,
      running,
      retainedBy: {},
      blank: true,
      updatedAt: 0,
      ...(agentPreset !== undefined ? { projectionValues: { agentPreset } } : {}),
    }
  }
  // The service publishes the list as its readable half; the store behind it
  // is the same object with the writers.
  const list = client.ctx.sessions.list as SnapshotStore<SessionListState>
  list.set({
    ids,
    byId,
    phase: 'ready',
    projectionsBySession: {},
  })
}

it('registers every slot the plugin owns', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  expect(entryOf(client, 'sidebar.right.pane.tab', { key: '@deepseek-ai/dsh-tavern-client-ui/studio' })).toBeDefined()
  expect(entryOf(client, 'sidebar.right.pane.tab', { key: '@deepseek-ai/dsh-tavern-client-ui/mvu' })).toBeDefined()
  expect(entryOf(client, 'sidebar.right.pane.tab.title', { key: '@deepseek-ai/dsh-tavern-client-ui/studio' })).toBeDefined()
  expect(entriesOf(client, 'conversation.hero.brand.mark')).toHaveLength(1)
  expect(entriesOf(client, 'sidebar.brand.mark')).toHaveLength(1)
  expect(entriesOf(client, 'sidebar.brand.name')).toHaveLength(1)
  expect(entryOf(client, 'conversation.hero.options', { id: 'tavern-hero-actions' })).toBeDefined()
  expect(entryOf(client, 'conversation.composer.dock', { id: 'tavern-quick-dock' })).toBeDefined()
  expect(entryOf(client, 'sidebar.workspaces.group.hover', { id: 'tavern-scenario-hover' })).toBeDefined()
  expect(entryOf(client, 'contextMenu.icon', { key: 'tavern.scenarioSettings' })).toBeDefined()
  expect(entryOf(client, 'main', { key: SCENARIOS_PANEL_ID })).toBeDefined()
  expect(entryOf(client, 'sidebar.panellist', { id: SCENARIOS_PANEL_ID })).toBeDefined()
  expect(entryOf(client, 'shell.overlay', { id: 'tavern.scenario-edit' })).toBeDefined()
  expect(entryOf(client, 'shell.overlay', { id: 'tavern.quick-start' })).toBeDefined()
  expect(entryOf(client, 'shell.overlay', { id: 'tavern.card-workbench' })).toBeDefined()
  expect(entryOf(client, 'conversation.session.header.actions', { id: 'tavern-header-actions' })).toBeDefined()
  // All three directory-flow holes hold one registration each.
  for (const hole of ['sidebar.workspaces.directoryFlow', 'conversation.hero.workspace.directoryFlow', 'workspace.picker.directoryFlow']) {
    expect(entriesOf(client, hole), hole).toHaveLength(1)
  }
}, COLD_BOOT_TIMEOUT_MS)

it('registers the sidebar tabs and the workspace context-menu kind', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  expect(client.ctx.sidebarRightTabs.get('tavern-studio')?.id).toBe('@deepseek-ai/dsh-tavern-client-ui/studio')
  expect(client.ctx.sidebarRightTabs.get('tavern-mvu')?.id).toBe('@deepseek-ai/dsh-tavern-client-ui/mvu')
  expect(client.ctx.contextMenus.registeredKinds.getSnapshot()).toContain('workspace')
}, COLD_BOOT_TIMEOUT_MS)

it('publishes the quick replies, scenarios, cards, and presets it reads at boot', async ({ start }) => {
  const fetchMock = stubTavernFetch({
    quickReplies: [{ id: 'q1', label: '掷骰', message: '/roll', order: 0 }],
    scenarios: [{ workspaceId: 'ws-1', title: '庄园', synopsis: '', directory: 'p', worldInfoIds: [], regexIds: [], createdAt: 0, updatedAt: 0 }],
    cards: [{ cardId: 'c1', name: 'Iris' }],
    presets: [{ id: 'p1', name: '标准' }],
  })
  const client = await start()
  await client.flush()

  const hero = injected(client, 'conversation.hero.options', { id: 'tavern-hero-actions' }) as TavernDockInjected
  const dock = injected(client, 'conversation.composer.dock', { id: 'tavern-quick-dock' }) as TavernDockInjected
  const nextStepEntry = entriesOf(client, 'conversation.input.permission')
    .find(row => row.options.priority === -10)
  const page = injected(client, 'main', { key: SCENARIOS_PANEL_ID }) as TavernScenariosInjected
  expect(hero.hooks.quickReplies).toBe(dock.hooks.quickReplies)
  expect(hero.hooks.scenarios).toBe(dock.hooks.scenarios)
  expect(nextStepEntry?.options.priority).toBe(-10)
  expect(page.hooks.scenarios).toBe(hero.hooks.scenarios)

  await vi.waitFor(() => { expect(hero.hooks.quickReplies.getSnapshot()).toHaveLength(1) })
  expect(page.hooks.scenarios.getSnapshot()).toHaveLength(1)
  expect(page.hooks.cards.getSnapshot()).toHaveLength(1)
  expect(page.hooks.presets.getSnapshot()).toHaveLength(1)
  expect(fetchMock.calls).toContain('./api/tavern/quick-replies')
  expect(fetchMock.calls).toContain('./api/tavern/themes')
}, COLD_BOOT_TIMEOUT_MS)

it('leaves the stores empty when the boot reads fail', async ({ start }) => {
  stubTavernFetch({ fail: ['/quick-replies', '/scenarios', '/themes'] })
  const client = await start()
  await client.flush()

  const page = injected(client, 'main', { key: SCENARIOS_PANEL_ID }) as TavernScenariosInjected
  await vi.waitFor(() => { expect(page.hooks.scenarios.getSnapshot()).toEqual([]) })
  expect(page.hooks.cards.getSnapshot()).toEqual([])
}, COLD_BOOT_TIMEOUT_MS)

it('applies the active theme it reads at boot', async ({ start }) => {
  stubTavernFetch({
    themes: [{ id: 't1', name: '暗色', mode: 'dark', variables: { '--tavern-probe': 'red' }, active: true, updatedAt: 0 }],
  })
  await start()
  await vi.waitFor(() => {
    expect(document.documentElement.style.getPropertyValue('--tavern-probe')).toBe('red')
  })
  document.documentElement.removeAttribute('style')
}, COLD_BOOT_TIMEOUT_MS)

it('leaves no theme applied when none is active', async ({ start }) => {
  stubTavernFetch({ themes: [{ id: 't1', name: '暗色', mode: 'dark', variables: { '--tavern-probe': 'red' }, active: false, updatedAt: 0 }] })
  await start()
  await client2Flush()
  expect(document.documentElement.style.getPropertyValue('--tavern-probe')).toBe('')
}, COLD_BOOT_TIMEOUT_MS)

it('lets explicit off override an active theme reader-mode default at boot', async ({ start }) => {
  localStorage.setItem('dsh:tavern:reader-mode', 'off')
  stubTavernFetch({
    themes: [{
      id: 't-novel',
      name: 'Novel',
      mode: 'dark',
      variables: { '--tavern-probe': 'green', '--tavern-reader-mode': 'novel' },
      active: true,
      updatedAt: 0,
    }],
  })
  await start()
  await vi.waitFor(() => {
    expect(document.documentElement.style.getPropertyValue('--tavern-probe')).toBe('green')
  })
  expect(document.documentElement.dataset.tavernReaderMode).toBeUndefined()
}, COLD_BOOT_TIMEOUT_MS)

it('preserves an active theme reader-mode default when preference is unset at boot', async ({ start }) => {
  localStorage.removeItem('dsh:tavern:reader-mode')
  stubTavernFetch({
    themes: [{
      id: 't-novel',
      name: 'Novel',
      mode: 'dark',
      variables: { '--tavern-probe': 'blue', '--tavern-reader-mode': 'novel' },
      active: true,
      updatedAt: 0,
    }],
  })
  await start()
  await vi.waitFor(() => {
    expect(document.documentElement.style.getPropertyValue('--tavern-probe')).toBe('blue')
  })
  expect(document.documentElement.dataset.tavernReaderMode).toBe('novel')
}, COLD_BOOT_TIMEOUT_MS)

it('exposes the session retainInfo source through the MVU face', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const mvu = injected(client, 'sidebar.right.pane.tab', { key: '@deepseek-ai/dsh-tavern-client-ui/mvu' }) as TavernMvuInjected
  expect(mvu.getSessionRetainSource).toBeTypeOf('function')
  const retainSource = mvu.getSessionRetainSource?.(sessionId)
  expect(retainSource).toBe(client.ctx.sessions.retainInfo(sessionId))
  expect(retainSource?.getSnapshot().referenceCount).toBe(0)
}, COLD_BOOT_TIMEOUT_MS)

/** Let the boot-time promises settle before a synchronous assertion. */
async function client2Flush(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, 20) })
}

it('drops a stale metadata refresh when a newer one started', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const page = injected(client, 'main', { key: SCENARIOS_PANEL_ID }) as TavernScenariosInjected
  const api = (await import('../src/client/api.ts')).tavernApi
  const listScenarios = vi.spyOn(api, 'listScenarios')
  const obsolete = Promise.withResolvers<never>()
  listScenarios.mockReturnValueOnce(obsolete.promise)

  const first = Promise.resolve(page.onRefresh())
  await page.onRefresh()
  obsolete.reject(new Error('obsolete'))
  await first.catch(() => undefined)
  // The newer refresh published; the obsolete one could not overwrite it.
  expect(page.hooks.scenarios.getSnapshot()).toEqual([])
}, COLD_BOOT_TIMEOUT_MS)

it('refreshes the metadata when a workspace list change moves the signature', async ({ start }) => {
  const fetchMock = stubTavernFetch()
  const client = await start()
  await client.flush()
  const before = fetchMock.calls.filter(call => call.includes('/scenarios')).length

  installView(client, view({ title: '新标题' }))
  await client.flush()
  await vi.waitFor(() => {
    expect(fetchMock.calls.filter(call => call.includes('/scenarios')).length).toBeGreaterThan(before)
  })
  // An unchanged list does not refresh again.
  const settled = fetchMock.calls.filter(call => call.includes('/scenarios')).length
  installView(client, view({ title: '新标题' }))
  await client.flush()
  expect(fetchMock.calls.filter(call => call.includes('/scenarios')).length).toBe(settled)
}, COLD_BOOT_TIMEOUT_MS)

it('refreshes the metadata when a scenario-creator session finishes a turn', async ({ start }) => {
  const fetchMock = stubTavernFetch()
  const client = await start()
  await client.flush()
  const before = fetchMock.calls.filter(call => call.includes('/scenarios')).length

  // A normal roleplay turn finishing does not trigger a full asset reload.
  publishSessions(client, { [sessionId]: { running: true, agentPreset: 'standard' } })
  await client.flush()
  publishSessions(client, { [sessionId]: { running: false, agentPreset: 'standard' } })
  await client.flush()
  expect(fetchMock.calls.filter(call => call.includes('/scenarios')).length).toBe(before)

  // A creator session that keeps running does not refresh yet.
  publishSessions(client, { [sessionId]: { running: true, agentPreset: 'scenario-creator' } })
  await client.flush()
  publishSessions(client, { [sessionId]: { running: true, agentPreset: 'scenario-creator' } })
  await client.flush()
  expect(fetchMock.calls.filter(call => call.includes('/scenarios')).length).toBe(before)

  // Once the creator session settles, scenario/card/preset metadata refreshes.
  publishSessions(client, { [sessionId]: { running: false, agentPreset: 'scenario-creator' } })
  await client.flush()
  await vi.waitFor(() => {
    expect(fetchMock.calls.filter(call => call.includes('/scenarios')).length).toBeGreaterThan(before)
  })
}, COLD_BOOT_TIMEOUT_MS)

it('refreshes the metadata when the library panel opens', async ({ start }) => {
  const fetchMock = stubTavernFetch()
  const client = await start()
  await client.flush()
  const before = fetchMock.calls.filter(call => call.includes('/scenarios')).length

  client.ctx.layout.selectPanel(SCENARIOS_PANEL_ID)
  await client.flush()
  await vi.waitFor(() => {
    expect(fetchMock.calls.filter(call => call.includes('/scenarios')).length).toBeGreaterThan(before)
  })

  // Another panel does not trigger the refresh.
  const settled = fetchMock.calls.filter(call => call.includes('/scenarios')).length
  client.ctx.layout.selectPanel(null)
  await client.flush()
  expect(fetchMock.calls.filter(call => call.includes('/scenarios')).length).toBe(settled)
}, COLD_BOOT_TIMEOUT_MS)

it('names the active scenario for a session its workspace owns', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  installView(client, view({ sessionIds: [sessionId] }))

  const studio = injected(client, 'sidebar.right.pane.tab', { key: '@deepseek-ai/dsh-tavern-client-ui/studio' }) as TavernStudioInjected
  expect(studio.sessionId).toBe(sessionId)
  expect(studio.activeScenario?.workspaceId).toBe('ws-1')
  expect(typeof studio.activeScenario?.title).toBe('string')

  const openTab = vi.spyOn(client.ctx.sidebarRight, 'openTabIn')
  client.ctx.emit('tavern/open-studio', sessionId)
  expect(openTab).toHaveBeenCalledWith(sessionId, 'tavern-studio', { params: { sessionId } })

  // The studio's own callbacks write through the injected face.
  studio.onQuickRepliesChanged?.([])
  await studio.onAssetsChanged?.()
}, COLD_BOOT_TIMEOUT_MS)

it('leaves the studio face without a scenario when no workspace owns the session', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const studio = injected(client, 'sidebar.right.pane.tab', { key: '@deepseek-ai/dsh-tavern-client-ui/studio' }) as TavernStudioInjected
  expect(studio.activeScenario).toBeUndefined()
}, COLD_BOOT_TIMEOUT_MS)

it('answers the tab definitions with their titles and guide entries', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  for (const kind of ['tavern-studio', 'tavern-mvu']) {
    const definition = client.ctx.sidebarRightTabs.get(kind)
    expect(definition, kind).toBeDefined()
    expect(definition!.title(kind).length).toBeGreaterThan(0)
    const guide = definition!.guide ?? []
    expect(guide).toHaveLength(1)
    expect(guide[0]!.title().length).toBeGreaterThan(0)
    expect(guide[0]!.description?.().length).toBeGreaterThan(0)
  }
}, COLD_BOOT_TIMEOUT_MS)

it('opens the edit overlay through the studio face', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const studio = injected(client, 'sidebar.right.pane.tab', { key: '@deepseek-ai/dsh-tavern-client-ui/studio' }) as TavernStudioInjected
  const edit = injected(client, 'shell.overlay', { id: 'tavern.scenario-edit' }) as {
    hooks: { editTarget: { getSnapshot(): TavernScenarioEditTarget | null } }
  }
  studio.onEditScenario?.('ws-9', '从工作室打开')
  expect(edit.hooks.editTarget.getSnapshot()).toEqual({ workspaceId: 'ws-9', displayTitle: '从工作室打开' })
}, COLD_BOOT_TIMEOUT_MS)

it('exposes the background model listing through the MVU face', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const mvu = injected(client, 'sidebar.right.pane.tab', { key: '@deepseek-ai/dsh-tavern-client-ui/mvu' }) as TavernMvuInjected
  expect(mvu.listBackgroundModels).toBeTypeOf('function')
  const options = await mvu.listBackgroundModels?.()
  expect(Array.isArray(options)).toBe(true)
}, COLD_BOOT_TIMEOUT_MS)

it('closes the quick-start overlay through its face', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const quickStart = injected(client, 'shell.overlay', { id: 'tavern.quick-start' }) as {
    hooks: { target: { getSnapshot(): TavernQuickStartTarget | null } }
    onClose: () => void
  }
  const hero = injected(client, 'conversation.hero.options', { id: 'tavern-hero-actions' }) as TavernDockInjected
  hero.openQuickStart?.(sessionId)
  expect(quickStart.hooks.target.getSnapshot()).toEqual({ sessionId })
  quickStart.onClose()
  expect(quickStart.hooks.target.getSnapshot()).toBeNull()
}, COLD_BOOT_TIMEOUT_MS)

it('starts no creator session when the default workshop lookup fails', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const hero = injected(client, 'conversation.hero.options', { id: 'tavern-hero-actions' }) as TavernDockInjected
  const startSession = spyStartSession(client)
  vi.spyOn(client.ctx.workspaces, 'initializeDefault').mockRejectedValue(new Error('工坊创建失败'))

  hero.openCreateScenario?.()
  await settle()
  expect(startSession).not.toHaveBeenCalled()
}, COLD_BOOT_TIMEOUT_MS)

it('starts no debug session when the default workshop lookup fails', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const mvu = injected(client, 'sidebar.right.pane.tab', { key: '@deepseek-ai/dsh-tavern-client-ui/mvu' }) as TavernMvuInjected
  const startSession = spyStartSession(client)
  vi.spyOn(client.ctx.workspaces, 'initializeDefault').mockRejectedValue(new Error('工坊创建失败'))

  mvu.onDebugSession?.(sessionId)
  await settle()
  expect(startSession).not.toHaveBeenCalled()
}, COLD_BOOT_TIMEOUT_MS)

it('starts a debug session in the workshop the lookup creates', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const mvu = injected(client, 'sidebar.right.pane.tab', { key: '@deepseek-ai/dsh-tavern-client-ui/mvu' }) as TavernMvuInjected
  const startSession = spyStartSession(client)
  vi.spyOn(client.ctx.workspaces, 'initializeDefault').mockResolvedValue(
    view({ workspaceId: 'ws-created' as WorkspaceId, path: '/p/default-workspace', title: 'default-workspace' }),
  )

  mvu.onDebugSession?.(sessionId)
  await vi.waitFor(() => { expect(startSession).toHaveBeenCalled() })
  expect(startSession.mock.calls[0]![0]).toBe('ws-created')
  expect(startSession.mock.calls[0]![1]).toMatchObject({ agentPreset: 'scenario-creator' })
}, COLD_BOOT_TIMEOUT_MS)

it('starts a creator session in the workshop the lookup creates', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const hero = injected(client, 'conversation.hero.options', { id: 'tavern-hero-actions' }) as TavernDockInjected
  const startSession = spyStartSession(client)
  vi.spyOn(client.ctx.workspaces, 'initializeDefault').mockResolvedValue(
    view({ workspaceId: 'ws-created' as WorkspaceId, path: '/p/default-scenario', title: 'default-scenario' }),
  )

  hero.openCreateScenario?.()
  await vi.waitFor(() => { expect(startSession).toHaveBeenCalled() })
  expect(startSession.mock.calls[0]![0]).toBe('ws-created')
}, COLD_BOOT_TIMEOUT_MS)

it('injects the MVU face and answers the open-mvu event', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const mvu = injected(client, 'sidebar.right.pane.tab', { key: '@deepseek-ai/dsh-tavern-client-ui/mvu' }) as TavernMvuInjected
  expect(mvu.sessionId).toBe(sessionId)

  const openTab = vi.spyOn(client.ctx.sidebarRight, 'openTabIn')
  client.ctx.emit('tavern/open-mvu', sessionId)
  expect(openTab).toHaveBeenCalledWith(sessionId, 'tavern-mvu', { params: { sessionId } })

  // A default workshop in the list is what the debug launcher starts a session in.
  installView(client, view({ workspaceId: 'ws-default' as WorkspaceId, path: '/p/default-workspace', title: 'default-workspace' }))
  const startSession = spyStartSession(client)
  mvu.onDebugSession?.(sessionId)
  await vi.waitFor(() => { expect(startSession).toHaveBeenCalled() })
  expect(startSession.mock.calls[0]![0]).toBe('ws-default')
  expect(startSession.mock.calls[0]![1]).toMatchObject({ agentPreset: 'scenario-creator' })
}, COLD_BOOT_TIMEOUT_MS)

it('drives the edit and quick-start overlays through their stores', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const page = injected(client, 'main', { key: SCENARIOS_PANEL_ID }) as TavernScenariosInjected
  const edit = injected(client, 'shell.overlay', { id: 'tavern.scenario-edit' }) as {
    hooks: { editTarget: { getSnapshot(): TavernScenarioEditTarget | null } }
    closeEdit: () => void
  }
  expect(edit.hooks.editTarget.getSnapshot()).toBeNull()

  page.onEditScenario('ws-1', '庄园')
  expect(edit.hooks.editTarget.getSnapshot()).toEqual({ workspaceId: 'ws-1', displayTitle: '庄园' })
  edit.closeEdit()
  expect(edit.hooks.editTarget.getSnapshot()).toBeNull()

  const quickStart = injected(client, 'shell.overlay', { id: 'tavern.quick-start' }) as {
    hooks: { target: { getSnapshot(): TavernQuickStartTarget | null } }
    closeEdit: () => void
  }
  const hero = injected(client, 'conversation.hero.options', { id: 'tavern-hero-actions' }) as TavernDockInjected
  hero.openQuickStart?.(sessionId)
  expect(quickStart.hooks.target.getSnapshot()).toEqual({ sessionId })
}, COLD_BOOT_TIMEOUT_MS)

it('opens the studio on a named tab from the hero launcher', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const hero = injected(client, 'conversation.hero.options', { id: 'tavern-hero-actions' }) as TavernDockInjected
  const openTab = vi.spyOn(client.ctx.sidebarRight, 'openTabIn')
  hero.openStudio(sessionId, 'cards')
  expect(openTab).toHaveBeenCalledWith(sessionId, 'tavern-studio', { params: { sessionId, tab: 'cards' } })
}, COLD_BOOT_TIMEOUT_MS)

it('answers the workspace context menu with a settings action', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const resolution = client.ctx.contextMenus.resolve({
    kind: 'workspace',
    value: { workspaceId, path: '/p/ws-1', displayTitle: '庄园' },
  })
  await resolution.ready
  const actions = resolution.source.getSnapshot()
  expect(actions.map(action => action.id)).toContain('tavern.scenarioSettings/scenario-settings')

  const edit = injected(client, 'shell.overlay', { id: 'tavern.scenario-edit' }) as {
    hooks: { editTarget: { getSnapshot(): TavernScenarioEditTarget | null } }
  }
  resolution.select('tavern.scenarioSettings/scenario-settings')
  expect(edit.hooks.editTarget.getSnapshot()).toEqual({ workspaceId: 'ws-1', displayTitle: '庄园' })
  resolution.dispose()
}, COLD_BOOT_TIMEOUT_MS)

it('injects the directory-flow and hover faces', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const flow = injected(client, 'sidebar.workspaces.directoryFlow') as {
    onStartCreateSession?: () => void
    onScenariosChanged?: () => Promise<void> | void
  }
  expect(typeof flow.onStartCreateSession).toBe('function')
  expect(typeof flow.onScenariosChanged).toBe('function')
  await flow.onScenariosChanged?.()

  const hover = injected(client, 'sidebar.workspaces.group.hover') as {
    hooks: { scenarios: { getSnapshot(): unknown }; cards: { getSnapshot(): unknown }; presets: { getSnapshot(): unknown } }
  }
  expect(hover.hooks.scenarios.getSnapshot()).toEqual([])
  expect(hover.hooks.cards.getSnapshot()).toEqual([])
  expect(hover.hooks.presets.getSnapshot()).toEqual([])
}, COLD_BOOT_TIMEOUT_MS)

it('appends a candidate to a retained composer draft and reports a blocked one', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const dock = injected(client, 'conversation.composer.dock', { id: 'tavern-quick-dock' }) as TavernDockInjected
  // No session is retained, so the filler refuses without asking the composer.
  expect(dock.fillDraft?.(sessionId, '推开门')).toBe(false)

  const binding = { session: {} }
  vi.spyOn(client.ctx.sessions, 'binding').mockReturnValue(binding as never)
  const request = vi.spyOn(client.ctx.conversation.input, 'requestDraftInitialization')
  request.mockReturnValueOnce('blocked')
  expect(dock.fillDraft?.(sessionId, '推开门')).toBe(false)

  request.mockReturnValueOnce('applied')
  expect(dock.fillDraft?.(sessionId, '推开门')).toBe(true)
  expect(request.mock.calls[0]![0]).toBe(binding)
  expect(request.mock.calls[0]![1]).toMatchObject({ prompt: '推开门', whenDraftExists: 'append' })

  // A hub that throws for a dropped binding answers the same refusal.
  request.mockImplementationOnce(() => { throw new Error('binding gone') })
  expect(dock.fillDraft?.(sessionId, '推开门')).toBe(false)
}, COLD_BOOT_TIMEOUT_MS)

it('starts a creator session in the default workshop the list holds', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  installView(client, view({ workspaceId: 'ws-default' as WorkspaceId, path: '/p/default-scenario', title: 'default-scenario' }))
  const hero = injected(client, 'conversation.hero.options', { id: 'tavern-hero-actions' }) as TavernDockInjected
  const startSession = spyStartSession(client)
  hero.openCreateScenario?.()
  await vi.waitFor(() => { expect(startSession).toHaveBeenCalled() })
  expect(startSession.mock.calls[0]![0]).toBe('ws-default')
  expect(startSession.mock.calls[0]![1]).toMatchObject({ agentPreset: 'scenario-creator' })
}, COLD_BOOT_TIMEOUT_MS)

it('starts no creator session when the default workshop cannot be resolved', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  const hero = injected(client, 'conversation.hero.options', { id: 'tavern-hero-actions' }) as TavernDockInjected
  const startSession = spyStartSession(client)
  hero.openCreateScenario?.()
  await client.flush()
  expect(startSession).not.toHaveBeenCalled()
}, COLD_BOOT_TIMEOUT_MS)

it('plays the scenario whose workspace the list holds', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  installView(client, view())
  const page = injected(client, 'main', { key: SCENARIOS_PANEL_ID }) as TavernScenariosInjected
  const createdId = 'sess-new-game' as SessionId
  const createSpy = vi.spyOn(client.ctx.sessions, 'create').mockResolvedValue(createdId)
  const openSpy = vi.spyOn(client.ctx.uiWorkspace, 'openSession').mockImplementation(() => undefined)

  page.onPlayScenario('ws-absent')
  await settle()
  expect(createSpy).not.toHaveBeenCalled()

  page.onPlayScenario('ws-1')
  await vi.waitFor(() => { expect(openSpy).toHaveBeenCalledWith(createdId) })
  expect(createSpy).toHaveBeenCalledWith({ workspaceId: workspaceId, agentPreset: 'standard' })
}, COLD_BOOT_TIMEOUT_MS)

it('deletes a scenario through the page face and refreshes the metadata', async ({ start }) => {
  stubTavernFetch({ scenarios: [{ workspaceId: 'ws-1', title: '庄园' }] })
  const client = await start()
  const page = injected(client, 'main', { key: SCENARIOS_PANEL_ID }) as TavernScenariosInjected
  await page.onDeleteScenario('ws-1')
  await vi.waitFor(() => { expect(page.hooks.scenarios.getSnapshot()).toHaveLength(1) })
}, COLD_BOOT_TIMEOUT_MS)

it('releases every registration when the row unloads', async ({ start }) => {
  stubTavernFetch()
  const client = await start()
  await client.unload(SELF)
  expect(entriesOf(client, 'conversation.hero.options')).toHaveLength(0)
  expect(entriesOf(client, 'conversation.composer.dock')).toHaveLength(0)
  expect(entriesOf(client, 'sidebar.workspaces.directoryFlow')).toHaveLength(0)
  expect(client.ctx.sidebarRightTabs.get('tavern-studio')).toBeUndefined()

  // Other rows keep the workspace kind, so this row's own action is what
  // must be gone.
  const remaining = client.ctx.contextMenus.resolve({
    kind: 'workspace',
    value: { workspaceId, path: '/p/ws-1', displayTitle: '庄园' },
  })
  await remaining.ready
  expect(remaining.source.getSnapshot().map(action => action.id))
    .not.toContain('tavern.scenarioSettings/scenario-settings')
  remaining.dispose()
}, COLD_BOOT_TIMEOUT_MS)

it('auto-opens the MVU HUD once for wide play sessions while skipping creator and narrow viewports', async ({ start }) => {
  stubTavernFetch()
  const origWidth = window.innerWidth
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
  try {
    const client = await start()
    const playSid = 'sess-play-hud' as SessionId
    const creatorSid = 'sess-creator-hud' as SessionId
    const mountedStore = client.ctx.sidebarRight.mounted as SnapshotStore<SessionId | undefined>
    const opened: SessionId[] = []
    vi.spyOn(client.ctx.sidebarRight, 'tabsIn').mockImplementation((sid) => {
      if (opened.includes(sid)) {
        return [{ id: 'tab-mvu' as never, kind: 'tavern-mvu', contentId: 'sidebar://tavern-mvu', title: 'MVU' }]
      }
      return []
    })
    const openSpy = vi.spyOn(client.ctx.sidebarRight, 'openTabIn').mockImplementation((sid, kind) => {
      if (kind === 'tavern-mvu') opened.push(sid)
    })

    publishSessions(client, {
      [playSid]: { running: false, agentPreset: 'standard' },
      [creatorSid]: { running: false, agentPreset: 'scenario-creator' },
    })

    // Creator session does not auto-open MVU.
    mountedStore.set(creatorSid)
    await settle()
    expect(openSpy).not.toHaveBeenCalled()

    // Wide Play session opens MVU once and does not re-trigger on repeat mount.
    mountedStore.set(playSid)
    await settle()
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith(playSid, 'tavern-mvu', { params: { sessionId: playSid } })

    mountedStore.set(undefined)
    mountedStore.set(playSid)
    await settle()
    expect(openSpy).toHaveBeenCalledTimes(1)

    // Narrow viewport skips auto-open even for a fresh Play session.
    const narrowSid = 'sess-narrow-hud' as SessionId
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 })
    publishSessions(client, { [narrowSid]: { running: false, agentPreset: 'standard' } })
    mountedStore.set(narrowSid)
    await settle()
    expect(openSpy).toHaveBeenCalledTimes(1)
  } finally {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: origWidth })
  }
}, COLD_BOOT_TIMEOUT_MS)
