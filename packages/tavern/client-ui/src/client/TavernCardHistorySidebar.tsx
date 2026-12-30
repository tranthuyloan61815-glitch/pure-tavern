import { useMemo, useState, type ReactNode } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernCardSummary, TavernScenarioProfile } from '@deepseek-ai/dsh-tavern-asset-library/types'
import type { TAVERN_UI_NS } from './locales.ts'
import historyCss from './TavernCardHistorySidebar.module.css'
import css from './tavern-ui.module.css'

/** Host injection for the dedicated Card Workbench History sidebar (`sidebar.workspaces` in card mode). */
export type TavernCardHistorySidebarInjected = {
  readonly hooks: {
    readonly scenarios: HostObservable<readonly TavernScenarioProfile[]>
    readonly cards: HostObservable<readonly TavernCardSummary[]>
  }
  readonly onOpenSession: (sessionId: SessionId) => void
  readonly onOpenLibrary: () => void
  readonly onOpenNewWorkbench: () => void
}

type CardHistorySidebarProps = PropsRuntime<'sidebar.workspaces'>
  & InjectFace<TavernCardHistorySidebarInjected>
  & PropsLocale<typeof TAVERN_UI_NS>

function formatShortAge(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return '<1m'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour}h`
  return `${Math.floor(diffHour / 24)}d`
}

/**
 * 左侧边栏「卡片」模式专属历史列表：
 * 仅展示卡片/剧本工作台（`scenario-creator`）对话历史，与游玩模式剧本目录彻底隔离，
 * 并附带「管理 / 资源库」快捷入口（对标 `flizzywine/dsh-tavern` `card-editor.png`）。
 */
export function TavernCardHistorySidebar({
  wide,
  useSessions,
  useWorkspaces,
  useScenarios,
  useCards,
  onOpenSession,
  onOpenLibrary,
  onOpenNewWorkbench,
  t,
}: CardHistorySidebarProps): ReactNode {
  const [query, setQuery] = useState('')
  const sessionsState = useSessions(s => s)
  const archivedIds = useWorkspaces(w => w.archivedSessionIds)
  const scenarios = useScenarios(items => items)
  const cards = useCards(items => items)

  const publishedByCreator = useMemo(() => {
    const map = new Map<string, string>()
    for (const sc of scenarios) {
      if (sc.creatorSessionId !== undefined && sc.creatorSessionId !== '' && !map.has(sc.creatorSessionId)) {
        map.set(sc.creatorSessionId, sc.title)
      }
    }
    return map
  }, [scenarios])

  const creatorSessions = useMemo(() => {
    const archived = new Set(archivedIds)
    const rows: Array<{
      readonly id: SessionId
      readonly title: string
      readonly createdLabel: string | undefined
      readonly updatedAt: number
    }> = []
    for (const sid of sessionsState.ids) {
      if (archived.has(sid)) continue
      const row = sessionsState.byId[sid]
      if (row === undefined) continue
      if (row.projectionValues?.agentPreset !== 'scenario-creator') continue
      rows.push({
        id: sid,
        title: row.displayTitle.trim() || t('cardSidebar.untitled'),
        createdLabel: publishedByCreator.get(sid),
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
      })
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt)
  }, [archivedIds, publishedByCreator, sessionsState, t])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q === '') return creatorSessions
    return creatorSessions.filter(item =>
      item.title.toLowerCase().includes(q)
      || (item.createdLabel?.toLowerCase().includes(q) ?? false))
  }, [creatorSessions, query])

  if (!wide) return null

  return (
    <div className={historyCss.cardHistorySidebar} data-testid="tavern-card-history-sidebar">
      <div className={historyCss.cardHistoryHeader}>
        <span className={historyCss.cardHistoryHeading}>
          <span>{t('cardSidebar.historyTitle')}</span>
          <span>{creatorSessions.length}</span>
        </span>
        <button
          type="button"
          className={historyCss.cardHistoryManageBtn}
          onClick={onOpenLibrary}
        >
          {t('cardSidebar.manage')}
        </button>
      </div>

      {creatorSessions.length > 0 && (
        <input
          type="search"
          className={css.input}
          value={query}
          aria-label={t('cardSidebar.searchPlaceholder')}
          placeholder={t('cardSidebar.searchPlaceholder')}
          onChange={(e) => { setQuery(e.target.value) }}
        />
      )}

      {filtered.length === 0 ? (
        <div className={historyCss.cardHistoryEmpty}>
          <div>{t('cardSidebar.empty')}</div>
          <button
            type="button"
            className={css.btn}
            style={{ marginTop: '8px' }}
            onClick={onOpenNewWorkbench}
          >
            {t('dualMode.newCardCta')}
          </button>
        </div>
      ) : (
        <ul className={historyCss.cardHistoryList}>
          {filtered.map((item) => {
            const age = formatShortAge(item.updatedAt)
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className={historyCss.cardHistoryItem}
                  data-card-session-id={item.id}
                  onClick={() => { onOpenSession(item.id) }}
                >
                  <span className={historyCss.cardHistoryItemTop}>
                    <span className={historyCss.cardHistoryTitle}>{item.title}</span>
                    {age !== '' && <span className={historyCss.cardHistoryTime}>{age}</span>}
                  </span>
                  <span className={historyCss.cardHistorySub}>
                    {item.createdLabel !== undefined
                      ? t('cardSidebar.createdBadge', { name: item.createdLabel })
                      : t('cardSidebar.workbenchTag')}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div className={historyCss.cardHistoryQuickLinks}>
        <button type="button" className={historyCss.cardHistoryQuickBtn} onClick={onOpenLibrary}>
          <span>{t('cardSidebar.openLibraries')}</span>
          <span>{cards.length}</span>
        </button>
      </div>
    </div>
  )
}
