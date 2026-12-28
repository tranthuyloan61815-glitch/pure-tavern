import { memo, useCallback, useMemo, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import type { TavernClientActions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { renderTavernDisplayTemplate } from '@deepseek-ai/dsh-tavern-domain-engine/st-template'
import type { TavernFloorMeta } from '../contract/chat-nodes.ts'
import type { ChatNodeViewProps, ChatViewSlotProps, UsePresentation } from '../contract/slots.ts'
import type { AssistantBlock } from '../contract/snapshot.ts'
import type { ChatPresentationPolicy } from '../presentation-policy.ts'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'
import { TavernMvuStatus } from './TavernMvuStatus.tsx'
import css from './TavernNodes.module.css'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * 请求打开右侧 MVU 状态检查与手动编辑面板。
     * @mode emit
     * @param sessionId - 要打开面板的会话标识。
     */
    'tavern/open-mvu'(sessionId: SessionId): void
    /**
     * 请求打开右侧酒馆资产与世界工作室面板。
     * @mode emit
     * @param sessionId - 要打开面板的会话标识。
     */
    'tavern/open-studio'(sessionId: SessionId): void
  }
}

/** 注入至聊天节点渲染器的 Pure Tavern 会话宿主能力。 */
export interface TavernFloorHost {
  readonly sessionId: SessionId
  readonly running: ObservableSnapshot<boolean>
  readonly actions: TavernClientActions | undefined
  /** 当前会话玩家称呼（用于开场白展示层展开 `{{user}}`）。 */
  readonly userName?: string | undefined
  openSession: (sessionId: SessionId) => void
  openMvu: (sessionId: SessionId) => void
  openStudio: (sessionId: SessionId) => void
}

/** 可选宿主属性包，保留无宿主单元测试兼容性。 */
export interface TavernHostInjected {
  readonly tavernHost?: TavernFloorHost | undefined
}

/** 提取正文文本块用于行内编辑初始文本，保持 reasoning 与 tool blocks 独立。 */
export function blocksToEditableText(blocks: readonly AssistantBlock[]): string {
  return blocks
    .filter((block): block is Extract<AssistantBlock, { kind: 'text' }> => block.kind === 'text')
    .map(block => block.text)
    .join('\n')
}

/** 会话级记忆：保留当前页面会话内上次填写的重写指导意见（刷新后清空）。 */
const lastRewriteGuidanceBySession = new Map<SessionId, string>()

export interface TavernFloorToolbarProps {
  readonly floor: TavernFloorMeta
  readonly text: string
  readonly host: TavernFloorHost
  readonly t: ChatViewSlotProps['t']
  readonly role: 'greeting' | 'assistant' | 'user'
  /** 物理截断需保留的事件数量（保留当前楼层及之前内容时通常为结尾 seq + 1）。 */
  readonly rollbackRetainedCount: number
  /** 对齐方向（用户气泡右对齐，助手与开场白左对齐）。 */
  readonly align?: 'start' | 'end' | undefined
  /** 仅允许当前末尾楼层或非用户楼层显示生成类操作。 */
  readonly allowGenerate?: boolean | undefined
}

/**
 * Pure Tavern 原生楼层工具条：
 * - 多分支 Swipe 切换器 (`< 1 / N >`)
 * - 重生成 (`regenerateSwipe`) 与续写/开讲 (`continueMessage`)
 * - 原地文本编辑 (`editMessage`)
 * - 两段式物理截断回溯 (`truncateToFloor`)
 * - 指定 Swipe 开分支 (`forkAtSwipe`) 与 MVU 状态徽章
 */
