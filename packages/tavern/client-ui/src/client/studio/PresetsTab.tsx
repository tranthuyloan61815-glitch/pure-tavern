import { useState, type ReactNode } from 'react'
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

/** 采样参数与 System/Main 提示词预设管理页签。 */
export function PresetsTab({ presets, t, onReload, onStatus, onError }: PresetsTabProps): ReactNode {
  const [name, setName] = useState('')
  const [temperature, setTemperature] = useState('0.8')
  const [topP, setTopP] = useState('0.95')
  const [maxTokens, setMaxTokens] = useState('2048')
  const [mainPrompt, setMainPrompt] = useState('')
  const [busy, setBusy] = useState(false)

  const handleSave = async () => {
    if (!name.trim()) return
    setBusy(true)
    try {
      await tavernApi.upsertPreset({
        name: name.trim(),
        sampling: {
          temperature: Number(temperature) || 0.8,
          topP: Number(topP) || 0.95,
          maxTokens: Math.max(64, Math.floor(Number(maxTokens) || 2048)),
        },
        promptOrder: ['main'],
        prompts: [
          {
            identifier: 'main',
            name: t('studio.presetMainPromptName'),
            role: 'system',
            content: mainPrompt,
            enabled: true,
          },
        ],
      })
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
        <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void handleSave() }}>
          {t('presets.save')}
        </button>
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
