import { useEffect, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { TavernCardRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernCardAvatarUrl } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'
import { CardEmbeddedBookSection } from './CardEmbeddedBookSection.tsx'

/** The card fields the inline and wide editors hold. */
export interface CardForm {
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

/**
 * Create an empty card form for building a new character card from scratch.
 * @returns An initialized empty {@link CardForm}.
 */
export function emptyCardForm(): CardForm {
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

/**
 * Fill the inline card editor from a stored card.
 * @param card - Stored character card record.
 * @returns A {@link CardForm} populated from the card fields.
 */
export function cardToForm(card: TavernCardRecord): CardForm {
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

/** Props for the inline and wide-modal character card editor section. */
export interface CardEditorSectionProps {
  readonly editingCard: TavernCardRecord | null
  readonly creatingNew: boolean
  readonly wideEditor: boolean
  readonly cardForm: CardForm
  readonly avatarRevs: Readonly<Record<string, number>>
  readonly busy: boolean
  readonly onOpenAvatarPicker: () => void
  readonly onSetCardField: <K extends keyof CardForm>(field: K, value: CardForm[K]) => void
  readonly onSetGreetings: (form: CardForm, greetings: readonly string[]) => void
  readonly onSetWideEditor: (wide: boolean) => void
  readonly onSave: (targetCard: TavernCardRecord | null, form: CardForm) => Promise<void>
  readonly onCancel: () => void
  readonly onEmbeddedBookSaved: (updated: TavernCardRecord) => void
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
  readonly renderQuoteButton: (name: string, cardId: string) => ReactNode
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
}

/**
 * 角色卡内联与宽屏弹窗编辑器（包含基础信息、角色设定、高级提示词与内嵌世界书区块）。
 * @param props - 当前编辑角色卡、表单状态与操作回调。
 * @returns 角色卡编辑区或宽屏弹窗节点。
 */
export function CardEditorSection({
  editingCard,
  creatingNew,
  wideEditor,
  cardForm,
  avatarRevs,
  busy,
  onOpenAvatarPicker,
  onSetCardField,
  onSetGreetings,
  onSetWideEditor,
  onSave,
  onCancel,
  onEmbeddedBookSaved,
  onReload,
  onStatus,
  onError,
  renderQuoteButton,
  t,
}: CardEditorSectionProps): ReactNode {
  useEffect(() => {
    if (!wideEditor) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onSetWideEditor(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [wideEditor, onSetWideEditor])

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
              onClick={onOpenAvatarPicker}
            >
              {t('cards.uploadAvatar')}
            </button>
          </div>
        )}
        <input
          type="text" className={css.input} value={form.name}
          onChange={(e) => { onSetCardField('name', e.target.value) }}
          aria-label={t('cards.name')} placeholder={t('cards.name')}
        />
        <input
          type="text" className={css.input} value={form.creator}
          onChange={(e) => { onSetCardField('creator', e.target.value) }}
          aria-label={t('cards.creator')} placeholder={t('cards.creator')}
        />
        <input
          type="text" className={css.input} value={form.tags}
          onChange={(e) => { onSetCardField('tags', e.target.value) }}
          aria-label={t('cards.tags')} placeholder={t('cards.tags')}
        />
        {form.greetings.map((greeting, index) => (
          <div key={index} className={css.row}>
            <textarea
              className={css.textarea}
              value={greeting}
              onChange={(e) => {
                const value = e.target.value
                onSetGreetings(form, form.greetings.map((g, i) => (i === index ? value : g)))
              }}
              aria-label={`${t('cards.greetings')} ${index + 1}`}
              placeholder={t('cards.greetings')}
            />
            {form.greetings.length > 1 && (
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                onClick={() => { onSetGreetings(form, form.greetings.filter((_, i) => i !== index)) }}
              >
                {t('cards.removeGreeting')}
              </button>
            )}
          </div>
        ))}
        <button
          type="button"
          className={css.btn}
          disabled={busy}
          onClick={() => { onSetGreetings(form, [...form.greetings, '']) }}
        >
          {t('cards.addGreeting')}
        </button>
      </div>
    )
    const designFields = (
      <div className={css.section}>
        <div className={css.sectionTitle}>{t('studio.characterDesign')}</div>
        <textarea
          className={css.textarea} value={form.description}
          onChange={(e) => { onSetCardField('description', e.target.value) }}
          aria-label={t('cards.description')} placeholder={t('cards.description')}
        />
        <input
          type="text" className={css.input} value={form.personality}
          onChange={(e) => { onSetCardField('personality', e.target.value) }}
          aria-label={t('cards.personality')} placeholder={t('cards.personality')}
        />
        <input
          type="text" className={css.input} value={form.scenario}
          onChange={(e) => { onSetCardField('scenario', e.target.value) }}
          aria-label={t('cards.scenario')} placeholder={t('cards.scenario')}
        />
        <textarea
          className={css.textarea} value={form.creatorNotes}
          onChange={(e) => { onSetCardField('creatorNotes', e.target.value) }}
          aria-label={t('cards.creatorNotes')} placeholder={t('cards.creatorNotes')}
        />
      </div>
    )
    const advancedFields = (
      <details open className={css.detailsDisclosure}>
        <summary className={css.detailsSummary}>{t('studio.advancedPrompts')}</summary>
        <textarea
          className={css.textarea} value={form.systemPrompt}
          onChange={(e) => { onSetCardField('systemPrompt', e.target.value) }}
          aria-label={t('cards.systemPrompt')} placeholder={t('cards.systemPrompt')}
        />
        <textarea
          className={css.textarea} value={form.postHistory}
          onChange={(e) => { onSetCardField('postHistory', e.target.value) }}
          aria-label={t('cards.postHistory')} placeholder={t('cards.postHistory')}
        />
        <textarea
          className={css.textarea} value={form.mesExample}
          onChange={(e) => { onSetCardField('mesExample', e.target.value) }}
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

  if (wideEditor) {
    return (
      <div className={css.wideBackdrop} role="dialog" aria-modal="true" aria-label={editorTitle}>
        <div className={css.wideModal}>
          <div className={css.wideModalHeader}>
            <div className={css.wideModalTitle}>{editorTitle}</div>
            <div className={css.row}>
              {editingCard !== null && renderQuoteButton(editingCard.name, editingCard.cardId)}
              <button type="button" className={css.btn} onClick={() => { onSetWideEditor(false) }}>
                {t('cards.closeWide')}
              </button>
              <button type="button" className={css.btn} onClick={onCancel}>
                {t('common.close')}
              </button>
            </div>
          </div>
          <div className={css.wideModalBody}>
            {renderCardEditorFields(cardForm, true)}
          </div>
          <div className={css.wideModalFooter}>
            <button type="button" className={css.btn} disabled={busy} onClick={onCancel}>
              {t('cards.cancelEdit')}
            </button>
            <button
              type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy}
              onClick={() => { void onSave(editingCard, cardForm) }}
            >
              {t('cards.saveEdit')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={css.section}>
      <div className={css.row}>
        <div className={css.sectionTitle}>{editorTitle}</div>
        {editingCard !== null && renderQuoteButton(editingCard.name, editingCard.cardId)}
        <button type="button" className={css.btn} disabled={busy} onClick={() => { onSetWideEditor(true) }}>
          {t('cards.wideEdit')}
        </button>
      </div>
      {renderCardEditorFields(cardForm, false)}
      {editingCard !== null && (
        <CardEmbeddedBookSection
          cardId={editingCard.cardId}
          initialEntries={editingCard.worldInfoEntries}
          busy={busy}
          onSaved={onEmbeddedBookSaved}
          onReload={onReload}
          onStatus={onStatus}
          onError={onError}
          t={t}
        />
      )}
      <div className={css.row}>
        <button
          type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy}
          onClick={() => { void onSave(editingCard, cardForm) }}
        >
          {t('cards.saveEdit')}
        </button>
        <button type="button" className={css.btn} disabled={busy} onClick={onCancel}>
          {t('cards.cancelEdit')}
        </button>
      </div>
    </div>
  )
}
