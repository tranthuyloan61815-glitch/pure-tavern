import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernPromptPreview } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import css from './tavern-ui.module.css'

export interface TavernMvuDevToolsProps {
  readonly sessionId: SessionId
  readonly disabled: boolean
  readonly onReload: () => Promise<void>
  readonly onError: (msg: string | null) => void
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
}

/** Build compact diagnostic lines for the outbound prompt preview summary and modal. */
function buildPromptPreviewLines(preview: TavernPromptPreview, detailed: boolean): string[] {
  const { breakdown } = preview
  const provider = `${preview.provider ?? '-'}/${preview.model ?? '-'}`
  const lines = detailed
    ? [
      `${preview.presetName}|mode=${preview.promptMode}|provider=${provider}|chars=${String(preview.totalChars)}`,
    ]
    : [
      `${preview.presetName}|mergeSystem=${String(preview.mergeSystemMessages)}|mode=${preview.promptMode}`
        + `|trailingSys=${String(preview.trailingSystemCount)}|damper=${String(preview.damperTriggered)}`,
      `provider=${provider}|chars=${String(preview.totalChars)}`,
      `sampling=${JSON.stringify(preview.sampling)}`,
    ]
  lines.push(`WI(${String(preview.activatedWorldInfoIds.length)}):${preview.activatedWorldInfoIds.join(',') || '-'}`)
  if (preview.activatedWritingSkillIds !== undefined && preview.activatedWritingSkillIds.length > 0) {
    lines.push(`Skills(${String(preview.activatedWritingSkillIds.length)}):${preview.activatedWritingSkillIds.join(',')}`)
  }
  if (preview.activeCastIds !== undefined && preview.activeCastIds.length > 0) {
    lines.push(`Cast(${String(preview.activeCastIds.length)}):${preview.activeCastIds.join(',')}`)
  }
  lines.push(
    `parts:profile=${String(breakdown.userProfileChars)}|cardSys=${String(breakdown.cardSystemChars)}`
      + `|ex=${String(breakdown.mesExampleChars)}|post=${String(breakdown.postHistoryChars)}`
      + `|wi=${String(breakdown.worldInfoChars)}`,
  )
  return lines
}

