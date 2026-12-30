import { useDeferredValue, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { stripTavernPreviewMarkup, type TavernCardRecord, type TavernCardSummary } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { parseClassicChatClientText, tavernApi, tavernCardAvatarUrl } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'
import { CardEmbeddedBookSection } from './CardEmbeddedBookSection.tsx'

export interface CardsTabProps {
  readonly sessionId: SessionId
  readonly onOpenSession: (sessionId: SessionId) => void
  readonly sessions: { readonly tavern?: ISessions['tavern'] | undefined }
  readonly cards: readonly TavernCardSummary[]
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
  readonly focusCardId?: string | undefined
  readonly onQuoteResource?: ((refText: string) => void) | undefined
  readonly autoRefreshToken?: number | undefined
}

/** The card fields the inline and wide editors hold. */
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

/** Create an empty card form for building a new character card from scratch. */
function emptyCardForm(): CardForm {
  return {
    name: '',
    creator: '',
    tags: '',
    greetings: [''],
    description: '',
    personality: '',
    scenario: '',
    systemPrompt: '',
    postHistory: '',
    mesExample: '',
    creatorNotes: '',
  }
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

/** Trigger a client-side Blob file download. */
function downloadBlobFile(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

/** Trigger a client-side JSON file download. */
function downloadJsonFile(filename: string, data: unknown): void {
  downloadBlobFile(filename, new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json;charset=utf-8' }))
}

/** Convert uploaded PNG/JPEG/WebP bytes to PNG bytes via an offscreen canvas so avatars always serve as `image/png`. */
async function toPngBytes(file: File): Promise<Uint8Array> {
  const raw = new Uint8Array(await file.arrayBuffer())
  const isPng = raw.length >= 8
    && raw[0] === 0x89 && raw[1] === 0x50 && raw[2] === 0x4E && raw[3] === 0x47
    && raw[4] === 0x0D && raw[5] === 0x0A && raw[6] === 0x1A && raw[7] === 0x0A
  if (isPng) return raw
  const bitmapUrl = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => { resolve(el) }
      el.onerror = () => { reject(new Error('Invalid image file')) }
      el.src = bitmapUrl
    })
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth || img.width
    canvas.height = img.naturalHeight || img.height
    const ctx2d = canvas.getContext('2d')
    if (ctx2d === null) throw new Error('Canvas 2D context unavailable')
    ctx2d.drawImage(img, 0, 0)
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => { if (b !== null) resolve(b); else reject(new Error('PNG encoding failed')) }, 'image/png')
    })
    return new Uint8Array(await pngBlob.arrayBuffer())
  } finally {
    URL.revokeObjectURL(bitmapUrl)
  }
}

