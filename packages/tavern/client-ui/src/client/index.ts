import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { IconSlidersTwoOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { DirectoryFlowSlotName } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernCardRecord,
  TavernCardSummary,
  TavernPreset,
  TavernQuickReply,
  TavernScenarioProfile,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import './tavern-tokens.css'
import { applyTavernThemeToDocument, tavernApi } from './api.ts'
import { de, en, es, fr, ja, pt, ru, TAVERN_UI_NS, zh } from './locales.ts'
import { TavernBrandMark, TavernMvuTitle, TavernSidebarBrandName, TavernStudioTitle } from './TavernBrandMark.tsx'
import { TavernCardHistorySidebar, type TavernCardHistorySidebarInjected } from './TavernCardHistorySidebar.tsx'
import { TavernCardWorkbenchOverlay, type CardWorkbenchLaunchFocus } from './TavernCardWorkbenchModal.tsx'
import { TavernComposerDock, TavernHeroOptions, TavernNextStepSuggestions, type TavernDockInjected } from './TavernDockControls.tsx'
import { TavernMvuPanel, type TavernBackgroundModelOption, type TavernMvuInjected } from './TavernMvuPanel.tsx'
import {
  TavernScenarioCreateModal,
  TavernScenarioEditOverlay,
  TavernScenarioHoverBadge,
  type TavernScenarioEditTarget,
} from './TavernScenarioModal.tsx'
import { TavernQuickStartOverlay, type TavernQuickStartTarget } from './TavernQuickStartModal.tsx'
import { TavernNewGameButton, TavernNewGameOverlay, type TavernSidebarMode } from './TavernNewGameModal.tsx'
import { TavernRightGuide, type TavernRightGuideInjected } from './TavernRightGuide.tsx'
import { TavernSessionHeaderActions } from './TavernSessionHeaderActions.tsx'
import {
  SCENARIOS_PANEL_ID,
  TavernScenariosNavIcon,
  TavernScenariosPage,
  isDefaultWorkshopPath,
  type TavernScenariosInjected,
} from './TavernScenariosPage.tsx'
import { TavernStudioPanel, type TavernStudioInjected, type TavernStudioSubTab } from './TavernStudioPanel.tsx'

export type { TavernUiKey } from './locales.ts'
export type { TavernStudioSubTab, TavernStudioInjected } from './TavernStudioPanel.tsx'
export type { TavernMvuInjected } from './TavernMvuPanel.tsx'
export type { TavernDockInjected } from './TavernDockControls.tsx'
export type { TavernScenariosInjected } from './TavernScenariosPage.tsx'
export type { TavernScenarioEditTarget } from './TavernScenarioModal.tsx'
export type { TavernQuickStartTarget } from './TavernQuickStartModal.tsx'

/** 右侧栏工作室页签 Kind。 */
const TAVERN_STUDIO_KIND = 'tavern-studio'
/** 右侧栏工作室注册 ID。 */
const TAVERN_STUDIO_ID = '@deepseek-ai/dsh-tavern-client-ui/studio'
/** 右侧栏 MVU 面板 Kind。 */
const TAVERN_MVU_KIND = 'tavern-mvu'
/** 右侧栏 MVU 面板注册 ID。 */
const TAVERN_MVU_ID = '@deepseek-ai/dsh-tavern-client-ui/mvu'

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    'tavern-studio': {
      readonly tab?: TavernStudioSubTab | undefined
      readonly sessionId?: SessionId | undefined
      readonly focusId?: string | undefined
    }
    'tavern-mvu': { readonly sessionId?: SessionId | undefined }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * 请求打开右侧 MVU 状态检查与手动编辑面板。
     * @mode emit
     * @param sessionId - 要打开面板的会话标识。
     */
    'tavern/open-mvu'(sessionId: SessionId): void
    /**
     * 请求打开右侧酒馆资产与世界工作室面板。
     * @mode emit
     * @param sessionId - 要打开面板的会话标识。
     */
    'tavern/open-studio'(sessionId: SessionId): void
  }
}

/** The minimal model-directory face this plugin reads; ui-model-selection owns it. */
interface ModelDirectoryFace {
  readonly directoryFor: (sessionId: SessionId) => {
    readonly load: () => Promise<{
      readonly groups: readonly {
        readonly id: string
        readonly name?: string | undefined
        readonly models: readonly { readonly id: string; readonly name?: string | undefined }[]
      }[]
    }>
  }
}

