import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import {
  DEFAULT_SCENARIO_DIRECTORY,
  DEFAULT_WORKSPACE_DIRECTORY,
} from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import {
  Button,
  IconCloseOutlineRegular,
  IconPlayOutlineRegular,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconTrashOutlineRegular,
  Input,
  RiskConfirmation,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  HostObservable,
  PropsHooks,
  PropsLocale,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernCardRecord,
  TavernCardSummary,
  TavernPreset,
  TavernScenarioProfile,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi, tavernCardAvatarUrl } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import {
  TavernCardLobbyView,
  TavernCreatorStudioView,
  TavernRecentSessionsStrip,
  TavernScenarioPreviewPane,
  type ScenarioWorkbenchEntry,
  type TavernRecentSessionItem,
} from './TavernWorkbenchViews.tsx'
import css from './tavern-ui.module.css'

export type { TavernRecentSessionItem } from './TavernWorkbenchViews.tsx'

/** 全局「剧本工作台」主面板及侧边栏导航共享 ID。 */
export const SCENARIOS_PANEL_ID = 'tavern-scenarios' as MainPanelId

type WorkbenchViewTab = 'scenarios' | 'cards' | 'studio'
type ScenarioFilterKind = 'all' | 'with-card' | 'with-script'

/** 宿主注入给 `TavernScenariosPage` 的响应数据与操作回调。 */
export interface TavernScenariosInjected {
  readonly hooks: {
    readonly scenarios: HostObservable<readonly TavernScenarioProfile[]>
    readonly cards: HostObservable<readonly TavernCardSummary[]>
    readonly presets: HostObservable<readonly TavernPreset[]>
  }
  readonly defaultWorkspaceTitle: string
  readonly onPlayScenario: (workspaceId: string) => void
  readonly onEditScenario: (workspaceId: string, displayTitle: string) => void
  readonly onCreateScenario: () => void
  readonly onDeleteScenario: (workspaceId: string) => Promise<void>
  readonly onRefresh: () => Promise<void> | void
  /** 在「角色卡开局」视图直接以指定角色卡、开场白和玩家称呼开启新局。 */
  readonly onStartCard?: ((card: TavernCardRecord, greetingIndex: number, userName: string) => Promise<void>) | undefined
  /** 在「制卡与剧本工坊」视图带着上下文提示词启动创作会话。 */
  readonly onStartStudioWithPrompt?: ((prompt: string) => void) | undefined
  /** 在「继续最近会话」条中一键跳转回已有游玩/工坊会话。 */
  readonly onOpenSession?: ((sessionId: SessionId) => void) | undefined
  /** 读取当前活跃的酒馆游玩与创作会话快照。 */
  readonly listRecentSessions?: (() => readonly TavernRecentSessionItem[]) | undefined
}

/**
 * 判断工作区目录是否属于默认自由创作工坊（该工坊不支持直接删除）。
 * @param path - 工作区物理目录或相对目录名。
 * @returns 是否为默认工坊路径。
 */
export function isDefaultWorkshopPath(path: string): boolean {
  return path === DEFAULT_SCENARIO_DIRECTORY
    || path === DEFAULT_WORKSPACE_DIRECTORY
    || path.endsWith(`/${DEFAULT_SCENARIO_DIRECTORY}`)
    || path.endsWith(`\\${DEFAULT_SCENARIO_DIRECTORY}`)
    || path.endsWith(`/${DEFAULT_WORKSPACE_DIRECTORY}`)
    || path.endsWith(`\\${DEFAULT_WORKSPACE_DIRECTORY}`)
}

