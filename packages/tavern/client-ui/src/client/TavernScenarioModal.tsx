import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsHooks, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {
  TavernCardSummary,
  TavernPreset,
  TavernRegexRule,
  TavernScenarioProfile,
  TavernScriptRecord,
  TavernWorldInfoBook,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import css from './tavern-ui.module.css'

/** 编辑已有剧本弹窗的目标上下文。 */
export interface TavernScenarioEditTarget {
  readonly workspaceId: string
  readonly displayTitle: string
}

/** 剧本目录流宿主注入：触发开启「制作剧本」对话会话与刷新元数据。 */
export interface TavernScenarioFlowInjected {
  readonly onStartCreateSession?: (() => void) | undefined
  readonly onScenariosChanged?: (() => Promise<void> | void) | undefined
}

/** 编辑弹窗宿主注入（响应式控制打开状态）。 */
export interface TavernScenarioEditOverlayInjected {
  readonly hooks: {
    readonly editTarget: HostObservable<TavernScenarioEditTarget | null>
  }
  readonly closeEdit: () => void
  readonly onScenariosChanged?: (() => Promise<void> | void) | undefined
}

/** 剧本行悬浮卡附加摘要注入。 */
export interface TavernScenarioHoverInjected {
  readonly hooks: {
    readonly scenarios: HostObservable<readonly TavernScenarioProfile[]>
    readonly cards: HostObservable<readonly TavernCardSummary[]>
    readonly presets: HostObservable<readonly TavernPreset[]>
  }
}

type ScenarioFormModalProps = {
  readonly mode: 'create' | 'edit'
  readonly open: boolean
  readonly busy?: boolean | undefined
  readonly workspaceId?: string | undefined
  readonly initialTitle?: string | undefined
  readonly t: PropsLocale<typeof TAVERN_UI_NS>['t']
  readonly onClose: () => void
  readonly onSubmitted: (result: { readonly directory: string; readonly workspaceId?: string | undefined }) => void | Promise<void>
  readonly onScenariosChanged?: (() => Promise<void> | void) | undefined
}

function toggleSelection(prev: string[], id: string): string[] {
  return prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]
}

/**
 * 新建剧本与编辑剧本共用的表单弹窗：
 * 支持配置名称、剧情简介、默认角色卡（含现场导入）、默认预设、世界书、正则与剧本正文。
 */
