import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernCardSummary,
  TavernCastMember,
  TavernMemoryEntry,
  TavernPreset,
  TavernQuickReply,
  TavernRegexRule,
  TavernScriptRecord,
  TavernThemeRecord,
  TavernUserProfile,
  TavernWorldInfoBook,
  TavernWritingSkill,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import { CardsTab } from './studio/CardsTab.tsx'
import { PresetsTab } from './studio/PresetsTab.tsx'
import { ProfileThemeTab } from './studio/ProfileThemeTab.tsx'
import { StoryCastTab } from './studio/StoryCastTab.tsx'
import { WorldRegexTab } from './studio/WorldRegexTab.tsx'
import { WritingSkillsSection } from './studio/WritingSkillsSection.tsx'
import css from './tavern-ui.module.css'

/** Studio 子页签标识。 */
export type TavernStudioSubTab = 'cards' | 'presets' | 'world' | 'story' | 'profile'

/** 右侧栏酒馆工作室宿主注入能力。 */
export interface TavernStudioInjected {
  readonly sessionId: SessionId
  readonly sessions: { readonly tavern?: ISessions['tavern'] | undefined }
  readonly activeScenario?: { readonly workspaceId: string; readonly title: string } | undefined
  readonly onEditScenario?: ((workspaceId: string, title: string) => void) | undefined
  readonly onCreateScenario?: (() => void) | undefined
  readonly onQuickRepliesChanged?: (items: readonly TavernQuickReply[]) => void
  readonly onAssetsChanged?: (() => Promise<void> | void) | undefined
  readonly onThemeModeChange?: ((mode: 'dark' | 'light') => void) | undefined
}

type TavernStudioProps = PropsRuntime<'sidebar.right.pane.tab'>
  & InjectFace<TavernStudioInjected>
  & PropsLocale<typeof TAVERN_UI_NS>

function readStudioNavParams(params: unknown): {
  readonly sessionId?: SessionId | undefined
  readonly tab?: TavernStudioSubTab | undefined
} {
  if (params === null || typeof params !== 'object') return {}
  const rec = params as { readonly sessionId?: unknown; readonly tab?: unknown }
  const sid = typeof rec.sessionId === 'string' ? (rec.sessionId as SessionId) : undefined
  const sub = rec.tab === 'cards' || rec.tab === 'presets' || rec.tab === 'world' || rec.tab === 'story' || rec.tab === 'profile'
    ? rec.tab
    : undefined
  return { sessionId: sid, tab: sub }
}

/**
 * Pure Tavern 综合资产与世界工作室右侧栏面板：
 * 角色卡库、预设参数、世界书/正则测试、10 块剧本与记忆、用户三态档案与主题配置。
 */