export const TavernFloorToolbar = memo(function TavernFloorToolbar({
  floor,
  text,
  host,
  t,
  role,
  rollbackRetainedCount,
  align = 'start',
  allowGenerate = true,
}: TavernFloorToolbarProps) {
  const runningSource = host.running
  const sessionRunning = useSyncExternalStore(
    listener => runningSource.subscribe(listener),
    () => runningSource.getSnapshot(),
    () => runningSource.getSnapshot(),
  )
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(text)
  const [rewriting, setRewriting] = useState(false)
  const [guidanceDraft, setGuidanceDraft] = useState('')
  const [confirmRollback, setConfirmRollback] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  const actions = host.actions
  const disabled = busy || sessionRunning || actions === undefined

  const runAction = useCallback(async (work: (api: TavernClientActions) => Promise<{ ok: boolean; error?: { message: string } }>) => {
    if (actions === undefined || busy || sessionRunning) return
    setBusy(true)
    setErrorText(null)
    try {
      const result = await work(actions)
      if (!result.ok) {
        setErrorText(result.error?.message ?? t('tavern.actionFailed'))
      }
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }, [actions, busy, sessionRunning, t])

  const handlePrevSwipe = useCallback(() => {
    if (floor.activeSwipe <= 0) return
    void runAction(api => api.selectSwipe({
      sessionId: host.sessionId,
      targetSeq: floor.targetSeq,
      swipeIndex: floor.activeSwipe - 1,
    }))
  }, [floor.activeSwipe, floor.targetSeq, host.sessionId, runAction])

  const handleNextSwipe = useCallback(() => {
    if (floor.activeSwipe + 1 < floor.totalSwipes) {
      void runAction(api => api.selectSwipe({
        sessionId: host.sessionId,
        targetSeq: floor.targetSeq,
        swipeIndex: floor.activeSwipe + 1,
      }))
      return
    }
    if (role !== 'user' && allowGenerate) {
      void runAction(api => api.regenerateSwipe({
        sessionId: host.sessionId,
        targetSeq: floor.targetSeq,
      }))
    }
  }, [allowGenerate, floor.activeSwipe, floor.targetSeq, floor.totalSwipes, host.sessionId, role, runAction])

  const handleRegenerate = useCallback(() => {
    void runAction(api => api.regenerateSwipe({
      sessionId: host.sessionId,
      targetSeq: floor.targetSeq,
    }))
  }, [floor.targetSeq, host.sessionId, runAction])

  const openRewriteGuidance = useCallback(() => {
    setGuidanceDraft(lastRewriteGuidanceBySession.get(host.sessionId) ?? '')
    setEditing(false)
    setConfirmRollback(false)
    setErrorText(null)
    setRewriting(prev => !prev)
  }, [host.sessionId])

  const submitRewriteGuidance = useCallback(() => {
    const trimmed = guidanceDraft.trim()
    if (trimmed) {
      lastRewriteGuidanceBySession.set(host.sessionId, trimmed)
    } else {
      lastRewriteGuidanceBySession.delete(host.sessionId)
    }
    setRewriting(false)
    void runAction(api => api.regenerateSwipe({
      sessionId: host.sessionId,
      targetSeq: floor.targetSeq,
      ...(trimmed ? { guidance: trimmed } : {}),
    }))
  }, [floor.targetSeq, guidanceDraft, host.sessionId, runAction])

  const handleContinue = useCallback(() => {
    void runAction(api => api.continueMessage({
      sessionId: host.sessionId,
      targetSeq: floor.targetSeq,
      swipeIndex: floor.activeSwipe,
      ...(role === 'greeting' ? { replyAsNewTurn: true } : {}),
    }))
  }, [floor.activeSwipe, floor.targetSeq, host.sessionId, role, runAction])

  const openEditor = useCallback(() => {
    setDraft(text)
    setConfirmRollback(false)
    setErrorText(null)
    setEditing(true)
  }, [text])

  const saveEdit = useCallback(async () => {
    if (actions === undefined || busy || sessionRunning) return
    setBusy(true)
    setErrorText(null)
    try {
      const result = await actions.editMessage({
        sessionId: host.sessionId,
        targetSeq: floor.targetSeq,
        text: draft,
        editor: role === 'user' ? 'user' : 'assistant',
        ...(role === 'user' ? { preserveAttachments: true } : { swipeIndex: floor.activeSwipe }),
      })
      if (!result.ok) {
        // Remote failure carriers may omit `error` at runtime despite the static result type.
        // oxlint-disable-next-line typescript/no-unnecessary-condition
        setErrorText(result.error?.message ?? t('tavern.actionFailed'))
      } else {
        setEditing(false)
      }
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }, [actions, busy, draft, floor.activeSwipe, floor.targetSeq, host.sessionId, role, sessionRunning, t])

  const onEditorKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      void saveEdit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setEditing(false)
    }
  }, [saveEdit])

  const handleRollbackConfirm = useCallback(() => {
    void runAction(async (api) => {
      const res = await api.truncateToFloor({
        sessionId: host.sessionId,
        retainedCount: rollbackRetainedCount,
        reactivate: true,
      })
      if (res.ok) setConfirmRollback(false)
      return res
    })
  }, [host.sessionId, rollbackRetainedCount, runAction])

  const handleForkAtSwipe = useCallback(() => {
    if (actions === undefined || busy || sessionRunning) return
    void runAction(async (api) => {
      const res = await api.forkAtSwipe({
        sessionId: host.sessionId,
        atSeq: floor.targetSeq,
        swipeSelection: { targetSeq: floor.targetSeq, swipeIndex: floor.activeSwipe },
      })
      if (res.ok) {
        host.openSession(res.value.sessionId)
      }
      return res
    })
  }, [actions, busy, floor.activeSwipe, floor.targetSeq, host, sessionRunning, runAction])

  if (actions === undefined) return null

  const showSwipeCluster = role !== 'user' && (floor.totalSwipes > 1 || allowGenerate)
  const canMoveNext = floor.activeSwipe + 1 < floor.totalSwipes || (role !== 'user' && allowGenerate)

  return (
    <div className={css.toolbar} data-tavern-floor={floor.targetSeq}>
      {role !== 'user' && (
        <TavernMvuStatus summary={floor.mvuSummary} variables={floor.mvuVariables} defaultCollapsed={true} t={t} />
      )}
      <div className={`${css.toolbarRow} ${align === 'end' ? css.toolbarAlignEnd : ''}`}>
        {showSwipeCluster && (
          <div className={css.swipeCluster}>
            <button
              type="button"
              className={css.btn}
              disabled={disabled || floor.activeSwipe <= 0}
              onClick={handlePrevSwipe}
              title={t('tavern.swipePrev')}
            >
              ‹
            </button>
            <span className={css.swipeCount}>
              {floor.activeSwipe + 1} / {floor.totalSwipes}
            </span>
            <button
              type="button"
              className={css.btn}
              disabled={disabled || !canMoveNext}
              onClick={handleNextSwipe}
              title={floor.activeSwipe + 1 < floor.totalSwipes ? t('tavern.swipeNext') : t('tavern.regenerate')}
            >
              ›
            </button>
          </div>
        )}

        {role !== 'user' && allowGenerate && (
          <>
            <button
              type="button"
              className={css.btn}
              disabled={disabled}
              onClick={handleRegenerate}
            >
              {t('tavern.regenerate')}
            </button>
            <button
              type="button"
              className={css.btn}
              disabled={disabled}
              onClick={openRewriteGuidance}
            >
              {t('tavern.rewriteWithGuidance')}
            </button>
            <button
              type="button"
              className={css.btn}
              disabled={disabled}
              onClick={handleContinue}
            >
              {role === 'greeting' ? t('tavern.replyFromGreeting') : t('tavern.continue')}
            </button>
          </>
        )}

        <button
          type="button"
          className={css.btn}
          disabled={disabled}
          onClick={openEditor}
        >
          {t('tavern.edit')}
        </button>

        {role !== 'user' && floor.totalSwipes > 1 && (
          <button
            type="button"
            className={css.btn}
            disabled={disabled}
            onClick={handleForkAtSwipe}
          >
            {t('tavern.forkSwipe')}
          </button>
        )}

        {confirmRollback
          ? (
            <span className={css.confirmBox}>
              <span className={css.confirmPrompt}>
                {role === 'user' ? t('tavern.rollbackTurnPrompt') : t('tavern.rollbackAfterPrompt')}
              </span>
              <button
                type="button"
                className={`${css.btn} ${css.btnDanger}`}
                disabled={disabled}
                onClick={handleRollbackConfirm}
              >
                {t('tavern.confirm')}
              </button>
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                onClick={() => { setConfirmRollback(false) }}
              >
                {t('tavern.cancel')}
              </button>
            </span>
          )
          : (
            <button
              type="button"
              className={css.btn}
              disabled={disabled}
              onClick={() => { setConfirmRollback(true) }}
            >
              {role === 'user' ? t('tavern.rollbackBeforeUser') : t('tavern.rollbackHere')}
            </button>
          )}

        {floor.isEdited && (
          <span className={css.editedTag}>{t('tavern.edited')}</span>
        )}

      </div>

      {editing && (
        <div className={css.editorBox}>
          <textarea
            className={css.editorTextarea}
            value={draft}
            onChange={(event) => { setDraft(event.target.value) }}
            onKeyDown={onEditorKeyDown}
            disabled={busy}
          />
          <div className={css.editorActions}>
            <button
              type="button"
              className={css.btn}
              disabled={busy}
              onClick={() => { setEditing(false) }}
            >
              {t('tavern.cancel')}
            </button>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              disabled={busy}
              onClick={() => { void saveEdit() }}
            >
              {t('tavern.save')}
            </button>
          </div>
        </div>
      )}

      {rewriting && (
        <div className={css.editorBox}>
          <textarea
            className={css.editorTextarea}
            value={guidanceDraft}
            onChange={(event) => { setGuidanceDraft(event.target.value) }}
            placeholder={t('tavern.guidancePlaceholder')}
            disabled={busy}
          />
          <div className={css.editorActions}>
            <button
              type="button"
              className={css.btn}
              disabled={busy}
              onClick={() => { setRewriting(false) }}
            >
              {t('tavern.cancel')}
            </button>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              disabled={busy}
              onClick={submitRewriteGuidance}
            >
              {t('tavern.submitRewrite')}
            </button>
          </div>
        </div>
      )}

      {errorText !== null && (
        <div className={css.errorMsg} role="alert">{errorText}</div>
      )}
    </div>
  )
})

