import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, PropsHooks, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  TavernCardSummary,
  TavernPreset,
  TavernScriptRecord,
  TavernWorldInfoBook,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS, TavernUiKey } from './locales.ts'
import css from './tavern-ui.module.css'

/** Starting task offered by the Card Workbench modal. */
export type CardWorkbenchTaskKind = 'edit-card' | 'from-script' | 'edit-resource' | 'blank'

/** Studio tab and resource a launched Card Agent session should focus on. */
export interface CardWorkbenchLaunchFocus {
  readonly tab?: 'cards' | 'world' | 'presets' | 'story' | undefined
  readonly resourceId?: string | undefined
}

/** Host injection for the Card Workbench overlay slot. */
export interface TavernCardWorkbenchOverlayInjected {
  readonly hooks: {
    readonly open: HostObservable<boolean>
    readonly cards: HostObservable<readonly TavernCardSummary[]>
  }
  readonly onClose: () => void
  readonly onLaunch: (prompt: string, focus?: CardWorkbenchLaunchFocus) => Promise<void> | void
}

/** Props of the standalone Card Workbench modal. */
export interface TavernCardWorkbenchModalProps {
  readonly open: boolean
  readonly cards: readonly TavernCardSummary[]
  readonly onClose: () => void
  readonly onLaunch: (prompt: string, focus?: CardWorkbenchLaunchFocus) => Promise<void> | void
  readonly t: PropsLocale<typeof TAVERN_UI_NS>['t']
}

/** Asset kinds addressable through `tavern_list_assets` detailKind. */
export type CardWorkbenchAssetKind = 'card' | 'script' | 'worldbook' | 'preset'

/** Pure input for building the initial Card Agent instruction. */
export interface CardWorkbenchPromptInput {
  readonly task: CardWorkbenchTaskKind
  readonly targetKind?: CardWorkbenchAssetKind | undefined
  readonly targetId?: string | undefined
  readonly targetName?: string | undefined
  readonly notes?: string | undefined
}

const TASK_KINDS: readonly CardWorkbenchTaskKind[] = ['edit-card', 'from-script', 'edit-resource', 'blank']

const TASK_LABEL_KEYS = {
  'edit-card': 'cardWorkbench.taskEditCard',
  'from-script': 'cardWorkbench.taskFromScript',
  'edit-resource': 'cardWorkbench.taskEditResource',
  blank: 'cardWorkbench.taskBlank',
} as const satisfies Record<CardWorkbenchTaskKind, string>

const TASK_DESC_KEYS = {
  'edit-card': 'cardWorkbench.taskEditCardDesc',
  'from-script': 'cardWorkbench.taskFromScriptDesc',
  'edit-resource': 'cardWorkbench.taskEditResourceDesc',
  blank: 'cardWorkbench.taskBlankDesc',
} as const satisfies Record<CardWorkbenchTaskKind, string>

const ASSET_KIND_LABEL_KEYS = {
  card: 'cardWorkbench.assetCard',
  script: 'cardWorkbench.assetScript',
  worldbook: 'cardWorkbench.assetWorldBook',
  preset: 'cardWorkbench.assetPreset',
} as const satisfies Record<CardWorkbenchAssetKind, TavernUiKey>

const RESOURCE_TAB_BY_PREFIX = {
  'script:': 'story',
  'worldbook:': 'world',
  'preset:': 'presets',
} as const satisfies Record<string, NonNullable<CardWorkbenchLaunchFocus['tab']>>

type ResourcePrefix = keyof typeof RESOURCE_TAB_BY_PREFIX

function isResourcePrefix(value: string): value is ResourcePrefix {
  return Object.hasOwn(RESOURCE_TAB_BY_PREFIX, value)
}

/**
 * 生成卡片工作台首条指令，要求先读资产并在写入前等待确认。
 * @param input - 任务、目标资产及补充要求。
 * @param t - 当前语言的翻译函数。
 * @returns 启动卡片工作台时提交的指令。
 */
