import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernBookmark, TavernContextBudget } from '@deepseek-ai/dsh-tavern-asset-library/types'
import type { TavernMvuTimelineEntry } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import extrasCss from './TavernMvuExtras.module.css'
import css from './tavern-ui.module.css'

type TavernTranslate = TranslateNS<typeof TAVERN_UI_NS>

/** Lazy collapsible MVU variable snapshot timeline with two-step revert. */
export const TavernMvuTimelineSection = memo(function TavernMvuTimelineSection({
  sessionId,
  disabled,
  onReverted,
  t,
}: {
  readonly sessionId: SessionId
  readonly disabled: boolean
  readonly onReverted: () => Promise<void> | void
  readonly t: TavernTranslate
}): ReactNode {
  const [entries, setEntries] = useState<readonly TavernMvuTimelineEntry[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmSeq, setConfirmSeq] = useState<number | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId

  useEffect(() => {
    setEntries([])
    setLoaded(false)
    setConfirmSeq(null)
    setNotice(null)
    setError(null)
  }, [sessionId])

  const loadTimeline = async (): Promise<void> => {
    const target = sessionId
    setBusy(true)
    setError(null)
    try {
      const list = await tavernApi.getMvuTimeline(target)
      if (sessionRef.current !== target) return
      setEntries(Array.isArray(list) ? list : [])
      setLoaded(true)
    } catch (err: unknown) {
      if (sessionRef.current !== target) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionRef.current === target) setBusy(false)
    }
  }

  const handleRevert = async (seq: number): Promise<void> => {
    const target = sessionId
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await tavernApi.revertMvuSnapshot(target, seq)
      if (sessionRef.current !== target) return
      setConfirmSeq(null)
      setNotice(t('mvuTimeline.reverted', { seq: String(seq) }))
      await onReverted()
      await loadTimeline()
    } catch (err: unknown) {
      if (sessionRef.current !== target) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionRef.current === target) setBusy(false)
    }
  }

  return (
    <details
      className={css.detailsDisclosure}
      data-testid="mvu-timeline-fold"
      onToggle={(e) => {
        if (e.currentTarget.open && !loaded && !busy) {
          void loadTimeline()
        }
      }}
    >
      <summary className={css.detailsSummary}>{t('mvuTimeline.title')}</summary>
      <div className={extrasCss.foldBody}>
        <div className={extrasCss.row}>
          <button type="button" className={css.btn} disabled={disabled || busy} onClick={() => { void loadTimeline() }}>
            {t('mvu.refresh')}
          </button>
          {notice !== null && <span className={extrasCss.statusNote}>{notice}</span>}
        </div>
        {error !== null && <div className={extrasCss.errorNote} role="alert">{error}</div>}
        {loaded && entries.length === 0 && (
          <div className={extrasCss.statusNote}>{t('mvuTimeline.empty')}</div>
        )}
        {[...entries].reverse().map(entry => (
          <div key={entry.seq} className={extrasCss.itemCard} data-mvu-timeline-seq={entry.seq}>
            <div className={extrasCss.itemHead}>
              <span>{t('mvuTimeline.floorLabel', { floor: String(entry.floorNo), seq: String(entry.seq) })}</span>
              {confirmSeq === entry.seq
                ? (
                  <div className={extrasCss.row}>
                    <button
                      type="button"
                      className={`${css.btn} ${css.btnDanger}`}
                      disabled={disabled || busy}
                      onClick={() => { void handleRevert(entry.seq) }}
                    >
                      {t('mvuTimeline.confirmRevert')}
                    </button>
                    <button
                      type="button"
                      className={css.btn}
                      disabled={busy}
                      onClick={() => { setConfirmSeq(null) }}
                    >
                      {t('scenario.cancel')}
                    </button>
                  </div>
                )
                : (
                  <button
                    type="button"
                    className={css.btn}
                    disabled={disabled || busy}
                    onClick={() => { setConfirmSeq(entry.seq) }}
                  >
                    {t('mvuTimeline.revertBtn')}
                  </button>
                )}
            </div>
            {entry.summary !== '' && <div className={extrasCss.itemSummary}>{entry.summary}</div>}
          </div>
        ))}
      </div>
    </details>
  )
})