/** Character portrait thumbnail for tavern banners and greeting floors, falling back to an initial badge on load error. */
const TavernCardAvatar = memo(function TavernCardAvatar({
  cardId,
  cardName,
  size,
}: {
  readonly cardId: string
  readonly cardName: string
  readonly size: 'sm' | 'md'
}) {
  const [failedCardId, setFailedCardId] = useState<string | null>(null)
  const cls = size === 'md' ? css.avatarMd : css.avatarSm
  if (failedCardId === cardId || cardId.trim() === '') {
    return (
      <span className={`${css.avatarFallback} ${cls}`} data-avatar-initial={Array.from(cardName.trim())[0]?.toUpperCase() ?? ''} aria-hidden="true" />
    )
  }
  return (
    <img
      src={`./api/tavern/cards/${encodeURIComponent(cardId)}/avatar`}
      alt={cardName}
      className={`${css.avatarImg} ${cls}`}
      onError={() => { setFailedCardId(cardId) }}
    />
  )
})

/** Bound character card banner node renderer (`key: 'tavern-card'`). */
export const TavernCardBannerView = memo(function TavernCardBannerView({
  node,
  t,
  tavernHost,
}: ChatNodeViewProps<'tavern-card'> & TavernHostInjected) {
  const data = node.data
  return (
    <div className={css.cardBanner} data-tavern-card={data.cardId}>
      <div className={css.cardMeta}>
        <TavernCardAvatar cardId={data.cardId} cardName={data.cardName} size="sm" />
        <span className={css.cardBadge}>{t('tavern.cardBadge')}</span>
        <span className={css.cardTitle}>{data.cardName}</span>
        {data.presetId !== undefined && (
          <span className={css.cardSub}>· {data.presetId}</span>
        )}
      </div>
      {tavernHost !== undefined && (
        <button
          type="button"
          className={css.btn}
          onClick={() => { tavernHost.openStudio(tavernHost.sessionId) }}
        >
          {t('tavern.openStudio')}
        </button>
      )}
    </div>
  )
})

