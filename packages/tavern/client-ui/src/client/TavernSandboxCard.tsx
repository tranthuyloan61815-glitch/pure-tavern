import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'
import extrasCss from './TavernMvuExtras.module.css'
import css from './tavern-ui.module.css'

type SandboxMode = 'prompt-macro' | 'display-template' | 'slash-dry-run'

interface SandboxRunOutput {
  readonly finalText: string
  readonly sanitizedHtml?: string | undefined
  readonly slashOutput?: string | undefined
  readonly regexTrace: readonly {
    readonly id: string
    readonly scriptName: string
    readonly matched: boolean
    readonly skippedRedos: boolean
  }[]
}

/** Read-only evaluator card for testing macros, ST display templates, slash commands, and regex rules. */
export const TavernSandboxCard = memo(function TavernSandboxCard({
  sessionId,
  t,
}: {
  readonly sessionId?: SessionId | undefined
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
}): ReactNode {
  const [mode, setMode] = useState<SandboxMode>('display-template')
  const [template, setTemplate] = useState('')
  const [applyRegex, setApplyRegex] = useState(true)
  const [sanitizeHtml, setSanitizeHtml] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<SandboxRunOutput | null>(null)
  const [error, setError] = useState<string | null>(null)
  const runSeqRef = useRef(0)

  useEffect(() => {
    runSeqRef.current += 1
    setResult(null)
    setError(null)
    setBusy(false)
  }, [sessionId])

  const runSandbox = async (): Promise<void> => {
    if (template.trim() === '') return
    const seq = ++runSeqRef.current
    setBusy(true)
    setError(null)
    try {
      const res = await tavernApi.evaluateSandbox({
        template,
        mode,
        ...(sessionId !== undefined ? { sessionId } : {}),
        applyRegex,
        sanitizeHtml,
      })
      if (seq !== runSeqRef.current) return
      setResult({
        finalText: res.finalText,
        sanitizedHtml: res.sanitizedHtml,
        slashOutput: res.slashOutput,
        regexTrace: Array.isArray(res.regexTrace) ? res.regexTrace : [],
      })
    } catch (err: unknown) {
      if (seq !== runSeqRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (seq === runSeqRef.current) setBusy(false)
    }
  }

  const matchedCount = result?.regexTrace.filter(item => item.matched).length ?? 0

  return (
    <details className={css.detailsDisclosure} data-testid="tavern-sandbox-fold">
      <summary className={css.detailsSummary}>{t('sandbox.title')}</summary>
      <div className={extrasCss.foldBody}>
        <label className={css.controlRow}>
          <span className={css.controlLabel}>{t('sandbox.mode')}</span>
          <select
            className={`${css.select} ${css.controlSelect}`}
            aria-label={t('sandbox.mode')}
            value={mode}
            onChange={(e) => { setMode(e.target.value as SandboxMode) }}
          >
            <option value="display-template">{t('sandbox.modeDisplay')}</option>
            <option value="prompt-macro">{t('sandbox.modePrompt')}</option>
            <option value="slash-dry-run">{t('sandbox.modeSlash')}</option>
          </select>
        </label>
        <textarea
          className={css.textarea}
          value={template}
          onChange={(e) => { setTemplate(e.target.value) }}
          aria-label={t('sandbox.inputPlaceholder')}
          placeholder={t('sandbox.inputPlaceholder')}
        />
        <div className={extrasCss.row}>
          <label className={css.toggleRow}>
            <input type="checkbox" checked={applyRegex} onChange={(e) => { setApplyRegex(e.target.checked) }} />
            <span>{t('sandbox.applyRegex')}</span>
          </label>
          <label className={css.toggleRow}>
            <input type="checkbox" checked={sanitizeHtml} onChange={(e) => { setSanitizeHtml(e.target.checked) }} />
            <span>{t('sandbox.sanitizeHtml')}</span>
          </label>
          <button
            type="button"
            className={`${css.btn} ${css.btnPrimary}`}
            disabled={busy || template.trim() === ''}
            onClick={() => { void runSandbox() }}
          >
            {t('sandbox.runBtn')}
          </button>
        </div>
        {error !== null && <div className={extrasCss.errorNote} role="alert">{error}</div>}
        {result !== null && (
          <>
            <div className={extrasCss.statusNote}>
              {t('sandbox.outputLabel')} · {t('sandbox.regexHits', { count: String(matchedCount) })}
            </div>
            <pre className={extrasCss.sandboxPre} data-testid="tavern-sandbox-output">
              {result.slashOutput !== undefined && result.slashOutput !== ''
                ? result.slashOutput
                : (result.sanitizedHtml ?? result.finalText)}
            </pre>
            {result.regexTrace.some(item => item.matched || item.skippedRedos) && (
              <div className={extrasCss.traceList}>
                {result.regexTrace
                  .filter(item => item.matched || item.skippedRedos)
                  .map(item => (
                    <div key={item.id} className={item.skippedRedos ? extrasCss.traceBlocked : undefined}>
                      {item.scriptName}: {item.skippedRedos ? t('regex.redosWarning') : '✓'}
                    </div>
                  ))}
              </div>
            )}
          </>
        )}
      </div>
    </details>
  )
})