/** Lazy collapsible named story bookmarks manager bound to the active session. */
export const TavernBookmarksSection = memo(function TavernBookmarksSection({
  sessionId,
  latestFloorNo,
  latestTargetSeq,
  mvuSummary,
  disabled,
  onForkAtSeq,
  t,
}: {
  readonly sessionId: SessionId
  readonly latestFloorNo: number
  readonly latestTargetSeq: number
  readonly mvuSummary?: string | undefined
  readonly disabled: boolean
  readonly onForkAtSeq?: ((atSeq: number) => Promise<void>) | undefined
  readonly t: TavernTranslate
}): ReactNode {
  const [items, setItems] = useState<readonly TavernBookmark[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState('')
  const [note, setNote] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
  }, [])

  useEffect(() => {
    setItems([])
    setLoaded(false)
    setName('')
    setNote('')
    setNotice(null)
    setError(null)
  }, [sessionId])

  const loadBookmarks = async (): Promise<void> => {
    const target = sessionId
    setBusy(true)
    setError(null)
    try {
      const list = await tavernApi.listBookmarks(target)
      if (sessionRef.current !== target) return
      setItems(Array.isArray(list) ? list : [])
      setLoaded(true)
    } catch (err: unknown) {
      if (sessionRef.current !== target) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionRef.current === target) setBusy(false)
    }
  }

  const handleSave = async (): Promise<void> => {
    const trimmed = name.trim()
    if (trimmed === '') return
    const target = sessionId
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await tavernApi.upsertBookmark(target, {
        name: trimmed,
        ...(note.trim() !== '' ? { note: note.trim() } : {}),
        floorNo: Math.max(1, latestFloorNo),
        targetSeq: Math.max(0, latestTargetSeq),
        ...(mvuSummary !== undefined && mvuSummary !== '' ? { mvuSummary } : {}),
      })
      if (sessionRef.current !== target) return
      setName('')
      setNote('')
      setNotice(t('bookmarks.saved'))
      await loadBookmarks()
    } catch (err: unknown) {
      if (sessionRef.current !== target) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionRef.current === target) setBusy(false)
    }
  }

  const handleDelete = async (bookmarkId: string): Promise<void> => {
    const target = sessionId
    setBusy(true)
    setError(null)
    try {
      await tavernApi.deleteBookmark(target, bookmarkId)
      if (sessionRef.current !== target) return
      setItems(prev => prev.filter(item => item.id !== bookmarkId))
    } catch (err: unknown) {
      if (sessionRef.current !== target) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionRef.current === target) setBusy(false)
    }
  }

  const handleJump = (targetSeq: number): void => {
    const el = document.querySelector(`[data-tavern-floor-body-seq="${String(targetSeq)}"]`)
      ?? document.querySelector(`[data-tavern-floor-seq="${String(targetSeq)}"]`)
    if (el === null) {
      setNotice(t('bookmarks.floorNotVisible'))
      return
    }
    const prefersReducedMotion = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth', block: 'center' })
    el.setAttribute('data-tavern-floor-flash', 'true')
    if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null
      el.removeAttribute('data-tavern-floor-flash')
    }, 1200)
  }

  const handleFork = async (targetSeq: number): Promise<void> => {
    if (onForkAtSeq === undefined) return
    const target = sessionId
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await onForkAtSeq(targetSeq)
      if (sessionRef.current !== target) return
      setNotice(t('bookmarks.forked'))
    } catch (err: unknown) {
      if (sessionRef.current !== target) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionRef.current === target) setBusy(false)
    }
  }

  return (
    <details
      className={css.detailsDisclosure}
      data-testid="mvu-bookmarks-fold"
      onToggle={(e) => {
        if (e.currentTarget.open && !loaded && !busy) {
          void loadBookmarks()
        }
      }}
    >
      <summary className={css.detailsSummary}>
        {items.length > 0 ? `${t('bookmarks.title')} (${String(items.length)})` : t('bookmarks.title')}
      </summary>
      <div className={extrasCss.foldBody}>
        <div className={extrasCss.row}>
          <input
            type="text"
            className={`${css.input} ${extrasCss.grow}`}
            value={name}
            onChange={(e) => { setName(e.target.value) }}
            aria-label={t('bookmarks.namePlaceholder')}
            placeholder={t('bookmarks.namePlaceholder')}
          />
          <button
            type="button"
            className={`${css.btn} ${css.btnPrimary}`}
            disabled={disabled || busy || name.trim() === ''}
            onClick={() => { void handleSave() }}
          >
            {t('bookmarks.addBtn')}
          </button>
        </div>
        <input
          type="text"
          className={css.input}
          value={note}
          onChange={(e) => { setNote(e.target.value) }}
          aria-label={t('bookmarks.notePlaceholder')}
          placeholder={t('bookmarks.notePlaceholder')}
        />
        {notice !== null && <div className={extrasCss.statusNote}>{notice}</div>}
        {error !== null && <div className={extrasCss.errorNote} role="alert">{error}</div>}
        {loaded && items.length === 0 && (
          <div className={extrasCss.statusNote}>{t('bookmarks.empty')}</div>
        )}
        {items.map(item => (
          <div key={item.id} className={extrasCss.itemCard} data-bookmark-id={item.id}>
            <div className={extrasCss.itemHead}>
              <span>{item.name}</span>
              <button
                type="button"
                className={`${css.btn} ${css.btnDanger}`}
                aria-label={t('status.remove')}
                disabled={disabled || busy}
                onClick={() => { void handleDelete(item.id) }}
              >
                {t('common.removeGlyph')}
              </button>
            </div>
            <div className={extrasCss.itemMeta}>
              {t('mvuTimeline.floorLabel', { floor: String(item.floorNo), seq: String(item.targetSeq) })}
            </div>
            {item.note !== '' && <div className={extrasCss.itemSummary}>{item.note}</div>}
            {item.mvuSummary !== undefined && item.mvuSummary !== '' && (
              <div className={extrasCss.itemMeta}>{item.mvuSummary}</div>
            )}
            <div className={extrasCss.row}>
              <button
                type="button"
                className={css.btn}
                disabled={disabled || busy}
                onClick={() => { handleJump(item.targetSeq) }}
              >
                {t('bookmarks.jumpBtn')}
              </button>
              {onForkAtSeq !== undefined && (
                <button
                  type="button"
                  className={css.btn}
                  disabled={disabled || busy}
                  onClick={() => { void handleFork(item.targetSeq) }}
                >
                  {t('bookmarks.forkBtn')}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </details>
  )
})

/** Lazy collapsible context token budget & BM25 floor auto-recall settings. */
export const TavernBudgetRecallSection = memo(function TavernBudgetRecallSection({
  sessionId,
  disabled,
  t,
}: {
  readonly sessionId: SessionId
  readonly disabled: boolean
  readonly t: TavernTranslate
}): ReactNode {
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [maxTokens, setMaxTokens] = useState(0)
  const [reserveTokens, setReserveTokens] = useState(1024)
  const [trimStrategy, setTrimStrategy] = useState<TavernContextBudget['trimStrategy']>('keep_greeting_and_tail')
  const [autoRecall, setAutoRecall] = useState(false)
  const [topK, setTopK] = useState(3)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId

  useEffect(() => {
    setLoaded(false)
    setNotice(null)
    setError(null)
  }, [sessionId])

  const loadConfig = async (): Promise<void> => {
    const target = sessionId
    setBusy(true)
    setError(null)
    try {
      const [budget, recall] = await Promise.all([
        tavernApi.getContextBudget(target),
        tavernApi.getAutoRecall(target),
      ])
      if (sessionRef.current !== target) return
      setMaxTokens(budget.maxContextTokens)
      setReserveTokens(budget.reserveResponseTokens)
      setTrimStrategy(budget.trimStrategy)
      setAutoRecall(recall.autoRecallRelevantFloors)
      setTopK(recall.autoRecallTopK)
      setLoaded(true)
    } catch (err: unknown) {
      if (sessionRef.current !== target) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionRef.current === target) setBusy(false)
    }
  }

  const handleSave = async (): Promise<void> => {
    const target = sessionId
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const [savedBudget, savedRecall] = await Promise.all([
        tavernApi.updateContextBudget(target, {
          maxContextTokens: Math.max(0, Math.floor(maxTokens)),
          reserveResponseTokens: Math.max(64, Math.floor(reserveTokens)),
          trimStrategy,
        }),
        tavernApi.updateAutoRecall(target, {
          autoRecallRelevantFloors: autoRecall,
          autoRecallTopK: Math.min(10, Math.max(1, Math.floor(topK))),
        }),
      ])
      if (sessionRef.current !== target) return
      setMaxTokens(savedBudget.maxContextTokens)
      setReserveTokens(savedBudget.reserveResponseTokens)
      setTrimStrategy(savedBudget.trimStrategy)
      setAutoRecall(savedRecall.autoRecallRelevantFloors)
      setTopK(savedRecall.autoRecallTopK)
      setNotice(t('budget.saved'))
    } catch (err: unknown) {
      if (sessionRef.current !== target) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionRef.current === target) setBusy(false)
    }
  }

  return (
    <details
      className={css.detailsDisclosure}
      data-testid="mvu-budget-recall-fold"
      onToggle={(e) => {
        if (e.currentTarget.open && !loaded && !busy) {
          void loadConfig()
        }
      }}
    >
      <summary className={css.detailsSummary}>{t('budget.title')}</summary>
      <div className={extrasCss.foldBody}>
        <label className={css.controlRow}>
          <span className={css.controlLabel}>{t('budget.maxTokens')}</span>
          <input
            type="number"
            min={0}
            step={1024}
            className={`${css.input} ${extrasCss.numberInput}`}
            value={maxTokens}
            onChange={(e) => { setMaxTokens(Number(e.target.value) || 0) }}
          />
        </label>
        <label className={css.controlRow}>
          <span className={css.controlLabel}>{t('budget.reserveTokens')}</span>
          <input
            type="number"
            min={64}
            step={256}
            className={`${css.input} ${extrasCss.numberInput}`}
            value={reserveTokens}
            onChange={(e) => { setReserveTokens(Number(e.target.value) || 1024) }}
          />
        </label>
        <label className={css.controlRow}>
          <span className={css.controlLabel}>{t('budget.trimStrategy')}</span>
          <select
            className={`${css.select} ${css.controlSelect}`}
            value={trimStrategy}
            onChange={(e) => { setTrimStrategy(e.target.value as TavernContextBudget['trimStrategy']) }}
          >
            <option value="keep_greeting_and_tail">{t('budget.trimKeepGreeting')}</option>
            <option value="oldest_first">{t('budget.trimOldest')}</option>
          </select>
        </label>
        <label className={css.toggleRow}>
          <input
            type="checkbox"
            checked={autoRecall}
            onChange={(e) => { setAutoRecall(e.target.checked) }}
          />
          <span>{t('budget.autoRecall')}</span>
        </label>
        <label className={css.controlRow}>
          <span className={css.controlLabel}>{t('budget.autoRecallTopK')}</span>
          <input
            type="number"
            min={1}
            max={10}
            className={`${css.input} ${extrasCss.numberInput}`}
            value={topK}
            disabled={!autoRecall}
            onChange={(e) => { setTopK(Number(e.target.value) || 3) }}
          />
        </label>
        <div className={extrasCss.row}>
          <button
            type="button"
            className={`${css.btn} ${css.btnPrimary}`}
            disabled={disabled || busy}
            onClick={() => { void handleSave() }}
          >
            {t('budget.saveBtn')}
          </button>
          {notice !== null && <span className={extrasCss.statusNote}>{notice}</span>}
        </div>
        {error !== null && <div className={extrasCss.errorNote} role="alert">{error}</div>}
      </div>
    </details>
  )
})
