import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernBackgroundView,
  TavernSessionGuideItem,
  TavernSessionRadar,
} from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS, TavernUiKey } from './locales.ts'
import {
  useSettlementPolling,
  useSessionActivating,
  useSessionBinding,
  type SessionBindingSource,
  type SessionOpenStateSource,
  type SessionRetainInfoSource,
} from './mvu-polling.ts'
import { MvuVariableTree } from './MvuVariableTree.tsx'
import {
  TavernBookmarksSection,
  TavernMvuTimelineSection,
} from './TavernMvuExtras.tsx'
import { TavernGroupChatSection } from './TavernGroupChatSection.tsx'
import { TavernMvuDevTools } from './TavernMvuDevTools.tsx'
import {
  TavernMvuHistoryDebugSection,
  TavernMvuSettingsFold,
  type TavernBackgroundModelOption,
} from './TavernMvuSettingsSection.tsx'
import { TavernScriptProgressCard } from './TavernScriptProgressCard.tsx'
import { TavernSceneRadar } from './TavernSceneRadar.tsx'
import css from './tavern-ui.module.css'

export type { TavernBackgroundModelOption }

/** Background settlement status values mapped to their localized labels. */
const SETTLEMENT_STATUS_KEYS = {
  running: 'status.settlementRunning',
  done: 'status.settlementDone',
  failed: 'status.settlementFailed',
} as const satisfies Record<'running' | 'done' | 'failed', TavernUiKey>

/** 右栏「酒馆状态 / MVU」面板宿主注入属性。 */
export interface TavernMvuInjected {
  readonly sessionId: SessionId
  readonly onDebugSession?: ((sessionId: SessionId, floor?: number) => void) | undefined
  readonly onOpenStudio?: ((sessionId: SessionId, tab: 'cards' | 'world', resourceId?: string) => void) | undefined
  /**
   * Lists the model routes the user may pick for background settlement.
   * Absent when the model directory is not available; the picker then offers
   * only the default route.
   */
  readonly listBackgroundModels?: (() => Promise<readonly TavernBackgroundModelOption[]>) | undefined
  readonly onForkAtSeq?: ((sessionId: SessionId, atSeq: number) => Promise<void>) | undefined
  readonly getSessionOpenSource?: ((sessionId: SessionId) => SessionOpenStateSource | undefined) | undefined
  readonly getSessionRetainSource?: ((sessionId: SessionId) => SessionRetainInfoSource | undefined) | undefined
}

type TavernMvuProps = PropsRuntime<'sidebar.right.pane.tab'>
  & InjectFace<TavernMvuInjected>
  & PropsLocale<typeof TAVERN_UI_NS>

function readSessionNavParam(params: unknown): SessionId | undefined {
  if (params === null || typeof params !== 'object' || !('sessionId' in params)) return undefined
  const val = (params as { readonly sessionId?: SessionId | undefined }).sessionId
  return typeof val === 'string' ? val : undefined
}

