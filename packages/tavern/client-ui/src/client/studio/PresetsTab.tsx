import { useMemo, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { TavernPreset } from '@deepseek-ai/dsh-tavern-asset-library/types'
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

/**
 * Build the prompts to persist: start from the template's slots so the markers
 * (character description, world info, chat history, ...) and the jailbreak stay,
 * and replace only the main prompt's content and name.
 * @param template - the preset whose slot layout is kept.
 * @param mainName - localized name for the main prompt.
 * @param mainContent - the text typed into the form.
 * @returns the complete prompts array.
 */
export function buildPresetPrompts(
  template: TavernPreset | undefined,
  mainName: string,
  mainContent: string,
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
    return slots
  }
  return [main, ...slots]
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

/** 采样参数与 System/Main 提示词预设管理页签。 */
export function PresetsTab({ presets, t, onReload, onStatus, onError }: PresetsTabProps): ReactNode {
  const [name, setName] = useState('')
  const [temperature, setTemperature] = useState('0.8')
  const [topP, setTopP] = useState('0.95')
  const [maxTokens, setMaxTokens] = useState('2048')
  const [mainPrompt, setMainPrompt] = useState('')
  const [editing, setEditing] = useState<TavernPreset | null>(null)
  const [busy, setBusy] = useState(false)

  const template = useMemo(() => pickTemplate(presets), [presets])

  const startEdit = (preset: TavernPreset) => {
    setEditing(preset)
    setName(preset.name)
    setTemperature(String(preset.sampling.temperature ?? '0.8'))
    setTopP(String(preset.sampling.topP ?? '0.95'))
    setMaxTokens(String(preset.sampling.maxTokens ?? '2048'))
    setMainPrompt(mainContentOf(preset))
  }

  const cancelEdit = () => {
    setEditing(null)
    setName('')
    setMainPrompt('')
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
        sampling: {
          temperature: Number(temperature) || 0.8,
          topP: Number(topP) || 0.95,
          maxTokens: Math.max(64, Math.floor(Number(maxTokens) || 2048)),
        },
        promptOrder: buildPresetOrder(layout),
        prompts: buildPresetPrompts(layout, t('studio.presetMainPromptName'), mainPrompt),
      })
      setEditing(null)
      setName('')
      setMainPrompt('')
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
        </div>
        <textarea
          className={css.textarea}
          value={mainPrompt}
          onChange={(e) => { setMainPrompt(e.target.value) }}
          aria-label={t('presets.systemPrompt')}
          placeholder={t('presets.systemPrompt')}
        />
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
