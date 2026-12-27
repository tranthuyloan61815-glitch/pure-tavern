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

type TavernBubbleStyle = 'double-frame' | 'card' | 'glass' | 'plain'

interface VisualAtmospherePreset {
  readonly id: string
  readonly name: string
  readonly mode: 'dark' | 'light'
  readonly bubbleStyle: TavernBubbleStyle
  readonly accent: string
  readonly quoteColor: string
  readonly assistantBg: string
  readonly assistantBorder: string
  readonly assistantInnerBorder: string
  readonly userBg: string
  readonly userBorder: string
  readonly textColor: string
  readonly font: 'sans' | 'serif'
  readonly fontSize: number
  readonly radius: number
}

const ATMOSPHERE_PRESETS: readonly VisualAtmospherePreset[] = [
  {
    id: 'blush-diary',
    name: '柔粉手账双框',
    mode: 'light',
    bubbleStyle: 'double-frame',
    accent: '#d66587',
    quoteColor: '#b84a6f',
    assistantBg: '#fff8fa',
    assistantBorder: '#f0b6c6',
    assistantInnerBorder: '#ebd98c',
    userBg: '#fff0f4',
    userBorder: '#e7a4b7',
    textColor: '#4a353b',
    font: 'sans',
    fontSize: 16,
    radius: 18,
  },
  {
    id: 'obsidian',
    name: '暗夜鎏金双框',
    mode: 'dark',
    bubbleStyle: 'double-frame',
    accent: '#dfa85b',
    quoteColor: '#f0c47a',
    assistantBg: '#19161d',
    assistantBorder: '#5f492d',
    assistantInnerBorder: '#bfa065',
    userBg: '#231f28',
    userBorder: '#6e5638',
    textColor: '#ece5da',
    font: 'serif',
    fontSize: 17,
    radius: 16,
  },
  {
    id: 'atelier',
    name: '暖羊皮纸琥珀',
    mode: 'light',
    bubbleStyle: 'double-frame',
    accent: '#a46226',
    quoteColor: '#8b4513',
    assistantBg: '#fbf5e6',
    assistantBorder: '#d6b68a',
    assistantInnerBorder: '#c99b5b',
    userBg: '#f3e7cf',
    userBorder: '#cca97a',
    textColor: '#3b2a1a',
    font: 'serif',
    fontSize: 17,
    radius: 16,
  },
  {
    id: 'gothic',
    name: '绯红哥特玫瑰',
    mode: 'dark',
    bubbleStyle: 'card',
    accent: '#c94c6d',
    quoteColor: '#eb8ba5',
    assistantBg: '#1d1419',
    assistantBorder: '#6b2f42',
    assistantInnerBorder: '#c94c6d',
    userBg: '#291a21',
    userBorder: '#823b50',
    textColor: '#f0e2e6',
    font: 'serif',
    fontSize: 16,
    radius: 14,
  },
  {
    id: 'emerald',
    name: '翡翠森林星夜',
    mode: 'dark',
    bubbleStyle: 'glass',
    accent: '#4ca882',
    quoteColor: '#80d4b0',
    assistantBg: '#141e1b',
    assistantBorder: '#356652',
    assistantInnerBorder: '#4ca882',
    userBg: '#1b2924',
    userBorder: '#427c64',
    textColor: '#deece5',
    font: 'sans',
    fontSize: 16,
    radius: 18,
  },
  {
    id: 'cyber',
    name: '深海赛博青蓝',
    mode: 'dark',
    bubbleStyle: 'glass',
    accent: '#3b9eff',
    quoteColor: '#7ec4ff',
    assistantBg: '#0f1624',
    assistantBorder: '#28588f',
    assistantInnerBorder: '#3b9eff',
    userBg: '#162136',
    userBorder: '#356eb0',
    textColor: '#e4f0ff',
    font: 'sans',
    fontSize: 16,
    radius: 12,
  },
  {
    id: 'novel-plain',
    name: '极简纯文流',
    mode: 'dark',
    bubbleStyle: 'plain',
    accent: '#dfa85b',
    quoteColor: '#f0c47a',
    assistantBg: '#18181b',
    assistantBorder: '#3a3a42',
    assistantInnerBorder: '#666673',
    userBg: '#23232a',
    userBorder: '#42424d',
    textColor: '#ece9e2',
    font: 'serif',
    fontSize: 17,
    radius: 12,
  },
]

