import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InjectFace, PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import {
  stripTavernPreviewMarkup,
  type TavernCardRecord,
  type TavernCardSummary,
  type TavernScenarioProfile,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { renderTavernDisplayTemplate } from '@deepseek-ai/dsh-tavern-domain-engine/st-template'
import { tavernApi, tavernCardAvatarUrl } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import { isDefaultWorkshopPath } from './TavernScenariosPage.tsx'
import css from './tavern-ui.module.css'

const NEW_GAME_STAR_PATH = 'M8 2.2L9.4 6.4L13.8 6.8L10.4 9.6L11.5 13.9L8 11.5L4.5 13.9L5.6 9.6L2.2 6.8L6.6 6.4L8 2.2Z'

/** 侧栏双模式：游玩与卡片工作台。 */
export type TavernSidebarMode = 'play' | 'card'

/** 侧栏「新开局」HOC 包装组件的注入参数。 */
export interface TavernNewGameButtonInjected {
  readonly onOpenNewGame: () => void
  readonly mode?: TavernSidebarMode | undefined
  readonly onModeChange?: ((mode: TavernSidebarMode) => void) | undefined
  readonly onOpenCardWorkbench?: (() => void) | undefined
}

/**
 * 侧栏新开局按钮：替换原生「新会话」（sidebar.session.action HOC 槽位）。
 * 原生按钮会直接创建不带剧本/角色卡的空白会话，不符合酒馆开局逻辑。
 * 宿主传入 mode/onModeChange/onOpenCardWorkbench 时启用宽屏双模式顶栏。
 */
export function TavernNewGameButton({
  wide,
  onOpenNewGame,
  mode = 'play',
  onModeChange,
  onOpenCardWorkbench,
  t,
}: PropsRuntime<'sidebar.session.action'> & InjectFace<TavernNewGameButtonInjected> & PropsLocale<typeof TAVERN_UI_NS>): ReactNode {
  const [currentMode, setCurrentMode] = useState<TavernSidebarMode>(mode)
  useEffect(() => { setCurrentMode(mode) }, [mode])

  if (!wide || onModeChange === undefined || onOpenCardWorkbench === undefined) {
    return (
      <button
        type="button"
        className={css.newGameSidebarBtn}
        aria-label={t('newGame.button')}
        onClick={onOpenNewGame}
      >
        <svg width={wide ? 14 : 18} height={wide ? 14 : 18} viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d={NEW_GAME_STAR_PATH} stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        </svg>
        {wide && <span>{t('newGame.button')}</span>}
      </button>
    )
  }

  return (
    <div className={css.dualModeDock} data-tavern-mode={currentMode}>
      <div className={css.dualModeSwitch} role="tablist" aria-label={t('dualMode.switcherAria')}>
        {(['play', 'card'] as const).map(item => (
          <button
            key={item}
            type="button"
            role="tab"
            className={css.tabBtn}
            aria-selected={currentMode === item}
            data-active={currentMode === item}
            onClick={() => {
              setCurrentMode(item)
              onModeChange(item)
            }}
          >
            {t(item === 'play' ? 'dualMode.play' : 'dualMode.card')}
          </button>
        ))}
      </div>
      <button
        type="button"
        className={css.newGameSidebarBtn}
        onClick={currentMode === 'play' ? onOpenNewGame : onOpenCardWorkbench}
      >
        <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d={NEW_GAME_STAR_PATH} stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        </svg>
        <span>{t(currentMode === 'play' ? 'dualMode.newPlayCta' : 'dualMode.newCardCta')}</span>
      </button>
    </div>
  )
}

/** 新开局弹窗宿主注入。 */
export interface TavernNewGameOverlayInjected {
  readonly hooks: {
    readonly open: HostObservable<boolean>
    readonly scenarios: HostObservable<readonly TavernScenarioProfile[]>
    readonly cards: HostObservable<readonly TavernCardSummary[]>
  }
  readonly sessions: { readonly tavern?: ISessions['tavern'] | undefined }
  readonly onClose: () => void
  readonly onStartScenario: (workspaceId: string) => Promise<void>
  readonly onStartCard: (card: TavernCardRecord, greetingIndex: number, userName: string) => Promise<void>
  readonly onOpenLibrary: () => void
  readonly onCardsChanged: () => Promise<void>
}

type NewGameProps = PropsHooks<TavernNewGameOverlayInjected['hooks']>
  & Omit<TavernNewGameOverlayInjected, 'hooks'>
  & PropsLocale<typeof TAVERN_UI_NS>

/** 新开局弹窗：按剧本开新局（自动绑剧本默认卡/世界书/预设）或按角色卡开新局（选卡、选开场白、填称呼）。 */
export function TavernNewGameOverlay({
  useOpen,
  useScenarios,
  useCards,
  sessions,
  onClose,
  onStartScenario,
  onStartCard,
  onOpenLibrary,
  onCardsChanged,
  t,
}: NewGameProps): ReactNode {
  const open = useOpen(value => value)
  const scenarios = useScenarios(value => value)
  const cards = useCards(value => value)

  const scenarioEntries = useMemo(() => {
    const nonDefault = scenarios.filter(s => !isDefaultWorkshopPath(s.directory))
    return [...nonDefault].sort((a, b) => b.updatedAt - a.updatedAt)
  }, [scenarios])

  const [tab, setTab] = useState<'scenario' | 'card'>('scenario')
  const [cardSearch, setCardSearch] = useState('')
  const [selectedWsId, setSelectedWsId] = useState<string>('')
  const [selectedCardId, setSelectedCardId] = useState<string>('')
  const [fullCard, setFullCard] = useState<TavernCardRecord | null>(null)
  const [greetingIndex, setGreetingIndex] = useState(0)
  const [userName, setUserName] = useState(() => t('status.defaultPlayerName'))
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)
  const userPickedTabRef = useRef(false)

  useEffect(() => {
    if (!open) return
    userPickedTabRef.current = false
    setErrorText(null)
    setBusy(false)
    setTab(scenarioEntries.length > 0 ? 'scenario' : 'card')
    // Only reset modal state on a fresh open.
  }, [open])

  useEffect(() => {
    if (!open) return
    const firstScenario = scenarioEntries[0]
    if (firstScenario !== undefined) {
      setSelectedWsId(prev => scenarioEntries.some(s => s.workspaceId === prev) ? prev : firstScenario.workspaceId)
      if (!userPickedTabRef.current) setTab('scenario')
    } else {
      setSelectedWsId('')
    }
  }, [open, scenarioEntries])

  useEffect(() => {
    if (!open) return
    const firstCard = cards[0]
    if (firstCard !== undefined) {
      setSelectedCardId(prev => cards.some(c => c.cardId === prev) ? prev : firstCard.cardId)
    } else {
      setSelectedCardId('')
    }
  }, [open, cards])

  useEffect(() => {
    setFullCard(null)
    setGreetingIndex(0)
    if (!open || !selectedCardId) return
    let cancelled = false
    void tavernApi.getCard(selectedCardId)
      .then((card) => {
        if (cancelled) return
        setFullCard(card)
      })
      .catch((error: unknown) => {
        if (!cancelled) setErrorText(error instanceof Error ? error.message : String(error))
      })
    return () => { cancelled = true }
  }, [open, selectedCardId])

  const handleImportCard = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    setBusy(true)
    setErrorText(null)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const imported = await tavernApi.importCardBinary(bytes, file.name)
      await onCardsChanged()
      setSelectedCardId(imported.cardId)
      setFullCard(imported)
      setGreetingIndex(0)
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const runStart = async (action: () => Promise<void>) => {
    setBusy(true)
    setErrorText(null)
    try {
      await action()
      onClose()
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const selectedScenario = scenarioEntries.find(s => s.workspaceId === selectedWsId)
  const activeCard = fullCard !== null && fullCard.cardId === selectedCardId ? fullCard : null
  const cardsById = useMemo(() => new Map(cards.map(c => [c.cardId, c])), [cards])
  const cardQuery = cardSearch.trim().toLowerCase()
  const filteredCards = cardQuery === ''
    ? cards
    : cards.filter(card => [card.name, card.creator, ...card.tags]
      .some(value => value.toLowerCase().includes(cardQuery)))
  const greetings = activeCard?.greetings ?? []
  const clampedGreetingIdx = greetings.length === 0 ? 0 : Math.min(greetingIndex, greetings.length - 1)
  const rawPreviewGreeting = greetings[clampedGreetingIdx] ?? ''
  const previewGreeting = activeCard === null
    ? ''
    : stripTavernPreviewMarkup(renderTavernDisplayTemplate(rawPreviewGreeting, {
      charName: activeCard.name,
      userName: userName.trim() || t('status.defaultPlayerName'),
    }))

  const footer = (
    <div className={css.row} style={{ justifyContent: 'space-between', width: '100%' }}>
      <span className={css.statusLine}>
        {tab === 'scenario' ? t('newGame.scenarioHint') : t('newGame.cardHint')}
      </span>
      <div className={css.row}>
        <Button type="button" onClick={onClose} disabled={busy}>{t('scenario.cancel')}</Button>
        {tab === 'scenario' ? (
          <Button
            type="button"
            variant="primary"
            disabled={busy || selectedScenario === undefined}
            onClick={() => { if (selectedScenario !== undefined) void runStart(() => onStartScenario(selectedScenario.workspaceId)) }}
          >
            {t('newGame.startScenario')}
          </Button>
        ) : (
          <Button
            type="button"
            variant="primary"
            disabled={busy || activeCard === null || sessions.tavern === undefined}
            onClick={() => {
              if (activeCard !== null) {
                void runStart(() => onStartCard(activeCard, clampedGreetingIdx, userName.trim() || t('status.defaultPlayerName')))
              }
            }}
          >
            {t('newGame.startCard')}
          </Button>
        )}
      </div>
    </div>
  )

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('newGame.title')}
      closeLabel={t('scenario.cancel')}
      {...(css.quickStartModal !== undefined ? { className: css.quickStartModal } : {})}
      {...(css.quickStartModalContent !== undefined ? { contentClassName: css.quickStartModalContent } : {})}
      footer={footer}
    >
      <div className={css.quickStartLayout}>
        <div className={css.tabBarSegmented} role="tablist">
          <button
            type="button"
            role="tab"
            id="tavern-new-game-tab-scenario"
            aria-selected={tab === 'scenario'}
            tabIndex={tab === 'scenario' ? 0 : -1}
            data-active={tab === 'scenario'}
            className={css.tabBtn}
            onClick={() => { userPickedTabRef.current = true; setTab('scenario') }}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
              event.preventDefault()
              userPickedTabRef.current = true
              setTab('card')
              document.getElementById('tavern-new-game-tab-card')?.focus()
            }}
          >
            {t('newGame.tabScenario')}
          </button>
          <button
            type="button"
            role="tab"
            id="tavern-new-game-tab-card"
            aria-selected={tab === 'card'}
            tabIndex={tab === 'card' ? 0 : -1}
            data-active={tab === 'card'}
            className={css.tabBtn}
            onClick={() => { userPickedTabRef.current = true; setTab('card') }}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
              event.preventDefault()
              userPickedTabRef.current = true
              setTab('scenario')
              document.getElementById('tavern-new-game-tab-scenario')?.focus()
            }}
          >
            {t('newGame.tabCard')}
          </button>
        </div>

        {tab === 'scenario' ? (
          <div className={css.section}>
            {scenarioEntries.length === 0 ? (
              <div className={css.section}>
                <div className={css.statusLine}>{t('newGame.emptyScenarios')}</div>
                <button type="button" className={css.btn} onClick={() => { onClose(); onOpenLibrary() }}>
                  {t('newGame.openLibrary')}
                </button>
              </div>
            ) : (
              <div className={css.quickStartScenarioList}>
                {scenarioEntries.map((sc) => {
                  const selected = selectedWsId === sc.workspaceId
                  const boundCard = sc.defaultCardId !== undefined ? cardsById.get(sc.defaultCardId) : undefined
                  const avatarCardId = boundCard?.hasAvatar === true ? boundCard.cardId : undefined
                  return (
                    <button
                      key={sc.workspaceId}
                      type="button"
                      className={css.quickStartCardItem}
                      data-active={selected}
                      aria-pressed={selected}
                      style={{ flexDirection: 'row', alignItems: 'flex-start' }}
                      onClick={() => { setSelectedWsId(sc.workspaceId) }}
                    >
                      {avatarCardId !== undefined ? (
                        <img
                          src={tavernCardAvatarUrl(avatarCardId)}
                          alt=""
                          className={css.avatar}
                          onError={(e) => { e.currentTarget.style.visibility = 'hidden' }}
                        />
                      ) : (
                        <span className={css.avatarFallback} aria-hidden="true">
                          {sc.title.trim().slice(0, 1).toUpperCase() || t('scenariosPage.fallbackInitial')}
                        </span>
                      )}
                      <div className={css.cardInfo}>
                        <div className={css.cardName}>
                          {sc.title}
                          {' '}
                          {sc.defaultCardId !== undefined && <span className={css.fieldLabel}>· {t('newGame.defaultBadge')}</span>}
                        </div>
                        {sc.synopsis.trim() !== '' && <div className={css.cardPreview}>{sc.synopsis}</div>}
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        ) : (
          <div className={css.section}>
            <div className={css.quickStartHeader}>
              <input
                ref={fileRef}
                type="file"
                accept=".png,.json,.charx,application/json,image/png"
                className={css.hiddenInput}
                onChange={(e) => { void handleImportCard(e) }}
              />
              <Button type="button" onClick={() => { fileRef.current?.click() }} disabled={busy}>
                {t('quickstart.importCard')}
              </Button>
              <label className={css.quickStartNameLabel}>
                <span>{t('quickstart.playerName')}</span>
                <input
                  type="text"
                  className={`${css.input} ${css.quickStartNameInput}`}
                  value={userName}
                  onChange={(e) => { setUserName(e.target.value) }}
                  aria-label={t('quickstart.playerNamePlaceholder')}
                  placeholder={t('quickstart.playerNamePlaceholder')}
                  disabled={busy}
                />
              </label>
            </div>
            {cards.length === 0 ? (
              <div className={css.statusLine}>{t('quickstart.emptyCards')}</div>
            ) : (
              <div className={css.quickStartBody}>
                <div className={css.cardPickerColumn}>
                  <input
                    type="search"
                    className={css.input}
                    value={cardSearch}
                    onChange={(e) => { setCardSearch(e.target.value) }}
                    placeholder={t('workbench.searchCards')}
                    aria-label={t('workbench.searchCards')}
                  />
                  {filteredCards.length === 0 ? (
                    <div className={css.statusLine}>{t('workbench.noCards')}</div>
                  ) : (
                    <div className={css.cardTileGrid}>
                      {filteredCards.map(card => (
                        <button
                          key={card.cardId}
                          type="button"
                          className={css.cardTileItem}
                          data-active={selectedCardId === card.cardId}
                          aria-pressed={selectedCardId === card.cardId}
                          onClick={() => { setSelectedCardId(card.cardId) }}
                        >
                          <span className={css.cardTileCover}>
                            {card.hasAvatar ? (
                              <img src={tavernCardAvatarUrl(card.cardId)} alt={card.name} className={css.cardTilePortrait} />
                            ) : (
                              <span className={css.cardTileMonogram} aria-hidden="true">
                                {Array.from(card.name.trim())[0]?.toUpperCase() || '?'}
                              </span>
                            )}
                          </span>
                          <span className={css.cardTileTitle}>{card.name}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className={css.quickStartPreview}>
                  {activeCard !== null && (
                    <>
                      <div className={css.fieldHeaderRow}>
                        <strong className={css.quickStartCardTitle}>{activeCard.name}</strong>
                        {greetings.length > 0 && (
                          <div className={css.row} style={{ flexWrap: 'nowrap', flexShrink: 0 }}>
                            <button
                              type="button"
                              className={css.btn}
                              disabled={clampedGreetingIdx <= 0}
                              aria-label={t('quickstart.prevGreeting')}
                              onClick={() => { setGreetingIndex(i => Math.max(0, i - 1)) }}
                            >
                              ‹
                            </button>
                            <span className={css.fieldLabel}>
                              {t('quickstart.greetingLabel', { index: clampedGreetingIdx + 1, total: greetings.length })}
                            </span>
                            <button
                              type="button"
                              className={css.btn}
                              disabled={clampedGreetingIdx + 1 >= greetings.length}
                              aria-label={t('quickstart.nextGreeting')}
                              onClick={() => { setGreetingIndex(i => Math.min(greetings.length - 1, i + 1)) }}
                            >
                              ›
                            </button>
                          </div>
                        )}
                      </div>
                      <div className={css.quickStartGreetingBox}>{previewGreeting || t('quickstart.noGreeting')}</div>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {errorText !== null && <div className={css.errorLine}>{errorText}</div>}
      </div>
    </Modal>
  )
}
