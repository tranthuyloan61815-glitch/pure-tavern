import { useEffect, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernQuickReply,
  TavernThemeRecord,
  TavernUserProfile,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { applyTavernThemeToDocument, tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'

export interface ProfileThemeTabProps {
  readonly sessionId: SessionId
  readonly profile: TavernUserProfile | null
  readonly themes: readonly TavernThemeRecord[]
  readonly quickReplies: readonly TavernQuickReply[]
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
}

/** 三态用户偏好档案（草稿/确认/会话冻结）、视觉主题及 Quick Replies 管理页签。 */
export function ProfileThemeTab({
  sessionId, profile, themes, quickReplies, t, onReload, onStatus, onError,
}: ProfileThemeTabProps): ReactNode {
  const [draftText, setDraftText] = useState(profile?.draftText ?? '')
  const [confirmedText, setConfirmedText] = useState(profile?.confirmedText ?? '')
  const [defaultEnabled, setDefaultEnabled] = useState(profile?.defaultEnabledNewGames ?? false)
  const [qrLabel, setQrLabel] = useState('')
  const [qrMessage, setQrMessage] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (profile !== null) {
      setDraftText(profile.draftText)
      setConfirmedText(profile.confirmedText)
      setDefaultEnabled(profile.defaultEnabledNewGames)
    }
  }, [profile])

  const saveProfile = async () => {
    setBusy(true)
    try {
      await tavernApi.updateUserProfile({
        draftText,
        confirmedText,
        defaultEnabledNewGames: defaultEnabled,
      })
      onStatus(t('studio.profileUpdated'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const freezeProfile = async () => {
    setBusy(true)
    try {
      const snap = await tavernApi.freezeSessionProfile(sessionId, true)
      onStatus(t('studio.profileFrozen', { version: String(snap.frozenVersion) }))
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const applyTheme = async (theme: TavernThemeRecord) => {
    setBusy(true)
    try {
      const updated = await tavernApi.upsertTheme({ ...theme, active: true })
      applyTavernThemeToDocument(updated)
      onStatus(t('studio.themeApplied', { name: updated.name }))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const addQuickReply = async () => {
    if (!qrLabel.trim() || !qrMessage.trim()) return
    setBusy(true)
    try {
      await tavernApi.upsertQuickReply({
        label: qrLabel.trim(),
        message: qrMessage.trim(),
        executeOnClick: true,
        order: quickReplies.length,
      })
      setQrLabel('')
      setQrMessage('')
      onStatus(t('studio.quickReplyAdded'))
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
        <div className={css.sectionTitle}>{t('profile.title')}</div>
        <label>
          {t('profile.draft')}
          <textarea className={css.textarea} value={draftText} onChange={(e) => { setDraftText(e.target.value) }} />
        </label>
        <label>
          {t('profile.confirmed')}
          <textarea className={css.textarea} value={confirmedText} onChange={(e) => { setConfirmedText(e.target.value) }} />
        </label>
        <label className={css.row}>
          <input
            type="checkbox"
            checked={defaultEnabled}
            onChange={(e) => { setDefaultEnabled(e.target.checked) }}
          />
          <span>{t('profile.defaultEnabled')}</span>
        </label>
        <div className={css.row}>
          <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void saveProfile() }}>
            {t('profile.save')}
          </button>
          <button type="button" className={css.btn} disabled={busy} onClick={() => { void freezeProfile() }}>
            {t('profile.freezeSession')}
          </button>
        </div>
      </div>

      <div className={css.section}>
        <div className={css.sectionTitle}>{t('themes.title')}</div>
        {themes.map(theme => (
          <div key={theme.id} className={css.cardRow}>
            <div className={css.cardInfo}>
              <div className={css.cardName}>{theme.name}{theme.active ? ' ✓' : ''}</div>
              <div className={css.cardPreview}>{theme.mode}</div>
            </div>
            <button type="button" className={css.btn} disabled={busy} onClick={() => { void applyTheme(theme) }}>
              {t('themes.apply')}
            </button>
          </div>
        ))}
      </div>

      <div className={css.section}>
        <div className={css.sectionTitle}>{t('quickReplies.title')}</div>
        <div className={css.row}>
          <input
            type="text"
            className={css.input}
            value={qrLabel}
            onChange={(e) => { setQrLabel(e.target.value) }}
            aria-label={t('quickReplies.label')}
            placeholder={t('quickReplies.label')}
          />
          <input
            type="text"
            className={css.input}
            value={qrMessage}
            onChange={(e) => { setQrMessage(e.target.value) }}
            aria-label={t('quickReplies.message')}
            placeholder={t('quickReplies.message')}
          />
          <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void addQuickReply() }}>
            {t('quickReplies.add')}
          </button>
        </div>
        {quickReplies.map(qr => (
          <div key={qr.id} className={css.cardRow}>
            <div className={css.cardInfo}>
              <div className={css.cardName}>{qr.label}</div>
              <div className={css.cardPreview}>{qr.message}</div>
            </div>
            <button
              type="button"
              className={`${css.btn} ${css.btnDanger}`}
              aria-label={t('status.remove')}
              onClick={() => {
                void tavernApi.deleteQuickReply(qr.id)
                  .then(() => onReload())
                  .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
              }}
            >
              {t('common.removeGlyph')}
            </button>
          </div>
        ))}
      </div>
    </>
  )
}
