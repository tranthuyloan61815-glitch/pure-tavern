import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ISession, ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernCastMember, TavernQuickReply, TavernScenarioProfile } from '@deepseek-ai/dsh-tavern-asset-library/types'
import type { TavernCandidateItem } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { parseClassicChatClientText, tavernApi } from './api.ts'
import {
  useSessionActivating,
  useSessionBinding,
  type SessionOpenStateSource,
  type SessionRetainInfoSource,
} from './mvu-polling.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import dockCss from './TavernDockControls.module.css'
import css from './tavern-ui.module.css'

/** Per-session memory of the last rewrite guidance entered in the composer dock. */
const lastDockRewriteGuidance = new Map<SessionId, string>()

/** Hero 开局条和输入框 Dock 的共用宿主能力。 */
export interface TavernDockInjected {
  readonly sessionId: SessionId
  readonly onOpenSession: (sessionId: SessionId) => void
  readonly sessions: {
    readonly binding: (id: SessionId) => { readonly session: Pick<ISession, 'prompt'> } | undefined
    readonly tavern?: ISessions['tavern'] | undefined
  }
  readonly hooks: {
    readonly quickReplies: HostObservable<readonly TavernQuickReply[]>
    readonly scenarios: HostObservable<readonly TavernScenarioProfile[]>
  }
  readonly openStudio: (sessionId: SessionId, tab?: 'cards' | 'presets' | 'world' | 'story' | 'profile') => void
  readonly openMvu: (sessionId: SessionId) => void
  readonly openQuickStart?: ((sessionId: SessionId) => void) | undefined
  readonly fillDraft?: ((sessionId: SessionId, text: string) => boolean) | undefined
  readonly openCreateScenario?: (() => void) | undefined
  readonly playScenario?: ((workspaceId: string) => void) | undefined
  readonly editScenario?: ((workspaceId: string, displayTitle: string) => void) | undefined
}