const FONT_SERIF_STACK = '"Noto Serif SC", "Songti SC", "STSong", Georgia, serif'
const FONT_SANS_STACK = 'inherit'
const MAX_BACKDROP_BYTES = 4 * 1024 * 1024

/** Read a File into a data URL for local theater backdrop storage. */
function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('Failed to read image file'))
    }
    reader.onerror = () => { reject(new Error('Failed to read image file')) }
    reader.readAsDataURL(file)
  })
}

/** 三态用户偏好档案（草稿/确认/会话冻结）、可视化视觉主题工坊及 Quick Replies 管理页签。 */
export function ProfileThemeTab({
  sessionId, profile, themes, quickReplies, t, onThemeModeChange, onReload, onStatus, onError,
}: ProfileThemeTabProps): ReactNode {
  const backdropInputRef = useRef<HTMLInputElement | null>(null)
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

  // Visual Theme & Theater Workshop state
  const activeTheme = themes.find(th => th.active === true) ?? null
  const [visualPresetName, setVisualPresetName] = useState('暗夜鎏金双框')
  const [visualMode, setVisualMode] = useState<'dark' | 'light'>('dark')
  const [bubbleStyle, setBubbleStyle] = useState<TavernBubbleStyle>('double-frame')
  const [accentColor, setAccentColor] = useState('#dfa85b')
  const [quoteColor, setQuoteColor] = useState('#f0c47a')
  const [assistantBg, setAssistantBg] = useState('#19161d')
  const [assistantBorder, setAssistantBorder] = useState('#5f492d')
  const [assistantInnerBorder, setAssistantInnerBorder] = useState('#bfa065')
  const [userBg, setUserBg] = useState('#231f28')
  const [userBorder, setUserBorder] = useState('#6e5638')
  const [textColor, setTextColor] = useState('#ece5da')
  const [narrativeFont, setNarrativeFont] = useState<'sans' | 'serif'>('serif')
  const [fontSizePx, setFontSizePx] = useState(17)
  const [bubbleRadius, setBubbleRadius] = useState(16)
  const [backdropUrl, setBackdropUrl] = useState('')
  const [backdropBlur, setBackdropBlur] = useState(12)
  const [backdropOpacity, setBackdropOpacity] = useState(28)

  useEffect(() => {
    if (profile !== null) {
      setDraftText(profile.draftText)
      setConfirmedText(profile.confirmedText)
      setDefaultEnabled(profile.defaultEnabledNewGames)
    }
  }, [profile])

  useEffect(() => {
    if (activeTheme === null) return
    const vars = activeTheme.variables
    if (vars['--tavern-accent']?.startsWith('#')) setAccentColor(vars['--tavern-accent'])
    if (vars['--tavern-quote-color']?.startsWith('#')) setQuoteColor(vars['--tavern-quote-color'])
    if (vars['--tavern-assistant-bg']?.startsWith('#')) setAssistantBg(vars['--tavern-assistant-bg'])
    if (vars['--tavern-assistant-border']?.startsWith('#')) setAssistantBorder(vars['--tavern-assistant-border'])
    if (vars['--tavern-assistant-inner-border']?.startsWith('#')) setAssistantInnerBorder(vars['--tavern-assistant-inner-border'])
    if (vars['--tavern-user-bg']?.startsWith('#')) setUserBg(vars['--tavern-user-bg'])
    if (vars['--tavern-user-border']?.startsWith('#')) setUserBorder(vars['--tavern-user-border'])
    if (vars['--tavern-text']?.startsWith('#')) setTextColor(vars['--tavern-text'])
    const rawStyle = vars['--tavern-bubble-style']
    if (rawStyle === 'double-frame' || rawStyle === 'card' || rawStyle === 'glass' || rawStyle === 'plain') {
      setBubbleStyle(rawStyle)
    }
    if (vars['--tavern-font-size']) {
      const parsedSize = Number.parseFloat(vars['--tavern-font-size'])
      if (Number.isFinite(parsedSize) && parsedSize >= 13 && parsedSize <= 24) setFontSizePx(Math.round(parsedSize))
    }
    if (vars['--tavern-narrative-font']) {
      setNarrativeFont(vars['--tavern-narrative-font'].toLowerCase().includes('serif') ? 'serif' : 'sans')
    }
    if (vars['--tavern-bubble-radius']) {
      const parsed = Number.parseInt(vars['--tavern-bubble-radius'], 10)
      if (Number.isFinite(parsed) && parsed >= 4 && parsed <= 28) setBubbleRadius(parsed)
    }
    if (vars['--tavern-bg-image']?.startsWith('url(')) {
      const inner = vars['--tavern-bg-image'].slice(4, -1).replace(/^["']|["']$/gu, '')
      setBackdropUrl(inner)
    }
    if (vars['--tavern-bg-blur']) {
      const parsed = Number.parseInt(vars['--tavern-bg-blur'], 10)
      if (Number.isFinite(parsed)) setBackdropBlur(parsed)
    }
    if (vars['--tavern-bg-opacity']) {
      const parsed = Number.parseFloat(vars['--tavern-bg-opacity'])
      if (Number.isFinite(parsed)) setBackdropOpacity(Math.round(parsed * 100))
    }
    setVisualMode(activeTheme.mode)
    setVisualPresetName(activeTheme.name)
  }, [activeTheme])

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

  const selectAtmospherePreset = (preset: VisualAtmospherePreset) => {
    setVisualPresetName(preset.name)
    setVisualMode(preset.mode)
    setBubbleStyle(preset.bubbleStyle)
    setAccentColor(preset.accent)
    setQuoteColor(preset.quoteColor)
    setAssistantBg(preset.assistantBg)
    setAssistantBorder(preset.assistantBorder)
    setAssistantInnerBorder(preset.assistantInnerBorder)
    setUserBg(preset.userBg)
    setUserBorder(preset.userBorder)
    setTextColor(preset.textColor)
    setNarrativeFont(preset.font)
    setFontSizePx(preset.fontSize)
    setBubbleRadius(preset.radius)
  }

  const handleBackdropUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    if (file.size > MAX_BACKDROP_BYTES) {
      onError(`Backdrop image exceeds ${String(Math.round(MAX_BACKDROP_BYTES / (1024 * 1024)))} MiB limit`)
      return
    }
    try {
      const dataUrl = await readFileAsDataUrl(file)
      setBackdropUrl(dataUrl)
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    }
  }

  const saveAndApplyVisualTheme = async () => {
    setBusy(true)
    try {
      const variables: Record<string, string> = {
        ...(activeTheme?.variables ?? {}),
        '--tavern-bubble-style': bubbleStyle,
        '--tavern-accent': accentColor,
        '--tavern-quote-color': quoteColor,
        '--tavern-assistant-bg': assistantBg,
        '--tavern-assistant-border': assistantBorder,
        '--tavern-assistant-inner-border': assistantInnerBorder,
        '--tavern-user-bg': userBg,
        '--tavern-user-border': userBorder,
        '--tavern-text': textColor,
        '--tavern-user-text': textColor,
        '--tavern-font-size': `${fontSizePx}px`,
        '--tavern-narrative-font': narrativeFont === 'serif' ? FONT_SERIF_STACK : FONT_SANS_STACK,
        '--tavern-font-family': narrativeFont === 'serif' ? FONT_SERIF_STACK : FONT_SANS_STACK,
        '--tavern-bubble-radius': `${bubbleRadius}px`,
        '--tavern-bg-blur': `${backdropBlur}px`,
        '--tavern-bg-opacity': backdropUrl !== '' ? (backdropOpacity / 100).toFixed(2) : '0',
      }
      if (backdropUrl !== '') {
        variables['--tavern-bg-image'] = `url("${backdropUrl}")`
      } else {
        delete variables['--tavern-bg-image']
      }
      const updated = await tavernApi.upsertTheme({
        ...(activeTheme !== null ? { id: activeTheme.id } : {}),
        name: visualPresetName.trim() || 'Pure Tavern Custom',
        mode: visualMode,
        variables,
        ...(activeTheme?.customCss !== undefined ? { customCss: activeTheme.customCss } : {}),
        active: true,
      })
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
      <input
        ref={backdropInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className={css.hiddenInput}
        onChange={(e) => { void handleBackdropUpload(e) }}
      />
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
        <div className={css.sectionTitle}>{t('themes.visualTitle')}</div>
        <div className={css.statusLine}>{t('themes.quickPresets')}</div>
        <div className={css.tagFilterRow}>
          {ATMOSPHERE_PRESETS.map(preset => (
            <button
              key={preset.id}
              type="button"
              className={visualPresetName === preset.name ? `${css.tagFilterBtn} ${css.tagFilterBtnActive}` : css.tagFilterBtn}
              onClick={() => { selectAtmospherePreset(preset) }}
            >
              {preset.name}
            </button>
          ))}
        </div>
        <div className={css.statusLine}>{t('themes.bubbleStyle')}</div>
        <div className={css.tagFilterRow}>
          {([
            ['double-frame', t('themes.bubbleStyleDouble')],
            ['card', t('themes.bubbleStyleCard')],
            ['glass', t('themes.bubbleStyleGlass')],
            ['plain', t('themes.bubbleStylePlain')],
          ] as const).map(([styleId, label]) => (
            <button
              key={styleId}
              type="button"
              className={bubbleStyle === styleId ? `${css.tagFilterBtn} ${css.tagFilterBtnActive}` : css.tagFilterBtn}
              onClick={() => { setBubbleStyle(styleId) }}
            >
              {label}
            </button>
          ))}
        </div>
        <div className={css.colorSwatchRow}>
          <label>
            {t('themes.assistantBg')}
            {' '}
            <input
              type="color"
              className={css.colorInput}
              value={assistantBg}
              onChange={(e) => { setAssistantBg(e.target.value) }}
            />
          </label>
          <label>
            {t('themes.assistantBorder')}
            {' '}
            <input
              type="color"
              className={css.colorInput}
              value={assistantBorder}
              onChange={(e) => { setAssistantBorder(e.target.value) }}
            />
          </label>
          {bubbleStyle === 'double-frame' && (
            <label>
              {t('themes.assistantInnerBorder')}
              {' '}
              <input
                type="color"
                className={css.colorInput}
                value={assistantInnerBorder}
                onChange={(e) => { setAssistantInnerBorder(e.target.value) }}
              />
            </label>
          )}
          <label>
            {t('themes.userBg')}
            {' '}
            <input
              type="color"
              className={css.colorInput}
              value={userBg}
              onChange={(e) => { setUserBg(e.target.value) }}
            />
          </label>
          <label>
            {t('themes.userBorder')}
            {' '}
            <input
              type="color"
              className={css.colorInput}
              value={userBorder}
              onChange={(e) => { setUserBorder(e.target.value) }}
            />
          </label>
          <label>
            {t('themes.textColor')}
            {' '}
            <input
              type="color"
              className={css.colorInput}
              value={textColor}
              onChange={(e) => { setTextColor(e.target.value) }}
            />
          </label>
          <label>
            {t('themes.accentColor')}
            {' '}
            <input
              type="color"
              className={css.colorInput}
              value={accentColor}
              onChange={(e) => { setAccentColor(e.target.value) }}
            />
          </label>
          <label>
            {t('themes.quoteColor')}
            {' '}
            <input
              type="color"
              className={css.colorInput}
              value={quoteColor}
              onChange={(e) => { setQuoteColor(e.target.value) }}
            />
          </label>
          <label>
            {t('themes.fontFamily')}
            {' '}
            <select
              className={css.input}
              value={narrativeFont}
              onChange={(e) => { setNarrativeFont(e.target.value === 'serif' ? 'serif' : 'sans') }}
            >
              <option value="sans">{t('themes.fontSans')}</option>
              <option value="serif">{t('themes.fontSerif')}</option>
            </select>
          </label>
          <label>
            {t('themes.visualMode')}
            {' '}
            <select
              className={css.input}
              aria-label={t('themes.visualMode')}
              value={visualMode}
              onChange={(e) => { setVisualMode(e.target.value === 'light' ? 'light' : 'dark') }}
            >
              <option value="dark">{t('themes.modeDark')}</option>
              <option value="light">{t('themes.modeLight')}</option>
            </select>
          </label>
        </div>
        <div className={css.rangeRow}>
          <span>{t('themes.fontSizeValue', { value: String(fontSizePx) })}</span>
          <input
            type="range"
            min={14}
            max={22}
            value={fontSizePx}
            className={css.rangeInput}
            onChange={(e) => { setFontSizePx(Number(e.target.value)) }}
          />
        </div>
        <div className={css.rangeRow}>
          <span>{t('themes.bubbleRadiusValue', { value: String(bubbleRadius) })}</span>
          <input
            type="range"
            min={6}
            max={28}
            value={bubbleRadius}
            className={css.rangeInput}
            onChange={(e) => { setBubbleRadius(Number(e.target.value)) }}
          />
        </div>
        <div className={css.row}>
          <span className={css.statusLine}>{t('themes.backdropImage')}</span>
          <button type="button" className={css.btn} disabled={busy} onClick={() => { backdropInputRef.current?.click() }}>
            {t('themes.uploadBackdrop')}
          </button>
          {backdropUrl !== '' && (
            <button type="button" className={css.btn} disabled={busy} onClick={() => { setBackdropUrl('') }}>
              {t('themes.clearBackdrop')}
            </button>
          )}
        </div>
        {backdropUrl !== '' && (
          <>
            <div className={css.rangeRow}>
              <span>{t('themes.backdropBlurValue', { value: String(backdropBlur) })}</span>
              <input
                type="range"
                min={0}
                max={24}
                value={backdropBlur}
                className={css.rangeInput}
                onChange={(e) => { setBackdropBlur(Number(e.target.value)) }}
              />
            </div>
            <div className={css.rangeRow}>
              <span>{t('themes.backdropOpacityValue', { value: String(backdropOpacity) })}</span>
              <input
                type="range"
                min={5}
                max={75}
                value={backdropOpacity}
                className={css.rangeInput}
                onChange={(e) => { setBackdropOpacity(Number(e.target.value)) }}
              />
            </div>
          </>
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div
            style={{
              alignSelf: 'flex-end',
              maxWidth: '86%',
              padding: '8px 12px',
              borderRadius: `${bubbleRadius}px`,
              background: userBg,
              border: `1.5px solid ${userBorder}`,
              color: textColor,
              fontSize: `${Math.max(12, fontSizePx - 2)}px`,
            }}
          >
            {t('themes.previewUser')}
          </div>
          <div
            className={css.themePreviewCard}
            style={{
              borderRadius: bubbleStyle === 'plain' ? '0px' : `${bubbleRadius}px`,
              fontFamily: narrativeFont === 'serif' ? FONT_SERIF_STACK : FONT_SANS_STACK,
              fontSize: `${Math.max(13, fontSizePx - 1)}px`,
              background: bubbleStyle === 'plain' ? 'transparent' : assistantBg,
              color: textColor,
              borderTop: bubbleStyle === 'plain'
                ? 'none'
                : bubbleStyle === 'double-frame'
                  ? `2px solid ${assistantBorder}`
                  : `1px solid ${assistantBorder}`,
              borderRight: bubbleStyle === 'plain'
                ? 'none'
                : bubbleStyle === 'double-frame'
                  ? `2px solid ${assistantBorder}`
                  : `1px solid ${assistantBorder}`,
              borderBottom: bubbleStyle === 'plain'
                ? 'none'
                : bubbleStyle === 'double-frame'
                  ? `2px solid ${assistantBorder}`
                  : `1px solid ${assistantBorder}`,
              borderLeft: bubbleStyle === 'plain'
                ? 'none'
                : bubbleStyle === 'card'
                  ? `3px solid ${accentColor}`
                  : bubbleStyle === 'double-frame'
                    ? `2px solid ${assistantBorder}`
                    : `1px solid ${assistantBorder}`,
              boxShadow: bubbleStyle === 'double-frame'
                ? `inset 0 0 0 4px ${assistantBg}, inset 0 0 0 5.5px ${assistantInnerBorder}`
                : undefined,
              padding: bubbleStyle === 'double-frame' ? '14px 16px' : undefined,
            }}
          >
            <div style={{ color: accentColor, fontWeight: 600 }}>{visualPresetName}</div>
            <div>
              {t('themes.previewNarration')}
              <span style={{ color: quoteColor }}>{t('themes.previewQuote')}</span>
            </div>
          </div>
        </div>
        <div className={css.row}>
          <button
            type="button"
            className={`${css.btn} ${css.btnPrimary}`}
            disabled={busy}
            onClick={() => { void saveAndApplyVisualTheme() }}
          >
            {t('themes.applyVisual')}
          </button>
        </div>
      </div>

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
