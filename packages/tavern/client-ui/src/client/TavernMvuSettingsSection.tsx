import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernBackgroundView } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import { TavernBudgetRecallSection } from './TavernMvuExtras.tsx'
import { TavernAuthorsNoteCard } from './TavernSceneRadar.tsx'
import css from './tavern-ui.module.css'

/** One selectable background-settlement model route. */
export interface TavernBackgroundModelOption {
  readonly provider: string
  readonly model: string
  readonly label: string
}

/** One transcript line returned by the session history search route. */
interface TavernHistoryMatch {
  readonly floor: number
  readonly seq: number
  readonly role: string
  readonly snippet: string
}

/** Recent floor summary item used for targeted agent debugging. */
export interface TavernRecentFloorSummary {
  readonly floor: number
  readonly seq: number
  readonly preview: string
}

/** Props for the session settings and injection controls disclosure fold. */
export interface TavernMvuSettingsFoldProps {
  readonly sessionId: SessionId
  readonly loading: boolean
  readonly playerName: string
  readonly onPlayerNameChange: (value: string) => void
  readonly onSaveName: () => Promise<void>
  readonly settings: TavernBackgroundView['settings'] | undefined
  readonly backgroundModels: readonly TavernBackgroundModelOption[]
  readonly onApplySettings: (patch: Parameters<typeof tavernApi.updateSettings>[1]) => Promise<void>
  readonly anOpen: boolean
  readonly anContent: string
  readonly anEnabled: boolean
  readonly anDepth: number
  readonly anInterval: number
  readonly anStatus: string | null
  readonly onOpenAuthorsNote: () => void
  readonly onAnContentChange: (value: string) => void
  readonly onAnEnabledChange: (value: boolean) => void
  readonly onAnDepthChange: (value: number) => void
  readonly onAnIntervalChange: (value: number) => void
  readonly onSaveAuthorsNote: () => Promise<void>
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
}

/** Props for the history full-text search, story export, and agent debug section. */
export interface TavernMvuHistoryDebugSectionProps {
  readonly sessionId: SessionId
  readonly loading: boolean
  readonly recentFloors: readonly TavernRecentFloorSummary[] | undefined
  readonly onDebugSession?: ((sessionId: SessionId, floor?: number) => void) | undefined
  readonly onError: (message: string) => void
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
}

/** Execute a history search and adopt its matches only if the session is still active. */
async function runHistorySearch(
  sessionId: SessionId,
  query: string,
  activeSessionRef: { readonly current: SessionId },
  onMatches: (matches: readonly TavernHistoryMatch[]) => void,
  onError: (message: string) => void,
): Promise<void> {
  try {
    const res = await tavernApi.searchSessionHistory(sessionId, query)
    if (activeSessionRef.current !== sessionId) return
    onMatches(res.matches)
  } catch (err: unknown) {
    if (activeSessionRef.current !== sessionId) return
    onError(err instanceof Error ? err.message : String(err))
  }
}

/**
 * 本局称呼、提示词注入模式、后台模型、Author's Note 与上下文预算折叠区。
 * @param props - 当前会话设置、称呼状态、Author's Note 表单与回调。
 * @returns 折叠设置的 `<details>` 区块。
 */
