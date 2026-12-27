import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernPromptPreview, WorldInfoActivationDetail } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'

/** Props for the on-demand prompt inspector and draft simulator section. */
export interface PromptInspectorSectionProps {
  readonly sessionId: SessionId
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly onError?: ((msg: string) => void) | undefined
}

/** Localized badge text for the World Info trigger reason. */
function reasonLabel(t: TranslateNS<typeof TAVERN_UI_NS>, reason: WorldInfoActivationDetail['reason']): string {
  switch (reason) {
    case 'constant': return t('inspector.reasonConstant')
    case 'sticky': return t('inspector.reasonSticky')
    case 'keyword': return t('inspector.reasonKeyword')
    case 'recursion': return t('inspector.reasonRecursion')
  }
}

/** One non-zero context bucket for the breakdown bar list. */
interface BreakdownBucket {
  readonly label: string
  readonly chars: number
}

/** Collect the non-zero breakdown buckets in display order. */
function breakdownBuckets(preview: TavernPromptPreview, t: TranslateNS<typeof TAVERN_UI_NS>): readonly BreakdownBucket[] {
  const { breakdown } = preview
  const buckets: readonly BreakdownBucket[] = [
    { label: t('inspector.bucketCard'), chars: breakdown.cardSystemChars + breakdown.mesExampleChars },
    { label: t('inspector.bucketWorld'), chars: breakdown.worldInfoChars },
    { label: t('inspector.bucketCast'), chars: breakdown.castChars ?? 0 },
    { label: t('inspector.bucketSkills'), chars: breakdown.writingSkillsChars ?? 0 },
    { label: t('inspector.bucketMemories'), chars: breakdown.memoriesChars ?? 0 },
    { label: t('inspector.bucketHistory'), chars: breakdown.historyChars ?? 0 },
    { label: t('inspector.bucketPostHistory'), chars: breakdown.postHistoryChars },
  ]
  return buckets.filter(bucket => bucket.chars > 0)
}

