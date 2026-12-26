import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernScriptRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import type {
  TavernBackgroundView,
  TavernPromptPreview,
  TavernSessionGuideItem,
  TavernSessionMvuProjection,
  TavernSessionRadar,
} from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS, TavernUiKey } from './locales.ts'
import { MvuVariableTree } from './MvuVariableTree.tsx'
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
  readonly onDebugSession?: ((sessionId: SessionId) => void) | undefined
  /**
   * Lists the model routes the user may pick for background settlement.
   * Absent when the model directory is not available; the picker then offers
   * only the default route.
   */
  readonly listBackgroundModels?: (() => Promise<readonly TavernBackgroundModelOption[]>) | undefined
}

type TavernMvuProps = PropsRuntime<'sidebar.right.pane.tab'>
  & InjectFace<TavernMvuInjected>
  & PropsLocale<typeof TAVERN_UI_NS>

function readSessionNavParam(params: unknown): SessionId | undefined {
  if (params === null || typeof params !== 'object' || !('sessionId' in params)) return undefined
  const val = (params as { readonly sessionId?: SessionId | undefined }).sessionId
  return typeof val === 'string' ? val : undefined
}

/** Build compact diagnostic lines for the outbound prompt preview summary and modal. */
function buildPromptPreviewLines(preview: TavernPromptPreview, detailed: boolean): string[] {
  const { breakdown } = preview
  const lines = detailed
    ? [
      `${preview.presetName}|mode=${preview.promptMode}|provider=${preview.provider ?? '-'}/${preview.model ?? '-'}|chars=${String(preview.totalChars)}`,
    ]
    : [
      `${preview.presetName}|mergeSystem=${String(preview.mergeSystemMessages)}|mode=${preview.promptMode}|trailingSys=${String(preview.trailingSystemCount)}|damper=${String(preview.damperTriggered)}`,
      `provider=${preview.provider ?? '-'}/${preview.model ?? '-'}|chars=${String(preview.totalChars)}`,
      `sampling=${JSON.stringify(preview.sampling)}`,
    ]
  lines.push(`WI(${String(preview.activatedWorldInfoIds.length)}):${preview.activatedWorldInfoIds.join(',') || '-'}`)
  if (preview.activatedWritingSkillIds !== undefined && preview.activatedWritingSkillIds.length > 0) {
    lines.push(`Skills(${String(preview.activatedWritingSkillIds.length)}):${preview.activatedWritingSkillIds.join(',')}`)
  }
  if (preview.activeCastIds !== undefined && preview.activeCastIds.length > 0) {
    lines.push(`Cast(${String(preview.activeCastIds.length)}):${preview.activeCastIds.join(',')}`)
  }
  lines.push(
    `parts:profile=${String(breakdown.userProfileChars)}|cardSys=${String(breakdown.cardSystemChars)}|ex=${String(breakdown.mesExampleChars)}|post=${String(breakdown.postHistoryChars)}|wi=${String(breakdown.worldInfoChars)}`,
  )
  return lines
}