/** 面向玩家的「酒馆状态」面板：人物卡、称呼与行为开关、Guide、姿势、MVU 状态与调试区。 */
export function TavernMvuPanel({
  useTabInfo,
  useSessions,
  sessionId,
  onDebugSession,
  onOpenStudio,
  listBackgroundModels,
  onForkAtSeq,
  getSessionOpenSource,
  getSessionRetainSource,
  t,
}: TavernMvuProps): ReactNode {
  const { tab } = useTabInfo()
  const activeSessionId = readSessionNavParam(tab.navigation.params) ?? sessionId
  const sessionRunning = useSessions(state => state.byId[activeSessionId]?.running ?? false)
  const bindingSource = useMemo<SessionBindingSource | undefined>(
    () => (getSessionOpenSource === undefined
      ? undefined
      : {
        binding: (id) => {
          const session = getSessionOpenSource(id)
          return session === undefined ? undefined : { session }
        },
        ...(getSessionRetainSource === undefined ? {} : { retainInfo: getSessionRetainSource }),
      }),
    [getSessionOpenSource, getSessionRetainSource],
  )
  const sessionActivating = useSessionActivating(useSessionBinding(bindingSource, activeSessionId))

  const [snapshot, setSnapshot] = useState<{ sessionId: SessionId; mvu: Awaited<ReturnType<typeof tavernApi.getMvu>> } | null>(null)
  const projection = snapshot?.sessionId === activeSessionId ? snapshot.mvu : null
  const [background, setBackground] = useState<TavernBackgroundView | null>(null)
  const [radar, setRadar] = useState<TavernSessionRadar | null>(null)
  const [guideSnapshot, setGuideSnapshot] = useState<{ sessionId: SessionId; items: TavernSessionGuideItem[] } | null>(null)
  const [guideError, setGuideError] = useState<string | null>(null)
  const guides = guideSnapshot?.sessionId === activeSessionId ? guideSnapshot.items : []
  const guidesLoadFailed = guideError !== null
  const [guideInput, setGuideInput] = useState('')
  const [playerName, setPlayerName] = useState(t('status.defaultPlayerName'))
  const [backgroundModels, setBackgroundModels] = useState<readonly TavernBackgroundModelOption[]>([])
  const [loading, setLoading] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [anOpen, setAnOpen] = useState(false)
  const [anLoaded, setAnLoaded] = useState(false)
  const [anContent, setAnContent] = useState('')
  const [anEnabled, setAnEnabled] = useState(false)
  const [anDepth, setAnDepth] = useState(4)
  const [anInterval, setAnInterval] = useState(1)
  const [anStatus, setAnStatus] = useState<string | null>(null)
  const reloadSeq = useRef(0)
  const activeSessionRef = useRef(activeSessionId)
  activeSessionRef.current = activeSessionId
  const prevRunningRef = useRef(sessionRunning)

  const readPanel = useCallback(async () => {
    setLoading(true)
    setErrorText(null)
    // A response for a previously active session must not land after the user
    // switched sessions or unmounted the panel.
    const requestId = ++reloadSeq.current
    try {
      const [nextMvu, nextBg, nextGuides, nextName, nextRadar] = await Promise.all([
        tavernApi.getMvu(activeSessionId),
        tavernApi.getBackground(activeSessionId).catch(() => null),
        tavernApi.getGuides(activeSessionId).catch((error: unknown) => error instanceof Error ? error.message : String(error)),
        tavernApi.getPlayerName(activeSessionId).catch(() => t('status.defaultPlayerName')),
        tavernApi.getSessionRadar(activeSessionId).catch(() => null),
      ])
      if (requestId !== reloadSeq.current) return
      // 仅返回剧本标识的投影也必须按当前会话读取进度。
      let script = nextMvu.activeScript
      if (script === undefined && nextMvu.scriptId) {
        const scripts = await tavernApi.listScripts(activeSessionId).catch(() => [])
        script = scripts.find(s => s.id === nextMvu.scriptId)
      }
      if (requestId !== reloadSeq.current) return
      setSnapshot({ sessionId: activeSessionId, mvu: { ...nextMvu, activeScript: script } })
      const acceptedBg = nextBg !== null && typeof nextBg === 'object' && 'settings' in nextBg ? nextBg : null
      setBackground(acceptedBg)
      if (Array.isArray(nextGuides)) {
        setGuideSnapshot({ sessionId: activeSessionId, items: nextGuides })
        setGuideError(null)
      } else {
        setGuideError(typeof nextGuides === 'string' && nextGuides ? nextGuides : t('status.guideTitle'))
      }
      setPlayerName(typeof nextName === 'string' && nextName ? nextName : t('status.defaultPlayerName'))
      const validRadar = nextRadar !== null
        && typeof nextRadar === 'object'
        && typeof nextRadar.totalFloors === 'number'
        && Number.isFinite(nextRadar.totalFloors)
        && Array.isArray(nextRadar.activeCast)
        && Array.isArray(nextRadar.activatedSkills)
      setRadar(validRadar ? nextRadar : null)
      return acceptedBg?.statuses
    } catch (error: unknown) {
      if (requestId !== reloadSeq.current) return
      const message = error instanceof Error ? error.message : String(error)
      setGuideError(message)
      setErrorText(message)
      return undefined
    } finally {
      if (requestId === reloadSeq.current) setLoading(false)
    }
  }, [activeSessionId, t])
  const reload = useSettlementPolling(readPanel)

  useEffect(() => {
    setGuideSnapshot(null)
    setGuideInput('')
    setGuideError(null)
  }, [activeSessionId])

  useEffect(() => {
    // Session-scoped UI state must not survive a session switch: every field
    // below holds content or results fetched from the previously active session.
    setAnLoaded(false)
    setAnStatus(null)
    setAnContent('')
    setAnEnabled(false)
    setAnDepth(4)
    setAnInterval(1)
    prevRunningRef.current = sessionRunning
    // 冷会话尚在宿主激活阶段时延后首轮读取，避免抢跑 /mvu、/background 等路由产生 404。
    if (sessionActivating) return () => { reloadSeq.current += 1 }
    void reload()
    return () => { reloadSeq.current += 1 }
  }, [reload, sessionActivating])

  // Auto-refresh live HUD whenever an active turn finishes so MVU/posture/radar update without manual clicks.
  useEffect(() => {
    const wasRunning = prevRunningRef.current
    prevRunningRef.current = sessionRunning
    if (wasRunning && !sessionRunning) void reload()
  }, [reload, sessionRunning])

  const loadAuthorsNote = async () => {
    if (anLoaded) return
    const targetSession = activeSessionId
    try {
      const note = await tavernApi.getAuthorsNote(targetSession)
      if (activeSessionRef.current !== targetSession) return
      setAnContent(note.content)
      setAnEnabled(note.enabled)
      setAnDepth(note.depth)
      setAnInterval(note.interval)
      setAnLoaded(true)
    } catch {
      // Keep default form values if route is unavailable
    }
  }

  const saveAuthorsNote = async () => {
    const targetSession = activeSessionId
    setLoading(true)
    setErrorText(null)
    setAnStatus(null)
    try {
      const saved = await tavernApi.updateAuthorsNote(targetSession, {
        content: anContent,
        enabled: anEnabled,
        depth: anDepth,
        interval: anInterval,
      })
      if (activeSessionRef.current !== targetSession) return
      setAnContent(saved.content)
      setAnEnabled(saved.enabled)
      setAnDepth(saved.depth)
      setAnInterval(saved.interval)
      setAnStatus(t('authorsNote.saved'))
    } catch (error: unknown) {
      if (activeSessionRef.current !== targetSession) return
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      if (activeSessionRef.current === targetSession) setLoading(false)
    }
  }

  // The model directory is optional: without it the picker still offers the
  // default route, so a failure here never blocks the rest of the panel.
  useEffect(() => {
    if (listBackgroundModels === undefined) {
      setBackgroundModels([])
      return
    }
    let cancelled = false
    void listBackgroundModels().then(
      (models) => { if (!cancelled) setBackgroundModels(models) },
      () => { if (!cancelled) setBackgroundModels([]) },
    )
    return () => { cancelled = true }
  }, [listBackgroundModels])

  const saveName = async () => {
    if (!playerName.trim()) return
    setLoading(true)
    setErrorText(null)
    try {
      const saved = await tavernApi.setPlayerName(activeSessionId, playerName.trim())
      setPlayerName(saved)
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }

  /** Persist a settings change; re-read and report a rejected write. */
  const applySettings = async (patch: Parameters<typeof tavernApi.updateSettings>[1]): Promise<void> => {
    try {
      const next = await tavernApi.updateSettings(activeSessionId, patch)
      setBackground(prev => prev === null ? null : { ...prev, settings: next })
    } catch (error: unknown) {
      // Re-read first: reload clears the error line, so setting it afterwards is
      // the only order that leaves the message on screen.
      await reload()
      setErrorText(error instanceof Error ? error.message : String(error))
    }
  }

  /** Run a server action, then re-read and report a rejection. */
  const runAction = async (action: () => Promise<unknown>): Promise<void> => {
    setLoading(true)
    let failure: string | null = null
    try {
      await action()
    } catch (error: unknown) {
      failure = error instanceof Error ? error.message : String(error)
    }
    if (activeSessionRef.current !== activeSessionId) return
    await reload()
    // After the re-read, or reload clears it.
    if (failure !== null && activeSessionRef.current === activeSessionId) setErrorText(failure)
  }

  // 写入会替换完整列表，只有本会话最近一次读取成功后才可提交。
  const guidesDisabled = loading || guidesLoadFailed || guideSnapshot?.sessionId !== activeSessionId
  const commitGuides = async (next: readonly TavernSessionGuideItem[], adding = false): Promise<void> => {
    if (guidesDisabled) return
    const requestId = reloadSeq.current
    setLoading(true)
    setErrorText(null)
    try {
      const saved = await tavernApi.saveGuides(activeSessionId, next)
      if (requestId !== reloadSeq.current) return
      setGuideSnapshot({ sessionId: activeSessionId, items: saved })
      if (adding) setGuideInput('')
    } catch (error: unknown) {
      if (requestId !== reloadSeq.current) return
      await reload()
      if (activeSessionRef.current === activeSessionId) setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      if (requestId === reloadSeq.current) setLoading(false)
    }
  }

  const addGuide = async () => {
    const text = guideInput.trim()
    if (!text) return
    const createdAt = Date.now()
    await commitGuides([...guides, { id: `guide-${createdAt}`, text, enabled: true, createdAt }], true)
  }

  const toggleGuide = async (id: string) => {
    await commitGuides(guides.map(g => g.id === id ? { ...g, enabled: !g.enabled } : g))
  }

  const removeGuide = async (id: string) => {
    await commitGuides(guides.filter(g => g.id !== id))
  }

  const settings = background?.settings
  const settlementStatus = background?.statuses.settlement
  const activeScript = projection?.activeScript
  const recentFloors = projection?.recentFloors
  const cardTags = projection?.cardTags?.slice(0, 5) ?? []
  const worldBookId = projection?.worldBookIds?.[0]

  return (
    <div className={css.panel}>
      <div className={css.panelHeader}>
        <span className={css.panelHeaderTitle}>{t('tab.mvu.title')}</span>
        <button type="button" className={css.btn} onClick={() => { void reload() }} disabled={loading}>
          {t('mvu.refresh')}
        </button>
      </div>
      <div className={css.scrollBody}>
        {errorText !== null && <div className={css.errorLine}>{errorText}</div>}

        {/* 1. 当前活跃人物卡 */}
        {projection?.cardName !== undefined && projection.cardName !== '' && (
          <section className={css.section} data-testid="mvu-card-header">
            <div className={css.fieldHeaderRow}>
              <h2 className={css.cardName}>{projection.cardName}</h2>
              {onOpenStudio !== undefined && (
                <div className={css.row}>
                  <button
                    type="button"
                    className={css.btn}
                    onClick={() => {
                      onOpenStudio(activeSessionId, 'cards', projection.cardId)
                    }}
                  >
                    {t('status.openCardJump')}
                  </button>
                  <button
                    type="button"
                    className={css.btn}
                    onClick={() => {
                      onOpenStudio(activeSessionId, 'world', worldBookId)
                    }}
                  >
                    {t('status.openWorldJump')}
                  </button>
                </div>
              )}
            </div>
            {cardTags.length > 0 && (
              <div className={css.row}>
                {cardTags.map(tag => <span key={tag} className={css.scenarioDefaultTag}>{tag}</span>)}
              </div>
            )}
            {settlementStatus !== undefined && (
              <div className={css.statusLine}>
                <span
                  aria-hidden="true"
                  style={{
                    display: 'inline-block',
                    width: '6px',
                    height: '6px',
                    marginRight: '6px',
                    borderRadius: '50%',
                    background: settlementStatus.status === 'failed'
                      ? 'var(--dsw-alias-state-error-primary)'
                      : settlementStatus.status === 'done'
                        ? 'var(--dsw-alias-state-success-primary)'
                        : 'var(--dsw-alias-state-warning-primary)',
                  }}
                />
                <span>{t(SETTLEMENT_STATUS_KEYS[settlementStatus.status])}</span>
              </div>
            )}
          </section>
        )}

        {/* 2. 变量状态与本轮回执（首屏 Live Status HUD 核心，含单独重试结算） */}
        <div className={css.section} data-testid="mvu-live-vars">
          <div className={css.fieldHeaderRow}>
            <span className={css.sectionTitle}>{t('mvu.varsTitle')}</span>
            <button
              type="button"
              className={css.btn}
              disabled={loading}
              onClick={() => { void runAction(() => tavernApi.retrySettlement(activeSessionId)) }}
            >
              {t('status.retrySettlement')}
            </button>
          </div>
          {settlementStatus !== undefined && (
            <div className={css.statusCallout}>
              {settlementStatus.error?.startsWith('UPSTREAM_CONTENT_BLOCKED')
                ? `${t('status.upstreamBlockedTitle')}: ${settlementStatus.error}`
                : `${t(SETTLEMENT_STATUS_KEYS[settlementStatus.status])}${settlementStatus.error ? `: ${settlementStatus.error}` : ''}`}
            </div>
          )}
          {projection?.summary !== undefined && projection.summary !== '' && (
            <div className={css.statusCallout}>{t('status.receiptTitle')}: {projection.summary}</div>
          )}
          <MvuVariableTree variables={projection?.variables} t={t} />
        </div>

        <TavernMvuTimelineSection
          sessionId={activeSessionId}
          disabled={loading}
          onReverted={reload}
          t={t}
        />

        {/* 3. 人物姿势与场景 */}
        <div className={css.section}>
          <div className={css.sectionTitle}>{t('status.postureTitle')}</div>
          {background?.posture === null || background?.posture === undefined
            ? <div className={css.statusLine}>{t('status.postureEmpty')}</div>
            : (
              <>
                <div className={css.cardPreview}>{background.posture.summary}</div>
                {background.posture.characters.map(c => (
                  <div key={c.name} className={css.cardRow}>
                    <div className={css.cardInfo}>
                      <div className={css.cardName}>{c.name}{c.location ? ` · ${c.location}` : ''}</div>
                      <div className={css.cardPreview}>{c.posture}{c.outfit ? ` (${c.outfit})` : ''}</div>
                    </div>
                  </div>
                ))}
              </>
            )}
        </div>

        {/* 4. 实时场景雷达 */}
        <TavernSceneRadar radar={radar} t={t} />

        {/* 5. 剧本进度 */}
        {activeScript !== undefined && (
          <TavernScriptProgressCard
            key={activeSessionId}
            script={activeScript}
            disabled={loading}
            onSetCursor={(idx) => { void runAction(() => tavernApi.setSessionScriptCursor(activeSessionId, activeScript.id, idx)) }}
            t={t}
          />
        )}

        {/* 6. 本局称呼与行为开关（默认折叠，保持 HUD 首屏聚焦状态栏） */}
        <TavernMvuSettingsFold
          sessionId={activeSessionId}
          loading={loading}
          playerName={playerName}
          onPlayerNameChange={setPlayerName}
          onSaveName={saveName}
          settings={settings}
          backgroundModels={backgroundModels}
          onApplySettings={applySettings}
          anOpen={anOpen}
          anContent={anContent}
          anEnabled={anEnabled}
          anDepth={anDepth}
          anInterval={anInterval}
          anStatus={anStatus}
          onOpenAuthorsNote={() => { setAnOpen(true); void loadAuthorsNote() }}
          onAnContentChange={setAnContent}
          onAnEnabledChange={setAnEnabled}
          onAnDepthChange={setAnDepth}
          onAnIntervalChange={setAnInterval}
          onSaveAuthorsNote={saveAuthorsNote}
          t={t}
        />

        {/* 7. 持续 Guide（默认折叠，展示当前条数） */}
        <details className={css.detailsDisclosure} data-testid="mvu-guides-fold">
          <summary className={css.detailsSummary}>
            {guides.length > 0 ? `${t('status.guideTitle')} (${String(guides.length)})` : t('status.guideTitle')}
          </summary>
          <div className={css.subSection}>
            {guidesLoadFailed && (
              <div className={css.errorLine} role="alert">
                {guideError} <button type="button" className={css.btn} disabled={loading} onClick={() => { void reload() }}>
                  {t('mvu.refresh')}
                </button>
              </div>
            )}
            <div className={css.row}>
              <input
                type="text"
                className={`${css.input} ${css.inputGrow}`}
                value={guideInput}
                onChange={(e) => { setGuideInput(e.target.value) }}
                aria-label={t('status.guidePlaceholder')}
                placeholder={t('status.guidePlaceholder')}
              />
              <button type="button" className={`${css.btn} ${css.btnPrimary}`}
                disabled={guidesDisabled} onClick={() => { void addGuide() }}>
                {t('status.guideAdd')}
              </button>
            </div>
            {guides.map(g => (
              <div key={g.id} className={css.cardRow}>
                <label className={css.toggleRow} style={{ flex: 1 }}>
                  <input type="checkbox" disabled={guidesDisabled} checked={g.enabled} onChange={() => { void toggleGuide(g.id) }} />
                  <span className={css.cardPreview} style={{ opacity: g.enabled ? 1 : 0.5 }}>{g.text}</span>
                </label>
                <button
                  type="button"
                  className={`${css.btn} ${css.btnDanger}`}
                  aria-label={t('status.remove')}
                  disabled={guidesDisabled}
                  onClick={() => { void removeGuide(g.id) }}
                >
                  {t('common.removeGlyph')}
                </button>
              </div>
            ))}
          </div>
        </details>

        {/* 8. 剧情命名存档点（默认折叠） */}
        <TavernBookmarksSection
          sessionId={activeSessionId}
          latestFloorNo={recentFloors?.at(-1)?.floor ?? radar?.totalFloors ?? 1}
          latestTargetSeq={recentFloors?.at(-1)?.seq ?? projection?.targetSeq ?? 0}
          mvuSummary={projection?.summary}
          disabled={loading}
          onForkAtSeq={onForkAtSeq !== undefined ? (atSeq => onForkAtSeq(activeSessionId, atSeq)) : undefined}
          t={t}
        />

        {/* 8.2 多人群聊剧场导演（默认折叠） */}
        <TavernGroupChatSection
          sessionId={activeSessionId}
          disabled={loading}
          t={t}
        />

        {/* 8.5 & 9. 剧情楼层全文检索、故事导出与问题排查 */}
        <TavernMvuHistoryDebugSection
          sessionId={activeSessionId}
          loading={loading}
          recentFloors={recentFloors}
          onDebugSession={onDebugSession}
          onError={setErrorText}
          t={t}
        />

        {/* 8. 开发者手动脚本与 STscript 调试区 */}
        <TavernMvuDevTools
          sessionId={activeSessionId}
          disabled={loading}
          onReload={reload}
          onError={setErrorText}
          t={t}
        />
      </div>
    </div>
  )
}
