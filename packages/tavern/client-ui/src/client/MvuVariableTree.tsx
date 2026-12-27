import { memo, useMemo, type ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { TAVERN_UI_NS } from './locales.ts'
import css from './tavern-ui.module.css'

/** One scalar row of a flattened MVU variable tree. */
export interface MvuVariableRow {
  readonly path: string
  readonly value: string
}

/** Localized lookup for the variable table column headers and empty line. */
export type MvuVariableTreeTranslate = PropsLocale<typeof TAVERN_UI_NS>['t']

/** Props of the memoized MVU meter grid and flattened variable table. */
export interface MvuVariableTreeProps {
  /** Committed MVU variables; `null` before the first projection arrives. */
  readonly variables: Readonly<Record<string, unknown>> | null | undefined
  /** Localized lookup for `mvu.empty`, `mvu.colPath`, and `mvu.colValue`. */
  readonly t: MvuVariableTreeTranslate
}

/** Flatten an MVU variable object into `$.a.b` → JSON literal rows. */
function flattenVariables(obj: Readonly<Record<string, unknown>>, prefix = '$'): MvuVariableRow[] {
  const rows: MvuVariableRow[] = []
  for (const [k, v] of Object.entries(obj)) {
    const nextPath = `${prefix}.${k}`
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      rows.push(...flattenVariables(v as Readonly<Record<string, unknown>>, nextPath))
    } else {
      rows.push({ path: nextPath, value: JSON.stringify(v) })
    }
  }
  return rows
}

const PERCENT_PATH_SEGMENT = new RegExp(
  '(?:^(?:hp|mp|sp|san|percent|percentage|exp|favorability|affection|'
  + '好感|好感度|体力|生命|魔力|精神|理智|经验|进度|血|饱腹|心情|士气|忠诚|信任)$)'
  + '|(?:percent|percentage|好感度?|体力|生命|魔力|精神|理智|经验|进度|饱腹|心情|士气|忠诚|信任)$',
  'iu',
)

/** Return the 0–100 meter value only when the leaf variable name explicitly names a percentage-like gauge. */
function meterPercentForRow(path: string, valueText: string): number | null {
  const leaf = (path.split('.').pop() ?? path).replaceAll(/[()（）[\]]/gu, '').trim()
  if (!PERCENT_PATH_SEGMENT.test(leaf)) return null
  const num = Number(valueText)
  if (!Number.isFinite(num) || num < 0 || num > 100) return null
  return num
}

/**
 * Render the 0–100 meter grid and flattened variable table for an MVU projection.
 * @param props - the committed variable map and localized lookup.
 * @returns the empty line, or the meter grid and variable table.
 */
export const MvuVariableTree = memo(function MvuVariableTree({
  variables,
  t,
}: MvuVariableTreeProps): ReactNode {
  const flatRows = useMemo(
    () => (variables ? flattenVariables(variables) : []),
    [variables],
  )
  const meterRows = useMemo(() => flatRows
    .map((row) => {
      const num = meterPercentForRow(row.path, row.value)
      if (num === null) return null
      const segments = row.path.split('.')
      const label = segments[segments.length - 1] ?? row.path
      return { path: row.path, label, percent: Math.round(num), value: row.value }
    })
    .filter((item): item is NonNullable<typeof item> => item !== null), [flatRows])

  return flatRows.length === 0
    ? <div className={css.statusLine}>{t('mvu.empty')}</div>
    : (
      <>
        {meterRows.length > 0 && (
          <div className={css.mvuMeterGrid}>
            {meterRows.map(m => (
              <div key={m.path} className={css.mvuMeter}>
                <div className={css.mvuMeterRow}>
                  <span className={css.mvuMeterLabel}>{m.label}</span>
                  <span className={css.mvuMeterVal}>{m.value} / 100</span>
                </div>
                <div
                  className={css.mvuMeterTrack}
                  role="progressbar"
                  aria-label={m.path}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={m.percent}
                >
                  <div className={css.mvuMeterFill} style={{ width: `${String(m.percent)}%` }} />
                </div>
              </div>
            ))}
          </div>
        )}
        <table className={css.varTable}>
          <thead>
            <tr>
              <th>{t('mvu.colPath')}</th>
              <th>{t('mvu.colValue')}</th>
            </tr>
          </thead>
          <tbody>
            {flatRows.map(row => (
              <tr key={row.path}>
                <td className={css.varKey}>{row.path}</td>
                <td className={css.varVal}>{row.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </>
    )
})
