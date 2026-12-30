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
  IconPlayOutlineRegular,
  IconSearchOutlineRegular,
  Input,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import {
  stripTavernPreviewMarkup,
  type TavernCardRecord,
  type TavernCardSummary,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { renderTavernDisplayTemplate } from '@deepseek-ai/dsh-tavern-domain-engine/st-template'
import { tavernApi, tavernCardAvatarUrl } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import wbCss from './TavernWorkbenchViews.module.css'
import css from './tavern-ui.module.css'

type TranslateFn = TranslateNS<typeof TAVERN_UI_NS>

/** Props for the dual-pane card lobby view. */
export interface TavernCardLobbyViewProps {
  readonly cards: readonly TavernCardSummary[]
  readonly onStartCard?: ((card: TavernCardRecord, greetingIndex: number, userName: string) => Promise<void>) | undefined
  readonly onEditCardInStudio?: ((prompt: string) => void) | undefined
  readonly onCardsChanged: () => Promise<void> | void
  readonly t: TranslateFn
}

/**
 * 渲染角色卡指定序号开场白的展示层预览文本（展开安全 ST 模板并剥离预览标记）。
 * @param card - 角色卡完整记录；为 `null` 时返回空串。
 * @param greetingIndex - 目标开场白索引（超出范围时自动夹取到最后一条）。
 * @param userName - 玩家自定义称呼。
 * @param defaultPlayerName - 玩家未输入称呼时的默认称呼。
 * @returns 清洗后的纯文本开场白预览。
 */
export function renderCardGreetingPreview(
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
 * DSH 酒馆双栏「角色卡开局大厅」视图：
 * 左栏支持拖拽导入 PNG/JSON/CHARX 卡片与搜索列表；右栏支持简介、多开场白预览、称呼定制与一键开局/进工坊。
 * @param props - 角色卡摘要列表、开局回调、工坊回调与国际化函数。
 * @returns 双栏角色卡开局大厅节点。
 */
export function TavernCardLobbyView({
  cards,
  onStartCard,
  onEditCardInStudio,
  onCardsChanged,
  t,
}: TavernCardLobbyViewProps): ReactNode {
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
                      `我想在制卡工坊里精修角色卡「${detail.name}」(cardId=${detail.cardId})。`
                      + '请先读取该角色卡详情并等我提出具体修改方向。',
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