export function buildCardWorkbenchPrompt(
  input: CardWorkbenchPromptInput,
  t: PropsLocale<typeof TAVERN_UI_NS>['t'],
): string {
  const notes = (input.notes ?? '').trim()
  const targetId = (input.targetId ?? '').trim()
  const targetKind = input.targetKind ?? 'card'
  const targetName = (input.targetName ?? '').trim() || targetId
  const confirm = t('cardWorkbench.promptConfirm')
  const notesSuffix = notes !== '' ? t('cardWorkbench.promptNotes', { notes }) : ''

  if (input.task === 'blank') {
    return `${t('cardWorkbench.promptBlankIntro')}${t('cardWorkbench.promptBlankConfirm')}${notesSuffix}`
  }

  if (input.task === 'edit-card') {
    const kindLabel = t(ASSET_KIND_LABEL_KEYS['card'])
    const detail = targetId !== ''
      ? `${t('cardWorkbench.promptCallRead', { detailKind: 'card', targetId })}${t('cardWorkbench.promptEditCardRead', {
        targetKind: kindLabel,
        targetName,
        targetId,
      })}`
      : t('cardWorkbench.promptEditCardList')
    const action = notes !== ''
      ? t('cardWorkbench.promptEditCardNotes', { notes })
      : t('cardWorkbench.promptEditCardExplore')
    return `${detail}${action}${confirm}`
  }

  if (input.task === 'from-script') {
    const kindLabel = t(ASSET_KIND_LABEL_KEYS['script'])
    const detail = targetId !== ''
      ? `${t('cardWorkbench.promptCallRead', { detailKind: 'script', targetId })}${t('cardWorkbench.promptFromScriptRead', {
        targetKind: kindLabel,
        targetName,
        targetId,
      })}`
      : t('cardWorkbench.promptFromScriptList')
    const action = notes !== ''
      ? t('cardWorkbench.promptFromScriptNotes', { notes })
      : t('cardWorkbench.promptFromScriptExplore')
    return `${detail}${action}${confirm}${notesSuffix !== '' ? `\n${notesSuffix}` : ''}`
  }

  const kindLabel = t(ASSET_KIND_LABEL_KEYS[targetKind])
  const detail = targetId !== ''
    ? `${t('cardWorkbench.promptCallRead', { detailKind: targetKind, targetId })}${t('cardWorkbench.promptEditResRead', {
      targetKind: kindLabel,
      targetName,
      targetId,
    })}`
    : t('cardWorkbench.promptEditResList')
  const action = notes !== ''
    ? t('cardWorkbench.promptEditResNotes', { notes })
    : t('cardWorkbench.promptEditResExplore')
  return `${detail}${action}${confirm}${notesSuffix !== '' ? `\n${notesSuffix}` : ''}`
}

/** Resolve a grouped resource option value into its Studio tab and resource id. */
function parseResourceKey(key: string): { readonly focus: CardWorkbenchLaunchFocus; readonly kind: CardWorkbenchAssetKind } | null {
  const separator = key.indexOf(':')
  if (separator <= 0) return null
  const prefix = key.slice(0, separator + 1)
  const id = key.slice(separator + 1)
  if (id === '' || !isResourcePrefix(prefix)) return null
  const kind: CardWorkbenchAssetKind = prefix === 'script:' ? 'script' : prefix === 'worldbook:' ? 'worldbook' : 'preset'
  return { focus: { tab: RESOURCE_TAB_BY_PREFIX[prefix], resourceId: id }, kind }
}

/**
 * 卡片工作台新建对话弹窗：选择起始任务与目标资源，生成带资产引用与确认约束的首条指令。
 */