/** 按需获取并展示出站提示词快照、上下文占比与命中溯源的透视沙盒区。 */
export function PromptInspectorSection({
  sessionId, t, onError,
}: PromptInspectorSectionProps): ReactNode {
  const [draftText, setDraftText] = useState('')
  const [preview, setPreview] = useState<TavernPromptPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestSeqRef = useRef(0)

  useEffect(() => {
    requestSeqRef.current += 1
    setPreview(null)
    setError(null)
    setBusy(false)
  }, [sessionId])

  const loadPreview = async () => {
    const seq = ++requestSeqRef.current
    setBusy(true)
    setError(null)
    try {
      const next = await tavernApi.getPromptPreview(sessionId, draftText, 4000)
      if (seq !== requestSeqRef.current) return
      setPreview(next)
    } catch (cause: unknown) {
      if (seq !== requestSeqRef.current) return
      const message = cause instanceof Error ? cause.message : String(cause)
      setError(message)
      onError?.(message)
    } finally {
      if (seq === requestSeqRef.current) setBusy(false)
    }
  }

  const buckets = preview !== null ? breakdownBuckets(preview, t) : []
  const bucketTotal = buckets.reduce((sum, bucket) => sum + bucket.chars, 0)
  const worldHits = preview?.activatedWorldInfoDetails ?? []
  const skillHits = preview?.activatedWritingSkillDetails ?? []

  return (
    <div className={css.section}>
      <div className={css.row}>
        <div className={css.panelHeaderTitle}>{t('inspector.title')}</div>
        <div className={css.row}>
          <button
            type="button"
            className={`${css.btn} ${css.btnPrimary}`}
            disabled={busy}
            onClick={() => { void loadPreview() }}
          >
            {t('inspector.simulateBtn')}
          </button>
          <button type="button" className={css.btn} disabled={busy} onClick={() => { void loadPreview() }}>
            {t('inspector.refreshBtn')}
          </button>
        </div>
      </div>

      <input
        type="text"
        className={css.input}
        value={draftText}
        aria-label={t('inspector.draftPlaceholder')}
        placeholder={t('inspector.draftPlaceholder')}
        onChange={(e) => { setDraftText(e.target.value) }}
      />

      {error !== null && <div className={css.errorLine} role="alert">{error}</div>}

      {preview !== null && (
        <div className={css.subSection}>
          <div className={css.row}>
            <span className={css.statusLine}>
              {t('inspector.tokensLabel', {
                tokens: String(preview.estimatedTokens ?? Math.ceil(preview.totalChars / 3)),
                chars: String(preview.totalChars),
                count: String(preview.messages.length),
              })}
            </span>
            <span className={css.scenarioTag}>
              {preview.trailingSystemCount === 0
                ? t('inspector.trailingSystemOk')
                : t('inspector.trailingSystemWarn', { count: String(preview.trailingSystemCount) })}
            </span>
            {preview.authorsNoteInjected === true && (
              <span className={css.scenarioTag} data-testid="inspector-an-active">
                {t('inspector.authorsNoteActive')}
              </span>
            )}
          </div>

          {preview.budgetSummary !== undefined && preview.budgetSummary.maxContextTokens > 0 && (
            <div className={css.mvuMeter} data-testid="inspector-budget-bar">
              <div className={css.mvuMeterRow}>
                <span className={css.mvuMeterLabel}>{t('inspector.budgetTitle')}</span>
                <span className={css.mvuMeterVal}>
                  {t('inspector.budgetUsage', {
                    used: String(preview.budgetSummary.usedTokens),
                    avail: String(preview.budgetSummary.availableInputTokens),
                    percent: String(Math.min(999, Math.round(preview.budgetSummary.utilization * 100))),
                  })}
                </span>
              </div>
              <div
                className={css.mvuMeterTrack}
                role="progressbar"
                aria-label={t('inspector.budgetTitle')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.min(100, Math.round(preview.budgetSummary.utilization * 100))}
              >
                <div
                  className={css.mvuMeterFill}
                  style={{ width: `${String(Math.min(100, Math.round(preview.budgetSummary.utilization * 100)))}%` }}
                />
              </div>
              {preview.budgetSummary.trimmedFloorsCount > 0 && (
                <div className={css.statusLine}>
                  {t('inspector.trimmedFloors', { count: String(preview.budgetSummary.trimmedFloorsCount) })}
                </div>
              )}
              {preview.budgetSummary.droppedWorldInfoIds.length > 0 && (
                <div className={css.statusLine}>
                  {t('inspector.droppedWorld', { count: String(preview.budgetSummary.droppedWorldInfoIds.length) })}
                </div>
              )}
            </div>
          )}

          <div className={css.sectionTitle}>{t('inspector.breakdownTitle')}</div>
          <div className={css.mvuMeterGrid}>
            {buckets.map((bucket) => {
              const percent = bucketTotal > 0 ? Math.min(100, Math.round((bucket.chars / bucketTotal) * 100)) : 0
              return (
                <div key={bucket.label} className={css.mvuMeter}>
                  <div className={css.mvuMeterRow}>
                    <span className={css.mvuMeterLabel}>{bucket.label}</span>
                    <span className={css.mvuMeterVal}>{String(bucket.chars)} · {String(percent)}%</span>
                  </div>
                  <div
                    className={css.mvuMeterTrack}
                    role="progressbar"
                    aria-label={bucket.label}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                  >
                    <div className={css.mvuMeterFill} style={{ width: `${String(percent)}%` }} />
                  </div>
                </div>
              )
            })}
          </div>

          <div className={css.sectionTitle}>{t('inspector.worldHitsTitle')}</div>
          <div className={css.cardGrid}>
            {worldHits.length === 0 && <div className={css.controlLabel}>{t('inspector.noHits')}</div>}
            {worldHits.map((hit, index) => (
              <div key={`${hit.id}-${String(index)}`} className={css.cardRow}>
                <div className={css.cardInfo}>
                  <div className={css.row}>
                    <span className={css.cardName}>{hit.comment || hit.id}</span>
                    <span className={css.scenarioTag}>{reasonLabel(t, hit.reason)}</span>
                    {hit.matchedKey !== undefined && hit.matchedKey !== '' && (
                      <span className={css.scenarioTag}>{hit.matchedKey}</span>
                    )}
                    <span className={css.mvuMeterVal}>{String(hit.chars)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className={css.sectionTitle}>{t('inspector.skillHitsTitle')}</div>
          <div className={css.cardGrid}>
            {skillHits.length === 0 && <div className={css.controlLabel}>{t('inspector.noHits')}</div>}
            {skillHits.map(skill => (
              <div key={skill.id} className={css.cardRow}>
                <div className={css.cardInfo}>
                  <div className={css.row}>
                    <span className={css.cardName}>{skill.name}</span>
                    <span className={css.scenarioTag}>{skill.sceneType}</span>
                  </div>
                  {skill.matchedTriggers.length > 0 && (
                    <div className={css.pillList}>
                      {skill.matchedTriggers.map(trigger => (
                        <span key={trigger} className={css.scenarioTag}>{trigger}</span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
