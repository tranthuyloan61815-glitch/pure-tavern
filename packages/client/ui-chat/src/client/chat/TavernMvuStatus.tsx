import { useMemo, useState, type ReactNode } from 'react'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import css from './TavernNodes.module.css'

/** One scalar row of the MVU variable tree, flattened to `$.a.b` with its scalar leaf. */
export interface TavernMvuStatusRow {
  readonly path: string
  readonly value: string
}

/** Maximum object nesting depth before a subtree is serialized as a leaf row. */
const MAX_MVU_DEPTH = 12

/**
 * Flatten a committed MVU variable tree into `$.a.b` → scalar leaf rows.
 *
 * Arrays and non-finite values stay one row; only plain objects recurse, so an
 * array-valued subtree never turns into an unbounded walk. Recursion stops at
 * `MAX_MVU_DEPTH` and the remaining subtree is serialized as one leaf row.
 * @param variables - the durable `tavern/state-committed` variable map.
 * @returns rows in deterministic key order.
 */
export function flattenMvuVariables(variables: Readonly<Record<string, unknown>>): TavernMvuStatusRow[] {
  const rows: TavernMvuStatusRow[] = []
  const walk = (obj: Readonly<Record<string, unknown>>, prefix: string, depth: number): void => {
    for (const [key, value] of Object.entries(obj)) {
      const path = `${prefix}.${key}`
      if (depth < MAX_MVU_DEPTH && value !== null && typeof value === 'object' && !Array.isArray(value)) {
        walk(value as Record<string, unknown>, path, depth + 1)
      } else {
        // Committed variables come from a parsed JSON map, so a leaf is never
        // undefined; `JSON.stringify` yields the literal for every JSON value.
        rows.push({ path, value: JSON.stringify(value) })
      }
    }
  }
  walk(variables, '$', 0)
  return rows
}

const PERCENT_PATH_SEGMENT = new RegExp(
  '(?:^(?:hp|mp|sp|san|percent|percentage|exp|favorability|affection|'
  + '好感|好感度|体力|生命|魔力|精神|理智|经验|进度|血|饱腹|心情|士气|忠诚|信任)$)'
  + '|(?:percent|percentage|好感度?|体力|生命|魔力|精神|理智|经验|进度|饱腹|心情|士气|忠诚|信任)$',
  'iu',
)

/**
 * Return the 0–100 gauge value only when the leaf variable name explicitly names
 * a percentage-like gauge and the scalar parses as a finite number in `[0, 100]`.
 * @param path - flattened MVU variable path, e.g. `$.stats.hp`.
 * @param valueText - JSON literal of the scalar leaf.
 * @returns the gauge percentage, or `null` when the row is not a gauge.
 */
export function meterPercentForMvuRow(path: string, valueText: string): number | null {
  const leaf = (path.split('.').pop() ?? path).replaceAll(/[()（）[\]]/gu, '').trim()
  if (!PERCENT_PATH_SEGMENT.test(leaf)) return null
  if (valueText.trim() === '') return null
  const num = Number(valueText)
  if (!Number.isFinite(num) || num < 0 || num > 100) return null
  return num
}

/** Rows beyond this count start collapsed to keep long status trees out of the chat flow. */
const COLLAPSE_THRESHOLD = 8
/** Number of rows shown before expansion. */
const COLLAPSED_PREVIEW_ROWS = 6

/** Return the top-level variable namespace of a flattened `$.a.b` path. */
function mvuNamespace(path: string): string {
  return path.slice(2).split('.', 1)[0] ?? path
}

/** Props of the in-flow MVU status panel rendered at an assistant floor's tail. */
export interface TavernMvuStatusProps {
  /** Summary line recorded with the latest committed state, when present. */
  readonly summary?: string | undefined
  /** Durable variable map recorded with the latest committed state. */
  readonly variables?: Readonly<Record<string, unknown>> | undefined
  /** Localized lookup for the panel title, column headers, and fallback summary. */
  readonly t: ChatViewSlotProps['t']
  /** Start with the detail drawer collapsed, showing only the header summary pill. */
  readonly defaultCollapsed?: boolean | undefined
}

