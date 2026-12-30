import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsHooks, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  stripTavernPreviewMarkup,
  type TavernCardRecord,
  type TavernCardSummary,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { renderTavernDisplayTemplate } from '@deepseek-ai/dsh-tavern-domain-engine/st-template'
import { tavernApi, tavernCardAvatarUrl } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import qsCss from './TavernQuickStartModal.module.css'
import css from './tavern-ui.module.css'

export interface TavernQuickStartTarget {
  readonly sessionId: SessionId
}

export interface TavernQuickStartModalProps {
  readonly open: boolean
  readonly sessionId: SessionId
  readonly sessions: { readonly tavern?: ISessions['tavern'] | undefined }
  readonly cards: readonly TavernCardSummary[]
  readonly t: PropsLocale<typeof TAVERN_UI_NS>['t']
  readonly onClose: () => void
  readonly onCardsChanged?: (() => Promise<void> | void) | undefined
}

/** 开局选卡、切换多开场白与设置玩家称呼的一体化弹窗。 */
export function TavernQuickStartModal({
  open,
  sessionId,
  sessions,
  cards,
  t,
  onClose,
  onCardsChanged,
}: TavernQuickStartModalProps): ReactNode {
  const fileRef = useRef<HTMLInputElement | null>(null)
  const [selectedCardId, setSelectedCardId] = useState<string>('')
  const [fullCard, setFullCard] = useState<TavernCardRecord | null>(null)
  const [greetingIndex, setGreetingIndex] = useState(0)
  const [userName, setUserName] = useState(() => t('status.defaultPlayerName'))
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setErrorText(null)
    if (!selectedCardId && cards.length > 0 && cards[0] !== undefined) {
      setSelectedCardId(cards[0].cardId)
    }
  }, [open, cards, selectedCardId])

  useEffect(() => {
    setFullCard(null)
    setGreetingIndex(0)
    if (!open || !selectedCardId) return
    let cancelled = false
    void tavernApi.getCard(selectedCardId)
      .then((card) => {
        if (cancelled) return
        setFullCard(card)
      })
      .catch((error: unknown) => {
        if (!cancelled) setErrorText(error instanceof Error ? error.message : String(error))
      })
    return () => { cancelled = true }
  }, [open, selectedCardId])

  const handleImportCard = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    setBusy(true)
    setErrorText(null)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const imported = await tavernApi.importCardBinary(bytes, file.name)
      await onCardsChanged?.()
      setSelectedCardId(imported.cardId)
      setFullCard(imported)
      setGreetingIndex(0)
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const activeCard = fullCard !== null && fullCard.cardId === selectedCardId ? fullCard : null

  const handleStart = async () => {
    const api = sessions.tavern
    // The button that calls this is disabled on the same condition, and React
    // does not dispatch a click to a disabled button.
    /* v8 ignore next -- the trigger button disables when this guard would return */
    if (api === undefined || activeCard === null) return
    setBusy(true)
    setErrorText(null)
    try {
      const res = await api.bindCard({
        sessionId,
        cardId: activeCard.cardId,
        cardName: activeCard.name,
        cardRevisionId: activeCard.cardRevisionId,
        greetings: activeCard.greetings,
        initialGreetingIndex: greetingIndex,
        ...(userName.trim() ? { userName: userName.trim() } : {}),
        rebindGreeting: true,
      })
      if (!res.ok) throw new Error(res.error.message)
      onClose()
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const greetings = activeCard?.greetings ?? []
  const clampedGreetingIdx = greetings.length === 0 ? 0 : Math.min(greetingIndex, greetings.length - 1)
  const rawPreviewGreeting = greetings[clampedGreetingIdx] ?? ''
  const previewGreeting = activeCard === null
    ? ''
    : stripTavernPreviewMarkup(renderTavernDisplayTemplate(rawPreviewGreeting, {
      charName: activeCard.name,
      userName: userName.trim() || t('status.defaultPlayerName'),
    }))

  const modalFooter = (
    <div className={css.row} style={{ justifyContent: 'flex-end', width: '100%' }}>
      <Button type="button" onClick={onClose} disabled={busy}>{t('scenario.cancel')}</Button>
      <Button
        type="button"
        variant="primary"
        disabled={busy || activeCard === null || sessions.tavern === undefined}
        onClick={() => { void handleStart() }}
      >
        {t('quickstart.startPlay')}
      </Button>
    </div>
  )

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('quickstart.title')}
      closeLabel={t('scenario.cancel')}
      // A CSS module import is a proxy that answers a hashed name for every
      // property, so neither class can be absent.
      /* v8 ignore next -- a CSS module proxy answers every property */
      {...(css.quickStartModal !== undefined ? { className: css.quickStartModal } : {})}
      /* v8 ignore next -- a CSS module proxy answers every property */
      {...(css.quickStartModalContent !== undefined ? { contentClassName: css.quickStartModalContent } : {})}
      footer={modalFooter}
    >
      <div className={css.quickStartLayout}>
        <div className={css.quickStartHeader}>
          <input
            ref={fileRef}
            type="file"
            accept=".png,.json,.charx,application/json,image/png"
            className={css.hiddenInput}
            onChange={(e) => { void handleImportCard(e) }}
          />
          <Button type="button" onClick={() => { fileRef.current?.click() }} disabled={busy}>
            {t('quickstart.importCard')}
          </Button>
          <label className={css.quickStartNameLabel}>
            <span>{t('quickstart.playerName')}</span>
            <input
              type="text"
              className={`${css.input} ${css.quickStartNameInput}`}
              value={userName}
              onChange={(e) => { setUserName(e.target.value) }}
              aria-label={t('quickstart.playerNamePlaceholder')}
              placeholder={t('quickstart.playerNamePlaceholder')}
              disabled={busy}
            />
          </label>
        </div>

        {cards.length === 0
          ? <div className={css.statusLine}>{t('quickstart.emptyCards')}</div>
          : (
            <div className={css.quickStartBody}>
              <div className={qsCss.quickStartList}>
                {cards.map(card => (
                  <button
                    key={card.cardId}
                    type="button"
                    className={css.quickStartCardItem}
                    data-active={selectedCardId === card.cardId}
                    aria-pressed={selectedCardId === card.cardId}
                    onClick={() => { setSelectedCardId(card.cardId) }}
                  >
                    {card.hasAvatar ? (
                      <img src={tavernCardAvatarUrl(card.cardId)} alt={card.name} className={css.avatar} />
                    ) : (
                      <span className={css.avatarFallback} aria-hidden="true">
                        {card.name.trim().slice(0, 1).toUpperCase() || '?'}
                      </span>
                    )}
                    <div className={css.cardInfo}>
                      <div className={css.cardName}>{card.name}</div>
                      <div className={css.cardPreview}>
                        {card.creator || t('cards.greetingsCount', { count: card.greetingCount })}
                      </div>
                    </div>
                  </button>
                ))}
              </div>

              <div className={css.quickStartPreview}>
                {activeCard !== null && (
                  <>
                    <div className={css.fieldHeaderRow}>
                      <strong className={css.quickStartCardTitle}>{activeCard.name}</strong>
                      {greetings.length > 0 && (
                        <div className={css.row}>
                          <button
                            type="button"
                            className={css.btn}
                            disabled={clampedGreetingIdx <= 0}
                            aria-label={t('quickstart.prevGreeting')}
                            onClick={() => { setGreetingIndex(i => Math.max(0, i - 1)) }}
                          >
                            ‹
                          </button>
                          <span className={css.fieldLabel}>
                            {t('quickstart.greetingLabel', {
                              index: clampedGreetingIdx + 1,
                              total: greetings.length,
                            })}
                          </span>
                          <button
                            type="button"
                            className={css.btn}
                            disabled={clampedGreetingIdx + 1 >= greetings.length}
                            aria-label={t('quickstart.nextGreeting')}
                            onClick={() => { setGreetingIndex(i => Math.min(greetings.length - 1, i + 1)) }}
                          >
                            ›
                          </button>
                        </div>
                      )}
                    </div>
                    <div className={css.quickStartGreetingBox}>
                      {previewGreeting || t('quickstart.noGreeting')}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

        {errorText !== null && <div className={css.errorLine}>{errorText}</div>}
      </div>
    </Modal>
  )
}

export interface TavernQuickStartOverlayInjected {
  readonly hooks: {
    readonly target: HostObservable<TavernQuickStartTarget | null>
    readonly cards: HostObservable<readonly TavernCardSummary[]>
  }
  readonly sessions: { readonly tavern?: ISessions['tavern'] | undefined }
  readonly onClose: () => void
  readonly onCardsChanged: () => Promise<void>
}

/** 挂载在 `shell.overlay` 的开局选卡弹窗容器。 */
export function TavernQuickStartOverlay({
  useTarget,
  useCards,
  sessions,
  onClose,
  onCardsChanged,
  t,
}: PropsHooks<TavernQuickStartOverlayInjected['hooks']>
  & Omit<TavernQuickStartOverlayInjected, 'hooks'>
  & PropsLocale<typeof TAVERN_UI_NS>): ReactNode {
  const target = useTarget(value => value)
  const cards = useCards(value => value)
  if (target === null) return null
  return (
    <TavernQuickStartModal
      open
      sessionId={target.sessionId}
      sessions={sessions}
      cards={cards}
      t={t}
      onClose={onClose}
      onCardsChanged={onCardsChanged}
    />
  )
}
