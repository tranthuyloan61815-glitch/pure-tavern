import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernCardSummary, TavernGroupStrategy } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import extrasCss from './TavernMvuExtras.module.css'
import css from './tavern-ui.module.css'

/** Strategy options in the same order as the group director's validation list. */
const STRATEGIES: readonly TavernGroupStrategy[] = ['natural', 'round_robin', 'manual', 'random']

/** Localized label for each speaker strategy. */
function strategyLabel(
  strategy: TavernGroupStrategy,
  t: TranslateNS<typeof TAVERN_UI_NS>,
): string {
  switch (strategy) {
    case 'natural': return t('groupChat.strategyNatural')
    case 'round_robin': return t('groupChat.strategyRoundRobin')
    case 'manual': return t('groupChat.strategyManual')
    case 'random': return t('groupChat.strategyRandom')
  }
}

/** Toggle a card id in an ordered checklist. */
function toggleId(ids: readonly string[], cardId: string): string[] {
  return ids.includes(cardId) ? ids.filter(id => id !== cardId) : [...ids, cardId]
}

/**
 * Lazy collapsible multi-character group cast director for a session.
 *
 * @param props - Session id, disabled flag, and the Tavern UI translator.
 * @returns The collapsible group configuration section.
 */
export const TavernGroupChatSection = memo(function TavernGroupChatSection({
  sessionId, disabled, t,
}: {
  readonly sessionId: SessionId
  readonly disabled: boolean
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
}): ReactNode {
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [enabled, setEnabled] = useState(false)
  const [strategy, setStrategy] = useState<TavernGroupStrategy>('natural')
  const [memberCardIds, setMemberCardIds] = useState<readonly string[]>([])
  const [mutedCardIds, setMutedCardIds] = useState<readonly string[]>([])
  const [nextSpeakerCardId, setNextSpeakerCardId] = useState('')
  const [cards, setCards] = useState<readonly TavernCardSummary[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId

  useEffect(() => {
    setLoaded(false)
    setBusy(false)
    setEnabled(false)
    setStrategy('natural')
    setMemberCardIds([])
    setMutedCardIds([])
    setNextSpeakerCardId('')
    setCards([])
    setNotice(null)
    setError(null)
  }, [sessionId])

  const loadConfig = async (): Promise<void> => {
    const target = sessionId
    setBusy(true)
    setError(null)
    try {
      const [group, cardList] = await Promise.all([
        tavernApi.getGroupConfig(target),
        tavernApi.listCards(),
      ])
      if (sessionRef.current !== target) return
      setEnabled(group.enabled)
      setStrategy(group.strategy)
      setMemberCardIds(group.memberCardIds)
      setMutedCardIds(group.mutedCardIds)
      setNextSpeakerCardId(group.nextSpeakerCardId ?? '')
      setCards(cardList)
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
      const saved = await tavernApi.updateGroupConfig(target, {
        enabled,
        strategy,
        memberCardIds,
        mutedCardIds,
      })
      if (sessionRef.current !== target) return
      setEnabled(saved.enabled)
      setStrategy(saved.strategy)
      setMemberCardIds(saved.memberCardIds)
      setMutedCardIds(saved.mutedCardIds)
      setNotice(t('groupChat.saved'))
    } catch (err: unknown) {
      if (sessionRef.current !== target) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionRef.current === target) setBusy(false)
    }
  }

  const handleNextSpeaker = async (cardId: string): Promise<void> => {
    const target = sessionId
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await tavernApi.setNextGroupSpeaker(target, cardId || null)
      if (sessionRef.current !== target) return
      setNextSpeakerCardId(cardId)
    } catch (err: unknown) {
      if (sessionRef.current !== target) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionRef.current === target) setBusy(false)
    }
  }

  const toggleMember = (cardId: string): void => {
    setNotice(null)
    setMemberCardIds(prev => toggleId(prev, cardId))
    if (nextSpeakerCardId === cardId) setNextSpeakerCardId('')
  }

  const toggleMuted = (cardId: string): void => {
    setNotice(null)
    setMutedCardIds(prev => toggleId(prev, cardId))
    if (nextSpeakerCardId === cardId) setNextSpeakerCardId('')
  }

  const activeMembers = cards.filter(card =>
    memberCardIds.includes(card.cardId) && !mutedCardIds.includes(card.cardId))
  const effectiveNextSpeaker = activeMembers.some(card => card.cardId === nextSpeakerCardId)
    ? nextSpeakerCardId
    : ''

  return (
    <details
      className={css.detailsDisclosure}
      data-testid="mvu-group-chat-fold"
      onToggle={(e) => {
        if (e.currentTarget.open && !loaded && !busy) {
          void loadConfig()
        }
      }}
    >
      <summary className={css.detailsSummary}>{t('groupChat.title')}</summary>
      <div className={extrasCss.foldBody}>
        {loaded && (
          <>
            <label className={css.toggleRow}>
              <input
                type="checkbox"
                checked={enabled}
                disabled={disabled || busy}
                onChange={(e) => { setEnabled(e.target.checked); setNotice(null) }}
              />
              <span>{t('groupChat.enabled')}</span>
            </label>

            <label className={css.controlRow}>
              <span className={css.controlLabel}>{t('groupChat.strategyLabel')}</span>
              <select
                className={`${css.select} ${css.controlSelect}`}
                value={strategy}
                disabled={disabled || busy}
                onChange={(e) => { setStrategy(e.target.value as TavernGroupStrategy); setNotice(null) }}
              >
                {STRATEGIES.map(option => (
                  <option key={option} value={option}>{strategyLabel(option, t)}</option>
                ))}
              </select>
            </label>

            <div className={css.sectionTitle}>{t('groupChat.membersLabel')}</div>
            {cards.length < 2 && <div className={extrasCss.statusNote}>{t('groupChat.emptyCards')}</div>}
            <div className={css.cardGrid}>
              {cards.map((card) => {
                const isMember = memberCardIds.includes(card.cardId)
                const isMuted = mutedCardIds.includes(card.cardId)
                return (
                  <div key={card.cardId} className={extrasCss.itemCard} data-group-card-id={card.cardId}>
                    <div className={extrasCss.itemHead}>
                      <label className={css.toggleRow}>
                        <input
                          type="checkbox"
                          checked={isMember}
                          disabled={disabled || busy}
                          onChange={() => { toggleMember(card.cardId) }}
                        />
                        <span>{card.name}</span>
                      </label>
                      <label className={css.toggleRow}>
                        <input
                          type="checkbox"
                          aria-label={`${t('groupChat.muted')} · ${card.name}`}
                          checked={isMuted}
                          disabled={disabled || busy}
                          onChange={() => { toggleMuted(card.cardId) }}
                        />
                        <span>{t('groupChat.muted')}</span>
                      </label>
                    </div>
                  </div>
                )
              })}
            </div>

            <label className={css.controlRow}>
              <span className={css.controlLabel}>{t('groupChat.nextSpeakerLabel')}</span>
              <select
                className={`${css.select} ${css.controlSelect}`}
                value={effectiveNextSpeaker}
                disabled={disabled || busy}
                onChange={(e) => { void handleNextSpeaker(e.target.value) }}
              >
                <option value="">{t('groupChat.nextSpeakerAuto')}</option>
                {activeMembers.map(card => (
                  <option key={card.cardId} value={card.cardId}>{card.name}</option>
                ))}
              </select>
            </label>

            <div className={extrasCss.row}>
              <button
                type="button"
                className={`${css.btn} ${css.btnPrimary}`}
                disabled={disabled || busy}
                onClick={() => { void handleSave() }}
              >
                {t('groupChat.saveBtn')}
              </button>
              {notice !== null && <span className={extrasCss.statusNote}>{notice}</span>}
            </div>
          </>
        )}
        {error !== null && <div className={extrasCss.errorNote} role="alert">{error}</div>}
      </div>
    </details>
  )
})