export function TavernStudioPanel({
  useTabInfo, sessionId, sessions, activeScenario, onEditScenario, onCreateScenario,
  onQuickRepliesChanged, onAssetsChanged, onThemeModeChange, t,
}: TavernStudioProps): ReactNode {
  const { tab } = useTabInfo()
  const navParams = readStudioNavParams(tab.navigation.params)
  const activeSessionId = navParams.sessionId ?? sessionId

  const [subTab, setSubTab] = useState<TavernStudioSubTab>(navParams.tab ?? 'cards')
  const [cards, setCards] = useState<TavernCardSummary[]>([])
  const [presets, setPresets] = useState<TavernPreset[]>([])
  const [worldBooks, setWorldBooks] = useState<TavernWorldInfoBook[]>([])
  const [regexRules, setRegexRules] = useState<TavernRegexRule[]>([])
  const [scripts, setScripts] = useState<TavernScriptRecord[]>([])
  const [memories, setMemories] = useState<TavernMemoryEntry[]>([])
  const [cast, setCast] = useState<TavernCastMember[]>([])
  const [profile, setProfile] = useState<TavernUserProfile | null>(null)
  const [themes, setThemes] = useState<TavernThemeRecord[]>([])
  const [quickReplies, setQuickReplies] = useState<TavernQuickReply[]>([])
  const [writingSkills, setWritingSkills] = useState<TavernWritingSkill[]>([])
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const reloadSeq = useRef(0)

  useEffect(() => {
    if (navParams.tab !== undefined) setSubTab(navParams.tab)
  }, [navParams.tab])

  const reloadAll = useCallback(async () => {
    setErrorMsg(null)
    // A response for a previously active session must not land after the user
    // switched sessions or unmounted the panel.
    const requestId = ++reloadSeq.current
    try {
      const [
        nextCards, nextPresets, nextBooks, nextRules, nextScripts,
        nextMemories, nextCast, nextProfile, nextThemes, nextQr, nextSkills,
      ] = await Promise.all([
        tavernApi.listCards(),
        tavernApi.listPresets(),
        tavernApi.listWorldBooks(),
        tavernApi.listRegexRules(),
        tavernApi.listScripts(),
        tavernApi.listMemories(activeSessionId),
        tavernApi.listCast(activeSessionId),
        tavernApi.getUserProfile(),
        tavernApi.listThemes(),
        tavernApi.listQuickReplies(),
        tavernApi.listWritingSkills().catch(() => []),
      ])
      if (requestId !== reloadSeq.current) return
      setCards(nextCards)
      setPresets(nextPresets)
      setWorldBooks(nextBooks)
      setRegexRules(nextRules)
      setScripts(nextScripts)
      setMemories(nextMemories)
      setCast(nextCast)
      setProfile(nextProfile)
      setThemes(nextThemes)
      setQuickReplies(nextQr)
      setWritingSkills(Array.isArray(nextSkills) ? nextSkills : [])
      onQuickRepliesChanged?.(nextQr)
      void onAssetsChanged?.()
    } catch (error: unknown) {
      if (requestId !== reloadSeq.current) return
      setErrorMsg(error instanceof Error ? error.message : String(error))
    }
  }, [activeSessionId, onAssetsChanged, onQuickRepliesChanged])

  useEffect(() => {
    void reloadAll()
    return () => { reloadSeq.current += 1 }
  }, [reloadAll])

  const tabs: Array<{ key: TavernStudioSubTab; label: string }> = [
    { key: 'cards', label: t('nav.cards') },
    { key: 'presets', label: t('nav.presets') },
    { key: 'world', label: t('nav.world') },
    { key: 'story', label: t('nav.story') },
    { key: 'profile', label: t('nav.profile') },
  ]

  return (
    <div className={css.panel}>
      {(activeScenario !== undefined || onCreateScenario !== undefined) && (
        <div className={css.scenarioBanner}>
          <span>
            {activeScenario !== undefined
              ? t('scenario.studioBadge', { name: activeScenario.title })
              : t('scenario.studioFreeformBadge')}
          </span>
          <div className={css.bannerActions}>
            {activeScenario !== undefined && onEditScenario !== undefined && (
              <button
                type="button"
                className={css.pillBtn}
                onClick={() => { onEditScenario(activeScenario.workspaceId, activeScenario.title) }}
              >
                {t('scenario.studioEditBtn')}
              </button>
            )}
            {onCreateScenario !== undefined && (
              <button
                type="button"
                className={`${css.pillBtn} ${css.pillBtnPrimary}`}
                onClick={() => { onCreateScenario() }}
              >
                {t('scenario.studioCreateBtn')}
              </button>
            )}
          </div>
        </div>
      )}
      <div className={css.tabBarSegmented} role="tablist">
        {tabs.map((item, index) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            id={`tavern-studio-tab-${item.key}`}
            aria-selected={subTab === item.key}
            // Only the selected tab has a rendered panel to point at.
            {...(subTab === item.key ? { 'aria-controls': `tavern-studio-panel-${item.key}` } : {})}
            // Roving tabindex: the tablist is one tab stop, arrows move within it.
            tabIndex={subTab === item.key ? 0 : -1}
            className={css.tabBtn}
            data-active={subTab === item.key}
            onClick={() => { setSubTab(item.key) }}
            onKeyDown={(event) => {
              const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
              if (step === 0) return
              event.preventDefault()
              const next = tabs[(index + step + tabs.length) % tabs.length]
              // `tabs` is a five-entry literal and `index` comes from its `map`, so
              // the modulo always names an entry; the check satisfies the indexed
              // access type.
              /* v8 ignore next -- the modulo always names an existing tab */
              if (next === undefined) return
              setSubTab(next.key)
              document.getElementById(`tavern-studio-tab-${next.key}`)?.focus()
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div
        className={css.scrollBody}
        role="tabpanel"
        id={`tavern-studio-panel-${subTab}`}
        aria-labelledby={`tavern-studio-tab-${subTab}`}
      >
        {statusMsg !== null && <div className={css.statusLine}>{statusMsg}</div>}
        {errorMsg !== null && <div className={css.errorLine}>{errorMsg}</div>}

        {subTab === 'cards' && (
          <CardsTab
            sessionId={activeSessionId}
            sessions={sessions}
            cards={cards}
            t={t}
            onReload={reloadAll}
            onStatus={setStatusMsg}
            onError={setErrorMsg}
          />
        )}
        {subTab === 'presets' && (
          <PresetsTab
            presets={presets}
            t={t}
            onReload={reloadAll}
            onStatus={setStatusMsg}
            onError={setErrorMsg}
          />
        )}
        {subTab === 'world' && (
          <WorldRegexTab
            worldBooks={worldBooks}
            regexRules={regexRules}
            t={t}
            onReload={reloadAll}
            onStatus={setStatusMsg}
            onError={setErrorMsg}
          />
        )}
        {subTab === 'story' && (
          <>
            <StoryCastTab
              sessionId={activeSessionId}
              scripts={scripts}
              memories={memories}
              cast={cast}
              t={t}
              onReload={reloadAll}
              onStatus={setStatusMsg}
              onError={setErrorMsg}
            />
            <WritingSkillsSection
              skills={writingSkills}
              t={t}
              onReload={reloadAll}
              onStatus={setStatusMsg}
              onError={setErrorMsg}
            />
          </>
        )}
        {subTab === 'profile' && (
          <ProfileThemeTab
            sessionId={activeSessionId}
            profile={profile}
            themes={themes}
            quickReplies={quickReplies}
            t={t}
            {...(onThemeModeChange !== undefined ? { onThemeModeChange } : {})}
            onReload={reloadAll}
            onStatus={setStatusMsg}
            onError={setErrorMsg}
          />
        )}
      </div>
    </div>
  )
}