export function TavernCardWorkbenchModal({
  open,
  cards,
  onClose,
  onLaunch,
  t,
}: TavernCardWorkbenchModalProps): ReactNode {
  const [task, setTask] = useState<CardWorkbenchTaskKind>('edit-card')
  const [selectedCardId, setSelectedCardId] = useState('')
  const [selectedScriptId, setSelectedScriptId] = useState('')
  const [selectedResourceKey, setSelectedResourceKey] = useState('')
  const [notes, setNotes] = useState('')
  const [needTarget, setNeedTarget] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [scripts, setScripts] = useState<TavernScriptRecord[]>([])
  const [worldBooks, setWorldBooks] = useState<TavernWorldInfoBook[]>([])
  const [presets, setPresets] = useState<TavernPreset[]>([])
  const loadSeqRef = useRef(0)

  useEffect(() => {
    if (!open) return
    const seq = ++loadSeqRef.current
    setTask('edit-card')
    setSelectedCardId('')
    setSelectedScriptId('')
    setSelectedResourceKey('')
    setNotes('')
    setNeedTarget(false)
    setBusy(false)
    setErrorText(null)
    void Promise.all([
      tavernApi.listScripts().catch((): TavernScriptRecord[] => []),
      tavernApi.listWorldBooks().catch((): TavernWorldInfoBook[] => []),
      tavernApi.listPresets().catch((): TavernPreset[] => []),
    ]).then(([nextScripts, nextBooks, nextPresets]) => {
      if (seq !== loadSeqRef.current) return
      setScripts(nextScripts)
      setWorldBooks(nextBooks)
      setPresets(nextPresets)
    })
    return () => { loadSeqRef.current += 1 }
  }, [open])

  const selectTask = (kind: CardWorkbenchTaskKind) => {
    if (busy) return
    setTask(kind)
    setNeedTarget(false)
  }

  const handleClose = () => {
    if (busy) return
    onClose()
  }

  const handleSubmit = async () => {
    if (busy) return
    let targetId = ''
    let targetName = ''
    let targetKind: CardWorkbenchAssetKind | undefined
    let focus: CardWorkbenchLaunchFocus | undefined

    if (task === 'edit-card') {
      const card = cards.find(item => item.cardId === selectedCardId)
      targetId = selectedCardId
      targetKind = 'card'
      targetName = card?.name ?? ''
      focus = { tab: 'cards', resourceId: selectedCardId }
    } else if (task === 'from-script') {
      const script = scripts.find(item => item.id === selectedScriptId)
      targetId = selectedScriptId
      targetKind = 'script'
      targetName = script?.title ?? ''
      focus = { tab: 'story', resourceId: selectedScriptId }
    } else if (task === 'edit-resource') {
      const parsed = parseResourceKey(selectedResourceKey)
      if (parsed !== null) {
        targetKind = parsed.kind
        targetId = parsed.focus.resourceId ?? ''
        focus = parsed.focus
        const label = parsed.kind === 'script'
          ? scripts.find(item => item.id === targetId)?.title
          : parsed.kind === 'worldbook'
            ? worldBooks.find(item => item.id === targetId)?.name
            : presets.find(item => item.id === targetId)?.name
        targetName = label ?? ''
      }
    }

    if (task !== 'blank' && targetId === '') {
      setNeedTarget(true)
      return
    }

    const submitSeq = loadSeqRef.current
    const prompt = buildCardWorkbenchPrompt({ task, targetKind, targetId, targetName, notes }, t)
    setBusy(true)
    setErrorText(null)
    try {
      if (submitSeq !== loadSeqRef.current) return
      await onLaunch(prompt, focus)
      if (submitSeq !== loadSeqRef.current) return
      onClose()
    } catch (error: unknown) {
      if (submitSeq !== loadSeqRef.current) return
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      if (submitSeq === loadSeqRef.current) setBusy(false)
    }
  }

  const hasAnyResource = scripts.length > 0 || worldBooks.length > 0 || presets.length > 0

  const footer = (
    <div className={css.row} style={{ justifyContent: 'flex-end', width: '100%' }}>
      <Button type="button" onClick={handleClose} disabled={busy}>{t('scenario.cancel')}</Button>
      <Button type="button" variant="primary" disabled={busy} onClick={() => { void handleSubmit() }}>
        {t('cardWorkbench.startBtn')}
      </Button>
    </div>
  )

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={t('cardWorkbench.title')}
      closeLabel={t('scenario.cancel')}
      {...(css.quickStartModal !== undefined ? { className: css.quickStartModal } : {})}
      {...(css.quickStartModalContent !== undefined ? { contentClassName: css.quickStartModalContent } : {})}
      footer={footer}
    >
      <div className={css.quickStartLayout}>
        <div className={css.statusLine}>{t('cardWorkbench.subtitle')}</div>

        <div
          className={`${css.workbenchSkillGrid} ${css.workbenchSkillGridTwoCol}`}
          role="group"
          aria-label={t('cardWorkbench.title')}
        >
          {TASK_KINDS.map((kind) => {
            const selected = task === kind
            return (
              <button
                key={kind}
                type="button"
                className={css.workbenchSkillCard}
                data-workbench-task={kind}
                data-active={selected}
                aria-pressed={selected}
                disabled={busy}
                onClick={() => { selectTask(kind) }}
              >
                <strong>{t(TASK_LABEL_KEYS[kind])}</strong>
                <p>{t(TASK_DESC_KEYS[kind])}</p>
              </button>
            )
          })}
        </div>

        {task === 'edit-card' && (
          cards.length === 0 ? (
            <div className={css.statusLine}>{t('cardWorkbench.emptyCards')}</div>
          ) : (
            <label className={css.workbenchField}>
              <span>{t('cardWorkbench.selectCardLabel')}</span>
              <select
                className={css.select}
                aria-label={t('cardWorkbench.selectCardLabel')}
                value={selectedCardId}
                disabled={busy}
                onChange={(e) => { setSelectedCardId(e.target.value); setNeedTarget(false) }}
              >
                <option value="">{t('cardWorkbench.selectCardLabel')}</option>
                {cards.map(card => (
                  <option key={card.cardId} value={card.cardId}>{card.name}</option>
                ))}
              </select>
            </label>
          )
        )}

        {task === 'from-script' && (
          scripts.length === 0 ? (
            <div className={css.statusLine}>{t('cardWorkbench.emptyScripts')}</div>
          ) : (
            <label className={css.workbenchField}>
              <span>{t('cardWorkbench.selectScriptLabel')}</span>
              <select
                className={css.select}
                aria-label={t('cardWorkbench.selectScriptLabel')}
                value={selectedScriptId}
                disabled={busy}
                onChange={(e) => { setSelectedScriptId(e.target.value); setNeedTarget(false) }}
              >
                <option value="">{t('cardWorkbench.selectScriptLabel')}</option>
                {scripts.map(script => (
                  <option key={script.id} value={script.id}>{script.title}</option>
                ))}
              </select>
            </label>
          )
        )}

        {task === 'edit-resource' && (
          hasAnyResource ? (
            <label className={css.workbenchField}>
              <span>{t('cardWorkbench.selectResourceLabel')}</span>
              <select
                className={css.select}
                aria-label={t('cardWorkbench.selectResourceLabel')}
                value={selectedResourceKey}
                disabled={busy}
                onChange={(e) => { setSelectedResourceKey(e.target.value); setNeedTarget(false) }}
              >
                <option value="">{t('cardWorkbench.selectResourceLabel')}</option>
                <optgroup label={t('cardWorkbench.groupScripts')}>
                  {scripts.map(script => (
                    <option key={script.id} value={`script:${script.id}`}>{script.title}</option>
                  ))}
                </optgroup>
                <optgroup label={t('cardWorkbench.groupWorldBooks')}>
                  {worldBooks.map(book => (
                    <option key={book.id} value={`worldbook:${book.id}`}>{book.name}</option>
                  ))}
                </optgroup>
                <optgroup label={t('cardWorkbench.groupPresets')}>
                  {presets.map(preset => (
                    <option key={preset.id} value={`preset:${preset.id}`}>{preset.name}</option>
                  ))}
                </optgroup>
              </select>
            </label>
          ) : (
            <div className={css.statusLine}>{t('cardWorkbench.emptyResources')}</div>
          )
        )}

        <label className={css.workbenchField}>
          <span>{t('cardWorkbench.extraNotesLabel')}</span>
          <textarea
            className={css.textarea}
            aria-label={t('cardWorkbench.extraNotesLabel')}
            placeholder={t('cardWorkbench.extraNotesPlaceholder')}
            value={notes}
            disabled={busy}
            onChange={(e) => { setNotes(e.target.value) }}
          />
        </label>

        {needTarget && task !== 'blank' && <div role="alert" className={css.errorLine}>{t('cardWorkbench.needTarget')}</div>}
        {errorText !== null && <div role="alert" className={css.errorLine}>{errorText}</div>}
      </div>
    </Modal>
  )
}

/** Host-injected Card Workbench overlay bound to observable open state and card summaries. */
export function TavernCardWorkbenchOverlay({
  useOpen,
  useCards,
  onClose,
  onLaunch,
  t,
}: PropsHooks<TavernCardWorkbenchOverlayInjected['hooks']>
  & Omit<TavernCardWorkbenchOverlayInjected, 'hooks'>
  & PropsLocale<typeof TAVERN_UI_NS>): ReactNode {
  const open = useOpen(value => value)
  const cards = useCards(value => value)
  return (
    <TavernCardWorkbenchModal
      open={open}
      cards={cards}
      onClose={onClose}
      onLaunch={onLaunch}
      t={t}
    />
  )
}
