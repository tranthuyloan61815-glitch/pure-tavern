import { memo, useEffect, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type {
  TavernCardRecord,
  TavernWorldInfoEntry,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'

/** Editable fields of one embedded character-book entry. */
interface EmbeddedEntryDraft {
  readonly id: string
  readonly enabled: boolean
  readonly comment: string
  readonly keys: string
  readonly content: string
}

export interface CardEmbeddedBookSectionProps {
  readonly cardId: string
  readonly initialEntries: readonly TavernWorldInfoEntry[]
  readonly busy: boolean
  readonly onSaved: (updatedCard: TavernCardRecord) => void
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
}

/** Copy the stored embedded entries into drafts, preserving all non-editable fields. */
function toDrafts(entries: readonly TavernWorldInfoEntry[]): EmbeddedEntryDraft[] {
  return entries.map(entry => ({
    id: entry.id,
    enabled: entry.enabled,
    comment: entry.comment,
    keys: entry.keys.join(', '),
    content: entry.content,
  }))
}

/** Merge edited drafts back into stored entries by id, keeping advanced fields intact. */
function toEntries(
  stored: readonly TavernWorldInfoEntry[],
  drafts: readonly EmbeddedEntryDraft[],
): TavernWorldInfoEntry[] {
  const byId = new Map(stored.map(entry => [entry.id, entry]))
  const now = Date.now().toString(36)
  return drafts.map((draft, index) => {
    const base = byId.get(draft.id)
    const keys = draft.keys.split(',').map(k => k.trim()).filter(Boolean)
    return {
      id: base?.id ?? `wi-card-${now}-${index}`,
      comment: draft.comment,
      keys,
      secondaryKeys: base?.secondaryKeys ?? [],
      content: draft.content,
      enabled: draft.enabled,
      constant: base?.constant ?? keys.length === 0,
      selective: base?.selective ?? false,
      selectiveLogic: base?.selectiveLogic ?? 0,
      order: base?.order ?? 100,
      depth: base?.depth ?? 4,
      position: base?.position ?? 'before_char',
      role: base?.role ?? 'system',
      probability: base?.probability ?? 100,
      ...(base?.sticky !== undefined ? { sticky: base.sticky } : {}),
      ...(base?.cooldown !== undefined ? { cooldown: base.cooldown } : {}),
      ...(base?.delay !== undefined ? { delay: base.delay } : {}),
      ...(base?.scanDepth !== undefined ? { scanDepth: base.scanDepth } : {}),
      ...(base?.preventRecursion !== undefined ? { preventRecursion: base.preventRecursion } : {}),
      ...(base?.excludeRecursion !== undefined ? { excludeRecursion: base.excludeRecursion } : {}),
      ...(base?.caseSensitive !== undefined ? { caseSensitive: base.caseSensitive } : {}),
      ...(base?.matchWholeWords !== undefined ? { matchWholeWords: base.matchWholeWords } : {}),
    }
  })
}

/**
 * Collapsible editor for the `character_book` embedded in a character card.
 * @param props - Card identity, stored entries, busy flag, and parent callbacks.
 * @returns The disclosure containing entry drafts and save/promote actions.
 */
export const CardEmbeddedBookSection = memo(function CardEmbeddedBookSection({
  cardId, initialEntries, busy, onSaved, onReload, onStatus, onError, t,
}: CardEmbeddedBookSectionProps): ReactNode {
  const [entries, setEntries] = useState<EmbeddedEntryDraft[]>(() => toDrafts(initialEntries))
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setEntries(toDrafts(initialEntries))
  }, [cardId, initialEntries])

  const patchEntry = (id: string, patch: Partial<EmbeddedEntryDraft>) => {
    setEntries(prev => prev.map(entry => (entry.id === id ? { ...entry, ...patch } : entry)))
  }

  const addEntry = () => {
    setEntries(prev => [...prev, {
      id: `wi-card-new-${Date.now().toString(36)}-${prev.length}`,
      enabled: true,
      comment: '',
      keys: '',
      content: '',
    }])
  }

  const removeEntry = (id: string) => {
    setEntries(prev => prev.filter(entry => entry.id !== id))
  }

  const persist = async (promote: boolean) => {
    setSaving(true)
    try {
      const payload = toEntries(initialEntries, entries)
      const promoteToGlobalBookName = promote ? t('studio.worldBookDefaultName') : undefined
      const res = await tavernApi.updateCardEmbeddedBook(cardId, payload, promoteToGlobalBookName)
      onSaved(res.card)
      if (promote) await onReload()
      onStatus(t(promote ? 'cardBook.promoted' : 'cardBook.saved'))
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  const disabled = busy || saving

  return (
    <details className={css.detailsDisclosure} data-testid="card-embedded-book">
      <summary className={css.detailsSummary}>
        {t('cardBook.title')} ({entries.length})
      </summary>
      {entries.length === 0 && <div className={css.statusLine}>{t('cardBook.empty')}</div>}
      {entries.map(entry => (
        <div key={entry.id} className={css.section} data-testid="card-book-entry">
          <div className={css.row}>
            <label className={css.toggleRow}>
              <input
                type="checkbox"
                checked={entry.enabled}
                disabled={disabled}
                aria-label={t('world.entryEnabled')}
                onChange={(e) => { patchEntry(entry.id, { enabled: e.target.checked }) }}
              />
              {t('world.enabled')}
            </label>
            <button
              type="button"
              className={`${css.btn} ${css.btnDanger}`}
              disabled={disabled}
              aria-label={t('status.remove')}
              onClick={() => { removeEntry(entry.id) }}
            >
              {t('common.removeGlyph')}
            </button>
          </div>
          <input
            type="text"
            className={css.input}
            value={entry.comment}
            disabled={disabled}
            aria-label={t('cardBook.commentPlaceholder')}
            placeholder={t('cardBook.commentPlaceholder')}
            onChange={(e) => { patchEntry(entry.id, { comment: e.target.value }) }}
          />
          <input
            type="text"
            className={css.input}
            value={entry.keys}
            disabled={disabled}
            aria-label={t('cardBook.keysPlaceholder')}
            placeholder={t('cardBook.keysPlaceholder')}
            onChange={(e) => { patchEntry(entry.id, { keys: e.target.value }) }}
          />
          <textarea
            className={css.textarea}
            value={entry.content}
            disabled={disabled}
            aria-label={t('cardBook.contentPlaceholder')}
            placeholder={t('cardBook.contentPlaceholder')}
            onChange={(e) => { patchEntry(entry.id, { content: e.target.value }) }}
          />
        </div>
      ))}
      <div className={css.row}>
        <button type="button" className={css.btn} disabled={disabled} onClick={addEntry}>
          {t('cardBook.addEntry')}
        </button>
        <button
          type="button"
          className={`${css.btn} ${css.btnPrimary}`}
          disabled={disabled}
          onClick={() => { void persist(false) }}
        >
          {t('cardBook.saveBook')}
        </button>
        <button
          type="button"
          className={css.btn}
          disabled={disabled}
          onClick={() => { void persist(true) }}
        >
          {t('cardBook.promoteBtn')}
        </button>
      </div>
    </details>
  )
})