function buildScenarioEntries(
  workspaces: readonly WorkspaceView[],
  scenarios: readonly TavernScenarioProfile[],
  cards: readonly TavernCardSummary[],
  presets: readonly TavernPreset[],
  defaultWorkspaceTitle: string,
): ScenarioWorkbenchEntry[] {
  const scenarioById = new Map(scenarios.map(item => [item.workspaceId, item]))
  const cardById = new Map(cards.map(card => [card.cardId, card]))
  const presetById = new Map(presets.map(preset => [preset.id, preset]))
  const seen = new Set<string>()
  const items: ScenarioWorkbenchEntry[] = []

  const pushEntry = (workspaceId: string, ws?: WorkspaceView, profile?: TavernScenarioProfile): void => {
    const path = ws?.path ?? profile?.directory ?? ''
    const isDefault = isDefaultWorkshopPath(path)
    const displayTitle = isDefault
      ? defaultWorkspaceTitle
      : (ws?.title.trim() || profile?.title.trim() || workspaceId)
    const wsTimestamp = ws !== undefined ? Date.parse(ws.updatedAt || ws.createdAt) : 0
    const sortTime = Math.max(profile?.updatedAt ?? 0, Number.isFinite(wsTimestamp) ? wsTimestamp : 0)
    items.push({
      workspaceId,
      displayTitle,
      synopsis: profile?.synopsis.trim() ?? '',
      isDefault,
      card: profile?.defaultCardId !== undefined ? cardById.get(profile.defaultCardId) : undefined,
      preset: profile?.defaultPresetId !== undefined ? presetById.get(profile.defaultPresetId) : undefined,
      worldCount: profile?.worldInfoIds.length ?? 0,
      regexCount: profile?.regexIds.length ?? 0,
      sessionCount: ws?.sessionIds.length ?? 0,
      hasScript: Boolean(profile?.scriptId),
      sortTime,
    })
  }

  for (const ws of workspaces) {
    seen.add(ws.workspaceId)
    pushEntry(ws.workspaceId, ws, scenarioById.get(ws.workspaceId))
  }
  for (const profile of scenarios) {
    if (!seen.has(profile.workspaceId)) {
      pushEntry(profile.workspaceId, undefined, profile)
    }
  }

  return items.toSorted((left, right) => {
    if (left.isDefault !== right.isDefault) return left.isDefault ? 1 : -1
    if (left.sortTime !== right.sortTime) return right.sortTime - left.sortTime
    return left.displayTitle.localeCompare(right.displayTitle, 'zh-Hans-CN')
  })
}

function matchesScenarioQuery(entry: ScenarioWorkbenchEntry, query: string): boolean {
  if (query === '') return true
  const target = [
    entry.displayTitle,
    entry.synopsis,
    entry.card?.name ?? '',
    entry.preset?.name ?? '',
  ].join('\n').toLowerCase()
  return target.includes(query)
}

function matchesScenarioFilter(entry: ScenarioWorkbenchEntry, filter: ScenarioFilterKind): boolean {
  if (filter === 'with-card') return entry.card !== undefined
  if (filter === 'with-script') return entry.hasScript
  return true
}

/**
 * 左侧边栏「剧本工作台」入口图标，严格返回单层图标节点以适配收起态提示框与尺寸控制。
 * @param props - 侧边栏面板列表运行时尺寸属性。
 * @returns 书本线性图标元素。
 */
export function TavernScenariosNavIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return (
    <svg data-tavern-scenario-icon="" width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M3.5 4.5C3.5 3.67 4.17 3 5 3H9.5C10.05 3 10.5 3.45 10.5 4V16.5C10.5 16.22 10.28 16 10 16H5C4.17 16 3.5 15.33 3.5 14.5V4.5Z"
        stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round"
      />
      <path
        d="M16.5 4.5C16.5 3.67 15.83 3 15 3H10.5"
        stroke="currentColor" strokeWidth="1.45" strokeLinecap="round"
      />
      <path d="M16.5 4V14.5C16.5 15.33 15.83 16 15 16H10.5" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
      <path d="M5.5 6.5H8M5.5 9H8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
      <path d="M13 9.2L13.7 11.3L15.8 12L13.7 12.7L13 14.8L12.3 12.7L10.2 12L12.3 11.3L13 9.2Z" fill="currentColor" />
    </svg>
  )
}

/**
 * Pure Tavern 主栏「剧本工作台」（参考 DSH 酒馆一体化工作台设计）：
 * 统一顶栏导航聚合「剧本大厅」「角色卡开局」「制卡与剧本工坊」三视图，
 * 支持剧本右侧开场预览抽屉、拖拽导入角色卡、多开场白预览、5 大 AI 创作技能与最近游玩一键续玩。
 */