/** 仅在展示层展开开场白 ST 条件块与宏，不改写原始模板与会话日志。 */
export function expandGreetingDisplayBlocks(
  blocks: readonly AssistantBlock[],
  charName: string,
  userName: string,
  vars?: Record<string, unknown>,
): readonly AssistantBlock[] {
  return blocks.map((block) => {
    if (block.kind !== 'text') return block
    const nextText = renderTavernDisplayTemplate(block.text, {
      charName,
      userName,
      ...(vars !== undefined ? { vars } : {}),
    })
    return nextText === block.text ? block : { ...block, text: nextText }
  })
}

const NOOP_RENDER_SLOT: PropsRenderSlots<'conversation.chat.reasoning.body' | 'conversation.chat.message.images'>['renderSlot'] = () => null

const DEFAULT_PRESENTATION_POLICY: ChatPresentationPolicy = {
  mode: 'standard',
  foldCompletedTurns: false,
  foldedReplies: 'all',
  stepGrouping: 'collapsed',
  liveProcessDetail: false,
  settledReasoningPreview: false,
  collapseTiming: 'completion',
}

/**
 * Character opening greeting floor renderer (`key: 'tavern-greeting'`),
 * supporting rich sanitized HTML/Markdown display, multi-greeting swipe navigation,
 * in-place editing, direct continuation into Turn 1, and clean physical reset.
 */
