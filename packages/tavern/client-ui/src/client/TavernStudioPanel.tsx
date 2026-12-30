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
import { PromptInspectorSection } from './studio/PromptInspectorSection.tsx'
import { StoryCastTab } from './studio/StoryCastTab.tsx'
import { WorldRegexTab } from './studio/WorldRegexTab.tsx'
import { WritingSkillsSection } from './studio/WritingSkillsSection.tsx'
import { TavernSandboxCard } from './TavernSandboxCard.tsx'
import css from './tavern-ui.module.css'

/** Studio 子页签标识。 */
export type TavernStudioSubTab = 'cards' | 'presets' | 'world' | 'story' | 'profile'

/** All studio sub-tabs, in the order their scopes are loaded for `'all'`. */
const STUDIO_SCOPES: readonly TavernStudioSubTab[] = ['cards', 'presets', 'world', 'story', 'profile']

/** 右侧栏酒馆工作室宿主注入能力。 */
export interface TavernStudioInjected {
  readonly sessionId: SessionId
  readonly onOpenSession: (sessionId: SessionId) => void
  readonly sessions: { readonly tavern?: ISessions['tavern'] | undefined }
  readonly activeScenario?: { readonly workspaceId: string; readonly title: string } | undefined
  readonly onEditScenario?: ((workspaceId: string, title: string) => void) | undefined
  readonly onCreateScenario?: (() => void) | undefined
  readonly onQuickRepliesChanged?: (items: readonly TavernQuickReply[]) => void
  readonly onAssetsChanged?: (() => Promise<void> | void) | undefined
  readonly onThemeModeChange?: ((mode: 'dark' | 'light') => void) | undefined
  readonly onQuoteResource?: ((sessionId: SessionId, refText: string) => void) | undefined
}

type TavernStudioProps = PropsRuntime<'sidebar.right.pane.tab'>
  & InjectFace<TavernStudioInjected>
  & PropsLocale<typeof TAVERN_UI_NS>

function readStudioNavParams(params: unknown): {
  readonly sessionId?: SessionId | undefined
  readonly tab?: TavernStudioSubTab | undefined
  readonly focusId?: string | undefined
} {
  if (params === null || typeof params !== 'object') return {}
  const rec = params as { readonly sessionId?: unknown; readonly tab?: unknown; readonly focusId?: unknown }
  const sid = typeof rec.sessionId === 'string' ? (rec.sessionId as SessionId) : undefined
  const sub = rec.tab === 'cards' || rec.tab === 'presets' || rec.tab === 'world' || rec.tab === 'story' || rec.tab === 'profile'
    ? rec.tab
    : undefined
  const focusId = typeof rec.focusId === 'string' && rec.focusId.trim() !== '' ? rec.focusId.trim() : undefined
  return { sessionId: sid, tab: sub, focusId }
}

/**
 * Pure Tavern 综合资产与世界工作室右侧栏面板：
 * 角色卡库、预设参数、世界书/正则测试、10 块剧本与记忆、用户三态档案与主题配置。
 */
