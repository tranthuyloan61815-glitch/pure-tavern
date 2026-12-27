/**
 * Top-right conversation header actions for Pure Tavern play sessions: a warm
 * Tavern Status button and a clean story export button.
 */
import { useState, type CSSProperties, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { tavernApi } from './api.ts'
import type { TAVERN_UI_NS } from './locales.ts'

/** Business callbacks injected alongside the header action slot. */
export interface TavernSessionHeaderActionsInjected {
  readonly sessionId: SessionId
  readonly onOpenStatus: (sessionId: SessionId) => void
}

/** Full props for the header actions occupant (`conversation.session.header.actions`). */
export type TavernSessionHeaderActionsProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsLocale<typeof TAVERN_UI_NS>
  & TavernSessionHeaderActionsInjected

const headerActionsStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
}

const statusButtonStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  padding: '4px 10px',
  borderRadius: 7,
  border: '1px solid color-mix(in srgb, var(--tavern-accent, #c98a4b) 42%, transparent)',
  background: 'color-mix(in srgb, var(--tavern-accent, #c98a4b) 16%, var(--dsw-alias-bg-base))',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 12,
  fontWeight: 600,
  lineHeight: '16px',
  cursor: 'pointer',
}

const exportButtonStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  padding: '4px 10px',
  borderRadius: 7,
  border: '0.5px solid var(--dsw-alias-border-l2)',
  background: 'transparent',
  color: 'var(--dsw-alias-label-secondary)',
  fontSize: 12,
  fontWeight: 500,
  lineHeight: '16px',
  cursor: 'pointer',
}

const errorStyle: CSSProperties = {
  color: 'var(--dsw-alias-state-error-primary)',
  fontSize: 11,
  lineHeight: '15px',
}

const iconStyle: CSSProperties = { flex: 'none' }

/**
 * Render the tavern status and story export controls for play sessions.
 * @param props - slot runtime seats, locale translator, and injected callbacks.
 * @returns the header actions, or null for scenario-creator workbench sessions.
 */
export function TavernSessionHeaderActions({
  sessionId,
  useSessions,
  onOpenStatus,
  t,
}: TavernSessionHeaderActionsProps): ReactNode {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const agentPreset = useSessions(s => s.byId[sessionId]?.projectionValues?.agentPreset)

  if (agentPreset === 'scenario-creator') return null

  const handleExport = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const { filename, markdown } = await tavernApi.exportStory(sessionId)
      const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.click()
      URL.revokeObjectURL(url)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <span style={headerActionsStyle}>
      <button
        type="button"
        data-tavern-header-status=""
        style={statusButtonStyle}
        onClick={() => { onOpenStatus(sessionId) }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          aria-hidden="true"
          style={iconStyle}
        >
          <path d="M2 4h12M2 8h12M2 12h12" />
          <circle cx="5" cy="4" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="10" cy="8" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="7" cy="12" r="1.4" fill="currentColor" stroke="none" />
        </svg>
        {t('headerActions.tavernStatus')}
      </button>
      <button
        type="button"
        data-tavern-header-export=""
        style={exportButtonStyle}
        disabled={busy}
        onClick={() => { void handleExport() }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          style={iconStyle}
        >
          <path d="M8 2v8m0 0 3-3m-3 3L5 7" />
          <path d="M2.5 11v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2" />
        </svg>
        {t('headerActions.exportStory')}
      </button>
      {error !== null && (
        <span role="alert" style={errorStyle}>{t('headerActions.exportFailed', { error })}</span>
      )}
    </span>
  )
}