/**
 * In-flow MVU status panel shown inside an assistant floor's tail rather than
 * behind a toolbar pill. It renders whatever the durable log actually committed:
 * the summary line and, when variables exist, the flattened tree. Both absent
 * renders nothing, so a floor without a committed state adds no chrome.
 * @param props - the committed summary, variables, locale lookup, and initial drawer state.
 * @returns the panel element, or `null` when nothing was committed on this branch.
 */
export function TavernMvuStatus({
  summary, variables, t, defaultCollapsed = false,
}: TavernMvuStatusProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(!defaultCollapsed)
  const flattened = useMemo(() => {
    const hasVariables = variables !== undefined && Object.keys(variables).length > 0
    const rows = variables !== undefined && hasVariables ? flattenMvuVariables(variables) : []
    return { hasVariables, rows, collapsible: rows.length > COLLAPSE_THRESHOLD }
  }, [variables])
  const { rows, collapsible } = flattened
  const { visibleRows, grouped } = useMemo(() => {
    const visibleRows = collapsible && !expanded ? rows.slice(0, COLLAPSED_PREVIEW_ROWS) : rows
    return {
      visibleRows,
      grouped: new Set(visibleRows.map(row => mvuNamespace(row.path))).size > 1,
    }
  }, [rows, collapsible, expanded])
  if (summary === undefined && !flattened.hasVariables) return null
  const summaryText = summary ?? t('tavern.mvuUpdated')
  const hasDrawer = rows.length > 0
  let lastNamespace: string | null = null
  return (
    <div className={css.mvuStatus} data-tavern-mvu-status="">
      <div className={css.mvuStatusHead}>
        <button
          type="button"
          className={css.mvuStatusSummary}
          data-tavern-mvu-summary=""
          aria-expanded={hasDrawer ? drawerOpen : undefined}
          onClick={() => { if (hasDrawer) setDrawerOpen(prev => !prev) }}
        >
          <span className={css.mvuStatusDot} aria-hidden="true" />
          <span className={css.mvuStatusSummaryText}>{summaryText}</span>
          {hasDrawer && <span className={css.mvuStatusCount}>{`· ${String(rows.length)}`}</span>}
        </button>
        <span className={css.mvuStatusTitle}>{t('tavern.mvuPanelTitle')}</span>
      </div>
      {drawerOpen && hasDrawer && (
        <div className={css.mvuStatusDrawer} data-tavern-mvu-drawer="">
          <table className={`${css.mvuStatusTable} ${grouped ? css.mvuStatusTableGrouped : ''}`}>
            <thead>
              <tr>
                <th>{t('tavern.mvuColPath')}</th>
                <th>{t('tavern.mvuColValue')}</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => {
                const namespace = mvuNamespace(row.path)
                const groupStart = grouped && namespace !== lastNamespace
                lastNamespace = namespace
                const pct = meterPercentForMvuRow(row.path, row.value)
                const meterPercent = String(pct)
                return (
                  <tr
                    key={row.path}
                    className={groupStart ? css.mvuStatusGroupStart : undefined}
                    data-mvu-group={grouped ? namespace : undefined}
                  >
                    <td className={css.mvuStatusKey}>{row.path}</td>
                    <td className={css.mvuStatusVal}>
                      <span className={css.mvuStatusValWrap}>
                        <span>{row.value}</span>
                        {pct !== null && (
                          <span
                            className={css.mvuMeterTrack}
                            data-tavern-mvu-meter={String(pct)}
                            role="progressbar"
                            aria-label={`${row.path}: ${meterPercent}%`}
                            aria-valuenow={pct}
                            aria-valuemin={0}
                            aria-valuemax={100}
                          >
                            <span className={css.mvuMeterFill} style={{ width: `${String(pct)}%` }} />
                          </span>
                        )}
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {collapsible && (
            <button
              type="button"
              className={css.mvuStatusToggle}
              data-tavern-mvu-toggle=""
              aria-expanded={expanded}
              aria-label={expanded ? '-' : `+${String(rows.length - COLLAPSED_PREVIEW_ROWS)}`}
              onClick={() => { setExpanded(prev => !prev) }}
            >
              {expanded ? '-' : `+${rows.length - COLLAPSED_PREVIEW_ROWS}`}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