/** 空白新会话 Hero 输入栏旁提供的快速选卡 / 制作剧本会话 / 导入经典聊入口 (`conversation.hero.options`)。 */
export function TavernHeroOptions({
  sessionId,
  sessions,
  onOpenSession,
  useSessions,
  useScenarios,
  openStudio,
  openQuickStart,
  openCreateScenario,
  playScenario,
  t,
}: PropsRuntime<'conversation.hero.options'>
  & InjectFace<TavernDockInjected>
  & PropsLocale<typeof TAVERN_UI_NS>): ReactNode {
  const fileRef = useRef<HTMLInputElement | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const agentPreset = useSessions(s => s.byId[sessionId]?.projectionValues?.agentPreset)
  const scenarios = useScenarios(list => list)
  const isCreatorMode = agentPreset === 'scenario-creator'

  const sendCreatorStarter = async (text: string): Promise<void> => {
    setErrorMsg(null)
    const session = sessions.binding(sessionId)?.session
    if (session === undefined) return
    try {
      await session.prompt([{ type: 'text', text }], 'queue')
    } catch (error: unknown) {
      setErrorMsg(error instanceof Error ? error.message : String(error))
    }
  }

  const handleImportChat = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined || sessions.tavern === undefined) return
    setErrorMsg(null)
    try {
      const text = await file.text()
      const fmt = file.name.toLowerCase().endsWith('.json') ? 'json' : 'jsonl'
      const messages = parseClassicChatClientText(text)
      if (messages.length === 0) throw new Error(t('hero.chatExportEmpty'))
      const res = await sessions.tavern.importClassicChat({ sessionId, format: fmt, messages })
      if (!res.ok) setErrorMsg(res.error.message)
      else if (res.value.sessionId) onOpenSession(res.value.sessionId)
    } catch (error: unknown) {
      setErrorMsg(error instanceof Error ? error.message : String(error))
    }
  }

  if (isCreatorMode) {
    return (
      <div className={dockCss.creatorHeroBox}>
        <div className={dockCss.creatorHeroHint}>{t('hero.creatorHint')}</div>
        <div className={dockCss.heroRow}>
          <button
            type="button"
            className={`${dockCss.heroActionBtn} ${dockCss.heroActionPrimary}`}
            onClick={() => { void sendCreatorStarter(t('hero.creatorStarterBlankPrompt')) }}
          >
            {t('hero.creatorStarterBlank')}
          </button>
          <button
            type="button"
            className={dockCss.heroActionBtn}
            onClick={() => { void sendCreatorStarter(t('hero.creatorStarterAdaptPrompt')) }}
          >
            {t('hero.creatorStarterAdapt')}
          </button>
          <button
            type="button"
            className={dockCss.heroActionBtn}
            onClick={() => { openStudio(sessionId, 'cards') }}
          >
            {t('hero.creatorOpenLibrary')}
          </button>
          {errorMsg !== null && <span className={css.errorLine}>{errorMsg}</span>}
        </div>
      </div>
    )
  }

  return (
    <div className={dockCss.heroDeck}>
      <div className={dockCss.heroRow}>
        <input
          ref={fileRef}
          type="file"
          accept=".jsonl,.json"
          className={css.hiddenInput}
          onChange={(e) => { void handleImportChat(e) }}
        />
        <button
          type="button"
          className={`${dockCss.heroActionBtn} ${dockCss.heroActionPrimary}`}
          onClick={() => {
            if (openQuickStart !== undefined) openQuickStart(sessionId)
            else openStudio(sessionId, 'cards')
          }}
        >
          <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="2.5" y="2" width="11" height="12" rx="2.2" stroke="currentColor" strokeWidth="1.4" />
            <circle cx="8" cy="6.2" r="1.8" stroke="currentColor" strokeWidth="1.3" />
            <path d="M5 11.4C5.7 9.9 6.7 9.3 8 9.3C9.3 9.3 10.3 9.9 11 11.4"
              stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
          {t('hero.pickCard')}
        </button>
        {openCreateScenario !== undefined && (
          <button
            type="button"
            className={dockCss.heroActionBtn}
            onClick={() => { openCreateScenario() }}
          >
            <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M8 2.4L9.3 6.2L13.1 7.5L9.3 8.8L8 12.6L6.7 8.8L2.9 7.5L6.7 6.2L8 2.4Z"
                stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
            </svg>
            {t('hero.createScenario')}
          </button>
        )}
        <button
          type="button"
          className={dockCss.heroActionBtn}
          onClick={() => { fileRef.current?.click() }}
        >
          <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 2.5V9.5M8 2.5L5.4 5.1M8 2.5L10.6 5.1"
              stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M3 10.5V12C3 12.6 3.5 13 4.1 13H11.9C12.5 13 13 12.6 13 12V10.5"
              stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
          </svg>
          {t('hero.importChat')}
        </button>
        {errorMsg !== null && <span className={css.errorLine}>{errorMsg}</span>}
      </div>
      {scenarios.length > 0 && playScenario !== undefined && (
        <div className={dockCss.heroScenarioShelf}>
          {scenarios.slice(0, 4).map(sc => (
            <button
              key={sc.workspaceId}
              type="button"
              className={dockCss.heroScenarioTile}
              onClick={() => { playScenario(sc.workspaceId) }}
            >
              <span aria-hidden="true">▶</span>
              <span className={dockCss.heroScenarioName}>{sc.title}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Injected face for the composer-integrated next-step suggestion control. */
export interface TavernNextStepInjected {
  readonly sessionId: SessionId
  readonly sessions: {
    readonly binding: (id: SessionId) => {
      readonly session: Pick<ISession, 'prompt'> & Partial<SessionOpenStateSource>
    } | undefined
    readonly retainInfo?: ((id: SessionId) => SessionRetainInfoSource) | undefined
  }
  readonly fillDraft?: ((sessionId: SessionId, text: string) => boolean) | undefined
}

/** Props for the composer-integrated next-step suggestion control. */
export type TavernNextStepProps = PropsRuntime<'conversation.input.permission'>
  & InjectFace<TavernNextStepInjected>
  & PropsLocale<typeof TAVERN_UI_NS>

/**
 * 「下一步推荐」（行动候选项）下拉按钮，占用输入栏工具行中的 `conversation.input.permission` 位置。
 * 面板通过 Portal 挂到 `document.body` 向上展开，避免被输入栏卡片 overflow 裁剪或遮挡文本。
 */
export function TavernNextStepSuggestions({
  sessionId,
  sessions,
  useSessions,
  locked,
  fillDraft,
  t,
}: TavernNextStepProps): ReactNode {
  const agentPreset = useSessions(s => s.byId[sessionId]?.projectionValues?.agentPreset)
  const sessionRunning = useSessions(s => s.byId[sessionId]?.running === true)
  const sessionActivating = useSessionActivating(useSessionBinding(sessions, sessionId))
  const isCreatorMode = agentPreset === 'scenario-creator'
  const [candidates, setCandidates] = useState<readonly TavernCandidateItem[]>([])
  const [candBusy, setCandBusy] = useState(false)
  const [candOpen, setCandOpen] = useState(false)
  const [candGuideOpen, setCandGuideOpen] = useState(false)
  const [candGuidance, setCandGuidance] = useState('')
  const [candFeedback, setCandFeedback] = useState<string | null>(null)
  const [inSceneCast, setInSceneCast] = useState<readonly TavernCastMember[]>([])
  const [panelStyle, setPanelStyle] = useState<CSSProperties | null>(null)
  const prevRunningRef = useRef(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (isCreatorMode) {
      setCandidates([])
      setCandOpen(false)
      return
    }
    if (sessionActivating) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const justFinished = prevRunningRef.current && !sessionRunning
    prevRunningRef.current = sessionRunning

    const load = (forceKeepPolling: boolean) => {
      void tavernApi.getBackground(sessionId)
        .then((bg) => {
          if (cancelled) return
          setCandidates(Array.isArray(bg.candidates) ? bg.candidates : [])
          const bgRunning = bg.statuses.candidates?.status === 'running'
            || bg.statuses.settlement?.status === 'running'
          if ((bgRunning || (forceKeepPolling && attempts < 3)) && attempts < 20) {
            attempts += 1
            timer = setTimeout(() => { load(forceKeepPolling) }, 1500)
          }
        })
        .catch(() => {})
    }

    load(justFinished)
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [isCreatorMode, sessionActivating, sessionId, sessionRunning])

  useEffect(() => {
    if (!candOpen || isCreatorMode) return
    let cancelled = false
    void tavernApi.listCast(sessionId)
      .then((list) => {
        if (cancelled) return
        setInSceneCast(Array.isArray(list) ? list.filter(m => m.presentInScene === true) : [])
      })
      // `/cast` is optional; a failed lookup leaves the focus row hidden.
      .catch(() => {})
    return () => { cancelled = true }
  }, [candOpen, isCreatorMode, sessionId])

  useLayoutEffect(() => {
    if (!candOpen) {
      setPanelStyle(null)
      return
    }
    const updatePosition = () => {
      const btn = triggerRef.current
      if (btn === null) return
      const rect = btn.getBoundingClientRect()
      // Walk up to the composer card box (the positioned ancestor that directly
      // owns the text area and the tool row, rather than wider layout wrappers).
      let composerCard: HTMLElement | null = null
      let cur: HTMLElement | null = btn.parentElement
      for (let depth = 0; cur !== null && depth < 6; depth += 1, cur = cur.parentElement) {
        const r = cur.getBoundingClientRect()
        const style = getComputedStyle(cur)
        if (style.position === 'relative' && r.width > rect.width + 100) {
          composerCard = cur
          break
        }
      }
      const anchorRect = composerCard?.getBoundingClientRect()
      const width = Math.min(
        anchorRect !== undefined && anchorRect.width > 0 ? anchorRect.width : Math.min(640, window.innerWidth - 24),
        window.innerWidth - 24,
      )
      const left = Math.max(12, Math.min(anchorRect?.left ?? rect.left, window.innerWidth - width - 12))
      setPanelStyle({
        position: 'fixed',
        left: `${String(Math.round(left))}px`,
        width: `${String(Math.round(width))}px`,
        bottom: `${String(Math.round(window.innerHeight - rect.top + 8))}px`,
        zIndex: 1200,
      })
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [candOpen, candGuideOpen])

  useEffect(() => {
    if (!candOpen) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (triggerRef.current?.contains(target) === true || panelRef.current?.contains(target) === true) return
      setCandOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setCandOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [candOpen])

  const regenerateCandidates = async (guidance?: string) => {
    setCandBusy(true)
    setCandFeedback(null)
    try {
      const next = await tavernApi.generateCandidates(sessionId, guidance)
      setCandidates(next)
      setCandGuideOpen(false)
    } catch (error: unknown) {
      setCandFeedback(error instanceof Error ? error.message : String(error))
    } finally {
      setCandBusy(false)
    }
  }

  const pickCandidate = (text: string): void => {
    if (fillDraft !== undefined) {
      if (!fillDraft(sessionId, text)) {
        setCandFeedback(t('candidates.draftBlocked'))
        return
      }
      setCandFeedback(null)
      setCandOpen(false)
      return
    }
    const session = sessions.binding(sessionId)?.session
    if (session === undefined) {
      setCandFeedback(t('candidates.draftBlocked'))
      return
    }
    void session.prompt([{ type: 'text', text }], 'queue')
      .then(() => {
        setCandFeedback(null)
        setCandOpen(false)
      })
      .catch((error: unknown) => {
        setCandFeedback(error instanceof Error ? error.message : String(error))
      })
  }

  if (isCreatorMode || candidates.length === 0) return null

  const panel = candOpen && panelStyle !== null && typeof document !== 'undefined'
    ? createPortal(
      <div ref={panelRef} className={dockCss.candidatesPanel} style={panelStyle} role="dialog" aria-label={t('candidates.title')}>
        <div className={dockCss.candidatesPanelHeader}>
          <span className={dockCss.candidatesPanelTitle}>{t('candidates.sparkle')} {t('candidates.title')}</span>
          {candFeedback !== null && (
            <span className={css.statusLine} role="status">{candFeedback}</span>
          )}
          <div className={dockCss.candidatesPanelActions}>
            <button
              type="button"
              className={css.dockPill}
              disabled={candBusy}
              onClick={() => { void regenerateCandidates() }}
            >
              {t('candidates.refresh')}
            </button>
            <button
              type="button"
              className={css.dockPill}
              disabled={candBusy}
              onClick={() => { setCandGuideOpen(prev => !prev) }}
            >
              {t('candidates.guidedRefresh')}
            </button>
            <button
              type="button"
              className={css.dockPill}
              onClick={() => { setCandOpen(false) }}
              aria-label={t('status.close')}
            >
              {t('common.removeGlyph')}
            </button>
          </div>
        </div>
        {candGuideOpen && (
          <div className={css.row} style={{ width: '100%' }}>
            <input
              type="text"
              className={css.input}
              value={candGuidance}
              onChange={(e) => { setCandGuidance(e.target.value) }}
              aria-label={t('candidates.guidancePlaceholder')}
              placeholder={t('candidates.guidancePlaceholder')}
              disabled={candBusy}
            />
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              disabled={candBusy || !candGuidance.trim()}
              onClick={() => { void regenerateCandidates(candGuidance.trim()) }}
            >
              {t('candidates.refresh')}
            </button>
          </div>
        )}
        {inSceneCast.length > 0 && (
          <div className={css.row}>
            <span>{t('candidates.focusCastLabel')}</span>
            {inSceneCast.slice(0, 6).map((member) => {
              const prompt = t('candidates.focusCastPrompt', { name: member.name })
              return (
                <button
                  key={member.id}
                  type="button"
                  className={css.dockPill}
                  disabled={candBusy}
                  title={member.currentState?.mood || member.roleSummary || undefined}
                  onClick={() => {
                    setCandGuidance(prompt)
                    void regenerateCandidates(prompt)
                  }}
                >
                  {member.name}
                </button>
              )
            })}
          </div>
        )}
        <div className={dockCss.candidatesList}>
          {candidates.map(cand => (
            <button
              key={cand.id}
              type="button"
              className={`${dockCss.candidateCard} ${cand.kind === 'scene' ? dockCss.candidateScene : ''}`}
              onClick={() => { pickCandidate(cand.text) }}
            >
              {cand.kind === 'scene' && <span className={dockCss.candidateTag}>{t('candidates.sceneTag')}</span>}
              <span>{cand.text}</span>
            </button>
          ))}
        </div>
      </div>,
      document.body,
    )
    : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${dockCss.suggestionChip} ${candOpen ? dockCss.suggestionChipActive : ''}`}
        aria-expanded={candOpen}
        aria-haspopup="dialog"
        disabled={locked}
        onClick={() => { setCandOpen(prev => !prev) }}
      >
        <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8.6 1.4L3.2 8.8H7.4L7 14.6L12.8 7.2H8.5L8.6 1.4Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        </svg>
        <span>{t('candidates.title')}</span>
        <span className={dockCss.suggestionCount}>{candidates.length}</span>
      </button>
      {panel}
    </>
  )
}

/** 对话输入框下方酒馆 Quick Replies 与剧本发布操作条 (`conversation.composer.dock`)。 */
export function TavernComposerDock({
  sessionId,
  sessions,
  useSessions,
  useQuickReplies,
  useScenarios,
  openMvu,
  playScenario,
  editScenario,
  t,
}: PropsRuntime<'conversation.composer.dock'>
  & InjectFace<TavernDockInjected>
  & PropsLocale<typeof TAVERN_UI_NS>): ReactNode {
  const items = useQuickReplies(list => list)
  const allScenarios = useScenarios(list => list)
  const agentPreset = useSessions(s => s.byId[sessionId]?.projectionValues?.agentPreset)
  const isCreatorMode = agentPreset === 'scenario-creator'
  const publishedHere = allScenarios.filter(s => s.creatorSessionId === sessionId)
  const [slashFeedback, setSlashFeedback] = useState<string | null>(null)
  const [candBusy, setCandBusy] = useState(false)
  const [rewriteOpen, setRewriteOpen] = useState(false)
  const [rewriteGuidance, setRewriteGuidance] = useState('')
  const [rewriteBusy, setRewriteBusy] = useState(false)
  const [rewriteFeedback, setRewriteFeedback] = useState<string | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  const showActionBar = !isCreatorMode && sessions.tavern !== undefined

  const runQuickReply = async (qr: TavernQuickReply) => {
    setSlashFeedback(null)
    if (qr.message.trim().startsWith('/')) {
      try {
        const res = await tavernApi.executeSlash(qr.message, sessionId)
        setSlashFeedback(res.output || qr.label)
      } catch (error: unknown) {
        setSlashFeedback(error instanceof Error ? error.message : String(error))
      }
      return
    }
    const session = sessions.binding(sessionId)?.session
    if (session === undefined) return
    try {
      await session.prompt([{ type: 'text', text: qr.message }], 'queue')
    } catch (error: unknown) {
      // A refused prompt must say so; without this the click looked ignored.
      setSlashFeedback(error instanceof Error ? error.message : String(error))
    }
  }

  const generateCandidates = async () => {
    if (candBusy) return
    setCandBusy(true)
    setSlashFeedback(null)
    try {
      await tavernApi.generateCandidates(sessionId)
    } catch (error: unknown) {
      setSlashFeedback(error instanceof Error ? error.message : String(error))
    } finally {
      setCandBusy(false)
    }
  }

  const toggleRewrite = (): void => {
    setMoreOpen(false)
    setRewriteFeedback(null)
    setRewriteOpen((prev) => {
      if (!prev) setRewriteGuidance(lastDockRewriteGuidance.get(sessionId) ?? '')
      return !prev
    })
  }

  const confirmRewrite = async () => {
    if (rewriteBusy) return
    const tavern = sessions.tavern
    if (tavern === undefined) return
    const guidance = rewriteGuidance.trim()
    if (guidance !== '') lastDockRewriteGuidance.set(sessionId, guidance)
    else lastDockRewriteGuidance.delete(sessionId)
    setRewriteBusy(true)
    setRewriteFeedback(null)
    try {
      const mvu = await tavernApi.getMvu(sessionId)
      const floors = mvu.recentFloors ?? []
      let assistantFloor: (typeof floors)[number] | undefined
      for (let i = floors.length - 1; i >= 0; i -= 1) {
        const floorItem = floors[i]
        if (floorItem !== undefined && floorItem.role === 'assistant') {
          assistantFloor = floorItem
          break
        }
      }
      if (assistantFloor === undefined) {
        setRewriteFeedback(t('composerBar.noAssistantFloor'))
        return
      }
      const result = await tavern.regenerateSwipe({
        sessionId,
        targetSeq: assistantFloor.seq,
        ...(guidance !== '' ? { guidance } : {}),
      })
      if (!result.ok) {
        setRewriteFeedback(result.error.message)
        return
      }
      setRewriteOpen(false)
      setSlashFeedback(null)
    } catch (error: unknown) {
      setRewriteFeedback(error instanceof Error ? error.message : String(error))
    } finally {
      setRewriteBusy(false)
    }
  }

  const exportStory = async () => {
    if (exportBusy) return
    setMoreOpen(false)
    setExportBusy(true)
    setSlashFeedback(null)
    try {
      const { filename, markdown } = await tavernApi.exportStory(sessionId)
      const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.click()
      URL.revokeObjectURL(url)
    } catch (error: unknown) {
      setSlashFeedback(t('headerActions.exportFailed', { error: error instanceof Error ? error.message : String(error) }))
    } finally {
      setExportBusy(false)
    }
  }

  const hasDockContent = publishedHere.length > 0
    || (!isCreatorMode && items.length > 0)
    || slashFeedback !== null
  if (!hasDockContent && !showActionBar) return null

  return (
    <div className={dockCss.dockStrip}>
      {showActionBar && (
        <div className={dockCss.dockStrip} data-testid="tavern-composer-action-bar">
          <button
            type="button"
            className={`${css.dockPill} ${dockCss.dockPillAccent}`}
            disabled={candBusy}
            onClick={() => { void generateCandidates() }}
          >
            {t('composerBar.genCandidates')}
          </button>
          <button
            type="button"
            className={css.dockPill}
            disabled={rewriteBusy}
            aria-expanded={rewriteOpen}
            onClick={toggleRewrite}
          >
            {t('composerBar.regenBody')}
          </button>
          <button
            type="button"
            className={css.dockPill}
            aria-expanded={moreOpen}
            aria-haspopup="menu"
            onClick={() => { setMoreOpen(prev => !prev) }}
          >
            {t('composerBar.more')}
          </button>
          {moreOpen && (
            <div className={css.statusCallout} role="menu" style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                role="menuitem"
                className={css.dockPill}
                onClick={() => { setMoreOpen(false); openMvu(sessionId) }}
              >
                {t('headerActions.tavernStatus')}
              </button>
              <button
                type="button"
                role="menuitem"
                className={css.dockPill}
                disabled={exportBusy}
                onClick={() => { void exportStory() }}
              >
                {t('headerActions.exportStory')}
              </button>
            </div>
          )}
        </div>
      )}
      {publishedHere.map(sc => (
        <span key={sc.workspaceId} className={dockCss.dockPublishGroup}>
          {playScenario !== undefined && (
            <button
              type="button"
              className={`${css.dockPill} ${dockCss.dockPillAccent}`}
              onClick={() => { playScenario(sc.workspaceId) }}
            >
              {t('dock.playScenario', { name: sc.title })}
            </button>
          )}
          {editScenario !== undefined && (
            <button
              type="button"
              className={css.dockPill}
              onClick={() => { editScenario(sc.workspaceId, sc.title) }}
            >
              {t('dock.editScenario')}
            </button>
          )}
        </span>
      ))}
      {!isCreatorMode && items.map(qr => (
        <button
          key={qr.id}
          type="button"
          className={css.dockPill}
          onClick={() => { void runQuickReply(qr) }}
          title={qr.message}
        >
          {qr.label}
        </button>
      ))}
      {slashFeedback !== null && <span className={css.statusLine}>{slashFeedback}</span>}
      {showActionBar && rewriteOpen && (
        <div data-testid="composer-rewrite-card" className={dockCss.candidatesPanel}>
          <div className={dockCss.candidatesPanelHeader}>
            <span className={dockCss.candidatesPanelTitle}>{t('composerBar.rewriteTitle')}</span>
            <span className={css.statusLine}>{t('composerBar.rewriteHint')}</span>
          </div>
          <textarea
            className={css.textarea}
            value={rewriteGuidance}
            onChange={(e) => { setRewriteGuidance(e.target.value) }}
            aria-label={t('composerBar.rewritePlaceholder')}
            placeholder={t('composerBar.rewritePlaceholder')}
            disabled={rewriteBusy}
          />
          {rewriteFeedback !== null && <span className={css.errorLine} role="status">{rewriteFeedback}</span>}
          <div className={css.row}>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              disabled={rewriteBusy}
              onClick={() => { void confirmRewrite() }}
            >
              {t('composerBar.rewriteConfirm')}
            </button>
            <button
              type="button"
              className={css.btn}
              disabled={rewriteBusy}
              onClick={() => { setRewriteOpen(false); setRewriteFeedback(null) }}
            >
              {t('scenario.cancel')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