/** Developer tools: outbound prompt preview, manual MVU script, and STscript console. */
export const TavernMvuDevTools = memo(function TavernMvuDevTools({
  sessionId,
  disabled,
  onReload,
  onError,
  t,
}: TavernMvuDevToolsProps): ReactNode {
  // Empty, not the placeholder text: "Run" executes whatever is in the field, so
  // seeding it with the `/roll 1d20` example would run that command on first click.
  const [slashInput, setSlashInput] = useState('')
  const [slashOutput, setSlashOutput] = useState<string | null>(null)
  const [promptPreview, setPromptPreview] = useState<TavernPromptPreview | null>(null)
  const [promptModalOpen, setPromptModalOpen] = useState(false)
  const [promptFullLoading, setPromptFullLoading] = useState(false)
  const [previewDraft, setPreviewDraft] = useState('')
  const [scriptInput, setScriptInput] = useState('')
  const [localLoading, setLocalLoading] = useState(false)
  const activeSessionRef = useRef(sessionId)
  activeSessionRef.current = sessionId
  const busy = disabled || localLoading

  useEffect(() => {
    setPromptPreview(null)
    setPromptModalOpen(false)
    setSlashOutput(null)
    setPreviewDraft('')
  }, [sessionId])

  useEffect(() => {
    if (!promptModalOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPromptModalOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [promptModalOpen])

  const applyMutation = async () => {
    if (!scriptInput.trim()) return
    const targetSession = sessionId
    setLocalLoading(true)
    onError(null)
    try {
      await tavernApi.commitMvuScript(targetSession, scriptInput)
      if (activeSessionRef.current !== targetSession) return
      setScriptInput('')
      await onReload()
    } catch (error: unknown) {
      if (activeSessionRef.current !== targetSession) return
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      if (activeSessionRef.current === targetSession) setLocalLoading(false)
    }
  }

  const runSlash = async () => {
    if (!slashInput.trim()) return
    const targetSession = sessionId
    setLocalLoading(true)
    onError(null)
    try {
      const res = await tavernApi.executeSlash(slashInput, targetSession)
      if (activeSessionRef.current !== targetSession) return
      setSlashOutput(res.output || (res.handled ? t('status.slashHandled') : t('status.slashUnhandled')))
      if (res.varOps.length > 0) await onReload()
    } catch (error: unknown) {
      if (activeSessionRef.current !== targetSession) return
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      if (activeSessionRef.current === targetSession) setLocalLoading(false)
    }
  }

  const loadFullPromptPreview = async (): Promise<void> => {
    const targetSession = sessionId
    setPromptFullLoading(true)
    try {
      const next = await tavernApi.getPromptPreview(targetSession, previewDraft, 0)
      if (activeSessionRef.current !== targetSession) return
      setPromptPreview(next)
      setPromptModalOpen(true)
    } catch (error: unknown) {
      if (activeSessionRef.current !== targetSession) return
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      if (activeSessionRef.current === targetSession) setPromptFullLoading(false)
    }
  }

  return (
    <>
      <details className={css.detailsDisclosure}>
        <summary className={css.detailsSummary}>{t('status.devTools')}</summary>
        <div className={css.subSection}>
          <div className={css.sectionTitle}>{t('status.promptPreviewTitle')}</div>
          <div className={css.row}>
            <input
              type="text"
              className={`${css.input} ${css.inputGrow}`}
              value={previewDraft}
              onChange={(e) => { setPreviewDraft(e.target.value) }}
              aria-label={t('status.promptPreviewDraftPlaceholder')}
              placeholder={t('status.promptPreviewDraftPlaceholder')}
            />
            <button
              type="button"
              className={css.btn}
              disabled={busy}
              onClick={() => {
                const targetSession = sessionId
                void tavernApi.getPromptPreview(targetSession, previewDraft)
                  .then((next) => {
                    if (activeSessionRef.current !== targetSession) return
                    setPromptPreview(next)
                  })
                  .catch((e: unknown) => {
                    if (activeSessionRef.current !== targetSession) return
                    onError(e instanceof Error ? e.message : String(e))
                  })
              }}
            >
              {t('status.promptPreviewBtn')}
            </button>
          </div>
          {promptPreview !== null && (
            <div className={css.previewCodeBlock}>
              {buildPromptPreviewLines(promptPreview, false).map(line => <div key={line}>{line}</div>)}
              <div>{promptPreview.messages.map((m, i) => `#${String(i + 1)} ${m.role}(${m.source}):${String(m.chars)}`).join(' | ')}</div>
              <div className={css.row}>
                <button
                  type="button"
                  className={css.btn}
                  disabled={promptFullLoading}
                  onClick={() => { void loadFullPromptPreview() }}
                >
                  {t('status.promptInspectFull')}
                </button>
              </div>
            </div>
          )}
        </div>
        <div className={css.subSection}>
          <div className={css.sectionTitle}>{t('mvu.scriptLabel')}</div>
          <textarea
            className={css.textarea}
            value={scriptInput}
            onChange={(e) => { setScriptInput(e.target.value) }}
            aria-label={t('mvu.scriptPlaceholder')}
            placeholder={t('mvu.scriptPlaceholder')}
          />
          <div className={css.row}>
            <button type="button" className={`${css.btn} ${css.btnPrimary}`} onClick={() => { void applyMutation() }} disabled={busy}>
              {t('mvu.applyScript')}
            </button>
          </div>
        </div>
        <div className={css.subSection}>
          <div className={css.sectionTitle}>{t('mvu.stscriptTitle')}</div>
          <div className={css.row}>
            <input
              type="text"
              className={`${css.input} ${css.inputGrow}`}
              value={slashInput}
              onChange={(e) => { setSlashInput(e.target.value) }}
              aria-label={t('mvu.slashPlaceholder')}
              placeholder={t('mvu.slashPlaceholder')}
            />
            <button type="button" className={css.btn} onClick={() => { void runSlash() }} disabled={busy}>
              {t('mvu.runSlash')}
            </button>
          </div>
          {slashOutput !== null && <div className={css.statusCallout}>{slashOutput}</div>}
        </div>
      </details>
      {promptModalOpen && promptPreview !== null && (
        <div className={css.wideBackdrop} role="dialog" aria-modal="true" aria-label={t('status.promptModalTitle')}>
          <div className={css.wideModal}>
            <div className={css.wideModalHeader}>
              <div className={css.wideModalTitle}>{t('status.promptModalTitle')}</div>
              <button type="button" className={css.btn} onClick={() => { setPromptModalOpen(false) }}>
                {t('common.close')}
              </button>
            </div>
            <div className={css.wideModalBody}>
              <div className={css.section}>
                <div className={css.previewCodeBlock}>
                  {buildPromptPreviewLines(promptPreview, true).map(line => <div key={line}>{line}</div>)}
                </div>
                {promptPreview.messages.map((m, idx) => (
                  <details key={`${idx}-${m.source}`} className={css.inspectMsgCard} open={idx < 3}>
                    <summary className={css.detailsSummary}>
                      {t('status.promptMessageSummary', {
                        index: String(idx + 1),
                        role: m.role,
                        source: m.source,
                        chars: String(m.chars),
                      })}
                    </summary>
                    <pre className={css.inspectMsgBody}>{m.preview ?? t('status.promptPreviewUnavailable')}</pre>
                  </details>
                ))}
              </div>
            </div>
            <div className={css.wideModalFooter}>
              <button type="button" className={css.btn} onClick={() => { setPromptModalOpen(false) }}>
                {t('common.close')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
})
