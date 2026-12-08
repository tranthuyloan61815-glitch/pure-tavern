import { useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { stripTavernPreviewMarkup, type TavernCardSummary } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { parseClassicChatClientText, tavernApi, tavernCardAvatarUrl } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'

export interface CardsTabProps {
  readonly sessionId: SessionId
  readonly sessions: { readonly tavern?: ISessions['tavern'] | undefined }
  readonly cards: readonly TavernCardSummary[]
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
}

/** 角色卡图库、PNG/JSON/CHARX 导入、经典聊天导出导入与会话绑定页签。 */
export function CardsTab({
  sessionId, sessions, cards, t, onReload, onStatus, onError,
}: CardsTabProps): ReactNode {
  const cardInputRef = useRef<HTMLInputElement | null>(null)
  const chatInputRef = useRef<HTMLInputElement | null>(null)
  const [busy, setBusy] = useState(false)

  const handleCardFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    setBusy(true)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const card = await tavernApi.importCardBinary(bytes, file.name)
      onStatus(t('studio.cardImported', { name: card.name, count: String(card.greetings.length) }))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleClassicChatFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    const api = sessions.tavern
    if (api === undefined) return
    setBusy(true)
    try {
      const text = await file.text()
      const fmt = file.name.toLowerCase().endsWith('.json') ? 'json' : 'jsonl'
      const messages = parseClassicChatClientText(text, fmt)
      if (messages.length === 0) throw new Error(t('studio.chatEmpty'))
      const res = await api.importClassicChat({
        sessionId,
        format: fmt,
        messages,
      })
      if (!res.ok) throw new Error(res.error.message)
      onStatus(t('studio.chatImported', { count: String(res.value.importedCount) }))
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const bindCard = async (card: TavernCardSummary) => {
    const api = sessions.tavern
    if (api === undefined) return
    setBusy(true)
    try {
      const full = await tavernApi.getCard(card.cardId)
      const res = await api.bindCard({
        sessionId,
        cardId: full.cardId,
        cardName: full.name,
        cardRevisionId: full.cardRevisionId,
        greetings: full.greetings,
        rebindGreeting: true,
      })
      if (!res.ok) throw new Error(res.error.message)
      onStatus(t('cards.boundSuccess'))
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const deleteCard = async (cardId: string) => {
    setBusy(true)
    try {
      await tavernApi.deleteCard(cardId)
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className={css.section}>
        <div className={css.row}>
          <input
            ref={cardInputRef}
            type="file"
            accept=".png,.json,.charx,application/json,image/png"
            className={css.hiddenInput}
            onChange={(e) => { void handleCardFiles(e) }}
          />
          <input
            ref={chatInputRef}
            type="file"
            accept=".jsonl,.json"
            className={css.hiddenInput}
            onChange={(e) => { void handleClassicChatFile(e) }}
          />
          <button
            type="button"
            className={`${css.btn} ${css.btnPrimary}`}
            disabled={busy}
            onClick={() => { cardInputRef.current?.click() }}
          >
            {t('cards.importTitle')}
          </button>
          <button
            type="button"
            className={css.btn}
            disabled={busy}
            onClick={() => { chatInputRef.current?.click() }}
          >
            {t('cards.importClassic')}
          </button>
        </div>
      </div>

      <div className={css.cardGrid}>
        {cards.length === 0
          ? <div className={css.statusLine}>{t('cards.empty')}</div>
          : cards.map(card => (
            <div key={card.cardId} className={css.cardRow}>
              {card.hasAvatar && (
                <img src={tavernCardAvatarUrl(card.cardId)} alt={card.name} className={css.avatar} />
              )}
              <div className={css.cardInfo}>
                <div className={css.cardName}>{card.name}</div>
                <div className={css.cardPreview}>
                  {stripTavernPreviewMarkup(card.firstGreetingPreview)
                    || card.creator
                    || t('cards.greetingsCount', { count: card.greetingCount })}
                </div>
              </div>
              <button
                type="button"
                className={`${css.btn} ${css.btnPrimary}`}
                disabled={busy}
                onClick={() => { void bindCard(card) }}
              >
                {t('cards.bindSession')}
              </button>
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                title={card.baselineKind === 'backfilled' ? t('cards.restoreBackfilledHint') : undefined}
                onClick={() => {
                  setBusy(true)
                  void tavernApi.restoreCard(card.cardId)
                    .then(() => { onStatus(t('cards.restoredSuccess')); return onReload() })
                    .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
                    .finally(() => { setBusy(false) })
                }}
              >
                {card.baselineKind === 'backfilled'
                  ? t('cards.restoreBackfilled')
                  : t('cards.restoreOriginal')}
              </button>
              <button
                type="button"
                className={`${css.btn} ${css.btnDanger}`}
                disabled={busy}
                onClick={() => { void deleteCard(card.cardId) }}
              >
                {t('cards.delete')}
              </button>
            </div>
          ))}
      </div>
    </>
  )
}