/**
 * List the model routes a session may assign to background settlement.
 * @param ctx - client root context.
 * @param sessionId - session whose model directory is read.
 * @returns selectable routes; empty when the model directory is unavailable.
 */
export async function listBackgroundModelRoutes(ctx: ClientContext, sessionId: SessionId): Promise<TavernBackgroundModelOption[]> {
  const directories = ctx.get('modelDirectories') as ModelDirectoryFace | undefined
  if (directories === undefined) return []
  try {
    const state = await directories.directoryFor(sessionId).load()
    return state.groups.flatMap(group => group.models.map(model => ({
      provider: group.id,
      model: model.id,
      label: `${group.name ?? group.id} / ${model.name ?? model.id}`,
    })))
  } catch {
    return []
  }
}

/** 声明 Pure Tavern 浏览器 UI 插件依赖的服务列表。 */
export const inject = [
  'slots',
  'locale',
  'layout',
  'sidebarRight',
  'sidebarRightTabs',
  'sessions',
  'workspaces',
  'contextMenus',
  'conversation',
  'uiConversation',
  'uiWorkspace',
  'uiSession',
]

/**
 * 注册 Pure Tavern 浏览器客户端完整插件：
 * - 右侧边栏「酒馆工作室」(`tavern-studio`) 与「MVU 状态面板」(`tavern-mvu`)
 * - 首屏 Pure Tavern 品牌徽标 (`conversation.hero.brand.mark`)
 * - 空白新会话快速选卡与经典记录导入入口 (`conversation.hero.options`)
 * - 输入栏下方 Quick Replies 与快捷弹窗条目 (`conversation.composer.dock`)
 * - 激活主题自动加载与应用
 * @param ctx - 客户端根上下文。
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(
    () => ctx.locale.register(TAVERN_UI_NS, {
      zh,
      en,
      ja,
      es,
      fr,
      de,
      ru,
      pt,
    }),
    'tavern-client-ui: dictionaries',
  )
  const t = ctx.locale.bind(TAVERN_UI_NS)
  const quickRepliesStore = createSnapshotStore<readonly TavernQuickReply[]>([])
  const scenariosStore = createSnapshotStore<readonly TavernScenarioProfile[]>([])
  const cardsStore = createSnapshotStore<readonly TavernCardSummary[]>([])
  const presetsStore = createSnapshotStore<readonly TavernPreset[]>([])
  const scenarioEditTarget = createSnapshotStore<TavernScenarioEditTarget | null>(null)
  const quickStartTarget = createSnapshotStore<TavernQuickStartTarget | null>(null)
  const newGameOpen = createSnapshotStore<boolean>(false)
  const cardWorkbenchOpen = createSnapshotStore<boolean>(false)

  let refreshSeq = 0
  const refreshScenarioMetadata = async (): Promise<void> => {
    // Several paths trigger this concurrently (boot, a scenario change, a card
    // import). Without a sequence guard a slow earlier response can land after a
    // newer one and publish a stale list.
    const seq = ++refreshSeq
    try {
      const [nextScenarios, nextCards, nextPresets] = await Promise.all([
        tavernApi.listScenarios(),
        tavernApi.listCards(),
        tavernApi.listPresets(),
      ])
      if (seq !== refreshSeq) return
      scenariosStore.set(nextScenarios)
      cardsStore.set(nextCards)
      presetsStore.set(nextPresets)
    } catch {
      // A boot-time refresh races the backend coming up; the next trigger refetches.
    }
  }

  /** 在默认工作坊下开启「剧本制作模式」共创或诊断会话。 */
  const startCreatorSession = async (prompt?: string): Promise<void> => {
    const items = ctx.workspaces.list.getSnapshot().items
    const target = items.find(w => isDefaultWorkshopPath(w.path))
      ?? await ctx.workspaces.initializeDefault().catch(() => undefined)
    if (target === undefined) return
    ctx.uiWorkspace.startSession(target.workspaceId, {
      agentPreset: 'scenario-creator',
      ...(prompt !== undefined ? { prompt } : {}),
      clearPreviousDraft: false,
    })
  }
  const openCreateScenario = (): void => { void startCreatorSession() }

  // 后台静默同步初始 Quick Replies、剧本摘要与激活的视觉主题
  // A boot-time fetch that fails leaves the store at its empty initial value and
  // the next trigger refetches; there is no user waiting on this to report to.
  void tavernApi.listQuickReplies()
    .then((items) => { quickRepliesStore.set(items) })
    .catch(() => {})
  void refreshScenarioMetadata()
  void tavernApi.listThemes()
    .then((themes) => {
      const active = themes.find(item => item.active === true)
      if (active !== undefined) applyTavernThemeToDocument(active)
    })
    .catch(() => {})
  if (typeof document !== 'undefined' && typeof localStorage !== 'undefined') {
    try {
      if (localStorage.getItem('dsh:tavern:reader-mode') === 'novel') {
        document.documentElement.dataset.tavernReaderMode = 'novel'
      }
    } catch {
      // Ignore storage restrictions in private browsing or sandboxed iframes.
    }
  }

  // 当 AI 创作工具在后端发布新剧本或更新工作区时，工作区列表推送会自动触发前端刷新剧本档案
  let lastWorkspaceSignature = ''
  ctx.effect(() => ctx.workspaces.list.subscribe(() => {
    const items = ctx.workspaces.list.getSnapshot().items
    const sig = items.map(item => `${item.workspaceId}:${item.title}`).join('|')
    if (sig !== lastWorkspaceSignature) {
      lastWorkspaceSignature = sig
      void refreshScenarioMetadata()
    }
  }), 'tavern-client-ui: sync scenarios with workspaces')

  // 当剧本创作会话结束一轮回答（从运行转空闲）时同步最新创作剧本产物，确保「立即开玩」按钮即时出现；
  // 普通角色扮演回合不触发全量拉取，避免每轮多发 3 次资产列表请求。
  const prevRunning = new Map<SessionId, boolean>()
  ctx.effect(() => ctx.sessions.list.subscribe(() => {
    const byId = ctx.sessions.list.getSnapshot().byId
    for (const sid of prevRunning.keys()) {
      if (!(sid in byId)) prevRunning.delete(sid)
    }
    let settled = false
    for (const [sid, summary] of Object.entries(byId) as [SessionId, typeof byId[SessionId]][]) {
      const running = summary.running
      const isCreator = summary.projectionValues?.agentPreset === 'scenario-creator'
      if (prevRunning.get(sid) === true && !running && isCreator) settled = true
      prevRunning.set(sid, running)
    }
    if (settled) void refreshScenarioMetadata()
  }), 'tavern-client-ui: sync scenarios on turn idle')

  const studioDef: SidebarRightTabDefinition = {
    id: TAVERN_STUDIO_ID,
    kind: TAVERN_STUDIO_KIND,
    priority: 'builtin',
    title: () => t('tab.studio.title'),
    guide: [
      {
        id: 'open-studio',
        order: 10,
        title: () => t('tab.studio.title'),
        description: () => t('tab.studio.desc'),
      },
    ],
  }
  const mvuDef: SidebarRightTabDefinition = {
    id: TAVERN_MVU_ID,
    kind: TAVERN_MVU_KIND,
    priority: 'builtin',
    title: () => t('tab.mvu.title'),
    guide: [
      {
        id: 'open-mvu',
        order: 15,
        title: () => t('tab.mvu.title'),
        description: () => t('tab.mvu.desc'),
      },
    ],
  }

  ctx.effect(() => ctx.sidebarRightTabs.register(studioDef), 'tavern-client-ui: studio tab')
  ctx.effect(() => ctx.sidebarRightTabs.register(mvuDef), 'tavern-client-ui: mvu tab')

  // 替换右侧边栏「+」空白引导页：用纯酒馆 6 项高频工具 + 快捷操作取代原编码导向的文件树/终端卡片
  ctx.effect(() => ctx.slots.inject('sidebar.right.tab.guide', () => ctx.slots.register({
    name: 'sidebar.right.tab.guide',
    priority: 0,
    locale: TAVERN_UI_NS,
    select: () => true as const,
    inject: (sessionId): TavernRightGuideInjected => ({
      sessionId,
      onOpenScenarios: () => { ctx.layout.selectPanel(SCENARIOS_PANEL_ID) },
    }),
  }, TavernRightGuide)), 'tavern-client-ui: right sidebar guide hub')

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: TAVERN_STUDIO_ID,
    locale: TAVERN_UI_NS,
    inject: (sessionId): TavernStudioInjected => {
      const ownerWs = ctx.workspaces.list.getSnapshot().items.find(w => w.sessionIds.includes(sessionId))
      const scenarioDisplayTitle = ownerWs === undefined
        ? undefined
        : workspaceDisplayTitle(ownerWs.title, ctx.locale.bind('common')('workspace.defaultName'))
      return {
        sessionId,
        sessions: ctx.sessions,
        ...(ownerWs !== undefined && scenarioDisplayTitle !== undefined
          ? { activeScenario: { workspaceId: ownerWs.workspaceId, title: scenarioDisplayTitle } }
          : {}),
        onEditScenario: (workspaceId, title) => {
          scenarioEditTarget.set({ workspaceId, displayTitle: title })
        },
        onCreateScenario: openCreateScenario,
        onQuickRepliesChanged: (items) => { quickRepliesStore.set(items) },
        onAssetsChanged: refreshScenarioMetadata,
        onThemeModeChange: (mode) => { ctx.get('theme')?.setTheme(mode) },
        onQuoteResource: (targetSid, refText) => { fillDraft(targetSid, refText) },
      }
    },
  }, TavernStudioPanel)), 'tavern-client-ui: studio body')

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title',
    key: TAVERN_STUDIO_ID,
  }, TavernStudioTitle)), 'tavern-client-ui: studio title')

  const startDebugSession = (targetSessionId: SessionId, floor?: number): Promise<void> => {
    const basePrompt = t('status.debugWithAgentPrompt', { sessionId: targetSessionId })
    const prompt = floor !== undefined
      ? `${basePrompt}\n重点排查第 ${String(floor)} 楼的模型原文、展示正则与 MVU 状态，只读分析后先给出修复方案，待我确认再写入。`
      : basePrompt
    return startCreatorSession(prompt)
  }

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: TAVERN_MVU_ID,
    locale: TAVERN_UI_NS,
    inject: (sessionId): TavernMvuInjected => ({
      sessionId,
      onDebugSession: (targetSid, floor) => { void startDebugSession(targetSid, floor) },
      onOpenStudio: (targetSid, tab, resourceId) => { openStudio(targetSid, tab, resourceId) },
      listBackgroundModels: () => listBackgroundModelRoutes(ctx, sessionId),
    }),
  }, TavernMvuPanel)), 'tavern-client-ui: mvu body')

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title',
    key: TAVERN_MVU_ID,
  }, TavernMvuTitle)), 'tavern-client-ui: mvu title')

  // Slot shadowing renders the lowest priority, so 50 loses to the default 0 an
  // official brand plugin registers. The shipped web-app bundle disables
  // ui-brand-official, so the tavern marks show; enabling that profile replaces them.
  ctx.effect(() => ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({
    name: 'conversation.hero.brand.mark',
    priority: 50,
  }, TavernBrandMark)), 'tavern-client-ui: hero brand mark')

  ctx.effect(() => ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({
    name: 'sidebar.brand.mark',
    priority: 50,
  }, TavernBrandMark)), 'tavern-client-ui: sidebar brand mark')

  ctx.effect(() => ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
    name: 'sidebar.brand.name',
    priority: 50,
    locale: TAVERN_UI_NS,
  }, TavernSidebarBrandName)), 'tavern-client-ui: sidebar brand name')

  const openStudio = (sessionId: SessionId, tab?: TavernStudioSubTab, focusId?: string) => {
    ctx.sidebarRight.openTabIn(sessionId, TAVERN_STUDIO_KIND, {
      params: {
        sessionId,
        ...(tab !== undefined ? { tab } : {}),
        ...(focusId !== undefined ? { focusId } : {}),
      },
    })
  }
  const openMvu = (sessionId: SessionId) => {
    ctx.sidebarRight.openTabIn(sessionId, TAVERN_MVU_KIND, { params: { sessionId } })
  }
  const openQuickStart = (sessionId: SessionId) => {
    void refreshScenarioMetadata()
    quickStartTarget.set({ sessionId })
  }
  /**
   * Append a candidate or resource quote to the composer draft.
   * @param sessionId - Session whose composer receives the text.
   * @param text - Candidate or resource reference text to append.
   * @returns Whether the composer accepted it.
   */
  const fillDraft = (sessionId: SessionId, text: string): boolean => {
    const binding = ctx.sessions.binding(sessionId)
    if (binding === undefined) return false
    try {
      return ctx.conversation.input.requestDraftInitialization(binding, {
        prompt: text,
        whenDraftExists: 'append',
      }) !== 'blocked'
    } catch {
      return false
    }
  }

  /** 在指定剧本工作区强制新建一条全新会话（不复用空白会话），由后端自动绑默认卡/世界书/预设。 */
  const startFreshScenarioSession = async (workspaceId: string): Promise<void> => {
    const ws = ctx.workspaces.list.getSnapshot().items.find(w => String(w.workspaceId) === workspaceId)
    if (ws === undefined) throw new Error(t('newGame.scenarioNotFound'))
    const sessionId = await ctx.sessions.create({ workspaceId: ws.workspaceId, agentPreset: 'standard' })
    ctx.uiWorkspace.openSession(sessionId)
  }

  const playScenario = (workspaceId: string): void => {
    void startFreshScenarioSession(workspaceId).catch((err: unknown) => {
      console.warn('start scenario failed:', err)
    })
  }

  const startFreshCardSession = async (
    card: TavernCardRecord,
    greetingIndex: number,
    userName: string,
  ): Promise<void> => {
    const items = ctx.workspaces.list.getSnapshot().items
    const target = items.find(w => isDefaultWorkshopPath(w.path)) ?? await ctx.workspaces.initializeDefault()
    if (target === undefined) throw new Error(t('newGame.workshopUnavailable'))
    // Note: if a scenario profile with defaultCardId somehow points at the workshop directory,
    // we create with cwd instead of workspaceId to skip scenario auto-bind? Better: bindCard handles override.
    const api = ctx.sessions.tavern
    if (api === undefined) throw new Error('tavern API unavailable')
    const sessionId = await ctx.sessions.create({ workspaceId: target.workspaceId, agentPreset: 'standard' })
    const res = await api.bindCard({
      sessionId,
      cardId: card.cardId,
      cardName: card.name,
      cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings],
      initialGreetingIndex: greetingIndex,
      userName,
      rebindGreeting: true,
    })
    if (!res.ok) throw new Error(res.error.message)
    ctx.uiWorkspace.openSession(sessionId)
  }

  let currentSidebarMode: TavernSidebarMode = 'play'
  let disposeCardHistorySidebar: (() => void) | null = null

  const applySidebarMode = (nextMode: TavernSidebarMode): void => {
    currentSidebarMode = nextMode
    if (nextMode === 'card') {
      if (disposeCardHistorySidebar === null) {
        disposeCardHistorySidebar = ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register({
          name: 'sidebar.workspaces',
          priority: -10,
          locale: TAVERN_UI_NS,
          inject: (): TavernCardHistorySidebarInjected => ({
            hooks: { scenarios: scenariosStore, cards: cardsStore },
            onOpenSession: (sid: SessionId) => {
              ctx.uiWorkspace.openSession(sid)
              openStudio(sid, 'cards')
            },
            onOpenLibrary: () => { ctx.layout.selectPanel(SCENARIOS_PANEL_ID) },
            onOpenNewWorkbench: () => {
              void refreshScenarioMetadata()
              cardWorkbenchOpen.set(true)
            },
          }),
        }, TavernCardHistorySidebar))
      }
    } else if (disposeCardHistorySidebar !== null) {
      disposeCardHistorySidebar()
      disposeCardHistorySidebar = null
    }
  }
  ctx.effect(() => () => {
    disposeCardHistorySidebar?.()
    disposeCardHistorySidebar = null
  }, 'tavern-client-ui: dispose card history sidebar')

  // 左侧栏顶部「游玩 | 卡片」双模式切换与动态开局/工作台入口
  ctx.effect(() => ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
    name: 'sidebar.session.action',
    id: 'tavern.new-game',
    locale: TAVERN_UI_NS,
    inject: () => ({
      mode: currentSidebarMode,
      onModeChange: applySidebarMode,
      onOpenNewGame: () => {
        void refreshScenarioMetadata()
        newGameOpen.set(true)
      },
      onOpenCardWorkbench: () => {
        void refreshScenarioMetadata()
        cardWorkbenchOpen.set(true)
      },
    }),
  }, TavernNewGameButton)), 'tavern-client-ui: sidebar new-game button')

  const launchCardWorkbench = async (prompt: string, focus?: CardWorkbenchLaunchFocus): Promise<void> => {
    const items = ctx.workspaces.list.getSnapshot().items
    const target = items.find(w => isDefaultWorkshopPath(w.path))
      ?? await ctx.workspaces.initializeDefault().catch(() => undefined)
    if (target === undefined) return
    const sessionId = await ctx.sessions.create({
      workspaceId: target.workspaceId,
      agentPreset: 'scenario-creator',
    })
    ctx.uiWorkspace.openSession(sessionId)
    if (focus?.tab !== undefined) {
      openStudio(sessionId, focus.tab, focus.resourceId)
    }
    const bound = ctx.sessions.binding(sessionId)?.session
    if (bound !== undefined) {
      await bound.prompt([{ type: 'text', text: prompt }], 'queue')
    } else {
      fillDraft(sessionId, prompt)
    }
  }

  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'tavern.card-workbench',
    locale: TAVERN_UI_NS,
    inject: () => ({
      hooks: { open: cardWorkbenchOpen, cards: cardsStore },
      onClose: () => { cardWorkbenchOpen.set(false) },
      onLaunch: launchCardWorkbench,
    }),
  }, TavernCardWorkbenchOverlay)), 'tavern-client-ui: card workbench modal')

  // 会话顶栏右侧「酒馆状态」开关与纯净 Markdown「导出」快捷按钮
  ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'tavern-header-actions',
    order: 20,
    locale: TAVERN_UI_NS,
    inject: sessionId => ({
      sessionId,
      onOpenStatus: openMvu,
    }),
  }, TavernSessionHeaderActions)), 'tavern-client-ui: session header actions')

  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'tavern.new-game',
    locale: TAVERN_UI_NS,
    inject: () => ({
      hooks: { open: newGameOpen, scenarios: scenariosStore, cards: cardsStore },
      sessions: ctx.sessions,
      onClose: () => { newGameOpen.set(false) },
      onStartScenario: startFreshScenarioSession,
      onStartCard: startFreshCardSession,
      onOpenLibrary: () => { ctx.layout.selectPanel(SCENARIOS_PANEL_ID) },
      onCardsChanged: refreshScenarioMetadata,
    }),
  }, TavernNewGameOverlay)), 'tavern-client-ui: new-game modal')
  const editScenario = (workspaceId: string, displayTitle: string): void => {
    scenarioEditTarget.set({ workspaceId, displayTitle })
  }

  ctx.effect(() => ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
    name: 'conversation.hero.options',
    id: 'tavern-hero-actions',
    order: 0,
    locale: TAVERN_UI_NS,
    inject: (sessionId): TavernDockInjected => ({
      sessionId,
      sessions: ctx.sessions,
      hooks: { quickReplies: quickRepliesStore, scenarios: scenariosStore },
      openStudio,
      openMvu,
      openQuickStart,
      openCreateScenario,
      playScenario,
      editScenario,
    }),
  }, TavernHeroOptions)), 'tavern-client-ui: hero options')

  ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: 'tavern-quick-dock',
    order: 20,
    locale: TAVERN_UI_NS,
    inject: (sessionId): TavernDockInjected => ({
      sessionId,
      sessions: ctx.sessions,
      hooks: { quickReplies: quickRepliesStore, scenarios: scenariosStore },
      openStudio,
      openMvu,
      fillDraft,
      openCreateScenario,
      playScenario,
      editScenario,
    }),
  }, TavernComposerDock)), 'tavern-client-ui: composer dock')

  // 「下一步推荐」（行动候选项）放在原编码权限下拉框的输入栏工具位：priority -10 接管该单槽位，
  // 不触发 CSS 硬隐藏冲突，也不影响设置页权限默认值与 /permission 命令。
  ctx.effect(() => ctx.slots.inject('conversation.input.permission', () => ctx.slots.register({
    name: 'conversation.input.permission',
    priority: -10,
    locale: TAVERN_UI_NS,
    inject: sessionId => ({
      sessionId,
      sessions: ctx.sessions,
      fillDraft,
    }),
  }, TavernNextStepSuggestions)), 'tavern-client-ui: composer next-step suggestions')

  // 占位全仓三个目录流程槽位：所有添加剧本入口均直接发起 AI「制作剧本会话」
  const scenarioFlowHoles: readonly DirectoryFlowSlotName[] = [
    'sidebar.workspaces.directoryFlow',
    'conversation.hero.workspace.directoryFlow',
    'workspace.picker.directoryFlow',
  ]
  for (const hole of scenarioFlowHoles) {
    ctx.effect(() => ctx.slots.inject(hole, () => ctx.slots.register({
      name: hole,
      locale: TAVERN_UI_NS,
      inject: () => ({
        onStartCreateSession: openCreateScenario,
        onScenariosChanged: refreshScenarioMetadata,
      }),
    }, TavernScenarioCreateModal)), `tavern-client-ui: ${hole}`)
  }

  // 注册剧本悬浮卡摘要（角色卡、预设、剧情简介）
  ctx.effect(() => ctx.slots.inject('sidebar.workspaces.group.hover', () => ctx.slots.register({
    name: 'sidebar.workspaces.group.hover',
    id: 'tavern-scenario-hover',
    order: 10,
    locale: TAVERN_UI_NS,
    inject: () => ({
      hooks: {
        scenarios: scenariosStore,
        cards: cardsStore,
        presets: presetsStore,
      },
    }),
  }, TavernScenarioHoverBadge)), 'tavern-client-ui: scenario hover badge')

  // 注册剧本「...」与右键菜单的首项动作「剧本设定」及全局编辑弹窗
  ctx.effect(() => ctx.slots.inject('contextMenu.icon', function* () {
    yield ctx.slots.register({ name: 'contextMenu.icon', key: 'tavern.scenarioSettings' }, IconSlidersTwoOutlineRegular)
  }), 'tavern-client-ui: context menu icon')
  ctx.effect(() => ctx.contextMenus.register({
    id: 'tavern.scenarioSettings',
    target: 'workspace',
    order: 50,
    resolve: ({ workspaceId, displayTitle }) => [{
      id: 'scenario-settings',
      label: t('scenario.menuSettings'),
      icon: { key: 'tavern.scenarioSettings' },
      run: () => { scenarioEditTarget.set({ workspaceId, displayTitle }) },
    }],
  }), 'tavern-client-ui: scenario context menu')
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'tavern.scenario-edit',
    locale: TAVERN_UI_NS,
    inject: () => ({
      hooks: { editTarget: scenarioEditTarget },
      closeEdit: () => { scenarioEditTarget.set(null) },
      onScenariosChanged: refreshScenarioMetadata,
    }),
  }, TavernScenarioEditOverlay)), 'tavern-client-ui: scenario edit modal')

  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'tavern.quick-start',
    locale: TAVERN_UI_NS,
    inject: () => ({
      hooks: { target: quickStartTarget, cards: cardsStore },
      sessions: ctx.sessions,
      onClose: () => { quickStartTarget.set(null) },
      onCardsChanged: refreshScenarioMetadata,
    }),
  }, TavernQuickStartOverlay)), 'tavern-client-ui: quick start modal')

  const deleteScenario = async (workspaceId: string): Promise<void> => {
    await tavernApi.deleteScenario(workspaceId, true)
    await refreshScenarioMetadata()
  }

  const listRecentSessions = () => {
    const wsSnap = ctx.workspaces.list.getSnapshot()
    const sessSnap = ctx.sessions.list.getSnapshot()
    const archived = new Set(wsSnap.archivedSessionIds)
    const defaultName = ctx.locale.bind('common')('workspace.defaultName')
    const wsTitleBySession = new Map<SessionId, string>()
    for (const ws of wsSnap.items) {
      const title = workspaceDisplayTitle(ws.title, defaultName)
      for (const sid of ws.sessionIds) {
        wsTitleBySession.set(sid, title)
      }
    }
    const items: Array<{
      readonly sessionId: SessionId
      readonly title: string
      readonly workspaceTitle: string
      readonly mode: 'play' | 'studio'
      readonly updatedAt: number
    }> = []
    for (const sid of sessSnap.ids) {
      if (archived.has(sid)) continue
      const row = sessSnap.byId[sid]
      if (row === undefined) continue
      const preset = row.projectionValues?.agentPreset
      const mode: 'play' | 'studio' = preset === 'scenario-creator' ? 'studio' : 'play'
      items.push({
        sessionId: sid,
        title: row.displayTitle.trim() || String(sid),
        workspaceTitle: wsTitleBySession.get(sid) ?? '',
        mode,
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
      })
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12)
  }

  // 注册左侧边栏「剧本工作台」入口与主视图一体化酒馆工作台面板
  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: SCENARIOS_PANEL_ID,
    locale: TAVERN_UI_NS,
    inject: (): TavernScenariosInjected => ({
      hooks: {
        scenarios: scenariosStore,
        cards: cardsStore,
        presets: presetsStore,
      },
      defaultWorkspaceTitle: ctx.locale.bind('common')('workspace.defaultName'),
      onPlayScenario: playScenario,
      onEditScenario: editScenario,
      onCreateScenario: openCreateScenario,
      onDeleteScenario: deleteScenario,
      onRefresh: refreshScenarioMetadata,
      onStartCard: startFreshCardSession,
      onStartStudioWithPrompt: (prompt) => { void startCreatorSession(prompt) },
      onOpenSession: (sid) => { ctx.uiWorkspace.openSession(sid) },
      listRecentSessions,
    }),
  }, TavernScenariosPage)), 'tavern-client-ui: scenarios main panel')

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: SCENARIOS_PANEL_ID,
    order: 25,
    locale: TAVERN_UI_NS,
    label: () => t('nav.scenariosLibrary'),
  }, TavernScenariosNavIcon)), 'tavern-client-ui: scenarios sidebar nav')

  ctx.effect(() => ctx.layout.panelInfo.subscribe(() => {
    if (ctx.layout.panelInfo.getSnapshot().activePanelId === SCENARIOS_PANEL_ID) {
      void refreshScenarioMetadata()
    }
  }), 'tavern-client-ui: refresh scenarios when library panel opens')

  ctx.on('tavern/open-mvu', openMvu)
  ctx.on('tavern/open-studio', openStudio)

  // 宽屏进入游玩会话时自动展开右侧「酒馆状态 / MVU」HUD（每会话仅首次触发，尊重用户手动收起与其他已开页签）
  const WIDE_MVU_HUD_MIN_WIDTH = 1180
  const autoOpenedMvuSessions = new Set<SessionId>()
  ctx.effect(() => {
    let pendingTimer: ReturnType<typeof setTimeout> | undefined
    const tryAutoOpenMvu = (): void => {
      if (typeof window === 'undefined' || window.innerWidth < WIDE_MVU_HUD_MIN_WIDTH) return
      const mountedSession = ctx.sidebarRight.mounted.getSnapshot()
      if (mountedSession === undefined || autoOpenedMvuSessions.has(mountedSession)) return
      const summary = ctx.sessions.list.getSnapshot().byId[mountedSession]
      if (summary === undefined || summary.projectionValues?.agentPreset === 'scenario-creator') return
      const openTabs = ctx.sidebarRight.tabsIn(mountedSession)
      if (openTabs.some(tab => tab.kind !== 'guide')) {
        autoOpenedMvuSessions.add(mountedSession)
        return
      }
      const soleGuide = openTabs.length === 1 && openTabs[0]?.kind === 'guide' ? openTabs[0] : undefined
      try {
        ctx.sidebarRight.openTabIn(mountedSession, TAVERN_MVU_KIND, {
          ...(soleGuide !== undefined ? { replaceTab: soleGuide.id } : {}),
          params: { sessionId: mountedSession },
        })
      } catch {
        return
      }
      if (ctx.sidebarRight.tabsIn(mountedSession).some(tab => tab.kind === TAVERN_MVU_KIND)) {
        autoOpenedMvuSessions.add(mountedSession)
      }
    }
    const scheduleAutoOpen = (): void => {
      tryAutoOpenMvu()
      if (pendingTimer !== undefined) clearTimeout(pendingTimer)
      // RightbarSeat adopts the session store during the React commit that follows `mounted`.
      pendingTimer = setTimeout(() => {
        pendingTimer = undefined
        tryAutoOpenMvu()
      }, 0)
    }
    const unsubMounted = ctx.sidebarRight.mounted.subscribe(scheduleAutoOpen)
    const unsubOpenTabs = ctx.sidebarRight.openTabs.subscribe(tryAutoOpenMvu)
    const unsubSessions = ctx.sessions.list.subscribe(tryAutoOpenMvu)
    scheduleAutoOpen()
    return () => {
      if (pendingTimer !== undefined) clearTimeout(pendingTimer)
      unsubMounted()
      unsubOpenTabs()
      unsubSessions()
    }
  }, 'tavern-client-ui: auto-open mvu hud on wide play sessions')
}
