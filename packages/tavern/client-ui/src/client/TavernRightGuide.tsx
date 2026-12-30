import { useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import type { TavernStudioSubTab } from './TavernStudioPanel.tsx'
import guideCss from './TavernRightGuide.module.css'
import css from './tavern-ui.module.css'

const TAVERN_MVU_KIND = 'tavern-mvu'
const TAVERN_STUDIO_KIND = 'tavern-studio'

/** Host injection for the Pure Tavern right-sidebar tool launcher (`sidebar.right.tab.guide`). */
export type TavernRightGuideInjected = {
  readonly sessionId: SessionId
  readonly onOpenScenarios: () => void
}

type TavernRightGuideProps =
  & PropsRuntime<'sidebar.right.tab.guide'>
  & InjectFace<TavernRightGuideInjected>
  & PropsLocale<typeof TAVERN_UI_NS>
  & { readonly matched: true }

interface GuideToolSpec {
  readonly id: string
  readonly kind: 'mvu' | 'studio'
  readonly subTab?: TavernStudioSubTab
  readonly titleKey:
    | 'rightGuide.toolStatusTitle'
    | 'rightGuide.toolCardsTitle'
    | 'rightGuide.toolWorldTitle'
    | 'rightGuide.toolStoryTitle'
    | 'rightGuide.toolPresetsTitle'
    | 'rightGuide.toolThemeTitle'
  readonly descKey:
    | 'rightGuide.toolStatusDesc'
    | 'rightGuide.toolCardsDesc'
    | 'rightGuide.toolWorldDesc'
    | 'rightGuide.toolStoryDesc'
    | 'rightGuide.toolPresetsDesc'
    | 'rightGuide.toolThemeDesc'
  readonly iconPath: string
}

const TAVERN_TOOLS: readonly GuideToolSpec[] = [
  {
    id: 'status',
    kind: 'mvu',
    titleKey: 'rightGuide.toolStatusTitle',
    descKey: 'rightGuide.toolStatusDesc',
    iconPath: 'M3 4.5h10M3 8h6.5M3 11.5h10M11.5 6.5v3',
  },
  {
    id: 'cards',
    kind: 'studio',
    subTab: 'cards',
    titleKey: 'rightGuide.toolCardsTitle',
    descKey: 'rightGuide.toolCardsDesc',
    iconPath: 'M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z'
      + 'M6 7a2 2 0 1 0 4 0 2 2 0 0 0-4 0ZM4.8 11.8c.7-1.4 1.8-2 3.2-2s2.5.6 3.2 2',
  },
  {
    id: 'world',
    kind: 'studio',
    subTab: 'world',
    titleKey: 'rightGuide.toolWorldTitle',
    descKey: 'rightGuide.toolWorldDesc',
    iconPath: 'M3 3.2A1.2 1.2 0 0 1 4.2 2h7.6A1.2 1.2 0 0 1 13 3.2v9.6a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 12.8V3.2Z'
      + 'M5.5 5.2h5M5.5 8h5M5.5 10.8h3.2',
  },
  {
    id: 'story',
    kind: 'studio',
    subTab: 'story',
    titleKey: 'rightGuide.toolStoryTitle',
    descKey: 'rightGuide.toolStoryDesc',
    iconPath: 'M2.5 3.5c1.8-.8 3.7-.8 5.5 0 1.8-.8 3.7-.8 5.5 0v9c-1.8-.8-3.7-.8-5.5 0-1.8-.8-3.7-.8-5.5 0v-9ZM8 3.5v9',
  },
  {
    id: 'presets',
    kind: 'studio',
    subTab: 'presets',
    titleKey: 'rightGuide.toolPresetsTitle',
    descKey: 'rightGuide.toolPresetsDesc',
    iconPath: 'M2.5 4.5h11M2.5 8h11M2.5 11.5h11M5.5 3v3M10.5 6.5v3M7 10v3',
  },
  {
    id: 'theme',
    kind: 'studio',
    subTab: 'profile',
    titleKey: 'rightGuide.toolThemeTitle',
    descKey: 'rightGuide.toolThemeDesc',
    iconPath: 'M8 2.2a5.8 5.8 0 1 0 0 11.6c1 0 1.6-.6 1.6-1.3 0-.4-.1-.7-.3-1-.2-.3-.3-.6-.3-.9 0-.7.5-1.2 1.2-1.2'
      + 'h1.3A2.3 2.3 0 0 0 13.8 7c0-2.7-2.6-4.8-5.8-4.8Z',
  },
]

function downloadMarkdown(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * 纯酒馆右侧边栏「+」工具中心：
 * 替换原生编码导向的「工作区文件 / 新建终端」空白引导页，提供酒馆游玩与创作高频工具的一键入口，
 * 并将底层开发工具折叠收纳在底部按需展开区。
 */
export function TavernRightGuide({
  sessionId,
  onOpenScenarios,
  useTabInfo,
  t,
}: TavernRightGuideProps): ReactNode {
  const { tab } = useTabInfo()
  const [busyAction, setBusyAction] = useState<'export' | 'summarize' | null>(null)
  const [notice, setNotice] = useState<{ readonly kind: 'ok' | 'err'; readonly text: string } | null>(null)

  const openTool = (spec: GuideToolSpec): void => {
    if (spec.kind === 'mvu') {
      tab.actions.openTab(TAVERN_MVU_KIND, { replaceTab: true, params: { sessionId } })
    } else {
      tab.actions.openTab(TAVERN_STUDIO_KIND, {
        replaceTab: true,
        params: { sessionId, ...(spec.subTab !== undefined ? { tab: spec.subTab } : {}) },
      })
    }
    tab.actions.close()
  }

  const openDevTab = (kind: string): void => {
    tab.actions.openTab(kind, { replaceTab: true })
    tab.actions.close()
  }

  const handleExportStory = async (): Promise<void> => {
    if (busyAction !== null) return
    setBusyAction('export')
    setNotice(null)
    try {
      const res = await tavernApi.exportStory(sessionId, 'markdown')
      downloadMarkdown(res.filename || 'tavern-story.md', res.markdown || res.content || '')
      setNotice({ kind: 'ok', text: t('rightGuide.exportSuccess') })
    } catch (error: unknown) {
      setNotice({
        kind: 'err',
        text: t('headerActions.exportFailed', { error: error instanceof Error ? error.message : String(error) }),
      })
    } finally {
      setBusyAction(null)
    }
  }

  const handleSummarizeChapter = async (): Promise<void> => {
    if (busyAction !== null) return
    setBusyAction('summarize')
    setNotice(null)
    try {
      const res = await tavernApi.summarizeChapter(sessionId, true)
      if (res.memory !== null) {
        setNotice({ kind: 'ok', text: t('rightGuide.summarizeSuccess', { title: res.memory.title }) })
      } else {
        setNotice({ kind: 'ok', text: t('rightGuide.summarizeNone') })
      }
    } catch (error: unknown) {
      setNotice({ kind: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusyAction(null)
    }
  }

  return (
    <div className={guideCss.rightGuideRoot} data-testid="tavern-right-guide">
      <div className={guideCss.rightGuideHeader}>
        <div className={guideCss.rightGuideTitle}>{t('rightGuide.title')}</div>
        <div className={guideCss.rightGuideSubtitle}>{t('rightGuide.subtitle')}</div>
      </div>

      <div className={guideCss.rightGuideGrid}>
        {TAVERN_TOOLS.map(spec => (
          <button
            key={spec.id}
            type="button"
            className={guideCss.rightGuideCard}
            data-right-guide-tool={spec.id}
            onClick={() => { openTool(spec) }}
          >
            <span className={guideCss.rightGuideIcon} aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 16 16" fill="none">
                <path d={spec.iconPath} stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <span className={guideCss.rightGuideCardBody}>
              <span className={guideCss.rightGuideCardTitle}>{t(spec.titleKey)}</span>
              <span className={guideCss.rightGuideCardDesc}>{t(spec.descKey)}</span>
            </span>
          </button>
        ))}
      </div>

      <div className={guideCss.rightGuideQuickSection}>
        <div className={guideCss.rightGuideSectionLabel}>{t('rightGuide.quickActionsTitle')}</div>
        <div className={guideCss.rightGuideQuickRow}>
          <button
            type="button"
            className={css.btn}
            disabled={busyAction !== null}
            onClick={() => { void handleExportStory() }}
          >
            {busyAction === 'export' ? '…' : t('rightGuide.actionExportMd')}
          </button>
          <button
            type="button"
            className={css.btn}
            disabled={busyAction !== null}
            onClick={() => { void handleSummarizeChapter() }}
          >
            {busyAction === 'summarize' ? t('rightGuide.summarizing') : t('rightGuide.actionSummarize')}
          </button>
          <button
            type="button"
            className={css.btn}
            onClick={onOpenScenarios}
          >
            {t('rightGuide.actionScenarios')}
          </button>
        </div>
        {notice !== null && (
          <div className={notice.kind === 'err' ? css.errorLine : css.statusLine} role={notice.kind === 'err' ? 'alert' : 'status'}>
            {notice.text}
          </div>
        )}
      </div>

      <details className={guideCss.rightGuideDevDetails}>
        <summary className={guideCss.rightGuideDevSummary}>{t('rightGuide.devToolsToggle')}</summary>
        <div className={guideCss.rightGuideQuickRow}>
          <button type="button" className={css.btn} onClick={() => { openDevTab('files') }}>
            {t('rightGuide.devFiles')}
          </button>
          <button type="button" className={css.btn} onClick={() => { openDevTab('terminal') }}>
            {t('rightGuide.devTerminal')}
          </button>
        </div>
      </details>
    </div>
  )
}