export const TavernGreetingNodeView = memo(function TavernGreetingNodeView({
  node,
  loadImage,
  usePresentation,
  useDisclosure,
  useGroupAction,
  t,
  tavernHost,
}: ChatNodeViewProps<'tavern-greeting'>
  & TavernHostInjected
  & { readonly usePresentation?: UsePresentation | undefined }) {
  const data = node.data
  const presentationHook: UsePresentation = usePresentation ?? (selector => selector(DEFAULT_PRESENTATION_POLICY))
  const plainText = blocksToEditableText(data.blocks)
  const displayUserName = tavernHost?.userName?.trim() || '旅行者'
  const displayBlocks = useMemo(
    () => expandGreetingDisplayBlocks(
      data.blocks,
      data.cardName,
      displayUserName,
      data.tavernFloor.mvuVariables,
    ),
    [data.blocks, data.cardName, displayUserName, data.tavernFloor.mvuVariables],
  )
  return (
    <div className={css.greetingRoot} data-tavern-greeting={data.cardId}>
      <div className={css.greetingHeader}>
        <div className={css.greetingSpeakerRow}>
          <TavernCardAvatar cardId={data.cardId} cardName={data.cardName} size="md" />
          <span className={css.greetingSpeaker}>{data.cardName}</span>
        </div>
        <span className={css.greetingKind}>{t('tavern.greetingLabel')}</span>
      </div>
      <AssistantMarkdown
        blocks={displayBlocks}
        streaming={false}
        textInteractionSource={false}
        loadImage={loadImage}
        useDisclosure={useDisclosure}
        useGroupAction={useGroupAction}
        usePresentation={presentationHook}
        renderSlot={NOOP_RENDER_SLOT}
        t={t}
      />
      {tavernHost !== undefined && (
        <TavernFloorToolbar
          floor={data.tavernFloor}
          text={plainText}
          host={tavernHost}
          t={t}
          role="greeting"
          rollbackRetainedCount={data.tavernFloor.targetSeq + 1}
        />
      )}
    </div>
  )
})

/** Hidden overlay node (`key: 'tavern-overlay'`) consumed exclusively by TavernFloorProjector. */
export const TavernOverlayNodeView = memo(function TavernOverlayNodeView() {
  return null
})