/** 面向玩家的「酒馆状态」主面板：称呼、持续 Guide、人物姿势、MVU 状态/回执与重试、剧本进度及折叠调试区。 */
export function TavernMvuPanel({ useTabInfo, sessionId, onDebugSession, listBackgroundModels, t }: TavernMvuProps): ReactNode {
  const { tab } = useTabInfo()
  const activeSessionId = readSessionNavParam(tab.navigation.params) ?? sessionId

  const [projection, setProjection] = useState<TavernSessionMvuProjection | null>(null)
  const [background, setBackground] = useState<TavernBackgroundView | null>(null)
  const [radar, setRadar] = useState<TavernSessionRadar | null>(null)
  const [guides, setGuides] = useState<TavernSessionGuideItem[]>([])
  const [guideInput, setGuideInput] = useState('')
  const [playerName, setPlayerName] = useState(t('status.defaultPlayerName'))
  const [scripts, setScripts] = useState<TavernScriptRecord[]>([])
  const [scriptInput, setScriptInput] = useState('')
  const [backgroundModels, setBackgroundModels] = useState<readonly TavernBackgroundModelOption[]>([])
  // Empty, not the placeholder text: "Run" executes whatever is in the field, so
  // seeding it with the `/roll 1d20` example would run that command on first click.
  const [slashInput, setSlashInput] = useState('')
  const [slashOutput, setSlashOutput] = useState<string | null>(null)
  const [promptPreview, setPromptPreview] = useState<TavernPromptPreview | null>(null)
  const [promptModalOpen, setPromptModalOpen] = useState(false)
  const [promptFullLoading, setPromptFullLoading] = useState(false)
  const [previewDraft, setPreviewDraft] = useState('')
  const [historyQuery, setHistoryQuery] = useState('')
  const [historySearched, setHistorySearched] = useState(false)
  const [historyMatches, setHistoryMatches] = useState<
    readonly { readonly floor: number; readonly seq: number; readonly role: string; readonly snippet: string }[]
  >([])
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

  const reload = useCallback(async () => {
    setLoading(true)
    setErrorText(null)
    // A response for a previously active session must not land after the user
    // switched sessions or unmounted the panel.
    const requestId = ++reloadSeq.current
    try {
      const [nextMvu, nextBg, nextGuides, nextName, nextRadar] = await Promise.all([
        tavernApi.getMvu(activeSessionId),
        tavernApi.getBackground(activeSessionId).catch(() => null),
        tavernApi.getGuides(activeSessionId).catch(() => []),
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
      setBackground(nextBg !== null && typeof nextBg === 'object' && 'settings' in nextBg ? nextBg : null)
      setGuides(Array.isArray(nextGuides) ? nextGuides : [])
      setPlayerName(typeof nextName === 'string' && nextName ? nextName : t('status.defaultPlayerName'))
      setScripts(Array.isArray(nextScripts) ? nextScripts : [])
      const validRadar = nextRadar !== null
        && typeof nextRadar === 'object'
        && typeof nextRadar.totalFloors === 'number'
        && Number.isFinite(nextRadar.totalFloors)
        && Array.isArray(nextRadar.activeCast)
        && Array.isArray(nextRadar.activatedSkills)
      setRadar(validRadar ? nextRadar : null)
    } catch (error: unknown) {
      if (requestId !== reloadSeq.current) return
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      if (requestId === reloadSeq.current) setLoading(false)
    }
  }, [activeSessionId, t])

  useEffect(() => {
    setAnLoaded(false)
    setAnStatus(null)
    void reload()
    return () => { reloadSeq.current += 1 }
  }, [reload])

  const loadAuthorsNote = async () => {
    if (anLoaded) return
    try {
      const note = await tavernApi.getAuthorsNote(activeSessionId)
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
    setLoading(true)
    setErrorText(null)
    setAnStatus(null)
    try {
      const saved = await tavernApi.updateAuthorsNote(activeSessionId, {
        content: anContent,
        enabled: anEnabled,
        depth: anDepth,
        interval: anInterval,
      })
      setAnContent(saved.content)
      setAnEnabled(saved.enabled)
      setAnDepth(saved.depth)
      setAnInterval(saved.interval)
      setAnStatus(t('authorsNote.saved'))
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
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

  /**
   * Persist a settings change and report a rejected write.
   *
   * A control that stays where the user put it while the server refused the change
   * silently disagrees with the session, so a failure surfaces in the panel and the
   * stored settings are re-read.
   */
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

  /**
   * Run a server action, then re-read.
   *
   * A rejection must not become an unhandled promise rejection: the panel reports
   * it and re-reads, so the controls match the session again.
   */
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

  const addGuide = async () => {
    const text = guideInput.trim()
    if (!text) return
    setLoading(true)
    setErrorText(null)
    try {
      const next = [
        ...guides,
        { id: `guide-${Date.now()}`, text, enabled: true, createdAt: Date.now() },
      ]
      const saved = await tavernApi.saveGuides(activeSessionId, next)
      setGuides(saved)
      setGuideInput('')
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }

  /**
   * Write a guide list and adopt the stored answer.
   *
   * A failure surfaces and the guides are re-read, as `applySettings` does: a
   * control that stays where the user put it while the server refused the change
   * silently disagrees with the session.
   */
  const commitGuides = async (next: readonly TavernSessionGuideItem[]): Promise<void> => {
    try {
      setGuides(await tavernApi.saveGuides(activeSessionId, next))
    } catch (error: unknown) {
      await reload()
      setErrorText(error instanceof Error ? error.message : String(error))
    }
  }

  const toggleGuide = async (id: string) => {
    await commitGuides(guides.map(g => g.id === id ? { ...g, enabled: !g.enabled } : g))
  }

  const removeGuide = async (id: string) => {
    await commitGuides(guides.filter(g => g.id !== id))
  }

  const applyMutation = useCallback(async () => {
    if (!scriptInput.trim()) return
    setLoading(true)
    setErrorText(null)
    try {
      await tavernApi.commitMvuScript(activeSessionId, scriptInput)
      setScriptInput('')
      await reload()
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }, [activeSessionId, reload, scriptInput])

  const runSlash = useCallback(async () => {
    if (!slashInput.trim()) return
    setLoading(true)
    setErrorText(null)
    try {
      const res = await tavernApi.executeSlash(slashInput, activeSessionId)
      setSlashOutput(res.output || (res.handled ? t('status.slashHandled') : t('status.slashUnhandled')))
      if (res.varOps.length > 0) await reload()
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }, [activeSessionId, reload, slashInput, t])

  const loadFullPromptPreview = async (): Promise<void> => {
    setPromptFullLoading(true)
    try {
      const next = await tavernApi.getPromptPreview(activeSessionId, previewDraft, 0)
      setPromptPreview(next)
      setPromptModalOpen(true)
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setPromptFullLoading(false)
    }
  }
  const settings = background?.settings
  const selectedBackgroundModel = settings?.backgroundModel ?? null
  const backgroundModelValue = selectedBackgroundModel === null ? '' : `${selectedBackgroundModel.provider}::${selectedBackgroundModel.model}`
  const selectedModelListed = selectedBackgroundModel === null
    || backgroundModels.some(o => o.provider === selectedBackgroundModel.provider && o.model === selectedBackgroundModel.model)
  const settlementStatus = background?.statuses.settlement
  // The script this session reads, not the first one the library lists: the
  // cursor buttons below write to whichever is shown, so a mismatch moved an
  // unrelated script's cursor.
  // `scripts` is a `TavernScriptRecord[]` state whose only writer stores an array,
  // so the non-array arm cannot be reached.
  /* v8 ignore next -- the state is always an array */
  const activeScript = Array.isArray(scripts)
    ? scripts.find(s => s.id === projection?.scriptId)
    : undefined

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

        {/* 1. 本局称呼与行为开关 */}
        <div className={css.section}>
          <div className={css.sectionTitle}>{t('status.playerTitle')}</div>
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
                <details
                  className={css.detailsDisclosure}
                  onToggle={(e) => {
                    const isOpen = e.currentTarget.open
                    setAnOpen(isOpen)
                    if (isOpen) void loadAuthorsNote()
                  }}
                >
                  <summary className={css.detailsSummary}>{t('authorsNote.title')}</summary>
                  {anOpen && (
                    <div className={css.cardGrid} data-testid="authors-note-editor">
                      <label className={css.toggleRow}>
                        <input
                          type="checkbox"
                          checked={anEnabled}
                          onChange={(e) => { setAnEnabled(e.target.checked) }}
                        />
                        <span>{t('authorsNote.enabled')}</span>
                      </label>
                      <textarea
                        className={css.textarea}
                        rows={3}
                        value={anContent}
                        aria-label={t('authorsNote.title')}
                        placeholder={t('authorsNote.placeholder')}
                        onChange={(e) => { setAnContent(e.target.value) }}
                      />
                      <div className={css.row}>
                        <label className={css.controlRow}>
                          <span className={css.controlLabel}>{t('authorsNote.depthLabel')}</span>
                          <input
                            type="number"
                            min={0}
                            max={100}
                            className={css.input}
                            style={{ width: '64px' }}
                            value={anDepth}
                            onChange={(e) => { setAnDepth(Math.max(0, Number(e.target.value) || 0)) }}
                          />
                        </label>
                        <label className={css.controlRow}>
                          <span className={css.controlLabel}>{t('authorsNote.intervalLabel')}</span>
                          <input
                            type="number"
                            min={1}
                            max={50}
                            className={css.input}
                            style={{ width: '64px' }}
                            value={anInterval}
                            onChange={(e) => { setAnInterval(Math.max(1, Number(e.target.value) || 1)) }}
                          />
                        </label>
                        <button
                          type="button"
                          className={`${css.btn} ${css.btnPrimary}`}
                          disabled={loading}
                          onClick={() => { void saveAuthorsNote() }}
                        >
                          {t('authorsNote.saveBtn')}
                        </button>
                      </div>
                      {anStatus !== null && <div className={css.statusLine}>{anStatus}</div>}
                    </div>
                  )}
                </details>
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
            </>
          )}
        </div>

        {radar !== null && (radar.activeCast.length > 0 || radar.activatedSkills.length > 0 || radar.totalFloors > 0) && (
          <div className={css.section} data-testid="scene-radar">
            <div className={css.sectionTitle}>{t('status.radarTitle')}</div>
            <div className={css.statusLine}>
              {t('status.radarFloors', {
                total: String(radar.totalFloors),
                summarized: String(radar.lastSummarizedFloor),
              })}
            </div>
            {radar.activeCast.length > 0 && (
              <>
                <div className={css.fieldLabel}>{t('status.radarActiveCast')}</div>
                <div className={css.row} style={{ flexWrap: 'wrap' }}>
                  {radar.activeCast.map(member => (
                    <span
                      key={member.id}
                      className={css.pillBtn}
                      title={[
                        member.relationshipStage,
                        member.mood,
                        member.location,
                      ].filter(Boolean).join(' / ') || undefined}
                    >
                      {member.name}
                    </span>
                  ))}
                </div>
              </>
            )}
            {radar.activatedSkills.length > 0 && (
              <>
                <div className={css.fieldLabel}>{t('status.radarActiveSkills')}</div>
                <div className={css.row} style={{ flexWrap: 'wrap' }}>
                  {radar.activatedSkills.map(skill => (
                    <span key={skill.id} className={css.pillBtn}>{skill.name}</span>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {/* 2. 持续 Guide */}
        <div className={css.section}>
          <div className={css.sectionTitle}>{t('status.guideTitle')}</div>
          <div className={css.row}>
            <input
              type="text"
              className={`${css.input} ${css.inputGrow}`}
              value={guideInput}
              onChange={(e) => { setGuideInput(e.target.value) }}
              aria-label={t('status.guidePlaceholder')}
              placeholder={t('status.guidePlaceholder')}
            />
            <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={loading} onClick={() => { void addGuide() }}>
              {t('status.guideAdd')}
            </button>
          </div>
          {guides.map(g => (
            <div key={g.id} className={css.cardRow}>
              <label className={css.toggleRow} style={{ flex: 1 }}>
                <input type="checkbox" checked={g.enabled} onChange={() => { void toggleGuide(g.id) }} />
                <span className={css.cardPreview} style={{ opacity: g.enabled ? 1 : 0.5 }}>{g.text}</span>
              </label>
              <button
                type="button"
                className={`${css.btn} ${css.btnDanger}`}
                aria-label={t('status.remove')}
                onClick={() => { void removeGuide(g.id) }}
              >
                {t('common.removeGlyph')}
              </button>
            </div>
          ))}
        </div>

        {/* 3. 人物姿势 */}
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

        {/* 4. 变量状态与本轮回执（含单独重试结算） */}
        <div className={css.section}>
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

        {/* 5. 剧本进度 */}
        {activeScript !== undefined && (
          <div className={css.section}>
            <div className={css.fieldHeaderRow}>
              <span className={css.sectionTitle}>{t('status.scriptTitle')}: {activeScript.title}</span>
              <span className={css.fieldLabel}>{activeScript.cursorIndex + 1} / {activeScript.chunkCount}</span>
            </div>
            <div className={css.scriptProgressTrack}>
              <div
                className={css.scriptProgressFill}
                style={{ width: `${String(Math.round(((activeScript.cursorIndex + 1) / Math.max(1, activeScript.chunkCount)) * 100))}%` }}
              />
            </div>
            <div className={css.row}>
              <button
                type="button"
                className={css.btn}
                disabled={loading || activeScript.cursorIndex <= 0}
                onClick={() => { void runAction(() => tavernApi.updateScriptCursor(activeScript.id, activeScript.cursorIndex - 1)) }}
              >
                {t('story.prevChunk')}
              </button>
              <button
                type="button"
                className={css.btn}
                disabled={loading || activeScript.cursorIndex + 1 >= activeScript.chunkCount}
                onClick={() => { void runAction(() => tavernApi.updateScriptCursor(activeScript.id, activeScript.cursorIndex + 1)) }}
              >
                {t('story.nextChunk')}
              </button>
            </div>
          </div>
        )}

        {/* 6. 故事导出与问题交给工作台 Agent 调试 */}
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
            {onDebugSession !== undefined && (
              <button
                type="button"
                className={css.btn}
                disabled={loading}
                onClick={() => { onDebugSession(activeSessionId) }}
              >
                {t('status.debugWithAgent')}
              </button>
            )}
          </div>
        </div>

        {/* 6.5 剧情楼层全文检索 */}
        <div className={css.section}>
          <div className={css.sectionTitle}>{t('status.historySearchTitle')}</div>
          <div className={css.row}>
            <input
              type="text"
              className={`${css.input} ${css.inputGrow}`}
              value={historyQuery}
              onChange={(e) => { setHistoryQuery(e.target.value) }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && historyQuery.trim() !== '') {
                  void tavernApi.searchSessionHistory(activeSessionId, historyQuery.trim())
                    .then((res) => { setHistoryMatches(res.matches); setHistorySearched(true) })
                    .catch((err: unknown) => { setErrorText(err instanceof Error ? err.message : String(err)) })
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
                void tavernApi.searchSessionHistory(activeSessionId, historyQuery.trim())
                  .then((res) => { setHistoryMatches(res.matches); setHistorySearched(true) })
                  .catch((err: unknown) => { setErrorText(err instanceof Error ? err.message : String(err)) })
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

        {/* 7. 开发者手动脚本与 STscript 调试区 */}
        <details className={css.detailsDisclosure}>
          <summary className={css.detailsSummary}>{t('status.devTools')}</summary>
          <div className={css.subSection}>
            <div className={css.sectionTitle}>{t('status.promptPreviewTitle')}</div>
            <div className={css.row}>
              <input
                type="text"
                className={`${css.input} ${css.inputGrow}`}
                value={previewDraft}
                onChange={(e) => { setPreviewDraft(e.target.value) }}
                aria-label={t('status.promptPreviewDraftPlaceholder')}
                placeholder={t('status.promptPreviewDraftPlaceholder')}
              />
              <button
                type="button"
                className={css.btn}
                disabled={loading}
                onClick={() => {
                  void tavernApi.getPromptPreview(activeSessionId, previewDraft)
                    .then((next) => { setPromptPreview(next) })
                    .catch((e: unknown) => { setErrorText(e instanceof Error ? e.message : String(e)) })
                }}
              >
                {t('status.promptPreviewBtn')}
              </button>
            </div>
            {promptPreview !== null && (
              <div className={css.previewCodeBlock}>
                {buildPromptPreviewLines(promptPreview, false).map(line => <div key={line}>{line}</div>)}
                <div>{promptPreview.messages.map((m, i) => `#${String(i + 1)} ${m.role}(${m.source}):${String(m.chars)}`).join(' | ')}</div>
                <div className={css.row}>
                  <button
                    type="button"
                    className={css.btn}
                    disabled={promptFullLoading}
                    onClick={() => { void loadFullPromptPreview() }}
                  >
                    {t('status.promptInspectFull')}
                  </button>
                </div>
              </div>
            )}
          </div>
          <div className={css.subSection}>
            <div className={css.sectionTitle}>{t('mvu.scriptLabel')}</div>
            <textarea
              className={css.textarea}
              value={scriptInput}
              onChange={(e) => { setScriptInput(e.target.value) }}
              aria-label={t('mvu.scriptPlaceholder')}
              placeholder={t('mvu.scriptPlaceholder')}
            />
            <div className={css.row}>
              <button type="button" className={`${css.btn} ${css.btnPrimary}`} onClick={() => { void applyMutation() }} disabled={loading}>
                {t('mvu.applyScript')}
              </button>
            </div>
          </div>
          <div className={css.subSection}>
            <div className={css.sectionTitle}>{t('mvu.stscriptTitle')}</div>
            <div className={css.row}>
              <input
                type="text"
                className={`${css.input} ${css.inputGrow}`}
                value={slashInput}
                onChange={(e) => { setSlashInput(e.target.value) }}
                aria-label={t('mvu.slashPlaceholder')}
                placeholder={t('mvu.slashPlaceholder')}
              />
              <button type="button" className={css.btn} onClick={() => { void runSlash() }} disabled={loading}>
                {t('mvu.runSlash')}
              </button>
            </div>
            {slashOutput !== null && <div className={css.statusCallout}>{slashOutput}</div>}
          </div>
        </details>
      </div>
      {promptModalOpen && promptPreview !== null && (
        <div className={css.wideBackdrop} role="dialog" aria-modal="true" aria-label={t('status.promptModalTitle')}>
          <div className={css.wideModal}>
            <div className={css.wideModalHeader}>
              <div className={css.wideModalTitle}>{t('status.promptModalTitle')}</div>
              <button type="button" className={css.btn} onClick={() => { setPromptModalOpen(false) }}>
                {t('common.close')}
              </button>
            </div>
            <div className={css.wideModalBody}>
              <div className={css.section}>
                <div className={css.previewCodeBlock}>
                  {buildPromptPreviewLines(promptPreview, true).map(line => <div key={line}>{line}</div>)}
                </div>
                {promptPreview.messages.map((m, idx) => (
                  <details key={`${idx}-${m.source}`} className={css.inspectMsgCard} open={idx < 3}>
                    <summary className={css.detailsSummary}>
                      {t('status.promptMessageSummary', {
                        index: String(idx + 1),
                        role: m.role,
                        source: m.source,
                        chars: String(m.chars),
                      })}
                    </summary>
                    <pre className={css.inspectMsgBody}>{m.preview ?? t('status.promptPreviewUnavailable')}</pre>
                  </details>
                ))}
              </div>
            </div>
            <div className={css.wideModalFooter}>
              <button type="button" className={css.btn} onClick={() => { setPromptModalOpen(false) }}>
                {t('common.close')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
