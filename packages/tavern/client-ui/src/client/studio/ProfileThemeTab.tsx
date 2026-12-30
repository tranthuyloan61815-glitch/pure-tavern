import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernQuickReply,
  TavernThemeRecord,
  TavernUserProfile,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { applyTavernThemeToDocument, clearTavernThemeFromDocument, tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'
import { ThemeVisualWorkshop } from './ThemeVisualWorkshop.tsx'

export interface ProfileThemeTabProps {
  readonly sessionId: SessionId
  readonly profile: TavernUserProfile | null
  readonly themes: readonly TavernThemeRecord[]
  readonly quickReplies: readonly TavernQuickReply[]
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  /** Switch the app-wide base palette (`ctx.theme.setTheme`) to match a theme's `light`/`dark` mode. */
  readonly onThemeModeChange?: (mode: 'dark' | 'light') => void
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
}

/** 三态用户偏好档案（草稿/确认/会话冻结）、可视化视觉主题工坊及 Quick Replies 管理页签。 */
export function ProfileThemeTab({
  sessionId, profile, themes, quickReplies, t, onThemeModeChange, onReload, onStatus, onError,
}: ProfileThemeTabProps): ReactNode {
  const libraryBackupInputRef = useRef<HTMLInputElement | null>(null)
  const [draftText, setDraftText] = useState(profile?.draftText ?? '')
  const [confirmedText, setConfirmedText] = useState(profile?.confirmedText ?? '')
  const [defaultEnabled, setDefaultEnabled] = useState(profile?.defaultEnabledNewGames ?? false)
  const [qrLabel, setQrLabel] = useState('')
  const [qrMessage, setQrMessage] = useState('')
  const [editingTheme, setEditingTheme] = useState<TavernThemeRecord | null>(null)
  const [themeName, setThemeName] = useState('')
  const [themeMode, setThemeMode] = useState<'dark' | 'light'>('dark')
  const [themeVarsText, setThemeVarsText] = useState('{}')
  const [themeCss, setThemeCss] = useState('')
  const [busy, setBusy] = useState(false)

  const activeTheme = themes.find(th => th.active === true) ?? null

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
      onThemeModeChange?.(updated.mode)
      onStatus(t('studio.themeApplied', { name: updated.name }))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const startEditTheme = (theme: TavernThemeRecord) => {
    setEditingTheme(theme)
    setThemeName(theme.name)
    setThemeMode(theme.mode)
    setThemeVarsText(JSON.stringify(theme.variables, null, 2))
    setThemeCss(theme.customCss ?? '')
  }

  const cancelEditTheme = () => {
    setEditingTheme(null)
    setThemeName('')
    setThemeVarsText('{}')
    setThemeCss('')
  }

  const saveTheme = async () => {
    /* v8 ignore next -- the save button only renders while a theme is being edited */
    if (editingTheme === null) return
    if (!themeName.trim()) return
    let parsed: unknown
    try {
      parsed = JSON.parse(themeVarsText)
    } catch {
      onError(t('themes.invalidVariables'))
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      onError(t('themes.invalidVariables'))
      return
    }
    const variables: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key.startsWith('--') || typeof value !== 'string') {
        onError(t('themes.invalidVariables'))
        return
      }
      variables[key] = value
    }
    setBusy(true)
    try {
      const updated = await tavernApi.upsertTheme({
        id: editingTheme.id,
        name: themeName.trim(),
        mode: themeMode,
        variables,
        customCss: themeCss,
      })
      if (updated.active === true) {
        applyTavernThemeToDocument(updated)
        onThemeModeChange?.(updated.mode)
      }
      cancelEditTheme()
      onStatus(t('themes.saved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const deleteTheme = async (theme: TavernThemeRecord) => {
    setBusy(true)
    try {
      await tavernApi.deleteTheme(theme.id)
      if (theme.active === true) clearTavernThemeFromDocument()
      onStatus(t('themes.deleted'))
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

  const handleExportLibrary = async () => {
    setBusy(true)
    try {
      const { filename, backup } = await tavernApi.exportLibraryBackup()
      const blob = new Blob([`${JSON.stringify(backup, null, 2)}\n`], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.click()
      URL.revokeObjectURL(url)
      onStatus(t('profile.libraryExported'))
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleImportLibraryFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    setBusy(true)
    try {
      const parsed: unknown = JSON.parse(await file.text())
      const summary = await tavernApi.importLibraryBackup(parsed)
      onStatus(t('profile.libraryImported', {
        presets: String(summary.presets),
        worldBooks: String(summary.worldBooks),
        regexRules: String(summary.regexRules),
        writingSkills: String(summary.writingSkills),
      }))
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

      <ThemeVisualWorkshop
        activeTheme={activeTheme}
        t={t}
        busy={busy}
        onBusyChange={setBusy}
        onThemeModeChange={onThemeModeChange}
        onReload={onReload}
        onStatus={onStatus}
        onError={onError}
      />

      <div className={css.section}>
        <div className={css.sectionTitle}>{t('themes.title')}</div>
        {editingTheme !== null && (
          <>
            <input
              type="text"
              className={css.input}
              value={themeName}
              onChange={(e) => { setThemeName(e.target.value) }}
              aria-label={t('themes.name')}
              placeholder={t('themes.name')}
            />
            <select
              className={css.input}
              value={themeMode}
              aria-label={t('themes.mode')}
              onChange={(e) => { setThemeMode(e.target.value === 'light' ? 'light' : 'dark') }}
            >
              <option value="dark">{t('themes.modeDark')}</option>
              <option value="light">{t('themes.modeLight')}</option>
            </select>
            <textarea
              className={css.textarea}
              value={themeVarsText}
              onChange={(e) => { setThemeVarsText(e.target.value) }}
              aria-label={t('themes.variables')}
              placeholder={t('themes.variables')}
            />
            <textarea
              className={css.textarea}
              value={themeCss}
              onChange={(e) => { setThemeCss(e.target.value) }}
              aria-label={t('themes.customCss')}
              placeholder={t('themes.customCss')}
            />
            <div className={css.row}>
              <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void saveTheme() }}>
                {t('themes.save')}
              </button>
              <button type="button" className={css.btn} disabled={busy} onClick={cancelEditTheme}>
                {t('themes.cancelEdit')}
              </button>
            </div>
          </>
        )}
        {themes.map(theme => (
          <div key={theme.id} className={css.cardRow}>
            <div className={css.cardInfo}>
              <div className={css.cardName}>{theme.name}{theme.active ? ' ✓' : ''}</div>
              <div className={css.cardPreview}>{theme.mode}</div>
            </div>
            <button type="button" className={css.btn} disabled={busy} onClick={() => { void applyTheme(theme) }}>
              {t('themes.apply')}
            </button>
            <button type="button" className={css.btn} disabled={busy} onClick={() => { startEditTheme(theme) }}>
              {t('themes.edit')}
            </button>
            <button type="button" className={`${css.btn} ${css.btnDanger}`} disabled={busy} onClick={() => { void deleteTheme(theme) }}>
              {t('themes.delete')}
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

      <div className={css.section}>
        <div className={css.sectionTitle}>{t('profile.backupTitle')}</div>
        <input
          ref={libraryBackupInputRef}
          type="file"
          accept=".json,application/json"
          className={css.hiddenInput}
          onChange={(e) => { void handleImportLibraryFile(e) }}
        />
        <div className={css.row}>
          <button type="button" className={css.btn} disabled={busy} onClick={() => { void handleExportLibrary() }}>
            {t('profile.exportLibrary')}
          </button>
          <button type="button" className={css.btn} disabled={busy} onClick={() => { libraryBackupInputRef.current?.click() }}>
            {t('profile.importLibrary')}
          </button>
        </div>
      </div>
    </>
  )
}
