import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { TavernScriptRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { TAVERN_UI_NS } from './locales.ts'
import css from './tavern-ui.module.css'

/** Props of the memoized right-sidebar script progress card. */
export interface TavernScriptProgressCardProps {
  readonly script: TavernScriptRecord
  readonly disabled?: boolean | undefined
  readonly onSetCursor: (chunkIndex: number) => void
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
}

/** Clamp a chunk index into the script's valid bounds. */
function clampIndex(index: number, total: number): number {
  return Math.max(0, Math.min(total - 1, index))
}

/** First non-empty line of a chunk, used for compact row excerpts. */
function excerptOf(text: string): string {
  const first = text.split('\n').map(line => line.trim()).find(line => line.length > 0)
  return first ?? ''
}

/** Render the three-chunk script progress window with a local inspection cursor. */
export const TavernScriptProgressCard = memo(function TavernScriptProgressCard({
  script,
  disabled = false,
  onSetCursor,
  t,
}: TavernScriptProgressCardProps): ReactNode {
  const total = script.chunks.length
  const activeIndex = clampIndex(script.cursorIndex, total)
  const [viewIndex, setViewIndex] = useState(activeIndex)
  const [jumpInput, setJumpInput] = useState('')

  useEffect(() => {
    setViewIndex(activeIndex)
    setJumpInput('')
  }, [script.id, script.cursorIndex])

  const visibleIndices = useMemo(() => {
    const indices: number[] = []
    for (let idx = viewIndex - 1; idx <= viewIndex + 1; idx += 1) {
      if (idx >= 0 && idx < total) indices.push(idx)
    }
    return indices
  }, [viewIndex, total])

  const commitJump = (): void => {
    const parsed = Number.parseInt(jumpInput, 10)
    if (Number.isFinite(parsed)) setViewIndex(clampIndex(parsed - 1, total))
    setJumpInput('')
  }

  return (
    <section className={css.section} data-testid="script-progress-card">
      <div className={css.fieldHeaderRow}>
        <div className={css.cardInfo}>
          <div className={css.sectionTitle}>{t('scriptProgress.title')}</div>
          <div className={css.cardName}>{script.title}</div>
        </div>
        <span className={css.fieldLabel}>
          {t('scriptProgress.counter', { current: String(activeIndex + 1), total: String(total) })}
        </span>
      </div>

      <div className={css.cardGrid}>
        {visibleIndices.map((idx) => {
          const chunk = script.chunks[idx]
          if (chunk === undefined) return null
          const number = String(idx + 1).padStart(2, '0')
          const isExpanded = idx === viewIndex
          if (!isExpanded) {
            return (
              <button
                key={idx}
                type="button"
                className={css.workbenchCardChoice}
                data-script-chunk-index={idx}
                onClick={() => { setViewIndex(idx) }}
              >
                <span className={css.mvuMeterVal}>{number}</span>
                <span className={css.workbenchCardChoiceText}>
                  <strong>{chunk.title}</strong>
                  <small>{excerptOf(chunk.text)}</small>
                </span>
              </button>
            )
          }
          return (
            <div key={idx} className={css.promptBlockCard} data-script-chunk-expanded="true">
              <div className={css.promptBlockHeader}>
                <span className={css.mvuMeterVal}>{number}</span>
                {idx === activeIndex && <span className={css.scenarioDefaultTag}>{t('scriptProgress.currentBadge')}</span>}
                <span className={css.panelHeaderTitle}>{chunk.title}</span>
              </div>
              <div className={css.workbenchCardDesc}>{chunk.text}</div>
              <div className={css.row}>
                <button
                  type="button"
                  className={`${css.btn} ${css.btnPrimary}`}
                  disabled={disabled || idx === activeIndex}
                  onClick={() => { onSetCursor(idx) }}
                >
                  {t('scriptProgress.continueHere')}
                </button>
              </div>
            </div>
          )
        })}
      </div>

      <div className={css.row}>
        <button
          type="button"
          className={css.btn}
          disabled={viewIndex <= 0}
          onClick={() => { setViewIndex(current => clampIndex(current - 1, total)) }}
        >
          {`< ${t('scriptProgress.prevPage')}`}
        </button>
        <label className={css.controlRow}>
          <span className={css.controlLabel}>{t('scriptProgress.jumpPrefix')}</span>
          <input
            type="number"
            min={1}
            max={total}
            className={css.input}
            style={{ width: '56px' }}
            value={jumpInput}
            onChange={(e) => { setJumpInput(e.target.value) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitJump()
              }
            }}
            onBlur={commitJump}
          />
          <span className={css.controlLabel}>{t('scriptProgress.jumpSuffix')}</span>
        </label>
        <button
          type="button"
          className={css.btn}
          disabled={viewIndex === activeIndex}
          onClick={() => { setViewIndex(activeIndex) }}
        >
          {t('scriptProgress.backToCurrent')}
        </button>
        <button
          type="button"
          className={css.btn}
          disabled={viewIndex >= total - 1}
          onClick={() => { setViewIndex(current => clampIndex(current + 1, total)) }}
        >
          {`${t('scriptProgress.nextPage')} >`}
        </button>
      </div>
    </section>
  )
})
