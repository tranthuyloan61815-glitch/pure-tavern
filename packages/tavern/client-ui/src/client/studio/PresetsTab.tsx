import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type {
  TavernPreset,
  TavernPresetPromptItem,
  TavernPresetSampling,
  TavernReasoningEffort,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'

export interface PresetsTabProps {
  readonly presets: readonly TavernPreset[]
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
  readonly focusPresetId?: string | undefined
  readonly onQuoteResource?: ((refText: string) => void) | undefined
}

/** The main prompt identifier a preset must keep for its editable content. */
const MAIN_IDENTIFIER = 'main'

/** The jailbreak prompt identifier. */
const JAILBREAK_IDENTIFIER = 'jailbreak'

/**
 * Read the jailbreak slot's content out of a preset for the edit form.
 * @param preset - the preset to read.
 * @returns the jailbreak content, or an empty string when the preset has no jailbreak slot.
 */
export function presetJailbreakOf(preset: TavernPreset | undefined): string {
  return preset?.prompts.find(item => item.identifier === JAILBREAK_IDENTIFIER)?.content ?? ''
}

/**
 * Build the prompts to persist: start from the template's slots so the markers
 * (character description, world info, chat history, ...) and the jailbreak stay,
 * and replace the main prompt's content and name plus, when the template has a
 * jailbreak slot, its content.
 * @param template - the preset whose slot layout is kept.
 * @param mainName - localized name for the main prompt.
 * @param mainContent - the text typed into the form.
 * @param jailbreak - the jailbreak content; undefined keeps the template's.
 * @returns the complete prompts array.
 */
export function buildPresetPrompts(
  template: TavernPreset | undefined,
  mainName: string,
  mainContent: string,
  jailbreak?: string,
): TavernPreset['prompts'] {
  const slots = template?.prompts.map(item => ({ ...item })) ?? []
  const index = slots.findIndex(item => item.identifier === MAIN_IDENTIFIER)
  const main: TavernPreset['prompts'][number] = {
    identifier: MAIN_IDENTIFIER,
    name: mainName,
    role: 'system',
    content: mainContent,
    enabled: true,
    // A marker cannot carry authored text, so editing main makes it a prompt.
    marker: false,
  }
  if (index >= 0) {
    slots[index] = { ...slots[index], ...main }
  } else {
    slots.unshift(main)
  }
  if (jailbreak !== undefined) {
    const jailIndex = slots.findIndex(item => item.identifier === JAILBREAK_IDENTIFIER)
    const existing = jailIndex >= 0 ? slots[jailIndex] : undefined
    if (existing !== undefined) {
      slots[jailIndex] = { ...existing, content: jailbreak, marker: false }
    }
  }
  return slots
}

/**
 * Build the prompt order that keeps the template's ordering and guarantees the
 * main prompt is rendered somewhere in it.
 * @param template - the preset whose order is kept.
 * @returns the ordered identifiers.
 */
export function buildPresetOrder(template: TavernPreset | undefined): string[] {
  const order = template?.promptOrder !== undefined && template.promptOrder.length > 0
    ? [...template.promptOrder]
    : []
  if (!order.includes(MAIN_IDENTIFIER)) order.unshift(MAIN_IDENTIFIER)
  return order
}

/**
 * Pick the preset whose slot layout a save preserves: the default preset, else
 * the first one, else none (an empty library saves the single main prompt).
 * @param presets - the presets currently listed.
 * @returns the template preset, or undefined when the library is empty.
 */
function pickTemplate(presets: readonly TavernPreset[]): TavernPreset | undefined {
  return presets.find(item => item.isDefault === true) ?? presets[0]
}

/** Reads the main prompt content out of a preset for the edit form. */
function mainContentOf(preset: TavernPreset): string {
  return preset.prompts.find(item => item.identifier === MAIN_IDENTIFIER)?.content ?? ''
}

/** Build ordered prompt blocks for the visual Prompt Manager from a preset or template. */
function orderedBlocksOf(preset: TavernPreset | undefined): TavernPresetPromptItem[] {
  if (preset === undefined) return []
  const byId = new Map(preset.prompts.map(item => [item.identifier, { ...item }]))
  const ordered: TavernPresetPromptItem[] = []
  const seen = new Set<string>()
  for (const id of preset.promptOrder) {
    const item = byId.get(id)
    if (item !== undefined && !seen.has(id)) {
      ordered.push(item)
      seen.add(id)
    }
  }
  for (const item of preset.prompts) {
    if (!seen.has(item.identifier)) {
      ordered.push({ ...item })
      seen.add(item.identifier)
    }
  }
  return ordered
}

/** Trigger a client-side JSON file download. */
function downloadJsonFile(filename: string, data: unknown): void {
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

/** Sampling patch sent to the HTTP API where `null` explicitly clears `reasoningEffort`. */
type TavernPresetSamplingPatch = Omit<TavernPresetSampling, 'reasoningEffort'> & {
  readonly reasoningEffort?: TavernReasoningEffort | null | undefined
}

/**
 * The sampling fields the form edits, falling back to undefined for a blank or
 * unusable number so the store keeps the template's value.
 * @param input - the form's raw text values.
 * @returns the sampling subset to send.
 */
function buildSampling(input: {
  readonly temperature: string
  readonly topP: string
  readonly maxTokens: string
  readonly presencePenalty: string
  readonly frequencyPenalty: string
  readonly stop: string
  readonly reasoningEffort: string
  readonly clearReasoningEffort: boolean
}): TavernPresetSamplingPatch {
  const stop = input.stop.split(',').map(s => s.trim()).filter(Boolean)
  const effort = input.reasoningEffort.trim()
  return {
    temperature: Number(input.temperature) || 0.8,
    topP: Number(input.topP) || 0.95,
    maxTokens: Math.max(64, Math.floor(Number(input.maxTokens) || 16384)),
    ...(input.presencePenalty.trim() !== '' ? { presencePenalty: Number(input.presencePenalty) || 0 } : {}),
    ...(input.frequencyPenalty.trim() !== '' ? { frequencyPenalty: Number(input.frequencyPenalty) || 0 } : {}),
    ...(stop.length > 0 ? { stop } : {}),
    ...(effort !== ''
      ? { reasoningEffort: effort as TavernReasoningEffort }
      : input.clearReasoningEffort
        ? { reasoningEffort: null }
        : {}),
  }
}

/** 采样参数与 System/Main 提示词预设、可视化 Prompt 编排及 JSON 导入导出页签。 */
export function PresetsTab({
  presets, t, onReload, onStatus, onError, focusPresetId, onQuoteResource,
}: PresetsTabProps): ReactNode {
  const importInputRef = useRef<HTMLInputElement | null>(null)
  const [name, setName] = useState('')
  const [temperature, setTemperature] = useState('0.8')
  const [topP, setTopP] = useState('0.95')
  const [maxTokens, setMaxTokens] = useState('16384')
  const [mainPrompt, setMainPrompt] = useState('')
  const [jailbreak, setJailbreak] = useState('')
  const [wiDepth, setWiDepth] = useState('')
  const [wiScanDepth, setWiScanDepth] = useState('')
  const [wiRecursive, setWiRecursive] = useState(false)
  const [presencePenalty, setPresencePenalty] = useState('')
  const [frequencyPenalty, setFrequencyPenalty] = useState('')
  const [stop, setStop] = useState('')
  const [reasoningEffort, setReasoningEffort] = useState('')
  const [mergeSystemMessages, setMergeSystemMessages] = useState(false)
  const [editing, setEditing] = useState<TavernPreset | null>(null)
  const [customBlocks, setCustomBlocks] = useState<TavernPresetPromptItem[] | null>(null)
  const [wideManagerOpen, setWideManagerOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const lastFocusedPresetRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (!wideManagerOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setWideManagerOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [wideManagerOpen])

  const template = useMemo(() => pickTemplate(presets), [presets])
  const activeBlocks = useMemo(
    () => customBlocks ?? orderedBlocksOf(editing ?? template),
    [customBlocks, editing, template],
  )

  const mutateBlocks = (updater: (prev: TavernPresetPromptItem[]) => TavernPresetPromptItem[]) => {
    setCustomBlocks(prev => updater(prev ?? orderedBlocksOf(editing ?? template)))
  }

  const startEdit = (preset: TavernPreset) => {
    setEditing(preset)
    setCustomBlocks(null)
    setName(preset.name)
    setTemperature(String(preset.sampling.temperature ?? '0.8'))
    setTopP(String(preset.sampling.topP ?? '0.95'))
    setMaxTokens(String(preset.sampling.maxTokens ?? '16384'))
    setPresencePenalty(preset.sampling.presencePenalty === undefined ? '' : String(preset.sampling.presencePenalty))
    setFrequencyPenalty(preset.sampling.frequencyPenalty === undefined ? '' : String(preset.sampling.frequencyPenalty))
    setStop(preset.sampling.stop?.join(', ') ?? '')
    setReasoningEffort(preset.sampling.reasoningEffort ?? '')
    setMergeSystemMessages(preset.mergeSystemMessages === true)
    setMainPrompt(mainContentOf(preset))
    setJailbreak(presetJailbreakOf(preset))
    setWiDepth(preset.wiDepth === undefined ? '' : String(preset.wiDepth))
    setWiScanDepth(preset.wiScanDepth === undefined ? '' : String(preset.wiScanDepth))
    setWiRecursive(preset.wiRecursive === true)
  }

  useEffect(() => {
    if (focusPresetId === undefined || focusPresetId === '' || focusPresetId === lastFocusedPresetRef.current) return
    const target = presets.find(p => p.id === focusPresetId)
    if (target === undefined) return
    lastFocusedPresetRef.current = focusPresetId
    startEdit(target)
  }, [focusPresetId, presets])

  const cancelEdit = () => {
    setEditing(null)
    setCustomBlocks(null)
    setWideManagerOpen(false)
    setName('')
    setMainPrompt('')
    setJailbreak('')
    setWiDepth('')
    setWiScanDepth('')
    setWiRecursive(false)
    setPresencePenalty('')
    setFrequencyPenalty('')
    setStop('')
    setReasoningEffort('')
    setMergeSystemMessages(false)
  }

  const handleSave = async () => {
    if (!name.trim()) return
    setBusy(true)
    try {
      // An edit keeps its own slot layout; a new preset inherits the template's.
      const layout = editing ?? template
      const finalPrompts = customBlocks !== null
        ? customBlocks.map((item) => {
          if (item.identifier === MAIN_IDENTIFIER && mainPrompt !== '') {
            return { ...item, content: mainPrompt, marker: false }
          }
          if (item.identifier === JAILBREAK_IDENTIFIER && jailbreak !== '') {
            return { ...item, content: jailbreak, marker: false }
          }
          return item
        })
        : buildPresetPrompts(
          layout,
          t('studio.presetMainPromptName'),
          mainPrompt,
          // A new preset with an empty jailbreak keeps the template's; an edit
          // sends the field as shown so clearing it clears the slot.
          editing === null && jailbreak === '' ? undefined : jailbreak,
        )
      const finalOrder = customBlocks !== null
        ? customBlocks.map(item => item.identifier)
        : buildPresetOrder(layout)

      await tavernApi.upsertPreset({
        ...(editing !== null ? { id: editing.id } : {}),
        name: name.trim(),
        sampling: buildSampling({
          temperature,
          topP,
          maxTokens,
          presencePenalty,
          frequencyPenalty,
          stop,
          reasoningEffort,
          clearReasoningEffort: editing !== null && editing.sampling.reasoningEffort !== undefined && reasoningEffort === '',
        }),
        promptOrder: finalOrder,
        prompts: finalPrompts,
        ...(wiDepth.trim() !== '' ? { wiDepth: Number(wiDepth) || 0 } : {}),
        ...(wiScanDepth.trim() !== '' ? { wiScanDepth: Number(wiScanDepth) || 0 } : {}),
        ...(wiRecursive ? { wiRecursive: true } : {}),
        ...(editing !== null || mergeSystemMessages ? { mergeSystemMessages } : {}),
      })
      setEditing(null)
      setCustomBlocks(null)
      setWideManagerOpen(false)
      setName('')
      setMainPrompt('')
      setJailbreak('')
      setWiDepth('')
      setWiScanDepth('')
      setWiRecursive(false)
      setReasoningEffort('')
      setMergeSystemMessages(false)
      onStatus(t('studio.presetSaved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleImportPresetJson = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    setBusy(true)
    try {
      const raw = JSON.parse(await file.text()) as Record<string, unknown>
      const importedName = typeof raw['name'] === 'string' && raw['name'].trim() !== ''
        ? raw['name'].trim()
        : file.name.replace(/\.json$/iu, '')
      const samplingRaw = (typeof raw['sampling'] === 'object' && raw['sampling'] !== null)
        ? raw['sampling'] as Record<string, unknown>
        : raw
      const tempNum = Number(samplingRaw['temperature'])
      const topPNum = Number(samplingRaw['topP'] ?? samplingRaw['top_p'])
      const maxNum = Number(samplingRaw['maxTokens'] ?? samplingRaw['openai_max_tokens'] ?? samplingRaw['max_tokens'])
      const promptsRaw = Array.isArray(raw['prompts']) ? raw['prompts'] : []
      const prompts: TavernPresetPromptItem[] = promptsRaw
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        .map((item, idx) => ({
          identifier: typeof item['identifier'] === 'string' && item['identifier'].trim() !== ''
            ? item['identifier']
            : `imported_${idx}`,
          name: typeof item['name'] === 'string' && item['name'].trim() !== '' ? item['name'] : `Prompt ${idx + 1}`,
          role: item['role'] === 'user' || item['role'] === 'assistant' ? item['role'] : 'system',
          content: typeof item['content'] === 'string' ? item['content'] : '',
          enabled: item['enabled'] !== false,
          marker: item['marker'] === true,
        }))
      const orderRaw = Array.isArray(raw['promptOrder'])
        ? raw['promptOrder'].filter((v): v is string => typeof v === 'string')
        : prompts.map(p => p.identifier)
      const saved = await tavernApi.upsertPreset({
        name: importedName,
        sampling: {
          temperature: Number.isFinite(tempNum) && tempNum > 0 ? tempNum : 0.8,
          topP: Number.isFinite(topPNum) && topPNum > 0 ? topPNum : 0.95,
          maxTokens: Number.isFinite(maxNum) && maxNum >= 64 ? Math.floor(maxNum) : 16384,
        },
        ...(prompts.length > 0 ? { prompts, promptOrder: orderRaw } : {}),
        ...(typeof raw['mergeSystemMessages'] === 'boolean' ? { mergeSystemMessages: raw['mergeSystemMessages'] } : {}),
      })
      onStatus(t('presets.imported', { name: saved.name }))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleExportPreset = (preset: TavernPreset) => {
    const safeName = preset.name.replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]/gu, '_') || 'preset'
    downloadJsonFile(`${safeName}.preset.json`, preset)
    onStatus(t('presets.exported'))
  }

  const addPromptBlock = () => {
    const id = `custom_${Date.now().toString(36)}`
    mutateBlocks(prev => [
      ...prev,
      {
        identifier: id,
        name: t('presets.blockNamePlaceholder'),
        role: 'system',
        content: '',
        enabled: true,
        marker: false,
      },
    ])
  }

  const moveBlock = (index: number, delta: -1 | 1) => {
    mutateBlocks((prev) => {
      const target = index + delta
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const current = next[index]
      const swap = next[target]
      if (current === undefined || swap === undefined) return prev
      next[index] = swap
      next[target] = current
      return next
    })
  }

  const updateBlock = (index: number, patch: Partial<TavernPresetPromptItem>) => {
    mutateBlocks(prev => prev.map((item, i) => {
      if (i !== index) return item
      const next = { ...item, ...patch }
      if (next.identifier === MAIN_IDENTIFIER && patch.content !== undefined) {
        setMainPrompt(patch.content)
      }
      if (next.identifier === JAILBREAK_IDENTIFIER && patch.content !== undefined) {
        setJailbreak(patch.content)
      }
      return next
    }))
  }

  const removeBlock = (index: number) => {
    mutateBlocks(prev => prev.filter((_, i) => i !== index))
  }

  const renderPromptBlocks = (): ReactNode => (
    <div className={css.section}>
      <div className={css.row}>
        <div className={css.sectionTitle}>{t('presets.promptManagerTitle')}</div>
        <button type="button" className={css.btn} disabled={busy} onClick={addPromptBlock}>
          {t('presets.addPromptBlock')}
        </button>
      </div>
      {activeBlocks.map((block, index) => (
        <div key={block.identifier} className={css.promptBlockCard}>
          <div className={css.promptBlockHeader}>
            <label>
              <input
                type="checkbox"
                checked={block.enabled}
                onChange={(e) => { updateBlock(index, { enabled: e.target.checked }) }}
              />
              {' '}
              <strong>{block.name || block.identifier}</strong>
            </label>
            <span className={css.promptBlockMeta}>
              {block.marker
                ? t('presets.blockMetaMarker', { id: block.identifier })
                : t('presets.blockMetaText', { role: block.role, chars: String(block.content.length) })}
            </span>
            <button type="button" className={css.btn} disabled={index === 0} onClick={() => { moveBlock(index, -1) }}>
              ↑ {t('presets.moveUp')}
            </button>
            <button type="button" className={css.btn} disabled={index === activeBlocks.length - 1} onClick={() => { moveBlock(index, 1) }}>
              ↓ {t('presets.moveDown')}
            </button>
            {!block.marker && block.identifier !== MAIN_IDENTIFIER && block.identifier !== JAILBREAK_IDENTIFIER && (
              <button type="button" className={`${css.btn} ${css.btnDanger}`} onClick={() => { removeBlock(index) }}>
                {t('presets.delete')}
              </button>
            )}
          </div>
          {!block.marker && (
            <>
              <div className={css.row}>
                <input
                  type="text"
                  className={css.input}
                  value={block.name}
                  placeholder={t('presets.blockNamePlaceholder')}
                  onChange={(e) => { updateBlock(index, { name: e.target.value }) }}
                />
                <select
                  className={css.input}
                  value={block.role}
                  onChange={(e) => {
                    const role = e.target.value === 'user' || e.target.value === 'assistant' ? e.target.value : 'system'
                    updateBlock(index, { role })
                  }}
                >
                  <option value="system">{t('world.roleSystem')}</option>
                  <option value="user">{t('world.roleUser')}</option>
                  <option value="assistant">{t('world.roleAssistant')}</option>
                </select>
              </div>
              <textarea
                className={css.textarea}
                value={block.content}
                placeholder={t('presets.blockContentPlaceholder')}
                onChange={(e) => { updateBlock(index, { content: e.target.value }) }}
              />
            </>
          )}
        </div>
      ))}
    </div>
  )

  return (
    <>
      <input
        ref={importInputRef}
        type="file"
        accept=".json,application/json"
        className={css.hiddenInput}
        onChange={(e) => { void handleImportPresetJson(e) }}
      />
      <div className={css.section}>
        <input
          type="text"
          className={css.input}
          value={name}
          onChange={(e) => { setName(e.target.value) }}
          aria-label={t('presets.name')}
          placeholder={t('presets.name')}
        />
        <div className={css.row}>
          <label>
            {t('presets.temperature')}
            <input type="text" className={css.input} value={temperature} onChange={(e) => { setTemperature(e.target.value) }} />
          </label>
          <label>
            {t('presets.topP')}
            <input type="text" className={css.input} value={topP} onChange={(e) => { setTopP(e.target.value) }} />
          </label>
          <label>
            {t('presets.maxTokens')}
            <input type="text" className={css.input} value={maxTokens} onChange={(e) => { setMaxTokens(e.target.value) }} />
          </label>
          <label>
            {t('presets.presencePenalty')}
            <input type="text" className={css.input} value={presencePenalty} onChange={(e) => { setPresencePenalty(e.target.value) }} />
          </label>
          <label>
            {t('presets.frequencyPenalty')}
            <input type="text" className={css.input} value={frequencyPenalty} onChange={(e) => { setFrequencyPenalty(e.target.value) }} />
          </label>
          <label>
            {t('presets.stop')}
            <input type="text" className={css.input} value={stop} onChange={(e) => { setStop(e.target.value) }} />
          </label>
        </div>
        <textarea
          className={css.textarea}
          value={mainPrompt}
          onChange={(e) => { setMainPrompt(e.target.value) }}
          aria-label={t('presets.systemPrompt')}
          placeholder={t('presets.systemPrompt')}
        />
        <textarea
          className={css.textarea}
          value={jailbreak}
          onChange={(e) => { setJailbreak(e.target.value) }}
          aria-label={t('presets.jailbreak')}
          placeholder={t('presets.jailbreak')}
        />
        <div className={css.row}>
          <label>
            {t('presets.wiDepth')}
            <input type="text" className={css.input} value={wiDepth} onChange={(e) => { setWiDepth(e.target.value) }} />
          </label>
          <label>
            {t('presets.wiScanDepth')}
            <input type="text" className={css.input} value={wiScanDepth} onChange={(e) => { setWiScanDepth(e.target.value) }} />
          </label>
          <label>
            <input type="checkbox" checked={wiRecursive} onChange={(e) => { setWiRecursive(e.target.checked) }} />
            {t('presets.wiRecursive')}
          </label>
          <label>
            {t('presets.reasoningEffort')}
            <select
              className={css.input}
              aria-label={t('presets.reasoningEffort')}
              value={reasoningEffort}
              onChange={(e) => { setReasoningEffort(e.target.value) }}
            >
              <option value="">{t('presets.reasoningDefault')}</option>
              <option value="off">{t('presets.effortOff')}</option>
              <option value="minimal">{t('presets.effortMinimal')}</option>
              <option value="low">{t('presets.effortLow')}</option>
              <option value="medium">{t('presets.effortMedium')}</option>
              <option value="high">{t('presets.effortHigh')}</option>
              <option value="xhigh">{t('presets.effortXhigh')}</option>
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={mergeSystemMessages}
              onChange={(e) => { setMergeSystemMessages(e.target.checked) }}
            />
            {t('presets.mergeSystemMessages')}
          </label>
        </div>
        <div className={css.row}>
          <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void handleSave() }}>
            {t('presets.save')}
          </button>
          {editing !== null && (
            <button type="button" className={css.btn} disabled={busy} onClick={cancelEdit}>
              {t('presets.cancelEdit')}
            </button>
          )}
          <button type="button" className={css.btn} disabled={busy} onClick={() => { setWideManagerOpen(true) }}>
            {t('presets.wideEdit')}
          </button>
          <button type="button" className={css.btn} disabled={busy} onClick={() => { importInputRef.current?.click() }}>
            {t('presets.importJson')}
          </button>
        </div>
      </div>

      {wideManagerOpen && (
        <div className={css.wideBackdrop} role="dialog" aria-modal="true" aria-label={t('presets.promptManagerTitle')}>
          <div className={css.wideModal}>
            <div className={css.wideModalHeader}>
              <div className={css.wideModalTitle}>{t('presets.promptManagerTitle')}</div>
              <button type="button" className={css.btn} onClick={() => { setWideManagerOpen(false) }}>
                {t('common.close')}
              </button>
            </div>
            <div className={css.wideModalBody}>
              {renderPromptBlocks()}
            </div>
            <div className={css.wideModalFooter}>
              <button type="button" className={css.btn} onClick={() => { setWideManagerOpen(false) }}>
                {t('common.close')}
              </button>
              <button
                type="button"
                className={`${css.btn} ${css.btnPrimary}`}
                disabled={busy || !name.trim()}
                onClick={() => { void handleSave() }}
              >
                {t('presets.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {presets.map(preset => (
        <div key={preset.id} className={css.cardRow}>
          <div className={css.cardInfo}>
            <div className={css.cardName}>{preset.name}{preset.isDefault ? ` ${t('presets.defaultTag')}` : ''}</div>
            <div className={css.cardPreview}>
              {[
                t('presets.summaryLine', {
                  temp: String(preset.sampling.temperature ?? '-'),
                  topP: String(preset.sampling.topP ?? '-'),
                  max: String(preset.sampling.maxTokens ?? '-'),
                }),
                ...(preset.mergeSystemMessages === true ? [t('presets.badgeSingleSystem')] : []),
                ...(preset.sampling.reasoningEffort !== undefined ? [preset.sampling.reasoningEffort] : []),
              ].join(' · ')}
            </div>
          </div>
          <button
            type="button"
            className={css.btn}
            disabled={busy}
            onClick={() => { startEdit(preset) }}
          >
            {t('presets.edit')}
          </button>
          {onQuoteResource !== undefined && (
            <button
              type="button"
              className={css.btn}
              disabled={busy}
              onClick={() => {
                onQuoteResource(`@preset("${preset.name}", id=${preset.id})`)
                onStatus(t('studio.quotedSuccess'))
              }}
            >
              {t('studio.quoteInChat')}
            </button>
          )}
          <button
            type="button"
            className={css.btn}
            disabled={busy}
            onClick={() => { handleExportPreset(preset) }}
          >
            {t('presets.exportJson')}
          </button>
          {!preset.isDefault && (
            <button
              type="button"
              className={`${css.btn} ${css.btnDanger}`}
              disabled={busy}
              onClick={() => {
                void tavernApi.deletePreset(preset.id).then(() => onReload()).catch((e: unknown) => {
                  onError(e instanceof Error ? e.message : String(e))
                })
              }}
            >
              {t('presets.delete')}
            </button>
          )}
        </div>
      ))}
    </>
  )
}
