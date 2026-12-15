import type { ReactNode } from 'react'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import css from './TavernNodes.module.css'

/** One scalar row of the MVU variable tree, flattened to `$.a.b` with its scalar leaf. */
export interface TavernMvuStatusRow {
  readonly path: string
  readonly value: string
}

/**
 * Flatten a committed MVU variable tree into `$.a.b` → scalar leaf rows.
 *
 * Arrays and non-finite values stay one row; only plain objects recurse, so an
 * array-valued subtree never turns into an unbounded walk.
 * @param variables - the durable `tavern/state-committed` variable map.
 * @returns rows in deterministic key order.
 */
export function flattenMvuVariables(variables: Readonly<Record<string, unknown>>): TavernMvuStatusRow[] {
  const rows: TavernMvuStatusRow[] = []
  const walk = (obj: Readonly<Record<string, unknown>>, prefix: string): void => {
    for (const [key, value] of Object.entries(obj)) {
      const path = `${prefix}.${key}`
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        walk(value as Record<string, unknown>, path)
      } else {
        // Committed variables come from a parsed JSON map, so a leaf is never
        // undefined; `JSON.stringify` yields the literal for every JSON value.
        rows.push({ path, value: JSON.stringify(value) })
      }
    }
  }
  walk(variables, '$')
  return rows
}

/** Props of the in-flow MVU status panel rendered at an assistant floor's tail. */
export interface TavernMvuStatusProps {
  /** Summary line recorded with the latest committed state, when present. */
  readonly summary?: string | undefined
  /** Durable variable map recorded with the latest committed state. */
  readonly variables?: Readonly<Record<string, unknown>> | undefined
  /** Localized lookup for the panel title, column headers, and fallback summary. */
  readonly t: ChatViewSlotProps['t']
}

/**
 * In-flow MVU status panel shown inside an assistant floor's tail rather than
 * behind a toolbar pill. It renders whatever the durable log actually committed:
 * the summary line and, when variables exist, the flattened tree. Both absent
 * renders nothing, so a floor without a committed state adds no chrome.
 * @param props - the committed summary, variables, and locale lookup.
 * @returns the panel element, or `null` when nothing was committed on this branch.
 */
export function TavernMvuStatus({ summary, variables, t }: TavernMvuStatusProps): ReactNode {
  const hasVariables = variables !== undefined && Object.keys(variables).length > 0
  if (summary === undefined && !hasVariables) return null
  const rows = hasVariables ? flattenMvuVariables(variables) : []
  return (
    <div className={css.mvuStatus} data-tavern-mvu-status="">
      <div className={css.mvuStatusHead}>{t('tavern.mvuPanelTitle')}</div>
      <div className={css.mvuStatusSummary}>
        {summary ?? t('tavern.mvuUpdated')}
      </div>
      {rows.length > 0 && (
        <table className={css.mvuStatusTable}>
          <thead>
            <tr>
              <th>{t('tavern.mvuColPath')}</th>
              <th>{t('tavern.mvuColValue')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.path}>
                <td className={css.mvuStatusKey}>{row.path}</td>
                <td className={css.mvuStatusVal}>{row.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