export function TavernStudioPanel({
  useTabInfo, sessionId, sessions, activeScenario, onEditScenario, onCreateScenario, onOpenSession,
  onQuickRepliesChanged, onAssetsChanged, onThemeModeChange, onQuoteResource, t,
}: TavernStudioProps): ReactNode {
  const { tab } = useTabInfo()
  const navParams = readStudioNavParams(tab.navigation.params)
  const activeSessionId = navParams.sessionId ?? sessionId

  const [subTab, setSubTab] = useState<TavernStudioSubTab>(navParams.tab ?? 'cards')
  const [cards, setCards] = useState<TavernCardSummary[]>([])
  const [presets, setPresets] = useState<TavernPreset[]>([])
  const [worldBooks, setWorldBooks] = useState<TavernWorldInfoBook[]>([])
  const [regexRules, setRegexRules] = useState<TavernRegexRule[]>([])
  const [scriptList, setScriptList] = useState<{ sessionId: SessionId; scripts: TavernScriptRecord[] } | null>(null)
  const scripts = scriptList?.sessionId === activeSessionId ? scriptList.scripts : []
  const [memories, setMemories] = useState<TavernMemoryEntry[]>([])
  const [cast, setCast] = useState<TavernCastMember[]>([])
  const [profile, setProfile] = useState<TavernUserProfile | null>(null)
  const [themes, setThemes] = useState<TavernThemeRecord[]>([])
  const [quickReplies, setQuickReplies] = useState<TavernQuickReply[]>([])
  const [writingSkills, setWritingSkills] = useState<TavernWritingSkill[]>([])
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const reloadSeq = useRef(0)
  const loadedScopesRef = useRef<Set<TavernStudioSubTab>>(new Set())
  const lastSessionRef = useRef<SessionId>(activeSessionId)
  const onQuickRepliesChangedRef = useRef(onQuickRepliesChanged)
  const onAssetsChangedRef = useRef(onAssetsChanged)
  onQuickRepliesChangedRef.current = onQuickRepliesChanged
  onAssetsChangedRef.current = onAssetsChanged

  useEffect(() => {
    if (navParams.tab !== undefined) setSubTab(navParams.tab)
  }, [navParams.tab, tab.navigation.revision])

  const reloadScope = useCallback(async (scope: TavernStudioSubTab | 'all') => {
    // 切换会话后，旧局保存完成的回调不能抢占新局的加载请求。
    if (lastSessionRef.current !== activeSessionId) return
    setErrorMsg(null)
    // A response for a previously active session, an unmounted panel, or a
    // superseded reload must not commit state or fire host callbacks.
    const requestId = ++reloadSeq.current
    const commit = (apply: () => void): void => {
      if (requestId !== reloadSeq.current) return
      apply()
    }
    const loadScope = (target: TavernStudioSubTab): Promise<void> => {
      switch (target) {
        case 'cards':
          return tavernApi.listCards().then((nextCards) => {
            commit(() => {
              setCards(nextCards)
              loadedScopesRef.current.add('cards')
              void onAssetsChangedRef.current?.()
            })
          })
        case 'presets':
          return tavernApi.listPresets().then((nextPresets) => {
            commit(() => {
              setPresets(nextPresets)
              loadedScopesRef.current.add('presets')
              void onAssetsChangedRef.current?.()
            })
          })
        case 'world':
          return Promise.all([tavernApi.listWorldBooks(), tavernApi.listRegexRules()]).then(([nextBooks, nextRules]) => {
            commit(() => {
              setWorldBooks(nextBooks)
              setRegexRules(nextRules)
              loadedScopesRef.current.add('world')
            })
          })
        case 'story':
          return Promise.all([
            tavernApi.listScripts(activeSessionId),
            tavernApi.listMemories(activeSessionId),
            tavernApi.listCast(activeSessionId),
            tavernApi.listWritingSkills().catch(() => []),
          ]).then(([nextScripts, nextMemories, nextCast, nextSkills]) => {
            commit(() => {
              setScriptList({ sessionId: activeSessionId, scripts: nextScripts })
              setMemories(nextMemories)
              setCast(nextCast)
              setWritingSkills(Array.isArray(nextSkills) ? nextSkills : [])
              loadedScopesRef.current.add('story')
            })
          })
        case 'profile':
          return Promise.all([
            tavernApi.getUserProfile(),
            tavernApi.listThemes(),
            tavernApi.listQuickReplies(),
          ]).then(([nextProfile, nextThemes, nextQr]) => {
            commit(() => {
              setProfile(nextProfile)
              setThemes(nextThemes)
              setQuickReplies(nextQr)
              loadedScopesRef.current.add('profile')
              onQuickRepliesChangedRef.current?.(nextQr)
            })
          })
      }
    }
    const scopes: readonly TavernStudioSubTab[] = scope === 'all' ? STUDIO_SCOPES : [scope]
    try {
      await Promise.all(scopes.map(loadScope))
    } catch (error: unknown) {
      if (requestId !== reloadSeq.current) return
      setErrorMsg(error instanceof Error ? error.message : String(error))
    }
  }, [activeSessionId])

  useEffect(() => {
    if (lastSessionRef.current !== activeSessionId) {
      lastSessionRef.current = activeSessionId
      loadedScopesRef.current.clear()
      reloadSeq.current += 1
    }
    if (loadedScopesRef.current.has(subTab)) return
    void reloadScope(subTab)
  }, [activeSessionId, subTab, reloadScope])

  useEffect(() => () => { reloadSeq.current += 1 }, [])

  const tabs: Array<{ key: TavernStudioSubTab; label: string }> = [
    { key: 'cards', label: t('nav.cards') },
    { key: 'presets', label: t('nav.presets') },
    { key: 'world', label: t('nav.world') },
    { key: 'story', label: t('nav.story') },
    { key: 'profile', label: t('nav.profile') },
  ]

  const quoteInSession = onQuoteResource !== undefined
    ? (refText: string) => { onQuoteResource(activeSessionId, refText) }
    : undefined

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
        tabIndex={0}
        id={`tavern-studio-panel-${subTab}`}
        aria-labelledby={`tavern-studio-tab-${subTab}`}
      >
        {statusMsg !== null && <div className={css.statusLine}>{statusMsg}</div>}
        {errorMsg !== null && <div className={css.errorLine}>{errorMsg}</div>}

        {subTab === 'cards' && (
          <CardsTab
            sessionId={activeSessionId}
            onOpenSession={onOpenSession}
            sessions={sessions}
            cards={cards}
            t={t}
            focusCardId={navParams.tab === 'cards' ? navParams.focusId : undefined}
            {...(quoteInSession !== undefined ? { onQuoteResource: quoteInSession } : {})}
            onReload={() => reloadScope('cards')}
            onStatus={setStatusMsg}
            onError={setErrorMsg}
          />
        )}
        {subTab === 'presets' && (
          <>
            <PresetsTab
              presets={presets}
              t={t}
              focusPresetId={navParams.tab === 'presets' ? navParams.focusId : undefined}
              {...(quoteInSession !== undefined ? { onQuoteResource: quoteInSession } : {})}
              onReload={() => reloadScope('presets')}
              onStatus={setStatusMsg}
              onError={setErrorMsg}
            />
            <PromptInspectorSection
              sessionId={activeSessionId}
              t={t}
              onError={setErrorMsg}
            />
          </>
        )}
        {subTab === 'world' && (
          <>
            <WorldRegexTab
              worldBooks={worldBooks}
              regexRules={regexRules}
              t={t}
              focusWorldBookId={navParams.tab === 'world' ? navParams.focusId : undefined}
              {...(quoteInSession !== undefined ? { onQuoteResource: quoteInSession } : {})}
              onReload={() => reloadScope('world')}
              onStatus={setStatusMsg}
              onError={setErrorMsg}
            />
            <TavernSandboxCard sessionId={activeSessionId} t={t} />
          </>
        )}
        {subTab === 'story' && (
          <>
            <StoryCastTab
              sessionId={activeSessionId}
              scripts={scripts}
              memories={memories}
              cast={cast}
              t={t}
              focusScriptId={navParams.tab === 'story' ? navParams.focusId : undefined}
              {...(quoteInSession !== undefined ? { onQuoteResource: quoteInSession } : {})}
              onReload={() => reloadScope('story')}
              onStatus={setStatusMsg}
              onError={setErrorMsg}
            />
            <WritingSkillsSection
              skills={writingSkills}
              activeScenario={activeScenario}
              t={t}
              onReload={() => reloadScope('story')}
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
            onReload={() => reloadScope('profile')}
            onStatus={setStatusMsg}
            onError={setErrorMsg}
          />
        )}
      </div>
    </div>
  )
}