export function TavernMvuSettingsFold({
  sessionId,
  loading,
  playerName,
  onPlayerNameChange,
  onSaveName,
  settings,
  backgroundModels,
  onApplySettings,
  anOpen,
  anContent,
  anEnabled,
  anDepth,
  anInterval,
  anStatus,
  onOpenAuthorsNote,
  onAnContentChange,
  onAnEnabledChange,
  onAnDepthChange,
  onAnIntervalChange,
  onSaveAuthorsNote,
  t,
}: TavernMvuSettingsFoldProps): ReactNode {
  const selectedBackgroundModel = settings?.backgroundModel ?? null
  const backgroundModelValue = selectedBackgroundModel === null
    ? ''
    : `${selectedBackgroundModel.provider}::${selectedBackgroundModel.model}`
  const selectedModelListed = selectedBackgroundModel === null
    || backgroundModels.some(o =>
      o.provider === selectedBackgroundModel.provider && o.model === selectedBackgroundModel.model)

  return (
    <details className={css.detailsDisclosure} data-testid="mvu-session-settings-fold">
      <summary className={css.detailsSummary}>{t('status.playerTitle')}</summary>
      <div className={css.subSection}>
        <div className={css.row}>
          <input
            type="text"
            className={`${css.input} ${css.inputGrow}`}
            value={playerName}
            aria-label={t('status.playerTitle')}
            onChange={(e) => { onPlayerNameChange(e.target.value) }}
          />
          <button type="button" className={css.btn} disabled={loading} onClick={() => { void onSaveName() }}>
            {t('status.playerSave')}
          </button>
        </div>
        {settings !== undefined && (
          <>
            <label className={css.toggleRow}>
              <input
                type="checkbox"
                checked={settings.autoCandidates}
                onChange={(e) => {
                  void onApplySettings({ autoCandidates: e.target.checked })
                }}
              />
              <span>{t('status.autoCandidates')}</span>
            </label>
            <label className={css.toggleRow}>
              <input
                type="checkbox"
                checked={settings.mvuInjectMode === 'display-only'}
                onChange={(e) => {
                  void onApplySettings({
                    mvuInjectMode: e.target.checked ? 'display-only' : 'summary',
                  })
                }}
              />
              <span>{t('status.mvuDisplayOnly')}</span>
            </label>
            <label className={css.controlRow}>
              <span className={css.controlLabel}>{t('status.promptModeLabel')}</span>
              <select
                className={`${css.select} ${css.controlSelect}`}
                value={settings.promptMode}
                onChange={(e) => {
                  const mode = e.target.value as 'full' | 'high-freedom' | 'minimal'
                  void onApplySettings({ promptMode: mode })
                }}
              >
                <option value="full">{t('status.promptModeFull')}</option>
                <option value="high-freedom">{t('status.promptModeHighFreedom')}</option>
                <option value="minimal">{t('status.promptModeMinimal')}</option>
              </select>
            </label>
            <label className={css.controlRow}>
              <span className={css.controlLabel}>{t('status.backgroundModel')}</span>
              <select
                className={`${css.select} ${css.controlSelect}`}
                aria-label={t('status.backgroundModel')}
                value={backgroundModelValue}
                onChange={(e) => {
                  const value = e.target.value
                  if (value === '') {
                    void onApplySettings({ backgroundModel: null })
                    return
                  }
                  const separator = value.indexOf('::')
                  void onApplySettings({
                    backgroundModel: { provider: value.slice(0, separator), model: value.slice(separator + 2) },
                  })
                }}
              >
                <option value="">{t('status.backgroundModelDefault')}</option>
                {selectedBackgroundModel !== null && !selectedModelListed && (
                  <option value={backgroundModelValue}>
                    {selectedBackgroundModel.provider} / {selectedBackgroundModel.model}
                  </option>
                )}
                {backgroundModels.map(option => (
                  <option key={`${option.provider}::${option.model}`} value={`${option.provider}::${option.model}`}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            {settings.promptMode !== 'minimal' && (
              <TavernAuthorsNoteCard
                open={anOpen}
                disabled={loading}
                content={anContent}
                enabled={anEnabled}
                depth={anDepth}
                interval={anInterval}
                status={anStatus}
                onOpen={onOpenAuthorsNote}
                onContentChange={onAnContentChange}
                onEnabledChange={onAnEnabledChange}
                onDepthChange={onAnDepthChange}
                onIntervalChange={onAnIntervalChange}
                onSave={() => { void onSaveAuthorsNote() }}
                t={t}
              />
            )}
            {settings.promptMode !== 'minimal' && (
              <details className={css.detailsDisclosure}>
                <summary className={css.detailsSummary}>{t('status.fineInjectTitle')}</summary>
                <div className={css.cardGrid}>
                  {(
                    [
                      ['injectWorldInfo', 'status.injectWorldInfo'],
                      ['injectPreset', 'status.injectPreset'],
                      ['injectPosture', 'status.injectPosture'],
                      ['injectGuides', 'status.injectGuides'],
                      ['injectWritingSkills', 'status.injectWritingSkills'],
                    ] as const
                  ).map(([key, labelKey]) => (
                    <label key={key} className={css.toggleRow}>
                      <input
                        type="checkbox"
                        checked={settings[key] !== false}
                        onChange={(e) => {
                          void onApplySettings({ [key]: e.target.checked })
                        }}
                      />
                      <span>{t(labelKey)}</span>
                    </label>
                  ))}
                </div>
              </details>
            )}
            <TavernBudgetRecallSection sessionId={sessionId} disabled={loading} t={t} />
          </>
        )}
      </div>
    </details>
  )
}

/**
 * 剧情楼层全文检索、故事导出与 Agent 问题排查区块；切换会话时自动清空本地检索与楼层选择状态。
 * @param props - 会话标识、加载状态、最近楼层列表与错误/调试回调。
 * @returns 历史检索与导出排查视图片段。
 */
export function TavernMvuHistoryDebugSection({
  sessionId,
  loading,
  recentFloors,
  onDebugSession,
  onError,
  t,
}: TavernMvuHistoryDebugSectionProps): ReactNode {
  const [historyQuery, setHistoryQuery] = useState('')
  const [historySearched, setHistorySearched] = useState(false)
  const [historyMatches, setHistoryMatches] = useState<readonly TavernHistoryMatch[]>([])
  const [selectedDebugFloor, setSelectedDebugFloor] = useState('')
  const activeSessionRef = useRef(sessionId)
  activeSessionRef.current = sessionId

  useEffect(() => {
    setHistoryMatches([])
    setHistorySearched(false)
    setHistoryQuery('')
    setSelectedDebugFloor('')
  }, [sessionId])

  const triggerHistorySearch = (): void => {
    const trimmed = historyQuery.trim()
    if (trimmed === '') return
    void runHistorySearch(
      sessionId,
      trimmed,
      activeSessionRef,
      (matches) => {
        setHistoryMatches(matches)
        setHistorySearched(true)
      },
      onError,
    )
  }

  return (
    <>
      <details className={css.detailsDisclosure} data-testid="mvu-history-search-fold">
        <summary className={css.detailsSummary}>{t('status.historySearchFold')}</summary>
        <div className={css.subSection}>
          <div className={css.row}>
            <input
              type="text"
              className={`${css.input} ${css.inputGrow}`}
              value={historyQuery}
              onChange={(e) => { setHistoryQuery(e.target.value) }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && historyQuery.trim() !== '') {
                  triggerHistorySearch()
                }
              }}
              aria-label={t('status.historySearchPlaceholder')}
              placeholder={t('status.historySearchPlaceholder')}
            />
            <button
              type="button"
              className={css.btn}
              disabled={loading || historyQuery.trim() === ''}
              onClick={triggerHistorySearch}
            >
              {t('status.historySearchBtn')}
            </button>
          </div>
          {historySearched && historyMatches.length === 0 && (
            <div className={css.statusLine}>{t('status.historySearchEmpty')}</div>
          )}
          {historyMatches.map(m => (
            <div key={`${m.seq}-${m.floor}`} className={css.historyMatchCard}>
              <div className={css.historyMatchMeta}>
                <span>{t('status.historyFloorLabel', { floor: String(m.floor) })}</span>
                <span>{m.role === 'assistant' ? t('world.roleAssistant') : t('world.roleUser')}</span>
              </div>
              <div className={css.historyMatchSnippet}>{m.snippet}</div>
            </div>
          ))}
        </div>
      </details>

      <div className={css.section}>
        <div className={css.row}>
          <button
            type="button"
            className={css.btn}
            disabled={loading}
            onClick={() => {
              void tavernApi.exportStory(sessionId)
                .then(({ filename, markdown }) => {
                  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
                  const url = URL.createObjectURL(blob)
                  const a = document.createElement('a')
                  a.href = url
                  a.download = filename
                  a.click()
                  URL.revokeObjectURL(url)
                })
                .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
            }}
          >
            {t('status.exportStory')}
          </button>
        </div>
        {onDebugSession !== undefined && (
          <details className={css.detailsDisclosure} data-testid="mvu-debug-section">
            <summary className={css.detailsSummary}>{t('status.debugSectionTitle')}</summary>
            <div className={css.subSection}>
              {recentFloors !== undefined && recentFloors.length > 0 && (
                <label className={css.controlRow}>
                  <span className={css.controlLabel}>{t('status.debugFloorLabel')}</span>
                  <select
                    className={`${css.select} ${css.controlSelect}`}
                    aria-label={t('status.debugFloorLabel')}
                    value={selectedDebugFloor}
                    onChange={(e) => { setSelectedDebugFloor(e.target.value) }}
                  >
                    <option value="">{t('status.debugLatestFloor')}</option>
                    {recentFloors.map(f => (
                      <option key={f.floor} value={String(f.floor)}>
                        {t('status.debugFloorOption', { floor: String(f.floor), preview: f.preview })}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button
                type="button"
                className={css.btn}
                disabled={loading}
                onClick={() => {
                  if (selectedDebugFloor === '') {
                    onDebugSession(sessionId)
                    return
                  }
                  onDebugSession(sessionId, Number(selectedDebugFloor))
                }}
              >
                {t('status.debugWithAgent')}
              </button>
            </div>
          </details>
        )}
      </div>
    </>
  )
}
