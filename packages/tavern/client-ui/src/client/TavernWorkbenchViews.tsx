import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  Button,
  IconCloseOutlineRegular,
  IconPlayOutlineRegular,
  IconSearchOutlineRegular,
  IconSlidersTwoOutlineRegular,
  Input,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  stripTavernPreviewMarkup,
  type TavernCardRecord,
  type TavernCardSummary,
  type TavernPreset,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { renderTavernDisplayTemplate } from '@deepseek-ai/dsh-tavern-domain-engine/st-template'
import { tavernApi, tavernCardAvatarUrl } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import wbCss from './TavernWorkbenchViews.module.css'
import css from './tavern-ui.module.css'

/** 工作台「继续游玩 / 工坊会话」快捷条目的只读摘要。 */
export interface TavernRecentSessionItem {
  readonly sessionId: SessionId
  readonly title: string
  readonly workspaceTitle: string
  readonly mode: 'play' | 'studio'
  readonly updatedAt: number
}

/** 剧本大厅单个条目的展示模型（供主网格与右侧详情抽屉共享）。 */
export interface ScenarioWorkbenchEntry {
  readonly workspaceId: string
  readonly displayTitle: string
  readonly synopsis: string
  readonly isDefault: boolean
  readonly card: TavernCardSummary | undefined
  readonly preset: TavernPreset | undefined
  readonly worldCount: number
  readonly regexCount: number
  readonly sessionCount: number
  readonly hasScript: boolean
  readonly sortTime: number
}

type TranslateFn = TranslateNS<typeof TAVERN_UI_NS>

function formatRelativeTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return '<1m'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour}h`
  return `${Math.floor(diffHour / 24)}d`
}

function renderCardGreetingPreview(
  card: TavernCardRecord | null,
  greetingIndex: number,
  userName: string,
  defaultPlayerName: string,
): string {
  if (card === null) return ''
  const greetings = card.greetings
  const idx = greetings.length === 0 ? 0 : Math.min(greetingIndex, greetings.length - 1)
  const raw = greetings[idx] ?? ''
  if (raw.trim() === '') return ''
  return stripTavernPreviewMarkup(renderTavernDisplayTemplate(raw, {
    charName: card.name,
    userName: userName.trim() || defaultPlayerName,
  }))
}

/**
 * 剧本大厅右侧详情与开场预览抽屉（点击任意剧本卡片时展开）。
 * 拉取绑定角色卡的多条开场白并提供 ST 模板渲染预览，方便开玩前确认设定。
 */
export function TavernScenarioPreviewPane({
  entry,
  onClose,
  onPlay,
  onEdit,
  onEditInStudio,
  t,
}: {
  readonly entry: ScenarioWorkbenchEntry
  readonly onClose: () => void
  readonly onPlay: () => void
  readonly onEdit: () => void
  readonly onEditInStudio?: ((prompt: string) => void) | undefined
  readonly t: TranslateFn
}): ReactNode {
  const [fullCard, setFullCard] = useState<TavernCardRecord | null>(null)
  const [loading, setLoading] = useState(false)
  const [greetingIndex, setGreetingIndex] = useState(0)
  const [avatarFailed, setAvatarFailed] = useState(false)
  const cardId = entry.card?.cardId

  useEffect(() => {
    setAvatarFailed(false)
    setGreetingIndex(0)
    if (cardId === undefined) {
      setFullCard(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void tavernApi.getCard(cardId)
      .then((detail) => {
        if (!cancelled) setFullCard(detail)
      })
      .catch(() => {
        if (!cancelled) setFullCard(null)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [cardId])

  const greetings = fullCard?.greetings ?? []
  const previewText = renderCardGreetingPreview(
    fullCard,
    greetingIndex,
    t('status.defaultPlayerName'),
    t('status.defaultPlayerName'),
  )
  const previewCard = entry.card !== undefined && entry.card.hasAvatar && !avatarFailed ? entry.card : undefined
  const initial = entry.displayTitle.slice(0, 1).toUpperCase() || t('scenariosPage.fallbackInitial')

  return (
    <aside
      className={wbCss.workbenchPreviewPane}
      aria-label={t('workbench.previewTitle')}
      data-testid="workbench-scenario-preview"
    >
      <div className={wbCss.workbenchPreviewHead}>
        <span className={wbCss.workbenchPreviewKicker}>{t('workbench.previewTitle')}</span>
        <button
          type="button"
          className={wbCss.workbenchCloseBtn}
          aria-label={t('common.close')}
          onClick={onClose}
        >
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>

      <div className={wbCss.workbenchPreviewHero}>
        {previewCard !== undefined ? (
          <img
            src={tavernCardAvatarUrl(previewCard.cardId)}
            alt={previewCard.name}
            className={wbCss.workbenchPreviewAvatar}
            onError={() => { setAvatarFailed(true) }}
          />
        ) : (
          <div className={wbCss.workbenchPreviewAvatarFallback} aria-hidden="true">
            {initial}
          </div>
        )}
        <div className={wbCss.workbenchPreviewHeroMeta}>
          <h3>{entry.displayTitle}</h3>
          <div className={wbCss.workbenchPreviewSub}>
            {entry.card !== undefined ? entry.card.name : t('scenariosPage.freeformCard')}
          </div>
        </div>
      </div>

      <p className={wbCss.workbenchPreviewSynopsis}>
        {entry.synopsis !== '' ? entry.synopsis : t('scenariosPage.noSynopsis')}
      </p>

      {entry.card !== undefined && (
        <div className={wbCss.workbenchOpeningBox}>
          <div className={wbCss.workbenchOpeningHead}>
            <span>{t('workbench.openingPreview')}</span>
            {greetings.length > 1 && (
              <select
                aria-label={t('workbench.openingSelect')}
                className={wbCss.workbenchMiniSelect}
                value={greetingIndex}
                onChange={(e) => { setGreetingIndex(Number(e.target.value)) }}
              >
                {greetings.map((_, idx) => (
                  <option key={idx} value={idx}>
                    {t('workbench.openingChoice', { number: idx + 1, total: greetings.length })}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className={wbCss.workbenchOpeningBody}>
            {loading
              ? t('workbench.loading')
              : (previewText !== '' ? previewText : t('workbench.noOpening'))}
          </div>
        </div>
      )}

      <div className={wbCss.workbenchPreviewActions}>
        <Button
          variant="primary"
          size="sm"
          className={css.scenarioPlayBtn}
          icon={<IconPlayOutlineRegular size={13} />}
          onClick={onPlay}
        >
          {t('scenariosPage.play')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          icon={<IconSlidersTwoOutlineRegular size={13} />}
          onClick={onEdit}
        >
          {t('workbench.configureBtn')}
        </Button>
        {onEditInStudio !== undefined && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              const cardHint = entry.card !== undefined
                ? `角色卡「${entry.card.name}」(id=${entry.card.cardId})`
                : '当前剧本设定'
              onEditInStudio(
                `我想在创作工坊中优化剧本「${entry.displayTitle}」（workspaceId=${entry.workspaceId}）及其关联的${cardHint}。请先读取现有设定并列出可优化方向。`,
              )
            }}
          >
            {t('workbench.editInStudio')}
          </Button>
        )}
      </div>
    </aside>
  )
}

/**
 * 底部「继续最近游玩 / 工坊会话」快捷条（参考 DSH 酒馆 NativeSessions）。
 */
export function TavernRecentSessionsStrip({
  sessions,
  onOpenSession,
  t,
}: {
  readonly sessions: readonly TavernRecentSessionItem[]
  readonly onOpenSession?: ((sessionId: SessionId) => void) | undefined
  readonly t: TranslateFn
}): ReactNode {
  if (sessions.length === 0 || onOpenSession === undefined) return null
  return (
    <section
      className={wbCss.workbenchRecentSection}
      aria-label={t('workbench.recentSessions')}
      data-testid="workbench-recent-sessions"
    >
      <div className={wbCss.workbenchSectionHead}>
        <h2>{t('workbench.recentSessions')}</h2>
        <span className={wbCss.workbenchSectionHint}>{t('workbench.recentSessionsHint')}</span>
      </div>
      <div className={wbCss.workbenchRecentList}>
        {sessions.slice(0, 8).map((item) => {
          const rel = formatRelativeTime(item.updatedAt)
          return (
            <button
              key={item.sessionId}
              type="button"
              className={wbCss.workbenchRecentItem}
              data-recent-session-id={item.sessionId}
              onClick={() => { onOpenSession(item.sessionId) }}
            >
              <span className={item.mode === 'studio' ? wbCss.workbenchBadgeStudio : wbCss.workbenchBadgePlay}>
                {t(item.mode === 'studio' ? 'workbench.badgeStudio' : 'workbench.badgePlay')}
              </span>
              <span className={wbCss.workbenchRecentMain}>
                <strong>{item.title}</strong>
                {item.workspaceTitle !== '' && <small>{item.workspaceTitle}</small>}
              </span>
              {rel !== '' && <span className={wbCss.workbenchRecentTime}>{rel}</span>}
            </button>
          )
        })}
      </div>
    </section>
  )
}

/**
 * DSH 酒馆双栏「角色卡开局大厅」视图：
 * 左栏支持拖拽导入 PNG/JSON/CHARX 卡片与搜索列表；右栏支持简介、多开场白预览、称呼定制与一键开局/进工坊。
 */
export function TavernCardLobbyView({
  cards,
  onStartCard,
  onEditCardInStudio,
  onCardsChanged,
  t,
}: {
  readonly cards: readonly TavernCardSummary[]
  readonly onStartCard?: ((card: TavernCardRecord, greetingIndex: number, userName: string) => Promise<void>) | undefined
  readonly onEditCardInStudio?: ((prompt: string) => void) | undefined
  readonly onCardsChanged: () => Promise<void> | void
  readonly t: TranslateFn
}): ReactNode {
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string>(() => cards[0]?.cardId ?? '')
  const [detail, setDetail] = useState<TavernCardRecord | null>(null)
  const [loadingCard, setLoadingCard] = useState(false)
  const [cardError, setCardError] = useState<string | null>(null)
  const [greetingIndex, setGreetingIndex] = useState(0)
  const [playerName, setPlayerName] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const [busy, setBusy] = useState(false)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [brokenAvatars, setBrokenAvatars] = useState<ReadonlySet<string>>(() => new Set())
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const filteredCards = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q === '') return cards
    return cards.filter((item) => {
      const hay = `${item.name}\n${item.creator}\n${item.tags.join(' ')}`.toLowerCase()
      return hay.includes(q)
    })
  }, [cards, query])

  useEffect(() => {
    const first = cards[0]
    if (first === undefined) {
      setSelectedId('')
      return
    }
    if (!cards.some(c => c.cardId === selectedId)) {
      setSelectedId(first.cardId)
    }
  }, [cards, selectedId])

  useEffect(() => {
    if (selectedId === '') {
      setDetail(null)
      setCardError(null)
      return
    }
    let cancelled = false
    setLoadingCard(true)
    setCardError(null)
    setGreetingIndex(0)
    void tavernApi.getCard(selectedId)
      .then((record) => {
        if (!cancelled) setDetail(record)
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setDetail(null)
          setCardError(error instanceof Error ? error.message : String(error))
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingCard(false)
      })
    return () => { cancelled = true }
  }, [selectedId])

  const importCardFile = async (file: File | undefined) => {
    if (file === undefined || busy) return
    if (!/\.(png|json|charx)$/iu.test(file.name)) {
      setCardError(t('workbench.invalidCardFile'))
      return
    }
    setBusy(true)
    setCardError(null)
    setStatusMsg(null)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const imported = await tavernApi.importCardBinary(bytes, file.name)
      await onCardsChanged()
      setSelectedId(imported.cardId)
      setDetail(imported)
      setGreetingIndex(0)
      setStatusMsg(t('workbench.cardImported', { name: imported.name }))
    } catch (error: unknown) {
      setCardError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    void importCardFile(event.dataTransfer.files[0])
  }

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    void importCardFile(file)
  }

  const handleStartSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (detail === null || onStartCard === undefined || busy) return
    setBusy(true)
    setCardError(null)
    try {
      const clampedIdx = detail.greetings.length === 0
        ? 0
        : Math.min(greetingIndex, detail.greetings.length - 1)
      await onStartCard(detail, clampedIdx, playerName.trim() || t('status.defaultPlayerName'))
    } catch (error: unknown) {
      setCardError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const markBroken = (id: string) => {
    setBrokenAvatars((prev) => {
      if (prev.has(id)) return prev
      const next = new Set(prev)
      next.add(id)
      return next
    })
  }

  const greetings = detail?.greetings ?? []
  const previewText = renderCardGreetingPreview(
    detail,
    greetingIndex,
    playerName,
    t('status.defaultPlayerName'),
  )

  return (
    <div className={wbCss.workbenchLobbyGrid} data-testid="workbench-card-lobby">
      <section className={wbCss.workbenchLobbyCol} aria-label={t('workbench.cardLibrary')}>
        <div className={wbCss.workbenchSectionHead}>
          <h2>{t('workbench.cardLibrary')}</h2>
          <span className={wbCss.workbenchSectionCount}>{cards.length}</span>
        </div>

        <div
          className={`${wbCss.workbenchDropZone} ${dragOver ? wbCss.workbenchDropZoneActive : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
          onDragLeave={() => { setDragOver(false) }}
          onDrop={handleDrop}
        >
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => { fileInputRef.current?.click() }}
          >
            {t('workbench.importCard')}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".png,.json,.charx"
            className={css.hiddenInput}
            aria-label={t('workbench.importCard')}
            onChange={handleFileChange}
          />
          <small>{t('workbench.dropCardHint')}</small>
        </div>

        <div className={wbCss.workbenchCardSearch}>
          <Input
            type="search"
            icon={<IconSearchOutlineRegular />}
            aria-label={t('workbench.searchCards')}
            placeholder={t('workbench.searchCards')}
            value={query}
            onChange={(e) => { setQuery(e.target.value) }}
          />
        </div>

        {statusMsg !== null && <div className={css.statusLine} role="status">{statusMsg}</div>}

        {filteredCards.length === 0 ? (
          <p className={wbCss.workbenchMuted}>{t('workbench.noCards')}</p>
        ) : (
          <ul className={wbCss.workbenchCardList}>
            {filteredCards.map((item) => {
              const showImg = item.hasAvatar && !brokenAvatars.has(item.cardId)
              const active = selectedId === item.cardId
              return (
                <li key={item.cardId}>
                  <button
                    type="button"
                    className={css.workbenchCardChoice}
                    aria-pressed={active}
                    data-card-choice-id={item.cardId}
                    onClick={() => { setSelectedId(item.cardId) }}
                  >
                    {showImg ? (
                      <img
                        src={tavernCardAvatarUrl(item.cardId)}
                        alt=""
                        className={wbCss.workbenchMiniPortrait}
                        onError={() => { markBroken(item.cardId) }}
                      />
                    ) : (
                      <span className={wbCss.workbenchMiniPortraitFallback} aria-hidden="true">
                        {item.name.slice(0, 1).toUpperCase() || '?'}
                      </span>
                    )}
                    <span className={css.workbenchCardChoiceText}>
                      <strong>{item.name}</strong>
                      <small>
                        {item.tags.length > 0
                          ? item.tags.slice(0, 2).join(' · ')
                          : t('workbench.greetingCount', { count: item.greetingCount })}
                      </small>
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <section className={wbCss.workbenchLobbyPreviewCol} aria-label={t('workbench.openingPreview')}>
        <div className={wbCss.workbenchSectionHead}>
          <h2>{t('workbench.openingPreview')}</h2>
        </div>

        {cardError !== null && <div className={css.scenariosError} role="alert">{cardError}</div>}

        {selectedId === '' ? (
          <p className={wbCss.workbenchMuted}>{t('workbench.chooseCard')}</p>
        ) : loadingCard ? (
          <p className={wbCss.workbenchMuted} role="status">{t('workbench.loading')}</p>
        ) : detail !== null ? (
          <form className={wbCss.workbenchLobbyForm} onSubmit={(e) => { void handleStartSubmit(e) }}>
            <div className={wbCss.workbenchPreviewHero}>
              {detail.hasAvatar && !brokenAvatars.has(detail.cardId) ? (
                <img
                  src={tavernCardAvatarUrl(detail.cardId)}
                  alt={detail.name}
                  className={wbCss.workbenchPreviewAvatar}
                  onError={() => { markBroken(detail.cardId) }}
                />
              ) : (
                <div className={wbCss.workbenchPreviewAvatarFallback} aria-hidden="true">
                  {detail.name.slice(0, 1).toUpperCase() || '?'}
                </div>
              )}
              <div className={wbCss.workbenchPreviewHeroMeta}>
                <h3>{detail.name}</h3>
                {detail.creator !== '' && (
                  <div className={wbCss.workbenchPreviewSub}>{detail.creator}</div>
                )}
                {detail.tags.length > 0 && (
                  <div className={css.scenarioMetaTags}>
                    {detail.tags.slice(0, 5).map(tag => (
                      <span key={tag} className={css.scenarioTag}>{tag}</span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {detail.data.description.trim() !== '' && (
              <p className={css.workbenchCardDesc}>{detail.data.description}</p>
            )}

            {greetings.length > 1 && (
              <label className={css.workbenchField}>
                <span>{t('workbench.openingSelect')}</span>
                <select
                  className={css.select}
                  value={greetingIndex}
                  onChange={(e) => { setGreetingIndex(Number(e.target.value)) }}
                >
                  {greetings.map((_, idx) => (
                    <option key={idx} value={idx}>
                      {t('workbench.openingChoice', { number: idx + 1, total: greetings.length })}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <div className={wbCss.workbenchOpeningBody}>
              {previewText !== '' ? previewText : t('workbench.noOpening')}
            </div>

            <label className={css.workbenchField}>
              <span>{t('workbench.playerName')}</span>
              <input
                type="text"
                className={css.input}
                maxLength={80}
                placeholder={t('status.defaultPlayerName')}
                value={playerName}
                onChange={(e) => { setPlayerName(e.target.value) }}
              />
            </label>

            <div className={wbCss.workbenchPreviewActions}>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={busy || onStartCard === undefined}
                icon={<IconPlayOutlineRegular size={13} />}
              >
                {t('scenariosPage.play')}
              </Button>
              {onEditCardInStudio !== undefined && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    onEditCardInStudio(
                      `我想在制卡工坊里精修角色卡「${detail.name}」(cardId=${detail.cardId})。请先读取该角色卡详情并等我提出具体修改方向。`,
                    )
                  }}
                >
                  {t('workbench.editInStudio')}
                </Button>
              )}
            </div>
          </form>
        ) : null}
      </section>
    </div>
  )
}

interface StudioSkillSpec {
  readonly id: 'create' | 'edit' | 'mvu' | 'extract' | 'debug'
  readonly icon: string
  readonly titleKey:
    | 'workbench.skillCreateTitle'
    | 'workbench.skillEditTitle'
    | 'workbench.skillMvuTitle'
    | 'workbench.skillExtractTitle'
    | 'workbench.skillDebugTitle'
  readonly descKey:
    | 'workbench.skillCreateDesc'
    | 'workbench.skillEditDesc'
    | 'workbench.skillMvuDesc'
    | 'workbench.skillExtractDesc'
    | 'workbench.skillDebugDesc'
}

const STUDIO_SKILLS: readonly StudioSkillSpec[] = [
  { id: 'create', icon: '✨', titleKey: 'workbench.skillCreateTitle', descKey: 'workbench.skillCreateDesc' },
  { id: 'edit', icon: '✍️', titleKey: 'workbench.skillEditTitle', descKey: 'workbench.skillEditDesc' },
  { id: 'mvu', icon: '🎛️', titleKey: 'workbench.skillMvuTitle', descKey: 'workbench.skillMvuDesc' },
  { id: 'extract', icon: '📖', titleKey: 'workbench.skillExtractTitle', descKey: 'workbench.skillExtractDesc' },
  { id: 'debug', icon: '🩺', titleKey: 'workbench.skillDebugTitle', descKey: 'workbench.skillDebugDesc' },
]

/**
 * DSH 酒馆「制卡与剧本工坊」视图（吸收 dsh-tavern-studio 5 大核心创作技能）：
 * 选定目标角色卡与关联游玩会话，输入灵感/指令或直接触发 5 种创作技能启动 AI 创作会话。
 */
export function TavernCreatorStudioView({
  cards,
  recentSessions,
  onStartStudioWithPrompt,
  onCreateScenario,
  onOpenSession,
  t,
}: {
  readonly cards: readonly TavernCardSummary[]
  readonly recentSessions: readonly TavernRecentSessionItem[]
  readonly onStartStudioWithPrompt?: ((prompt: string) => void) | undefined
  readonly onCreateScenario: () => void
  readonly onOpenSession?: ((sessionId: SessionId) => void) | undefined
  readonly t: TranslateFn
}): ReactNode {
  const [targetCardId, setTargetCardId] = useState<string>(() => cards[0]?.cardId ?? '')
  const playSessions = useMemo(
    () => recentSessions.filter(s => s.mode === 'play'),
    [recentSessions],
  )
  const studioSessions = useMemo(
    () => recentSessions.filter(s => s.mode === 'studio'),
    [recentSessions],
  )
  const [linkedSessionId, setLinkedSessionId] = useState<string>(() => playSessions[0]?.sessionId ?? '')
  const [ideaDraft, setIdeaDraft] = useState('')

  useEffect(() => {
    const first = cards[0]
    if (targetCardId === '' && first !== undefined) setTargetCardId(first.cardId)
  }, [cards, targetCardId])

  useEffect(() => {
    const first = playSessions[0]
    if (linkedSessionId === '' && first !== undefined) setLinkedSessionId(first.sessionId)
  }, [linkedSessionId, playSessions])

  const selectedCard = cards.find(c => c.cardId === targetCardId)

  const launchSkill = (skillId: StudioSkillSpec['id']) => {
    if (onStartStudioWithPrompt === undefined) {
      onCreateScenario()
      return
    }
    const extra = ideaDraft.trim()
    const cardRef = selectedCard !== undefined
      ? `角色卡「${selectedCard.name}」(cardId=${selectedCard.cardId})`
      : '请先调用 tavern_list_assets 列出可用角色卡'
    const sessionRef = linkedSessionId !== ''
      ? `游玩会话 ${linkedSessionId}`
      : '当前最近的游玩会话'

    let prompt = ''
    switch (skillId) {
      case 'create':
        prompt = extra !== ''
          ? `我想制作一个全新剧本与 V3 角色卡，核心灵感是：「${extra}」。请先帮我规划角色设定、开场白、世界书和可选 MVU 变量结构，并直接落盘为可玩剧本。`
          : t('hero.creatorStarterBlankPrompt')
        break
      case 'edit':
        prompt = `请调用 tavern_list_assets 读取${cardRef}，${extra !== '' ? `按以下要求进行定向修订：「${extra}」` : '先总结它的现有结构并询问我想修改哪些字段'}，保留未提及字段不变。`
        break
      case 'mvu':
        prompt = `请对${cardRef}执行「老卡转 MVU」：保留原卡不动，生成独立 MVU 副本，补全 [initvar] 初始变量、[mvu_update] 更新规则与 <UpdateVariable> 隐藏清洗正则${
          extra !== '' ? `；附加需求：${extra}` : ''}。`
        break
      case 'extract':
        prompt = extra !== ''
          ? `请帮我从以下小说/剧本灵感中抽取核心角色卡、关系与世界书并生成可玩剧本：\n${extra}`
          : '我想从一段小说或剧本中抽取角色卡与世界书，请指引我粘贴正文片段或导入剧本文件。'
        break
      case 'debug':
        prompt = `请调用 tavern_inspect_session_diagnostics 检查${sessionRef}的最近正则、MVU 状态与后台运行日志${
          extra !== '' ? `，重点排查：「${extra}」` : '，帮我定位掉格式、变量未更新或触发失败的原因并给出修复方案'}。`
        break
    }
    onStartStudioWithPrompt(prompt)
  }

  return (
    <div className={wbCss.workbenchStudioWrap} data-testid="workbench-studio-view">
      <div className={wbCss.workbenchStudioContext}>
        <div className={wbCss.workbenchStudioSelectors}>
          <label className={css.workbenchField}>
            <span>{t('workbench.studioTargetCard')}</span>
            <select
              className={css.select}
              value={targetCardId}
              onChange={(e) => { setTargetCardId(e.target.value) }}
            >
              <option value="">{t('workbench.studioNoCard')}</option>
              {cards.map(c => (
                <option key={c.cardId} value={c.cardId}>{c.name}</option>
              ))}
            </select>
          </label>
          <label className={css.workbenchField}>
            <span>{t('workbench.studioLinkedPlay')}</span>
            <select
              className={css.select}
              value={linkedSessionId}
              onChange={(e) => { setLinkedSessionId(e.target.value) }}
            >
              <option value="">{t('workbench.studioNoPlay')}</option>
              {playSessions.map(s => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.workspaceTitle !== '' ? `${s.workspaceTitle} · ${s.title}` : s.title}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label className={css.workbenchField}>
          <span>{t('workbench.studioBriefLabel')}</span>
          <textarea
            className={css.textarea}
            rows={3}
            placeholder={t('workbench.studioBriefPlaceholder')}
            value={ideaDraft}
            onChange={(e) => { setIdeaDraft(e.target.value) }}
          />
        </label>
      </div>

      <div className={css.workbenchSkillGrid}>
        {STUDIO_SKILLS.map(skill => (
          <button
            key={skill.id}
            type="button"
            className={css.workbenchSkillCard}
            data-studio-skill={skill.id}
            onClick={() => { launchSkill(skill.id) }}
          >
            <div className={wbCss.workbenchSkillHead}>
              <span className={wbCss.workbenchSkillIcon} aria-hidden="true">{skill.icon}</span>
              <strong>{t(skill.titleKey)}</strong>
            </div>
            <p>{t(skill.descKey)}</p>
          </button>
        ))}
      </div>

      {studioSessions.length > 0 && onOpenSession !== undefined && (
        <section className={wbCss.workbenchRecentSection} aria-label={t('workbench.studioSessions')}>
          <div className={wbCss.workbenchSectionHead}>
            <h2>{t('workbench.studioSessions')}</h2>
          </div>
          <div className={wbCss.workbenchRecentList}>
            {studioSessions.slice(0, 6).map(item => (
              <button
                key={item.sessionId}
                type="button"
                className={wbCss.workbenchRecentItem}
                onClick={() => { onOpenSession(item.sessionId) }}
              >
                <span className={wbCss.workbenchBadgeStudio}>{t('workbench.badgeStudio')}</span>
                <span className={wbCss.workbenchRecentMain}>
                  <strong>{item.title}</strong>
                  {item.workspaceTitle !== '' && <small>{item.workspaceTitle}</small>}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
