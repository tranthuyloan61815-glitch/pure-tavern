import { useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { stripTavernPreviewMarkup, type TavernCardRecord, type TavernCardSummary } from '@deepseek-ai/dsh-tavern-asset-library/types'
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

/** The card fields the inline editor holds. */
interface CardForm {
  readonly name: string
  readonly creator: string
  readonly tags: string
  readonly greetings: readonly string[]
  readonly description: string
  readonly personality: string
  readonly scenario: string
  readonly systemPrompt: string
  readonly postHistory: string
  readonly mesExample: string
  readonly creatorNotes: string
}

/** Fill the inline card editor from a stored card. */
function cardToForm(card: TavernCardRecord): CardForm {
  return {
    name: card.name,
    creator: card.creator,
    tags: card.tags.join(', '),
    greetings: [...card.greetings],
    description: card.data.description,
    personality: card.data.personality,
    scenario: card.data.scenario,
    systemPrompt: card.data.system_prompt,
    postHistory: card.data.post_history_instructions,
    mesExample: card.data.mes_example,
    creatorNotes: card.data.creator_notes,
  }
}

/** 角色卡图库、PNG/JSON/CHARX 导入、经典聊天导出导入与会话绑定页签。 */
export function CardsTab({
  sessionId, sessions, cards, t, onReload, onStatus, onError,
}: CardsTabProps): ReactNode {
  const cardInputRef = useRef<HTMLInputElement | null>(null)
  const chatInputRef = useRef<HTMLInputElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [editingCard, setEditingCard] = useState<TavernCardRecord | null>(null)
  const [cardForm, setCardForm] = useState<CardForm | null>(null)

  const setCardField = <K extends keyof CardForm>(field: K, value: CardForm[K]) => {
    /* v8 ignore next -- the inputs unmount when the form closes, so prev is never null */
    setCardForm(prev => (prev === null ? prev : { ...prev, [field]: value }))
  }

  const startEditCard = async (cardId: string) => {
    setBusy(true)
    try {
      const full = await tavernApi.getCard(cardId)
      setEditingCard(full)
      setCardForm(cardToForm(full))
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const cancelEditCard = () => {
    setEditingCard(null)
    setCardForm(null)
  }

  const saveCard = async (editingCard: TavernCardRecord, cardForm: CardForm) => {
    const greetings = cardForm.greetings.filter(g => g.trim() !== '')
    if (greetings.length === 0) {
      onError(t('cards.noGreetings'))
      return
    }
    setBusy(true)
    try {
      await tavernApi.updateCard(editingCard.cardId, {
        name: cardForm.name,
        creator: cardForm.creator,
        tags: cardForm.tags.split(',').map(s => s.trim()).filter(Boolean),
        greetings,
        description: cardForm.description,
        personality: cardForm.personality,
        scenario: cardForm.scenario,
        system_prompt: cardForm.systemPrompt,
        post_history_instructions: cardForm.postHistory,
        mes_example: cardForm.mesExample,
        creator_notes: cardForm.creatorNotes,
      })
      cancelEditCard()
      onStatus(t('cards.saved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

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
      const messages = parseClassicChatClientText(text)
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
      {editingCard !== null && cardForm !== null && (
        <div className={css.section}>
          <div className={css.sectionTitle}>{t('cards.edit')}</div>
          <input type="text" className={css.input} value={cardForm.name} onChange={(e) => { setCardField('name', e.target.value) }} aria-label={t('cards.name')} placeholder={t('cards.name')} />
          <input type="text" className={css.input} value={cardForm.creator} onChange={(e) => { setCardField('creator', e.target.value) }} aria-label={t('cards.creator')} placeholder={t('cards.creator')} />
          <input type="text" className={css.input} value={cardForm.tags} onChange={(e) => { setCardField('tags', e.target.value) }} aria-label={t('cards.tags')} placeholder={t('cards.tags')} />
          {cardForm.greetings.map((greeting, index) => (
            <div key={index} className={css.row}>
              <textarea
                className={css.textarea}
                value={greeting}
                onChange={(e) => {
                  const value = e.target.value
                  setCardForm({ ...cardForm, greetings: cardForm.greetings.map((g, i) => (i === index ? value : g)) })
                }}
                aria-label={`${t('cards.greetings')} ${index + 1}`}
                placeholder={t('cards.greetings')}
              />
              {cardForm.greetings.length > 1 && (
                <button type="button" className={css.btn} disabled={busy} onClick={() => { setCardForm({ ...cardForm, greetings: cardForm.greetings.filter((_, i) => i !== index) }) }}>
                  {t('cards.removeGreeting')}
                </button>
              )}
            </div>
          ))}
          <button type="button" className={css.btn} disabled={busy} onClick={() => { setCardForm({ ...cardForm, greetings: [...cardForm.greetings, ''] }) }}>
            {t('cards.addGreeting')}
          </button>
          <textarea className={css.textarea} value={cardForm.description} onChange={(e) => { setCardField('description', e.target.value) }} aria-label={t('cards.description')} placeholder={t('cards.description')} />
          <input type="text" className={css.input} value={cardForm.personality} onChange={(e) => { setCardField('personality', e.target.value) }} aria-label={t('cards.personality')} placeholder={t('cards.personality')} />
          <input type="text" className={css.input} value={cardForm.scenario} onChange={(e) => { setCardField('scenario', e.target.value) }} aria-label={t('cards.scenario')} placeholder={t('cards.scenario')} />
          <textarea className={css.textarea} value={cardForm.systemPrompt} onChange={(e) => { setCardField('systemPrompt', e.target.value) }} aria-label={t('cards.systemPrompt')} placeholder={t('cards.systemPrompt')} />
          <textarea className={css.textarea} value={cardForm.postHistory} onChange={(e) => { setCardField('postHistory', e.target.value) }} aria-label={t('cards.postHistory')} placeholder={t('cards.postHistory')} />
          <textarea className={css.textarea} value={cardForm.mesExample} onChange={(e) => { setCardField('mesExample', e.target.value) }} aria-label={t('cards.mesExample')} placeholder={t('cards.mesExample')} />
          <textarea className={css.textarea} value={cardForm.creatorNotes} onChange={(e) => { setCardField('creatorNotes', e.target.value) }} aria-label={t('cards.creatorNotes')} placeholder={t('cards.creatorNotes')} />
          <div className={css.row}>
            <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void saveCard(editingCard, cardForm) }}>{t('cards.saveEdit')}</button>
            <button type="button" className={css.btn} disabled={busy} onClick={cancelEditCard}>{t('cards.cancelEdit')}</button>
          </div>
        </div>
      )}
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
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                onClick={() => { void startEditCard(card.cardId) }}
              >
                {t('cards.edit')}
              </button>
            </div>
          ))}
      </div>
    </>
  )
}
