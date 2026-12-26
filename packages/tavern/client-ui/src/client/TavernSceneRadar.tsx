import { memo, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { TavernSessionRadar } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import type { TAVERN_UI_NS } from './locales.ts'
import css from './tavern-ui.module.css'

/** Localized lookup for the scene radar and Author's Note cards. */
export type TavernSceneRadarTranslate = TranslateNS<typeof TAVERN_UI_NS>

/** Props of the memoized scene radar section. */
export interface TavernSceneRadarProps {
  /** Committed session radar; `null` when unavailable. */
  readonly radar: TavernSessionRadar | null
  /** Localized lookup for `status.radar*` keys. */
  readonly t: TavernSceneRadarTranslate
}

/** Props of the memoized collapsible Author's Note card. */
export interface TavernAuthorsNoteCardProps {
  /** Whether the disclosure is expanded and the editor is mounted. */
  readonly open: boolean
  /** Whether the panel is busy with a request. */
  readonly disabled: boolean
  /** Note text from the session or current draft. */
  readonly content: string
  /** Whether the note is enabled. */
  readonly enabled: boolean
  /** Number of floors back the note is inserted. */
  readonly depth: number
  /** Interval in turns between note insertions. */
  readonly interval: number
  /** Success message shown after saving, if any. */
  readonly status: string | null
  /** Lazy load callback fired when the disclosure opens. */
  readonly onOpen: () => void
  /** Callbacks for the editor's form controls. */
  readonly onContentChange: (content: string) => void
  readonly onEnabledChange: (enabled: boolean) => void
  readonly onDepthChange: (depth: number) => void
  readonly onIntervalChange: (interval: number) => void
  readonly onSave: () => void
  /** Localized lookup for `authorsNote.*` keys. */
  readonly t: TavernSceneRadarTranslate
}

/** Render the scene radar's floor counts, active cast chips, and activated skills. */
export const TavernSceneRadar = memo(function TavernSceneRadar({
  radar,
  t,
}: TavernSceneRadarProps): ReactNode {
  if (radar === null
    || (radar.activeCast.length === 0 && radar.activatedSkills.length === 0 && radar.totalFloors === 0)) {
    return null
  }
  return (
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
  )
})

/** Render the collapsible Author's Note disclosure with lazy editor loading. */
export const TavernAuthorsNoteCard = memo(function TavernAuthorsNoteCard({
  open,
  disabled,
  content,
  enabled,
  depth,
  interval,
  status,
  onOpen,
  onContentChange,
  onEnabledChange,
  onDepthChange,
  onIntervalChange,
  onSave,
  t,
}: TavernAuthorsNoteCardProps): ReactNode {
  return (
    <details
      className={css.detailsDisclosure}
      onToggle={(e) => {
        if (e.currentTarget.open) onOpen()
      }}
    >
      <summary className={css.detailsSummary}>{t('authorsNote.title')}</summary>
      {open && (
        <div className={css.cardGrid} data-testid="authors-note-editor">
          <label className={css.toggleRow}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => { onEnabledChange(e.target.checked) }}
            />
            <span>{t('authorsNote.enabled')}</span>
          </label>
          <textarea
            className={css.textarea}
            rows={3}
            value={content}
            aria-label={t('authorsNote.title')}
            placeholder={t('authorsNote.placeholder')}
            onChange={(e) => { onContentChange(e.target.value) }}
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
                value={depth}
                onChange={(e) => { onDepthChange(Math.max(0, Number(e.target.value) || 0)) }}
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
                value={interval}
                onChange={(e) => { onIntervalChange(Math.max(1, Number(e.target.value) || 1)) }}
              />
            </label>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              disabled={disabled}
              onClick={onSave}
            >
              {t('authorsNote.saveBtn')}
            </button>
          </div>
          {status !== null && <div className={css.statusLine}>{status}</div>}
        </div>
      )}
    </details>
  )
})