export function TavernScenariosPage({
  defaultWorkspaceTitle,
  useWorkspaces,
  useScenarios,
  useCards,
  usePresets,
  onPlayScenario,
  onEditScenario,
  onCreateScenario,
  onDeleteScenario,
  onRefresh,
  onStartCard,
  onStartStudioWithPrompt,
  onOpenSession,
  listRecentSessions,
  t,
}: PropsRuntime<'main'>
  & PropsHooks<TavernScenariosInjected['hooks']>
  & Omit<TavernScenariosInjected, 'hooks'>
  & PropsLocale<typeof TAVERN_UI_NS>): ReactNode {
  const workspaces = useWorkspaces(state => state.items)
  const scenarios = useScenarios(items => items)
  const cards = useCards(items => items)
  const presets = usePresets(items => items)

  const [activeTab, setActiveTab] = useState<WorkbenchViewTab>('scenarios')
  const [search, setSearch] = useState('')
  const [filterKind, setFilterKind] = useState<ScenarioFilterKind>('all')
  const [inspectedId, setInspectedId] = useState<string | null>(null)
  const [brokenAvatars, setBrokenAvatars] = useState<ReadonlySet<string>>(() => new Set())
  const [deleteTarget, setDeleteTarget] = useState<ScenarioWorkbenchEntry | null>(null)
  const [deleteAck, setDeleteAck] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [bundleStatus, setBundleStatus] = useState<string | null>(null)
  const [bundleBusy, setBundleBusy] = useState(false)
  const bundleInputRef = useRef<HTMLInputElement | null>(null)
  const backupInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    void onRefresh()
  }, [onRefresh])

  const allEntries = useMemo(
    () => buildScenarioEntries(workspaces, scenarios, cards, presets, defaultWorkspaceTitle),
    [workspaces, scenarios, cards, presets, defaultWorkspaceTitle],
  )

  const filteredEntries = useMemo(() => {
    const query = search.trim().toLowerCase()
    return allEntries.filter(
      entry => matchesScenarioQuery(entry, query) && matchesScenarioFilter(entry, filterKind),
    )
  }, [allEntries, search, filterKind])

  const inspectedEntry = useMemo(
    () => (inspectedId === null ? null : allEntries.find(e => e.workspaceId === inspectedId) ?? null),
    [allEntries, inspectedId],
  )

  const recentSessions = useMemo(
    () => (listRecentSessions !== undefined ? listRecentSessions() : []),
    // Re-read recent sessions whenever workspace/scenario snapshots update.
    [listRecentSessions, workspaces, scenarios],
  )

  const markAvatarBroken = useCallback((cardId: string) => {
    setBrokenAvatars((prev) => {
      if (prev.has(cardId)) return prev
      const next = new Set(prev)
      next.add(cardId)
      return next
    })
  }, [])

  const closeDeleteConfirm = useCallback(() => {
    if (deleting) return
    setDeleteTarget(null)
    setDeleteAck(false)
  }, [deleting])

  const confirmDelete = useCallback(() => {
    // The only caller is the confirm button, which `RiskConfirmation` disables
    // on the same conditions: unacknowledged, or a delete already running.
    /* v8 ignore next -- the confirm button disables on each condition of this guard */
    if (deleteTarget === null || !deleteAck || deleting) return
    setDeleting(true)
    setDeleteError(null)
    const deletedId = deleteTarget.workspaceId
    void onDeleteScenario(deletedId)
      .then(() => {
        if (inspectedId === deletedId) setInspectedId(null)
        setDeleteTarget(null)
        setDeleteAck(false)
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        setDeleteError(t('scenariosPage.deleteFailed', { error: message }))
        setDeleteTarget(null)
        setDeleteAck(false)
      })
      .finally(() => {
        setDeleting(false)
      })
  }, [deleteAck, deleteTarget, deleting, inspectedId, onDeleteScenario, t])

  const handleExportBundle = useCallback(async (entry: ScenarioWorkbenchEntry) => {
    setBundleBusy(true)
    setDeleteError(null)
    setBundleStatus(null)
    try {
      const { filename, bundle } = await tavernApi.exportScenarioBundle(entry.workspaceId, true)
      const blob = new Blob([`${JSON.stringify(bundle, null, 2)}\n`], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.click()
      URL.revokeObjectURL(url)
      setBundleStatus(t('scenariosPage.bundleExported', { name: entry.displayTitle }))
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setDeleteError(t('scenariosPage.bundleFailed', { error: message }))
    } finally {
      setBundleBusy(false)
    }
  }, [t])

  const handleImportBundleFile = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    setBundleBusy(true)
    setDeleteError(null)
    setBundleStatus(null)
    try {
      const parsed: unknown = JSON.parse(await file.text())
      const result = await tavernApi.importScenarioBundle(parsed)
      setBundleStatus(t('scenariosPage.bundleImported', { name: result.scenario.title }))
      await onRefresh()
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setDeleteError(t('scenariosPage.bundleFailed', { error: message }))
    } finally {
      setBundleBusy(false)
    }
  }, [onRefresh, t])

  const handleExportLibraryBackup = useCallback(async () => {
    setBundleBusy(true)
    setDeleteError(null)
    setBundleStatus(null)
    try {
      const { filename, backup } = await tavernApi.exportLibraryBackup()
      const blob = new Blob([`${JSON.stringify(backup, null, 2)}\n`], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.click()
      URL.revokeObjectURL(url)
      setBundleStatus(t('profile.libraryExported'))
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setDeleteError(t('scenariosPage.bundleFailed', { error: message }))
    } finally {
      setBundleBusy(false)
    }
  }, [t])

  const handleImportLibraryBackupFile = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    setBundleBusy(true)
    setDeleteError(null)
    setBundleStatus(null)
    try {
      const parsed: unknown = JSON.parse(await file.text())
      const summary = await tavernApi.importLibraryBackup(parsed)
      setBundleStatus(t('profile.libraryImported', {
        presets: String(summary.presets),
        worldBooks: String(summary.worldBooks),
        regexRules: String(summary.regexRules),
        writingSkills: String(summary.writingSkills),
      }))
      await onRefresh()
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setDeleteError(t('scenariosPage.bundleFailed', { error: message }))
    } finally {
      setBundleBusy(false)
    }
  }, [onRefresh, t])

  const navItems: readonly { readonly id: WorkbenchViewTab; readonly label: string; readonly count?: number }[] = [
    { id: 'scenarios', label: t('workbench.navScenarios'), count: allEntries.length },
    { id: 'cards', label: t('workbench.navCards'), count: cards.length },
    { id: 'studio', label: t('workbench.navStudio') },
  ]

  return (
    <section
      className={css.scenariosPage}
      aria-label={t('scenariosPage.title')}
      data-testid="tavern-scenarios-page"
    >
      <header className={css.workbenchTopBar}>
        <div className={css.workbenchBrandCluster}>
          <div className={css.scenariosTitleLine}>
            <h1>{t('scenariosPage.title')}</h1>
            <span className={css.scenariosCountBadge}>
              {t('scenariosPage.countSummary', { count: allEntries.length })}
            </span>
          </div>
          <nav
            className={css.workbenchNav}
            role="tablist"
            aria-label={t('workbench.navAria')}
          >
            {navItems.map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={activeTab === item.id}
                className={css.workbenchNavBtn}
                data-active={activeTab === item.id}
                data-workbench-tab={item.id}
                onClick={() => { setActiveTab(item.id) }}
              >
                <span>{item.label}</span>
                {item.count !== undefined && (
                  <span className={css.workbenchNavCount}>{item.count}</span>
                )}
              </button>
            ))}
          </nav>
        </div>

        <input
          ref={bundleInputRef}
          type="file"
          accept=".json,.tavern-scenario.json,application/json"
          className={css.hiddenInput}
          onChange={(event) => { void handleImportBundleFile(event) }}
        />
        <input
          ref={backupInputRef}
          type="file"
          accept=".json,application/json"
          className={css.hiddenInput}
          onChange={(event) => { void handleImportLibraryBackupFile(event) }}
        />
        <div className={css.bannerActions}>
          <Button
            variant="outline"
            size="sm"
            disabled={bundleBusy}
            onClick={() => { void handleExportLibraryBackup() }}
          >
            {t('profile.exportLibrary')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={bundleBusy}
            onClick={() => { backupInputRef.current?.click() }}
          >
            {t('profile.importLibrary')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={bundleBusy}
            onClick={() => { bundleInputRef.current?.click() }}
          >
            {t('scenariosPage.importBundle')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            className={css.scenariosCreateBtn}
            icon={<IconPlusOutlineRegular size={13} />}
            onClick={onCreateScenario}
          >
            {t('scenariosPage.create')}
          </Button>
        </div>
      </header>

      <div className={css.scenariosScroll}>
        <div className={css.scenariosContent}>
          <p className={css.workbenchLead}>
            {activeTab === 'scenarios'
              ? t('scenariosPage.subtitle')
              : activeTab === 'cards'
                ? t('workbench.cardsLead')
                : t('workbench.studioLead')}
          </p>

          {bundleStatus !== null && (
            <div className={css.statusLine} role="status">{bundleStatus}</div>
          )}
          {deleteError !== null && (
            <div className={css.scenariosError} role="alert">{deleteError}</div>
          )}

          {activeTab === 'scenarios' && (
            <>
              <div className={css.scenariosToolbar}>
                <div className={css.scenariosSearchBox}>
                  <Input
                    type="search"
                    icon={<IconSearchOutlineRegular />}
                    aria-label={t('scenariosPage.searchPlaceholder')}
                    placeholder={t('scenariosPage.searchPlaceholder')}
                    value={search}
                    onChange={(event) => { setSearch(event.target.value) }}
                  />
                  {search !== '' && (
                    <Button
                      size="sm"
                      className={css.scenariosSearchClear}
                      aria-label={t('scenariosPage.searchClear')}
                      onClick={() => { setSearch('') }}
                    >
                      <IconCloseOutlineRegular />
                    </Button>
                  )}
                </div>

                <div className={css.workbenchFilterGroup} role="group" aria-label={t('workbench.filterAria')}>
                  {([
                    ['all', 'workbench.filterAll'],
                    ['with-card', 'workbench.filterWithCard'],
                    ['with-script', 'workbench.filterWithScript'],
                  ] as const).map(([kind, labelKey]) => (
                    <button
                      key={kind}
                      type="button"
                      className={css.workbenchFilterPill}
                      aria-pressed={filterKind === kind}
                      onClick={() => { setFilterKind(kind) }}
                    >
                      {t(labelKey)}
                    </button>
                  ))}
                </div>
              </div>

              <div
                className={css.workbenchSplitStage}
                data-details={inspectedEntry !== null ? 'true' : 'false'}
              >
                <div className={css.workbenchSplitMain}>
                  {filteredEntries.length === 0 ? (
                    <div className={css.scenariosEmpty}>
                      <div className={css.scenariosEmptyTitle}>
                        {search.trim() !== '' || filterKind !== 'all'
                          ? t('scenariosPage.noMatch')
                          : t('scenariosPage.emptyTitle')}
                      </div>
                      <p className={css.scenariosEmptyHint}>
                        {t('scenariosPage.emptyHint')}
                      </p>
                      {search.trim() === '' && filterKind === 'all' && (
                        <Button
                          variant="primary"
                          size="sm"
                          icon={<IconPlusOutlineRegular size={13} />}
                          onClick={onCreateScenario}
                        >
                          {t('scenariosPage.create')}
                        </Button>
                      )}
                    </div>
                  ) : (
                    <div className={css.scenarioGrid}>
                      {filteredEntries.map((entry) => {
                        const showAvatar = entry.card !== undefined
                          && entry.card.hasAvatar
                          && !brokenAvatars.has(entry.card.cardId)
                        const fallbackInitial = entry.displayTitle.slice(0, 1).toUpperCase()
                          || t('scenariosPage.fallbackInitial')
                        const isInspected = inspectedEntry?.workspaceId === entry.workspaceId
                        const cardClass = [
                          css.scenarioCard,
                          entry.isDefault ? css.scenarioCardDefault : '',
                          isInspected ? css.scenarioCardSelected : '',
                        ].filter(Boolean).join(' ')

                        const avatarCard = showAvatar ? entry.card : undefined
                        return (
                          <article
                            key={entry.workspaceId}
                            className={cardClass}
                            data-scenario-id={entry.workspaceId}
                          >
                            <div
                              className={css.scenarioCardTop}
                              onClick={() => {
                                setInspectedId(prev => (prev === entry.workspaceId ? null : entry.workspaceId))
                              }}
                              title={t('workbench.clickToPreview')}
                            >
                              {avatarCard !== undefined ? (
                                <img
                                  src={tavernCardAvatarUrl(avatarCard.cardId)}
                                  alt={avatarCard.name}
                                  className={css.scenarioAvatar}
                                  onError={() => { markAvatarBroken(avatarCard.cardId) }}
                                />
                              ) : (
                                <div className={css.scenarioAvatarFallback} aria-hidden="true">
                                  {fallbackInitial}
                                </div>
                              )}
                              <div className={css.scenarioTitleBlock}>
                                <div className={css.scenarioTitleRow}>
                                  <h2 className={css.scenarioTitle} title={entry.displayTitle}>
                                    {entry.displayTitle}
                                  </h2>
                                  {entry.isDefault && (
                                    <span className={css.scenarioDefaultTag}>{t('scenariosPage.defaultBadge')}</span>
                                  )}
                                </div>
                                <div className={css.scenarioCardSub}>
                                  {entry.card !== undefined ? entry.card.name : t('scenariosPage.freeformCard')}
                                </div>
                              </div>
                            </div>

                            {entry.synopsis !== '' ? (
                              <p
                                className={css.scenarioSynopsis}
                                title={entry.synopsis}
                                onClick={() => {
                                  setInspectedId(prev => (prev === entry.workspaceId ? null : entry.workspaceId))
                                }}
                              >
                                {entry.synopsis}
                              </p>
                            ) : (
                              <p className={css.scenarioSynopsisEmpty}>{t('scenariosPage.noSynopsis')}</p>
                            )}

                            <div className={css.scenarioMetaTags}>
                              <span className={css.scenarioTag}>
                                {t('scenariosPage.sessionsCount', { count: entry.sessionCount })}
                              </span>
                              {entry.preset !== undefined && (
                                <span className={css.scenarioTag}>
                                  {t('scenariosPage.presetLabel', { name: entry.preset.name })}
                                </span>
                              )}
                              {entry.worldCount > 0 && (
                                <span className={css.scenarioTag}>
                                  {t('scenariosPage.worldCount', { count: entry.worldCount })}
                                </span>
                              )}
                              {entry.regexCount > 0 && (
                                <span className={css.scenarioTag}>
                                  {t('scenariosPage.regexCount', { count: entry.regexCount })}
                                </span>
                              )}
                              {entry.hasScript && (
                                <span className={css.scenarioTag}>{t('scenariosPage.scriptAttached')}</span>
                              )}
                            </div>

                            <div className={css.scenarioCardActions}>
                              <Button
                                variant="primary"
                                size="sm"
                                className={css.scenarioPlayBtn}
                                icon={<IconPlayOutlineRegular size={13} />}
                                onClick={() => { onPlayScenario(entry.workspaceId) }}
                              >
                                {t('scenariosPage.play')}
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                icon={<IconSlidersTwoOutlineRegular size={13} />}
                                onClick={() => { onEditScenario(entry.workspaceId, entry.displayTitle) }}
                              >
                                {t('scenariosPage.settings')}
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={bundleBusy}
                                onClick={() => { void handleExportBundle(entry) }}
                              >
                                {t('scenariosPage.exportBundle')}
                              </Button>
                              {!entry.isDefault && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className={css.scenarioDeleteBtn}
                                  aria-label={t('scenariosPage.delete')}
                                  title={t('scenariosPage.delete')}
                                  onClick={() => {
                                    setDeleteError(null)
                                    setDeleteAck(false)
                                    setDeleteTarget(entry)
                                  }}
                                >
                                  <IconTrashOutlineRegular size={13} />
                                </Button>
                              )}
                            </div>
                          </article>
                        )
                      })}
                    </div>
                  )}
                </div>

                {inspectedEntry !== null && (
                  <TavernScenarioPreviewPane
                    entry={inspectedEntry}
                    onClose={() => { setInspectedId(null) }}
                    onPlay={() => { onPlayScenario(inspectedEntry.workspaceId) }}
                    onEdit={() => { onEditScenario(inspectedEntry.workspaceId, inspectedEntry.displayTitle) }}
                    onEditInStudio={onStartStudioWithPrompt}
                    t={t}
                  />
                )}
              </div>

              <TavernRecentSessionsStrip
                sessions={recentSessions}
                onOpenSession={onOpenSession}
                t={t}
              />
            </>
          )}

          {activeTab === 'cards' && (
            <TavernCardLobbyView
              cards={cards}
              onStartCard={onStartCard}
              onEditCardInStudio={onStartStudioWithPrompt}
              onCardsChanged={onRefresh}
              t={t}
            />
          )}

          {activeTab === 'studio' && (
            <TavernCreatorStudioView
              cards={cards}
              recentSessions={recentSessions}
              onStartStudioWithPrompt={onStartStudioWithPrompt}
              onCreateScenario={onCreateScenario}
              onOpenSession={onOpenSession}
              t={t}
            />
          )}
        </div>
      </div>

      <RiskConfirmation
        open={deleteTarget !== null}
        title={t('scenariosPage.deleteConfirmTitle', { name: deleteTarget?.displayTitle ?? '' })}
        description={t('scenariosPage.deleteConfirmDesc')}
        acknowledgeLabel={t('scenariosPage.deleteAcknowledge')}
        cancelLabel={t('scenario.cancel')}
        closeLabel={t('scenario.close')}
        confirmLabel={t(deleting ? 'scenariosPage.deleting' : 'scenariosPage.delete')}
        acknowledged={deleteAck}
        disabled={deleting}
        onAcknowledgedChange={setDeleteAck}
        onCancel={closeDeleteConfirm}
        onConfirm={confirmDelete}
      />
    </section>
  )
}
