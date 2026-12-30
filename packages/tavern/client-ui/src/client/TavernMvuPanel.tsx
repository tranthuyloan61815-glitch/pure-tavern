import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernScriptRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import type {
  TavernBackgroundView,
  TavernSessionGuideItem,
  TavernSessionMvuProjection,
  TavernSessionRadar,
} from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS, TavernUiKey } from './locales.ts'
import { useSettlementPolling } from './mvu-polling.ts'
import { MvuVariableTree } from './MvuVariableTree.tsx'
import {
  TavernBookmarksSection,
  TavernBudgetRecallSection,
  TavernMvuTimelineSection,
} from './TavernMvuExtras.tsx'
import { TavernGroupChatSection } from './TavernGroupChatSection.tsx'
import { TavernMvuDevTools } from './TavernMvuDevTools.tsx'
import { TavernScriptProgressCard } from './TavernScriptProgressCard.tsx'
import { TavernAuthorsNoteCard, TavernSceneRadar } from './TavernSceneRadar.tsx'
import css from './tavern-ui.module.css'

/** Background settlement status values mapped to their localized labels. */
const SETTLEMENT_STATUS_KEYS = {
  running: 'status.settlementRunning',
  done: 'status.settlementDone',
  failed: 'status.settlementFailed',
} as const satisfies Record<'running' | 'done' | 'failed', TavernUiKey>

/** One selectable background-settlement model route. */
export interface TavernBackgroundModelOption {
  readonly provider: string
  readonly model: string
  readonly label: string
}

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
}

type TavernMvuProps = PropsRuntime<'sidebar.right.pane.tab'>
  & InjectFace<TavernMvuInjected>
  & PropsLocale<typeof TAVERN_UI_NS>

/** One transcript line returned by the session history search route. */
interface TavernHistoryMatch {
  readonly floor: number
  readonly seq: number
  readonly role: string
  readonly snippet: string
}