export function TavernScenarioFormModal({
  mode,
  open,
  busy = false,
  workspaceId,
  initialTitle = '',
  t,
  onClose,
  onSubmitted,
  onScenariosChanged,
}: ScenarioFormModalProps): ReactNode {
  const [title, setTitle] = useState('')
  const [synopsis, setSynopsis] = useState('')
  const [defaultCardId, setDefaultCardId] = useState('')
  const [defaultPresetId, setDefaultPresetId] = useState('')
  const [worldInfoIds, setWorldInfoIds] = useState<string[]>([])
  const [regexIds, setRegexIds] = useState<string[]>([])
  const [scriptChoice, setScriptChoice] = useState('')
  const [rawScriptText, setRawScriptText] = useState('')

  const [cards, setCards] = useState<TavernCardSummary[]>([])
  const [presets, setPresets] = useState<TavernPreset[]>([])
  const [worldBooks, setWorldBooks] = useState<TavernWorldInfoBook[]>([])
  const [regexRules, setRegexRules] = useState<TavernRegexRule[]>([])
  const [scripts, setScripts] = useState<TavernScriptRecord[]>([])
  const [loadingAssets, setLoadingAssets] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const loadSeqRef = useRef(0)
  const loadFormOptions = useCallback(async () => {
    // Editing A then B: A's in-flight response must not overwrite B's form, or a
    // later save writes A's settings into B's workspace. Each run claims a
    // sequence number and only the newest one may apply.
    const seq = ++loadSeqRef.current
    setLoadingAssets(true)
    setErrorMsg(null)
    try {
      const [nextCards, nextPresets, nextBooks, nextRules, nextScripts, existingScenario] = await Promise.all([
        tavernApi.listCards(),
        tavernApi.listPresets(),
        tavernApi.listWorldBooks(),
        tavernApi.listRegexRules(),
        tavernApi.listScripts(),
        mode === 'edit' && workspaceId !== undefined
          ? tavernApi.getScenario(workspaceId).catch(() => null)
          : Promise.resolve(null),
      ])
      if (seq !== loadSeqRef.current) return
      setCards(nextCards)
      setPresets(nextPresets)
      setWorldBooks(nextBooks)
      setRegexRules(nextRules)
      setScripts(nextScripts)

      const fallbackPreset = nextPresets.find(p => p.isDefault)?.id ?? nextPresets[0]?.id ?? ''
      if (mode === 'edit' && existingScenario !== null) {
        setTitle(initialTitle || existingScenario.title)
        setSynopsis(existingScenario.synopsis)
        setDefaultCardId(existingScenario.defaultCardId ?? '')
        setDefaultPresetId(existingScenario.defaultPresetId ?? fallbackPreset)
        setWorldInfoIds([...existingScenario.worldInfoIds])
        setRegexIds([...existingScenario.regexIds])
        setScriptChoice(existingScenario.scriptId ?? '')
        setRawScriptText('')
      } else {
        setTitle(initialTitle)
        setSynopsis('')
        setDefaultCardId('')
        setDefaultPresetId(fallbackPreset)
        setWorldInfoIds([])
        setRegexIds([])
        setScriptChoice('')
        setRawScriptText('')
      }
    } catch (error: unknown) {
      if (seq !== loadSeqRef.current) return
      setErrorMsg(error instanceof Error ? error.message : String(error))
    } finally {
      if (seq === loadSeqRef.current) setLoadingAssets(false)
    }
  }, [initialTitle, mode, workspaceId])

  useEffect(() => {
    if (!open) return
    void loadFormOptions()
    return () => { loadSeqRef.current += 1 }
  }, [open, loadFormOptions])

  const handleImportCardFile = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file === undefined) return
    setErrorMsg(null)
    try {
      const buf = new Uint8Array(await file.arrayBuffer())
      const imported = await tavernApi.importCardBinary(buf, file.name)
      const nextCards = await tavernApi.listCards()
      setCards(nextCards)
      setDefaultCardId(imported.cardId)
      if (title.trim() === '') setTitle(imported.name)
    } catch (error: unknown) {
      setErrorMsg(error instanceof Error ? error.message : String(error))
    }
  }

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    const trimmed = title.trim()
    if (!trimmed) {
      setErrorMsg(t('scenario.nameRequired'))
      return
    }
    setSubmitting(true)
    setErrorMsg(null)
    try {
      const inlineScript = scriptChoice === '__inline__' ? rawScriptText.trim() : ''
      const selectedScriptId = scriptChoice !== '' && scriptChoice !== '__inline__' ? scriptChoice : undefined
      if (mode === 'edit' && workspaceId !== undefined) {
        const updated = await tavernApi.updateScenario(workspaceId, {
          title: trimmed,
          synopsis: synopsis.trim(),
          defaultCardId: defaultCardId || null,
          defaultPresetId: defaultPresetId || null,
          worldInfoIds,
          regexIds,
          scriptId: selectedScriptId ?? (inlineScript ? undefined : null),
          ...(inlineScript ? { rawScriptText: inlineScript } : {}),
        })
        await onScenariosChanged?.()
        await onSubmitted({ directory: updated.directory })
      } else {
        const created = await tavernApi.createScenario({
          title: trimmed,
          synopsis: synopsis.trim(),
          ...(defaultCardId ? { defaultCardId } : {}),
          ...(defaultPresetId ? { defaultPresetId } : {}),
          worldInfoIds,
          regexIds,
          ...(selectedScriptId !== undefined ? { scriptId: selectedScriptId } : {}),
          ...(inlineScript ? { rawScriptText: inlineScript } : {}),
        })
        await onScenariosChanged?.()
        await onSubmitted({
          directory: created.workspace.path,
          workspaceId: created.workspace.workspaceId,
        })
      }
    } catch (error: unknown) {
      setErrorMsg(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }

  const actionBusy = submitting || busy || loadingAssets

  return (
    <Modal
      open={open}
      onClose={() => { if (!submitting && !busy) onClose() }}
      closeLabel={t('scenario.close')}
      title={mode === 'edit' ? t('scenario.editTitle') : t('scenario.createTitle')}
      footer={(
        <>
          <Button variant="outline" disabled={submitting || busy} onClick={onClose}>
            {t('scenario.cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={actionBusy || title.trim() === ''}
            onClick={() => {
              void handleSubmit({ preventDefault: () => {} } as FormEvent)
            }}
          >
            {submitting || busy
              ? (mode === 'edit' ? t('scenario.saving') : t('scenario.creating'))
              : (mode === 'edit' ? t('scenario.saveAction') : t('scenario.createAction'))}
          </Button>
        </>
      )}
    >
      <form className={css.modalForm} onSubmit={(e) => { void handleSubmit(e) }}>
        {errorMsg !== null && <div className={css.errorLine} role="alert">{errorMsg}</div>}

        <div className={css.fieldGroup}>
          <label className={css.fieldLabel} htmlFor="tavern-scenario-title">{t('scenario.nameLabel')}</label>
          <input
            id="tavern-scenario-title"
            className={css.input}
            data-modal-autofocus
            value={title}
            disabled={submitting || busy}
            aria-label={t('scenario.namePlaceholder')}
            placeholder={t('scenario.namePlaceholder')}
            onChange={(e) => { setTitle(e.target.value) }}
          />
        </div>

        <div className={css.fieldGroup}>
          <label className={css.fieldLabel} htmlFor="tavern-scenario-synopsis">{t('scenario.synopsisLabel')}</label>
          <textarea
            id="tavern-scenario-synopsis"
            className={css.textarea}
            rows={3}
            value={synopsis}
            disabled={submitting || busy}
            aria-label={t('scenario.synopsisPlaceholder')}
            placeholder={t('scenario.synopsisPlaceholder')}
            onChange={(e) => { setSynopsis(e.target.value) }}
          />
        </div>

        <div className={css.fieldGroup}>
          <div className={css.fieldHeaderRow}>
            <label className={css.fieldLabel} htmlFor="tavern-scenario-card">{t('scenario.cardLabel')}</label>
            <label className={css.inlineUploadBtn}>
              <input
                type="file"
                accept=".png,.json,.charx"
                disabled={submitting || busy}
                onChange={(e) => { void handleImportCardFile(e) }}
              />
              {t('scenario.importCardInline')}
            </label>
          </div>
          <select
            id="tavern-scenario-card"
            className={css.select}
            value={defaultCardId}
            disabled={actionBusy}
            onChange={(e) => { setDefaultCardId(e.target.value) }}
          >
            <option value="">{t('scenario.cardNone')}</option>
            {cards.map(card => (
              <option key={card.cardId} value={card.cardId}>{card.name}</option>
            ))}
          </select>
        </div>

        <div className={css.fieldGroup}>
          <label className={css.fieldLabel} htmlFor="tavern-scenario-preset">{t('scenario.presetLabel')}</label>
          <select
            id="tavern-scenario-preset"
            className={css.select}
            value={defaultPresetId}
            disabled={actionBusy}
            onChange={(e) => { setDefaultPresetId(e.target.value) }}
          >
            {presets.map(preset => (
              <option key={preset.id} value={preset.id}>
                {preset.name}{preset.isDefault ? ` ${t('presets.defaultTag')}` : ''}
              </option>
            ))}
          </select>
        </div>

        {worldBooks.length > 0 && (
          <div className={css.fieldGroup}>
            <span className={css.fieldLabel}>{t('scenario.worldBooksLabel')}</span>
            <div className={css.pillList}>
              {worldBooks.map((book) => {
                const selected = worldInfoIds.includes(book.id)
                return (
                  <button
                    key={book.id}
                    type="button"
                    className={css.pillBtn}
                    data-selected={selected}
                    aria-pressed={selected}
                    disabled={submitting || busy}
                    onClick={() => { setWorldInfoIds(prev => toggleSelection(prev, book.id)) }}
                  >
                    {book.name}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {regexRules.length > 0 && (
          <div className={css.fieldGroup}>
            <span className={css.fieldLabel}>{t('scenario.regexLabel')}</span>
            <div className={css.pillList}>
              {regexRules.map((rule) => {
                const selected = regexIds.includes(rule.id)
                return (
                  <button
                    key={rule.id}
                    type="button"
                    className={css.pillBtn}
                    data-selected={selected}
                    aria-pressed={selected}
                    disabled={submitting || busy}
                    onClick={() => { setRegexIds(prev => toggleSelection(prev, rule.id)) }}
                  >
                    {rule.scriptName}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        <div className={css.fieldGroup}>
          <label className={css.fieldLabel} htmlFor="tavern-scenario-script">{t('scenario.scriptLabel')}</label>
          <select
            id="tavern-scenario-script"
            className={css.select}
            value={scriptChoice}
            disabled={actionBusy}
            onChange={(e) => { setScriptChoice(e.target.value) }}
          >
            <option value="">{t('scenario.scriptNone')}</option>
            {scripts.map(script => (
              <option key={script.id} value={script.id}>{script.title}</option>
            ))}
            <option value="__inline__">{t('scenario.scriptInlineOption')}</option>
          </select>
          {scriptChoice === '__inline__' && (
            <textarea
              className={css.textarea}
              rows={3}
              value={rawScriptText}
              disabled={submitting || busy}
              aria-label={t('scenario.scriptInlinePlaceholder')}
              placeholder={t('scenario.scriptInlinePlaceholder')}
              onChange={(e) => { setRawScriptText(e.target.value) }}
            />
          )}
        </div>
      </form>
    </Modal>
  )
}

/**
 * 占位三个 `*.directoryFlow` 槽位的启动器：
 * 不再弹出静态新建表单，而是直接发起一个 AI「剧本制作模式」共创会话。
 */
export function TavernScenarioCreateModal({
  open,
  onCancel,
  onStartCreateSession,
}: DirectoryFlowOwnerProps
  & InjectFace<TavernScenarioFlowInjected>
  & PropsLocale<typeof TAVERN_UI_NS>): ReactNode {
  // The host passes fresh `onCancel`/`onStartCreateSession` closures on every
  // render, so depending on them would start a creator session again for each
  // unrelated re-render. Track the open transition instead, and read the current
  // callbacks through refs at the moment it flips.
  const callbacks = useRef({ onCancel, onStartCreateSession })
  callbacks.current = { onCancel, onStartCreateSession }
  const wasOpen = useRef(false)
  useEffect(() => {
    if (!open || wasOpen.current) return
    wasOpen.current = true
    callbacks.current.onCancel()
    callbacks.current.onStartCreateSession?.()
  }, [open])
  useEffect(() => {
    if (!open) wasOpen.current = false
  }, [open])
  return null
}

/** 挂载在 `shell.overlay` 的剧本设定编辑弹窗。 */
export function TavernScenarioEditOverlay({
  useEditTarget,
  closeEdit,
  onScenariosChanged,
  t,
}: PropsHooks<TavernScenarioEditOverlayInjected['hooks']>
  & Omit<TavernScenarioEditOverlayInjected, 'hooks'>
  & PropsLocale<typeof TAVERN_UI_NS>): ReactNode {
  const target = useEditTarget(value => value)
  if (target === null) return null
  return (
    <TavernScenarioFormModal
      mode="edit"
      open
      workspaceId={target.workspaceId}
      initialTitle={target.displayTitle}
      t={t}
      onClose={closeEdit}
      onScenariosChanged={onScenariosChanged}
      onSubmitted={() => {
        closeEdit()
      }}
    />
  )
}

/** 渲染于侧栏剧本行悬浮卡片内的绑卡/预设/简介摘要。 */
export function TavernScenarioHoverBadge({
  workspaceId,
  useScenarios,
  useCards,
  usePresets,
  t,
}: { readonly workspaceId: string; readonly title: string }
  & PropsHooks<TavernScenarioHoverInjected['hooks']>
  & PropsLocale<typeof TAVERN_UI_NS>): ReactNode {
  const scenario = useScenarios(items => items.find(item => item.workspaceId === workspaceId))
  const cards = useCards(items => items)
  const presets = usePresets(items => items)

  if (scenario === undefined) {
    return <div className={css.hoverMetaHint}>{t('scenario.hoverDefaultHint')}</div>
  }

  const cardName = scenario.defaultCardId !== undefined
    ? cards.find(c => c.cardId === scenario.defaultCardId)?.name
    : undefined
  const presetName = scenario.defaultPresetId !== undefined
    ? presets.find(p => p.id === scenario.defaultPresetId)?.name
    : undefined

  return (
    <div className={css.hoverMetaBox}>
      {cardName !== undefined && <div className={css.hoverMetaLine}>{t('scenario.hoverCard', { name: cardName })}</div>}
      {presetName !== undefined && <div className={css.hoverMetaLine}>{t('scenario.hoverPreset', { name: presetName })}</div>}
      {scenario.synopsis.trim() !== '' && <div className={css.hoverSynopsis}>{scenario.synopsis.trim()}</div>}
    </div>
  )
}