/** 角色卡图库、新建、头像更换、PNG/JSON/CHARX 导入导出、搜索筛选与会话绑定页签。 */
export function CardsTab({
  sessionId, sessions, cards, t, onReload, onStatus, onError,
  focusCardId, onQuoteResource, autoRefreshToken, onOpenSession,
}: CardsTabProps): ReactNode {
  const cardInputRef = useRef<HTMLInputElement | null>(null)
  const chatInputRef = useRef<HTMLInputElement | null>(null)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)
  const lastFocusedCardRef = useRef<string | undefined>(undefined)
  const lastRefreshTokenRef = useRef<number | undefined>(autoRefreshToken)
  const formDirtyRef = useRef(false)
  const [busy, setBusy] = useState(false)
  const [editingCard, setEditingCard] = useState<TavernCardRecord | null>(null)
  const [creatingNew, setCreatingNew] = useState(false)
  const [wideEditor, setWideEditor] = useState(false)
  const [cardForm, setCardForm] = useState<CardForm | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedTag, setSelectedTag] = useState<string | null>(null)
  const [showAllTags, setShowAllTags] = useState(false)
  const [avatarRevs, setAvatarRevs] = useState<Record<string, number>>({})

  const allTags = useMemo(() => {
    const tagSet = new Set<string>()
    for (const card of cards) {
      for (const tag of card.tags) {
        const clean = tag.trim()
        if (clean !== '') tagSet.add(clean)
      }
    }
    return [...tagSet].sort((a, b) => a.localeCompare(b))
  }, [cards])

  const deferredSearch = useDeferredValue(searchQuery)

  useEffect(() => {
    if (!wideEditor) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setWideEditor(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [wideEditor])

  const filteredCards = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase()
    return cards.filter((card) => {
      if (selectedTag !== null && !card.tags.includes(selectedTag)) return false
      if (q === '') return true
      return (
        card.name.toLowerCase().includes(q)
        || card.creator.toLowerCase().includes(q)
        || card.firstGreetingPreview.toLowerCase().includes(q)
        || card.tags.some(tag => tag.toLowerCase().includes(q))
      )
    })
  }, [cards, deferredSearch, selectedTag])

  const setCardField = <K extends keyof CardForm>(field: K, value: CardForm[K]) => {
    formDirtyRef.current = true
    /* v8 ignore next -- the inputs unmount when the form closes, so prev is never null */
    setCardForm(prev => (prev === null ? prev : { ...prev, [field]: value }))
  }

  const setGreetings = (form: CardForm, greetings: readonly string[]) => {
    formDirtyRef.current = true
    setCardForm({ ...form, greetings })
  }

  const startEditCard = async (cardId: string) => {
    setBusy(true)
    try {
      const full = await tavernApi.getCard(cardId)
      setCreatingNew(false)
      setEditingCard(full)
      setCardForm(cardToForm(full))
      formDirtyRef.current = false
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (focusCardId === undefined || focusCardId === '' || focusCardId === lastFocusedCardRef.current) return
    if (!cards.some(c => c.cardId === focusCardId)) return
    lastFocusedCardRef.current = focusCardId
    void startEditCard(focusCardId)
  }, [focusCardId, cards])

  useEffect(() => {
    if (autoRefreshToken === undefined || autoRefreshToken === lastRefreshTokenRef.current) return
    lastRefreshTokenRef.current = autoRefreshToken
    const cardId = formDirtyRef.current || creatingNew ? null : editingCard?.cardId ?? null
    if (cardId !== null) void startEditCard(cardId)
  }, [autoRefreshToken])

  const startCreateCard = () => {
    setEditingCard(null)
    setCreatingNew(true)
    setCardForm(emptyCardForm())
    formDirtyRef.current = true
  }

  const cancelEditCard = () => {
    setEditingCard(null)
    setCreatingNew(false)
    setWideEditor(false)
    setCardForm(null)
    formDirtyRef.current = false
  }

  const saveCard = async (targetCard: TavernCardRecord | null, form: CardForm) => {
    const greetings = form.greetings.filter(g => g.trim() !== '')
    if (greetings.length === 0) {
      onError(t('cards.noGreetings'))
      return
    }
    const payload = {
      name: form.name.trim() || 'Unnamed Character',
      creator: form.creator,
      tags: form.tags.split(',').map(s => s.trim()).filter(Boolean),
      greetings,
      description: form.description,
      personality: form.personality,
      scenario: form.scenario,
      system_prompt: form.systemPrompt,
      post_history_instructions: form.postHistory,
      mes_example: form.mesExample,
      creator_notes: form.creatorNotes,
    }
    setBusy(true)
    try {
      if (targetCard === null) {
        await tavernApi.createCard(payload)
        cancelEditCard()
        onStatus(t('cards.createdSuccess'))
      } else {
        await tavernApi.updateCard(targetCard.cardId, payload)
        cancelEditCard()
        onStatus(t('cards.saved'))
      }
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleAvatarFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined || editingCard === null) return
    setBusy(true)
    try {
      const bytes = await toPngBytes(file)
      const updated = await tavernApi.uploadCardAvatar(editingCard.cardId, bytes)
      setEditingCard(updated)
      setAvatarRevs(prev => ({ ...prev, [editingCard.cardId]: (prev[editingCard.cardId] ?? 0) + 1 }))
      onStatus(t('cards.avatarUpdated'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleExportCard = async (cardId: string) => {
    setBusy(true)
    try {
      const { filename, card } = await tavernApi.exportCardJson(cardId)
      downloadJsonFile(filename, card)
      onStatus(t('cards.exportedSuccess'))
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleExportCardPng = async (card: TavernCardSummary) => {
    setBusy(true)
    try {
      const res = await fetch(tavernApi.cardPngExportUrl(card.cardId), { credentials: 'include' })
      if (!res.ok) {
        let message = res.statusText
        try {
          const body = await res.json() as { error?: string }
          if (typeof body['error'] === 'string') message = body['error']
        } catch {
          // Non-JSON error responses keep the HTTP status text.
        }
        throw new Error(message || `HTTP ${res.status}`)
      }
      const blob = await res.blob()
      downloadBlobFile(`${card.name || card.cardId}.png`, blob)
      onStatus(t('cards.exportedSuccess'))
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
      if (res.value.sessionId) onOpenSession(res.value.sessionId)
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
      if (editingCard?.cardId === cardId) cancelEditCard()
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const renderQuoteButton = (name: string, cardId: string): ReactNode => {
    if (onQuoteResource === undefined) return null
    return (
      <button
        type="button"
        className={css.btn}
        disabled={busy}
        onClick={() => {
          onQuoteResource(`@card("${name}", id=${cardId})`)
          onStatus(t('studio.quotedSuccess'))
        }}
      >
        {t('studio.quoteInChat')}
      </button>
    )
  }

  const renderCardEditorFields = (form: CardForm, twoColumn: boolean): ReactNode => {
    const basicFields = (
      <div className={css.section}>
        <div className={css.sectionTitle}>{t('studio.basicInfo')}</div>
        {editingCard !== null && (
          <div className={css.row}>
            {editingCard.hasAvatar
              ? (
                <img
                  src={`${tavernCardAvatarUrl(editingCard.cardId)}?v=${avatarRevs[editingCard.cardId] ?? 0}`}
                  alt={editingCard.name}
                  className={css.avatar}
                />
              )
              : (
                <div
                  className={css.avatarFallback}
                  data-avatar-initial={Array.from(editingCard.name.trim())[0]?.toUpperCase() ?? ''}
                  aria-hidden="true"
                />
              )}
            <button
              type="button"
              className={css.btn}
              disabled={busy}
              onClick={() => { avatarInputRef.current?.click() }}
            >
              {t('cards.uploadAvatar')}
            </button>
          </div>
        )}
        <input
          type="text" className={css.input} value={form.name}
          onChange={(e) => { setCardField('name', e.target.value) }}
          aria-label={t('cards.name')} placeholder={t('cards.name')}
        />
        <input
          type="text" className={css.input} value={form.creator}
          onChange={(e) => { setCardField('creator', e.target.value) }}
          aria-label={t('cards.creator')} placeholder={t('cards.creator')}
        />
        <input
          type="text" className={css.input} value={form.tags}
          onChange={(e) => { setCardField('tags', e.target.value) }}
          aria-label={t('cards.tags')} placeholder={t('cards.tags')}
        />
        {form.greetings.map((greeting, index) => (
          <div key={index} className={css.row}>
            <textarea
              className={css.textarea}
              value={greeting}
              onChange={(e) => {
                const value = e.target.value
                setGreetings(form, form.greetings.map((g, i) => (i === index ? value : g)))
              }}
              aria-label={`${t('cards.greetings')} ${index + 1}`}
              placeholder={t('cards.greetings')}
            />
            {form.greetings.length > 1 && (
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                onClick={() => { setGreetings(form, form.greetings.filter((_, i) => i !== index)) }}
              >
                {t('cards.removeGreeting')}
              </button>
            )}
          </div>
        ))}
        <button type="button" className={css.btn} disabled={busy} onClick={() => { setGreetings(form, [...form.greetings, '']) }}>
          {t('cards.addGreeting')}
        </button>
      </div>
    )
    const designFields = (
      <div className={css.section}>
        <div className={css.sectionTitle}>{t('studio.characterDesign')}</div>
        <textarea
          className={css.textarea} value={form.description}
          onChange={(e) => { setCardField('description', e.target.value) }}
          aria-label={t('cards.description')} placeholder={t('cards.description')}
        />
        <input
          type="text" className={css.input} value={form.personality}
          onChange={(e) => { setCardField('personality', e.target.value) }}
          aria-label={t('cards.personality')} placeholder={t('cards.personality')}
        />
        <input
          type="text" className={css.input} value={form.scenario}
          onChange={(e) => { setCardField('scenario', e.target.value) }}
          aria-label={t('cards.scenario')} placeholder={t('cards.scenario')}
        />
        <textarea
          className={css.textarea} value={form.creatorNotes}
          onChange={(e) => { setCardField('creatorNotes', e.target.value) }}
          aria-label={t('cards.creatorNotes')} placeholder={t('cards.creatorNotes')}
        />
      </div>
    )
    const advancedFields = (
      <details open className={css.detailsDisclosure}>
        <summary className={css.detailsSummary}>{t('studio.advancedPrompts')}</summary>
        <textarea
          className={css.textarea} value={form.systemPrompt}
          onChange={(e) => { setCardField('systemPrompt', e.target.value) }}
          aria-label={t('cards.systemPrompt')} placeholder={t('cards.systemPrompt')}
        />
        <textarea
          className={css.textarea} value={form.postHistory}
          onChange={(e) => { setCardField('postHistory', e.target.value) }}
          aria-label={t('cards.postHistory')} placeholder={t('cards.postHistory')}
        />
        <textarea
          className={css.textarea} value={form.mesExample}
          onChange={(e) => { setCardField('mesExample', e.target.value) }}
          aria-label={t('cards.mesExample')} placeholder={t('cards.mesExample')}
        />
      </details>
    )
    return twoColumn
      ? (
        <div className={css.wideTwoCol}>
          <div className={css.section}>{basicFields}{advancedFields}</div>
          {designFields}
        </div>
      )
      : <>{basicFields}{designFields}{advancedFields}</>
  }

  const editorTitle = creatingNew ? t('cards.createTitle') : t('cards.edit')

  return (
    <>
      {cardForm !== null && (editingCard !== null || creatingNew) && !wideEditor && (
        <div className={css.section}>
          <div className={css.row}>
            <div className={css.sectionTitle}>{editorTitle}</div>
            {editingCard !== null && renderQuoteButton(editingCard.name, editingCard.cardId)}
            <button type="button" className={css.btn} disabled={busy} onClick={() => { setWideEditor(true) }}>
              {t('cards.wideEdit')}
            </button>
          </div>
          {renderCardEditorFields(cardForm, false)}
          {editingCard !== null && (
            <CardEmbeddedBookSection
              cardId={editingCard.cardId}
              initialEntries={editingCard.worldInfoEntries}
              busy={busy}
              onSaved={(updated) => {
                setEditingCard(updated)
                formDirtyRef.current = false
              }}
              onReload={onReload}
              onStatus={onStatus}
              onError={onError}
              t={t}
            />
          )}
          <div className={css.row}>
            <button
              type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy}
              onClick={() => { void saveCard(editingCard, cardForm) }}
            >
              {t('cards.saveEdit')}
            </button>
            <button type="button" className={css.btn} disabled={busy} onClick={cancelEditCard}>
              {t('cards.cancelEdit')}
            </button>
          </div>
        </div>
      )}
      {cardForm !== null && (editingCard !== null || creatingNew) && wideEditor && (
        <div className={css.wideBackdrop} role="dialog" aria-modal="true" aria-label={editorTitle}>
          <div className={css.wideModal}>
            <div className={css.wideModalHeader}>
              <div className={css.wideModalTitle}>{editorTitle}</div>
              <div className={css.row}>
                {editingCard !== null && renderQuoteButton(editingCard.name, editingCard.cardId)}
                <button type="button" className={css.btn} onClick={() => { setWideEditor(false) }}>
                  {t('cards.closeWide')}
                </button>
                <button type="button" className={css.btn} onClick={cancelEditCard}>
                  {t('common.close')}
                </button>
              </div>
            </div>
            <div className={css.wideModalBody}>
              {renderCardEditorFields(cardForm, true)}
            </div>
            <div className={css.wideModalFooter}>
              <button type="button" className={css.btn} disabled={busy} onClick={cancelEditCard}>
                {t('cards.cancelEdit')}
              </button>
              <button
                type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy}
                onClick={() => { void saveCard(editingCard, cardForm) }}
              >
                {t('cards.saveEdit')}
              </button>
            </div>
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
          <input
            ref={avatarInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className={css.hiddenInput}
            onChange={(e) => { void handleAvatarFile(e) }}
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
          <button
            type="button"
            className={css.btn}
            disabled={busy}
            onClick={startCreateCard}
          >
            {t('cards.createNew')}
          </button>
        </div>
        {cards.length > 0 && (
          <>
            <input
              type="text"
              className={css.input}
              value={searchQuery}
              onChange={(e) => { setSearchQuery(e.target.value) }}
              placeholder={t('cards.searchPlaceholder')}
              aria-label={t('cards.searchPlaceholder')}
            />
            {allTags.length > 0 && (
              <div className={css.tagFilterRow}>
                <button
                  type="button"
                  className={selectedTag === null ? `${css.tagFilterBtn} ${css.tagFilterBtnActive}` : css.tagFilterBtn}
                  onClick={() => { setSelectedTag(null) }}
                >
                  {t('cards.allTags')}
                </button>
                {(showAllTags ? allTags : allTags.slice(0, 10)).map(tag => (
                  <button
                    key={tag}
                    type="button"
                    className={selectedTag === tag ? `${css.tagFilterBtn} ${css.tagFilterBtnActive}` : css.tagFilterBtn}
                    onClick={() => { setSelectedTag(prev => (prev === tag ? null : tag)) }}
                  >
                    {tag}
                  </button>
                ))}
                {allTags.length > 10 && (
                  <button
                    type="button"
                    className={css.tagFilterBtn}
                    title={t('cards.tags')}
                    aria-label={t('cards.tags')}
                    onClick={() => { setShowAllTags(prev => !prev) }}
                  >
                    {showAllTags ? '−' : `+${allTags.length - 10}`}
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>

      <div className={css.cardGrid}>
        {filteredCards.length === 0
          ? <div className={css.statusLine}>{t('cards.empty')}</div>
          : filteredCards.map(card => (
            <div key={card.cardId} className={css.cardRow}>
              {card.hasAvatar
                ? (
                  <img
                    src={avatarRevs[card.cardId] === undefined
                      ? tavernCardAvatarUrl(card.cardId)
                      : `${tavernCardAvatarUrl(card.cardId)}?v=${avatarRevs[card.cardId]}`}
                    alt={card.name}
                    className={css.avatar}
                  />
                )
                : (
                  <div
                    className={css.avatarFallback}
                    data-avatar-initial={Array.from(card.name.trim())[0]?.toUpperCase() ?? ''}
                    aria-hidden="true"
                  />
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
                onClick={() => { void handleExportCard(card.cardId) }}
              >
                {t('cards.exportJson')}
              </button>
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                onClick={() => { void handleExportCardPng(card) }}
              >
                {t('cards.exportPng')}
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
              {renderQuoteButton(card.name, card.cardId)}
            </div>
          ))}
      </div>
    </>
  )
}
