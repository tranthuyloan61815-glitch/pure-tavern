import { useMemo, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { TavernPreset, TavernPresetSampling, TavernReasoningEffort } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'

export interface PresetsTabProps {
  readonly presets: readonly TavernPreset[]
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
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
}): TavernPresetSampling {
  const stop = input.stop.split(',').map(s => s.trim()).filter(Boolean)
  const effort = input.reasoningEffort.trim()
  return {
    temperature: Number(input.temperature) || 0.8,
    topP: Number(input.topP) || 0.95,
    maxTokens: Math.max(64, Math.floor(Number(input.maxTokens) || 2048)),
    ...(input.presencePenalty.trim() !== '' ? { presencePenalty: Number(input.presencePenalty) || 0 } : {}),
    ...(input.frequencyPenalty.trim() !== '' ? { frequencyPenalty: Number(input.frequencyPenalty) || 0 } : {}),
    ...(stop.length > 0 ? { stop } : {}),
    ...(effort !== ''
      ? { reasoningEffort: effort as TavernReasoningEffort }
      : input.clearReasoningEffort
        ? { reasoningEffort: null as unknown as undefined }
        : {}),
  }
}

/** 采样参数与 System/Main 提示词预设管理页签。 */
export function PresetsTab({ presets, t, onReload, onStatus, onError }: PresetsTabProps): ReactNode {
  const [name, setName] = useState('')
  const [temperature, setTemperature] = useState('0.8')
  const [topP, setTopP] = useState('0.95')
  const [maxTokens, setMaxTokens] = useState('2048')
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
  const [storyOutputToolCall, setStoryOutputToolCall] = useState(false)
  const [editing, setEditing] = useState<TavernPreset | null>(null)
  const [busy, setBusy] = useState(false)

  const template = useMemo(() => pickTemplate(presets), [presets])

  const startEdit = (preset: TavernPreset) => {
    setEditing(preset)
    setName(preset.name)
    setTemperature(String(preset.sampling.temperature ?? '0.8'))
    setTopP(String(preset.sampling.topP ?? '0.95'))
    setMaxTokens(String(preset.sampling.maxTokens ?? '2048'))
    setPresencePenalty(preset.sampling.presencePenalty === undefined ? '' : String(preset.sampling.presencePenalty))
    setFrequencyPenalty(preset.sampling.frequencyPenalty === undefined ? '' : String(preset.sampling.frequencyPenalty))
    setStop(preset.sampling.stop?.join(', ') ?? '')
    setReasoningEffort(preset.sampling.reasoningEffort ?? '')
    setMergeSystemMessages(preset.mergeSystemMessages === true)
    setStoryOutputToolCall(preset.storyOutputToolCall === true)
    setMainPrompt(mainContentOf(preset))
    setJailbreak(presetJailbreakOf(preset))
    setWiDepth(preset.wiDepth === undefined ? '' : String(preset.wiDepth))
    setWiScanDepth(preset.wiScanDepth === undefined ? '' : String(preset.wiScanDepth))
    setWiRecursive(preset.wiRecursive === true)
  }

  const cancelEdit = () => {
    setEditing(null)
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
    setStoryOutputToolCall(false)
  }

  const handleSave = async () => {
    if (!name.trim()) return
    setBusy(true)
    try {
      // An edit keeps its own slot layout; a new preset inherits the template's.
      const layout = editing ?? template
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
        promptOrder: buildPresetOrder(layout),
        prompts: buildPresetPrompts(
          layout,
          t('studio.presetMainPromptName'),
          mainPrompt,
          // A new preset with an empty jailbreak keeps the template's; an edit
          // sends the field as shown so clearing it clears the slot.
          editing === null && jailbreak === '' ? undefined : jailbreak,
        ),
        ...(wiDepth.trim() !== '' ? { wiDepth: Number(wiDepth) || 0 } : {}),
        ...(wiScanDepth.trim() !== '' ? { wiScanDepth: Number(wiScanDepth) || 0 } : {}),
        ...(wiRecursive ? { wiRecursive: true } : {}),
        ...(editing !== null || mergeSystemMessages ? { mergeSystemMessages } : {}),
        ...(editing !== null || storyOutputToolCall ? { storyOutputToolCall } : {}),
      })
      setEditing(null)
      setName('')
      setMainPrompt('')
      setJailbreak('')
      setWiDepth('')
      setWiScanDepth('')
      setWiRecursive(false)
      setReasoningEffort('')
      setMergeSystemMessages(false)
      setStoryOutputToolCall(false)
      onStatus(t('studio.presetSaved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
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
              <option value="off">off</option>
              <option value="minimal">minimal</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="xhigh">xhigh</option>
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
          <label>
            <input
              type="checkbox"
              checked={storyOutputToolCall}
              onChange={(e) => { setStoryOutputToolCall(e.target.checked) }}
            />
            {t('presets.storyOutputToolCall')}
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
        </div>
      </div>

      {presets.map(preset => (
        <div key={preset.id} className={css.cardRow}>
          <div className={css.cardInfo}>
            <div className={css.cardName}>{preset.name}{preset.isDefault ? ` ${t('presets.defaultTag')}` : ''}</div>
            <div className={css.cardPreview}>
              {t('presets.summaryLine', {
                temp: String(preset.sampling.temperature ?? '-'),
                topP: String(preset.sampling.topP ?? '-'),
                max: String(preset.sampling.maxTokens ?? '-'),
              })}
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