/** Execute a history search and adopt its matches only if the session is still active. */
async function runHistorySearch(
  sessionId: SessionId,
  query: string,
  activeSessionRef: { readonly current: SessionId },
  onMatches: (matches: readonly TavernHistoryMatch[]) => void,
  onError: (message: string) => void,
): Promise<void> {
  try {
    const res = await tavernApi.searchSessionHistory(sessionId, query)
    if (activeSessionRef.current !== sessionId) return
    onMatches(res.matches)
  } catch (err: unknown) {
    if (activeSessionRef.current !== sessionId) return
    onError(err instanceof Error ? err.message : String(err))
  }
}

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
  t,
}: TavernMvuProps): ReactNode {
  const { tab } = useTabInfo()
  const activeSessionId = readSessionNavParam(tab.navigation.params) ?? sessionId
  const sessionRunning = useSessions(state => state.byId[activeSessionId]?.running ?? false)

  const [projection, setProjection] = useState<TavernSessionMvuProjection | null>(null)
  const [background, setBackground] = useState<TavernBackgroundView | null>(null)
  const [radar, setRadar] = useState<TavernSessionRadar | null>(null)
  const [guideSnapshot, setGuideSnapshot] = useState<{ sessionId: SessionId; items: TavernSessionGuideItem[] } | null>(null)
  const [guideError, setGuideError] = useState<string | null>(null)
  const guides = guideSnapshot?.sessionId === activeSessionId ? guideSnapshot.items : []
  const guidesLoadFailed = guideError !== null
  const [guideInput, setGuideInput] = useState('')
  const [playerName, setPlayerName] = useState(t('status.defaultPlayerName'))
  const [scripts, setScripts] = useState<TavernScriptRecord[]>([])
  const [backgroundModels, setBackgroundModels] = useState<readonly TavernBackgroundModelOption[]>([])
  const [historyQuery, setHistoryQuery] = useState('')
  const [historySearched, setHistorySearched] = useState(false)
  const [historyMatches, setHistoryMatches] = useState<readonly TavernHistoryMatch[]>([])
  const [selectedDebugFloor, setSelectedDebugFloor] = useState('')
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
      // Only fetch the full scripts library when this session actually references a script.
      const nextScripts = typeof nextMvu.scriptId === 'string' && nextMvu.scriptId !== ''
        ? await tavernApi.listScripts().catch(() => [])
        : []
      if (requestId !== reloadSeq.current) return
      setProjection(nextMvu)
      const acceptedBg = nextBg !== null && typeof nextBg === 'object' && 'settings' in nextBg ? nextBg : null
      setBackground(acceptedBg)
      if (Array.isArray(nextGuides)) {
        setGuideSnapshot({ sessionId: activeSessionId, items: nextGuides })
        setGuideError(null)
      } else {
        setGuideError(typeof nextGuides === 'string' && nextGuides ? nextGuides : t('status.guideTitle'))
      }
      setPlayerName(typeof nextName === 'string' && nextName ? nextName : t('status.defaultPlayerName'))
      setScripts(Array.isArray(nextScripts) ? nextScripts : [])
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
    setHistoryMatches([])
    setHistorySearched(false)
    setHistoryQuery('')
    setSelectedDebugFloor('')
    prevRunningRef.current = sessionRunning
    void reload()
    return () => { reloadSeq.current += 1 }
  }, [reload])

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
    let failure: string | null = null
    try {
      await action()
    } catch (error: unknown) {
      failure = error instanceof Error ? error.message : String(error)
    }
    await reload()
    // After the re-read, or reload clears it.
    if (failure !== null) setErrorText(failure)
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
  const selectedBackgroundModel = settings?.backgroundModel ?? null
  const backgroundModelValue = selectedBackgroundModel === null
    ? ''
    : `${selectedBackgroundModel.provider}::${selectedBackgroundModel.model}`
  const selectedModelListed = selectedBackgroundModel === null
    || backgroundModels.some(o => o.provider === selectedBackgroundModel.provider && o.model === selectedBackgroundModel.model)
  const settlementStatus = background?.statuses.settlement
  // The script this session reads, not the first one the library lists: the
  // cursor buttons below write to whichever is shown, so a mismatch moved an
  // unrelated script's cursor.
  const activeScript = scripts.find(s => s.id === projection?.scriptId)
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
            script={activeScript}
            disabled={loading}
            onSetCursor={(idx) => { void runAction(() => tavernApi.updateScriptCursor(activeScript.id, idx)) }}
            t={t}
          />
        )}

        {/* 6. 本局称呼与行为开关（默认折叠，保持 HUD 首屏聚焦状态栏） */}
        <details className={css.detailsDisclosure} data-testid="mvu-session-settings-fold">
          <summary className={css.detailsSummary}>{t('status.playerTitle')}</summary>
          <div className={css.subSection}>
            <div className={css.row}>
              <input
                type="text"
                className={`${css.input} ${css.inputGrow}`}
                value={playerName}
                aria-label={t('status.playerTitle')}
                onChange={(e) => { setPlayerName(e.target.value) }}
              />
              <button type="button" className={css.btn} disabled={loading} onClick={() => { void saveName() }}>
                {t('status.playerSave')}
              </button>
            </div>
            {settings !== undefined && (
              <>
                <label className={css.toggleRow}>
                  <input
                    type="checkbox"
                    checked={settings.autoCandidates}
                    onChange={(e) => {
                      void applySettings({ autoCandidates: e.target.checked })
                    }}
                  />
                  <span>{t('status.autoCandidates')}</span>
                </label>
                <label className={css.toggleRow}>
                  <input
                    type="checkbox"
                    checked={settings.mvuInjectMode === 'display-only'}
                    onChange={(e) => {
                      void applySettings({
                        mvuInjectMode: e.target.checked ? 'display-only' : 'summary',
                      })
                    }}
                  />
                  <span>{t('status.mvuDisplayOnly')}</span>
                </label>
                <label className={css.controlRow}>
                  <span className={css.controlLabel}>{t('status.promptModeLabel')}</span>
                  <select
                    className={`${css.select} ${css.controlSelect}`}
                    value={settings.promptMode}
                    onChange={(e) => {
                      const mode = e.target.value as 'full' | 'high-freedom' | 'minimal'
                      void applySettings({ promptMode: mode })
                    }}
                  >
                    <option value="full">{t('status.promptModeFull')}</option>
                    <option value="high-freedom">{t('status.promptModeHighFreedom')}</option>
                    <option value="minimal">{t('status.promptModeMinimal')}</option>
                  </select>
                </label>
                <label className={css.controlRow}>
                  <span className={css.controlLabel}>{t('status.backgroundModel')}</span>
                  <select
                    className={`${css.select} ${css.controlSelect}`}
                    aria-label={t('status.backgroundModel')}
                    value={backgroundModelValue}
                    onChange={(e) => {
                      const value = e.target.value
                      if (value === '') {
                        void applySettings({ backgroundModel: null })
                        return
                      }
                      const separator = value.indexOf('::')
                      void applySettings({
                        backgroundModel: { provider: value.slice(0, separator), model: value.slice(separator + 2) },
                      })
                    }}
                  >
                    <option value="">{t('status.backgroundModelDefault')}</option>
                    {selectedBackgroundModel !== null && !selectedModelListed && (
                      <option value={backgroundModelValue}>
                        {selectedBackgroundModel.provider} / {selectedBackgroundModel.model}
                      </option>
                    )}
                    {backgroundModels.map(option => (
                      <option key={`${option.provider}::${option.model}`} value={`${option.provider}::${option.model}`}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                {settings.promptMode !== 'minimal' && (
                  <TavernAuthorsNoteCard
                    open={anOpen}
                    disabled={loading}
                    content={anContent}
                    enabled={anEnabled}
                    depth={anDepth}
                    interval={anInterval}
                    status={anStatus}
                    onOpen={() => { setAnOpen(true); void loadAuthorsNote() }}
                    onContentChange={setAnContent}
                    onEnabledChange={setAnEnabled}
                    onDepthChange={setAnDepth}
                    onIntervalChange={setAnInterval}
                    onSave={() => { void saveAuthorsNote() }}
                    t={t}
                  />
                )}
                {settings.promptMode !== 'minimal' && (
                  <details className={css.detailsDisclosure}>
                    <summary className={css.detailsSummary}>{t('status.fineInjectTitle')}</summary>
                    <div className={css.cardGrid}>
                      {(
                        [
                          ['injectWorldInfo', 'status.injectWorldInfo'],
                          ['injectPreset', 'status.injectPreset'],
                          ['injectPosture', 'status.injectPosture'],
                          ['injectGuides', 'status.injectGuides'],
                          ['injectWritingSkills', 'status.injectWritingSkills'],
                        ] as const
                      ).map(([key, labelKey]) => (
                        <label key={key} className={css.toggleRow}>
                          <input
                            type="checkbox"
                            checked={settings[key] !== false}
                            onChange={(e) => {
                              void applySettings({ [key]: e.target.checked })
                            }}
                          />
                          <span>{t(labelKey)}</span>
                        </label>
                      ))}
                    </div>
                  </details>
                )}
                <TavernBudgetRecallSection sessionId={activeSessionId} disabled={loading} t={t} />
              </>
            )}
          </div>
        </details>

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

        {/* 8.5 剧情楼层全文检索（默认折叠） */}
        <details className={css.detailsDisclosure} data-testid="mvu-history-search-fold">
          <summary className={css.detailsSummary}>{t('status.historySearchFold')}</summary>
          <div className={css.subSection}>
            <div className={css.row}>
              <input
                type="text"
                className={`${css.input} ${css.inputGrow}`}
                value={historyQuery}
                onChange={(e) => { setHistoryQuery(e.target.value) }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && historyQuery.trim() !== '') {
                    void runHistorySearch(
                      activeSessionId,
                      historyQuery.trim(),
                      activeSessionRef,
                      (matches) => { setHistoryMatches(matches); setHistorySearched(true) },
                      setErrorText,
                    )
                  }
                }}
                aria-label={t('status.historySearchPlaceholder')}
                placeholder={t('status.historySearchPlaceholder')}
              />
              <button
                type="button"
                className={css.btn}
                disabled={loading || historyQuery.trim() === ''}
                onClick={() => {
                  void runHistorySearch(
                    activeSessionId,
                    historyQuery.trim(),
                    activeSessionRef,
                    (matches) => { setHistoryMatches(matches); setHistorySearched(true) },
                    setErrorText,
                  )
                }}
              >
                {t('status.historySearchBtn')}
              </button>
            </div>
            {historySearched && historyMatches.length === 0 && (
              <div className={css.statusLine}>{t('status.historySearchEmpty')}</div>
            )}
            {historyMatches.map(m => (
              <div key={`${m.seq}-${m.floor}`} className={css.historyMatchCard}>
                <div className={css.historyMatchMeta}>
                  <span>{t('status.historyFloorLabel', { floor: String(m.floor) })}</span>
                  <span>{m.role === 'assistant' ? t('world.roleAssistant') : t('world.roleUser')}</span>
                </div>
                <div className={css.historyMatchSnippet}>{m.snippet}</div>
              </div>
            ))}
          </div>
        </details>

        {/* 9. 故事导出与问题排查 */}
        <div className={css.section}>
          <div className={css.row}>
            <button
              type="button"
              className={css.btn}
              disabled={loading}
              onClick={() => {
                void tavernApi.exportStory(activeSessionId)
                  .then(({ filename, markdown }) => {
                    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
                    const url = URL.createObjectURL(blob)
                    const a = document.createElement('a')
                    a.href = url
                    a.download = filename
                    a.click()
                    URL.revokeObjectURL(url)
                  })
                  .catch((e: unknown) => { setErrorText(e instanceof Error ? e.message : String(e)) })
              }}
            >
              {t('status.exportStory')}
            </button>
          </div>
          {onDebugSession !== undefined && (
            <details className={css.detailsDisclosure} data-testid="mvu-debug-section">
              <summary className={css.detailsSummary}>{t('status.debugSectionTitle')}</summary>
              <div className={css.subSection}>
                {recentFloors !== undefined && recentFloors.length > 0 && (
                  <label className={css.controlRow}>
                    <span className={css.controlLabel}>{t('status.debugFloorLabel')}</span>
                    <select
                      className={`${css.select} ${css.controlSelect}`}
                      aria-label={t('status.debugFloorLabel')}
                      value={selectedDebugFloor}
                      onChange={(e) => { setSelectedDebugFloor(e.target.value) }}
                    >
                      <option value="">{t('status.debugLatestFloor')}</option>
                      {recentFloors.map(f => (
                        <option key={f.floor} value={String(f.floor)}>
                          {t('status.debugFloorOption', { floor: String(f.floor), preview: f.preview })}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <button
                  type="button"
                  className={css.btn}
                  disabled={loading}
                  onClick={() => {
                    if (selectedDebugFloor === '') {
                      onDebugSession(activeSessionId)
                      return
                    }
                    onDebugSession(activeSessionId, Number(selectedDebugFloor))
                  }}
                >
                  {t('status.debugWithAgent')}
                </button>
              </div>
            </details>
          )}
        </div>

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
