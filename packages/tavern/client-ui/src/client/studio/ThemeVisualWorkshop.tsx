import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { TavernThemeRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { applyTavernThemeToDocument, tavernApi } from '../api.ts'
import { TAVERN_UI_NS, type TavernUiKey } from '../locales.ts'
import css from '../tavern-ui.module.css'

export interface ThemeVisualWorkshopProps {
  readonly activeTheme: TavernThemeRecord | null
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly busy: boolean
  readonly onBusyChange: (busy: boolean) => void
  readonly onThemeModeChange?: ((mode: 'dark' | 'light') => void) | undefined
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
}

type TavernBubbleStyle = 'double-frame' | 'card' | 'glass' | 'plain'

interface VisualAtmospherePreset {
  readonly id: string
  readonly nameKey: TavernUiKey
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
    nameKey: 'themes.atmosphereBlush',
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
    nameKey: 'themes.atmosphereObsidian',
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
    nameKey: 'themes.atmosphereAtelier',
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
    nameKey: 'themes.atmosphereGothic',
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
    nameKey: 'themes.atmosphereEmerald',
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
    nameKey: 'themes.atmosphereCyber',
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
    nameKey: 'themes.atmosphereNovel',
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
const READER_MODE_STORAGE_KEY = 'dsh:tavern:reader-mode'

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

/** Read the persisted Novel Reader Mode preference without throwing when storage is blocked. */
function readStoredReaderMode(): boolean {
  try {
    return localStorage.getItem(READER_MODE_STORAGE_KEY) === 'novel'
  } catch {
    return false
  }
}

/** Apply and persist the Novel Reader Mode preference on the document root. */
function applyReaderMode(enabled: boolean): void {
  try {
    localStorage.setItem(READER_MODE_STORAGE_KEY, enabled ? 'novel' : 'off')
  } catch {
    // Storage may be unavailable; the in-document attribute still reflects the toggle.
  }
  const root = document.documentElement
  if (enabled) root.dataset['tavernReaderMode'] = 'novel'
  else delete root.dataset['tavernReaderMode']
}

/** Visual appearance and dialogue-bubble workshop with localized presets and Novel Reader Mode. */
export function ThemeVisualWorkshop({
  activeTheme, t, busy, onBusyChange, onThemeModeChange, onReload, onStatus, onError,
}: ThemeVisualWorkshopProps): ReactNode {
  const backdropInputRef = useRef<HTMLInputElement | null>(null)
  const [visualPresetName, setVisualPresetName] = useState(t('themes.atmosphereObsidian'))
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
  const [readerMode, setReaderMode] = useState(readStoredReaderMode)
  const [curatedPresets, setCuratedPresets] = useState<readonly TavernThemeRecord[] | null>(null)
  const [curatedLoading, setCuratedLoading] = useState(false)

  useEffect(() => {
    if (readStoredReaderMode()) applyReaderMode(true)
  }, [])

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

  const selectAtmospherePreset = (preset: VisualAtmospherePreset) => {
    setVisualPresetName(t(preset.nameKey))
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
    onBusyChange(true)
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
      if (readerMode) document.documentElement.dataset['tavernReaderMode'] = 'novel'
      onThemeModeChange?.(updated.mode)
      onStatus(t('studio.themeApplied', { name: updated.name }))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      onBusyChange(false)
    }
  }

  const loadCuratedPresets = async () => {
    if (curatedPresets !== null || curatedLoading) return
    setCuratedLoading(true)
    try {
      setCuratedPresets(await tavernApi.listThemePresets())
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setCuratedLoading(false)
    }
  }

  const applyCuratedPreset = async (preset: TavernThemeRecord) => {
    onBusyChange(true)
    try {
      const updated = await tavernApi.upsertTheme({ ...preset, active: true })
      applyTavernThemeToDocument(updated)
      const novel = updated.variables['--tavern-reader-mode'] === 'novel'
      setReaderMode(novel)
      applyReaderMode(novel)
      onThemeModeChange?.(preset.mode)
      onStatus(t('studio.themeApplied', { name: updated.name }))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      onBusyChange(false)
    }
  }

  const toggleReaderMode = (enabled: boolean) => {
    setReaderMode(enabled)
    applyReaderMode(enabled)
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
        <div className={css.sectionTitle}>{t('themes.visualTitle')}</div>
        <div className={css.statusLine}>{t('themes.quickPresets')}</div>
        <div className={css.tagFilterRow}>
          {ATMOSPHERE_PRESETS.map(preset => (
            <button
              key={preset.id}
              type="button"
              className={visualPresetName === t(preset.nameKey) ? `${css.tagFilterBtn} ${css.tagFilterBtnActive}` : css.tagFilterBtn}
              onClick={() => { selectAtmospherePreset(preset) }}
            >
              {t(preset.nameKey)}
            </button>
          ))}
        </div>
        <label className={css.toggleRow}>
          <input
            type="checkbox"
            data-testid="novel-reader-mode-toggle"
            checked={readerMode}
            onChange={(e) => { toggleReaderMode(e.target.checked) }}
          />
          <span>{t('themes.readerModeLabel')}</span>
        </label>
        <details
          className={css.detailsDisclosure}
          data-testid="curated-theme-presets-fold"
          onToggle={(e) => { if (e.currentTarget.open) void loadCuratedPresets() }}
        >
          <summary className={css.detailsSummary}>{t('themes.curatedPresetsTitle')}</summary>
          <div className={css.subSection}>
            {curatedPresets?.map(preset => (
              <div key={preset.id} className={css.cardRow}>
                <div className={css.cardInfo}>
                  <div className={css.cardName}>{preset.name}</div>
                  <div className={css.cardPreview}>{preset.mode}</div>
                </div>
                <button
                  type="button"
                  className={`${css.btn} ${css.btnPrimary}`}
                  disabled={busy}
                  onClick={() => { void applyCuratedPreset(preset) }}
                >
                  {t('themes.applyPreset')}
                </button>
              </div>
            ))}
          </div>
        </details>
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
    </>
  )
}
