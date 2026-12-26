/**
 * Curated, browser-safe theme presets, CSS custom-property validation, and a
 * defense-in-depth sanitizer for user-authored custom theme CSS.
 *
 * The sanitizer strips comments before scanning so comment-splitting tricks such
 * as `expression()` split by a comment cannot bypass the dangerous-construct
 * filters, and allows only inline base64 raster images or local fragment references
 * inside `url()`.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/theme-presets
 */

import type { TavernThemeRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'

/** Safe CSS custom-property keys supported by curated Tavern themes. */
export const TAVERN_THEME_TOKEN_KEYS: readonly string[] = [
  '--tavern-accent',
  '--tavern-bg',
  '--tavern-surface',
  '--tavern-surface-alt',
  '--tavern-text',
  '--tavern-text-muted',
  '--tavern-border',
  '--tavern-card-border',
  '--tavern-dialogue-color',
  '--tavern-user-color',
  '--tavern-font-family',
  '--tavern-font-size',
  '--tavern-line-height',
  '--tavern-paragraph-indent',
  '--tavern-reader-mode',
]

/** Hard cap on sanitized custom CSS length, in characters. */
export const MAX_CUSTOM_CSS_BYTES = 32_768

/** Hard cap on a single sanitized theme variable value, in characters. */
export const MAX_THEME_VARIABLE_VALUE_CHARS = 200

interface BuiltinPresetSpec {
  readonly id: string
  readonly name: string
  readonly mode: 'dark' | 'light'
  readonly variables: Readonly<Record<string, string>>
}

const BUILTIN_PRESET_SPECS: readonly BuiltinPresetSpec[] = [
  {
    id: 'preset-midnight-tavern',
    name: 'Midnight Tavern',
    mode: 'dark',
    variables: {
      '--tavern-accent': '#d9a45c',
      '--tavern-bg': '#101014',
      '--tavern-surface': '#17151a',
      '--tavern-surface-alt': '#1f1c23',
      '--tavern-text': '#ece5da',
      '--tavern-text-muted': '#a69b8e',
      '--tavern-border': 'rgba(217, 164, 92, 0.24)',
      '--tavern-card-border': 'rgba(217, 164, 92, 0.24)',
      '--tavern-dialogue-color': '#f3d8ad',
      '--tavern-user-color': '#c7d4e6',
      '--tavern-font-family': '"Georgia", "Noto Serif SC", serif',
      '--tavern-font-size': '16px',
      '--tavern-line-height': '1.75',
      '--tavern-paragraph-indent': '0px',
      '--tavern-reader-mode': 'chat',
    },
  },
  {
    id: 'preset-parchment-codex',
    name: 'Parchment Codex',
    mode: 'light',
    variables: {
      '--tavern-accent': '#8b5a2b',
      '--tavern-bg': '#f4ecd8',
      '--tavern-surface': '#fbf5e6',
      '--tavern-surface-alt': '#efe4c8',
      '--tavern-text': '#3b2a1a',
      '--tavern-text-muted': '#7a6349',
      '--tavern-border': 'rgba(139, 90, 43, 0.28)',
      '--tavern-card-border': 'rgba(139, 90, 43, 0.28)',
      '--tavern-dialogue-color': '#4a3320',
      '--tavern-user-color': '#6d4c2f',
      '--tavern-font-family': '"Palatino Linotype", "Book Antiqua", "Songti SC", serif',
      '--tavern-font-size': '18px',
      '--tavern-line-height': '1.9',
      '--tavern-paragraph-indent': '2em',
      '--tavern-reader-mode': 'novel',
    },
  },
  {
    id: 'preset-ink-scroll',
    name: 'Ink Scroll',
    mode: 'light',
    variables: {
      '--tavern-accent': '#b23a2b',
      '--tavern-bg': '#f8f9fb',
      '--tavern-surface': '#ffffff',
      '--tavern-surface-alt': '#eef1f7',
      '--tavern-text': '#1c2745',
      '--tavern-text-muted': '#5a6785',
      '--tavern-border': 'rgba(28, 39, 69, 0.16)',
      '--tavern-card-border': 'rgba(178, 58, 43, 0.32)',
      '--tavern-dialogue-color': '#24345c',
      '--tavern-user-color': '#9c3225',
      '--tavern-font-family': '"Noto Serif SC", "Source Han Serif SC", "Songti SC", serif',
      '--tavern-font-size': '17px',
      '--tavern-line-height': '1.85',
      '--tavern-paragraph-indent': '2em',
      '--tavern-reader-mode': 'novel',
    },
  },
  {
    id: 'preset-cyber-neon',
    name: 'Cyber Neon',
    mode: 'dark',
    variables: {
      '--tavern-accent': '#22e6ff',
      '--tavern-bg': '#070910',
      '--tavern-surface': '#0d111d',
      '--tavern-surface-alt': '#141a2b',
      '--tavern-text': '#e8f7ff',
      '--tavern-text-muted': '#8ea6c4',
      '--tavern-border': 'rgba(34, 230, 255, 0.28)',
      '--tavern-card-border': 'rgba(255, 45, 185, 0.35)',
      '--tavern-dialogue-color': '#ff4fd8',
      '--tavern-user-color': '#45f0ff',
      '--tavern-font-family': '"Inter", "Noto Sans SC", system-ui, sans-serif',
      '--tavern-font-size': '15px',
      '--tavern-line-height': '1.65',
      '--tavern-paragraph-indent': '0px',
      '--tavern-reader-mode': 'chat',
    },
  },
  {
    id: 'preset-soft-slate',
    name: 'Soft Slate',
    mode: 'dark',
    variables: {
      '--tavern-accent': '#8fb79e',
      '--tavern-bg': '#1a201d',
      '--tavern-surface': '#222a25',
      '--tavern-surface-alt': '#29332d',
      '--tavern-text': '#cdd8cf',
      '--tavern-text-muted': '#93a498',
      '--tavern-border': 'rgba(143, 183, 158, 0.18)',
      '--tavern-card-border': 'rgba(143, 183, 158, 0.22)',
      '--tavern-dialogue-color': '#c0d8c6',
      '--tavern-user-color': '#b3c6d4',
      '--tavern-font-family': '"Segoe UI", "Noto Sans SC", system-ui, sans-serif',
      '--tavern-font-size': '16px',
      '--tavern-line-height': '1.8',
      '--tavern-paragraph-indent': '0px',
      '--tavern-reader-mode': 'chat',
    },
  },
]

/** Build the five curated Tavern theme presets with deterministic ids. */
export function createBuiltinThemePresets(now: number = Date.now()): readonly TavernThemeRecord[] {
  return BUILTIN_PRESET_SPECS.map(spec => ({
    id: spec.id,
    name: spec.name,
    mode: spec.mode,
    variables: { ...spec.variables },
    updatedAt: now,
  }))
}

interface CssBlockedRule {
  readonly tag: string
  readonly pattern: RegExp
}

/** Ordered dangerous-construct rules applied to comment-free custom CSS. */
const CSS_BLOCKED_RULES: readonly CssBlockedRule[] = [
  { tag: '@import', pattern: /@import\b[^;{}]*(?:;|$)/giu },
  { tag: '@charset', pattern: /@charset\b[^;{}]*(?:;|$)/giu },
  { tag: '@namespace', pattern: /@namespace\b[^;{}]*(?:;|$)/giu },
  { tag: 'expression()', pattern: /\bexpression\s*\([^)]*\)/giu },
  { tag: 'behavior:', pattern: /\bbehavior\s*:[^;{}]*/giu },
  { tag: '-moz-binding:', pattern: /-moz-binding\s*:[^;{}]*/giu },
]

/** HTML breakout sequences that could escape a `<style>` element. */
const HTML_BREAKOUT_PATTERNS: readonly RegExp[] = [
  /<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/giu,
  /<iframe\b[^>]*>[\s\S]*?(?:<\/iframe\s*>|$)/giu,
  /<\/?(?:script|style|iframe)\b[^>]*>/giu,
]

function stripHtmlBreakouts(css: string, blocked: string[]): string {
  let out = css
  let sawBreakout = false
  for (const pattern of HTML_BREAKOUT_PATTERNS) {
    if (pattern.test(out)) {
      sawBreakout = true
      out = out.replace(pattern, '')
    }
  }
  if (sawBreakout || /[<>]/u.test(out)) {
    blocked.push('html-breakout')
    out = out.replace(/[<>]/gu, '')
  }
  return out
}

/** Safe `url(...)` content: inline base64 raster image or local fragment reference. */
const SAFE_URL_RE = /^\s*(?:['"]?)\s*(?:#[\w-]+|data:image\/(?:png|jpeg|jpg|webp);base64,[a-z0-9+/=\s]+)\s*(?:['"]?)\s*$/iu

/** URL token carrying a scheme, protocol-relative prefix, or quoted value. */
const URL_CANDIDATE_RE = /url\s*\(\s*((?:"[^"]*"|'[^']*'|[^)]*))\s*\)/giu

function stripUnsafeUrls(css: string, blocked: string[]): string {
  let blockedCount = 0
  const out = css.replace(URL_CANDIDATE_RE, (whole, inner: string) => {
    if (SAFE_URL_RE.test(inner.trim())) return whole
    blockedCount += 1
    return ''
  })
  if (blockedCount > 0) blocked.push('unsafe-url()')
  return out
}

/**
 * Sanitize user-authored custom theme CSS by removing comments, dangerous at-rules,
 * script/HTML breakouts, unsafe `url()` references, and excess length.
 *
 * @param rawCss - Untrusted CSS text supplied by the user for a theme.
 * @returns Sanitized CSS plus short tags for each blocked category encountered.
 */
export function sanitizeTavernCustomCss(rawCss: string): {
  readonly css: string
  readonly blockedPatterns: readonly string[]
} {
  const blocked: string[] = []
  // Comments are stripped before scanning so comment-split keywords cannot evade detection.
  let css = rawCss.replace(/\/\*[\s\S]*?\*\//gu, '')
  for (const rule of CSS_BLOCKED_RULES) {
    if (rule.pattern.test(css)) {
      blocked.push(rule.tag)
      css = css.replace(rule.pattern, '')
    }
  }
  css = stripHtmlBreakouts(css, blocked)
  css = stripUnsafeUrls(css, blocked).trim()
  if (css.length > MAX_CUSTOM_CSS_BYTES) {
    blocked.push('max-length')
    css = css.slice(0, MAX_CUSTOM_CSS_BYTES)
  }
  return { css, blockedPatterns: blocked }
}

/** Valid CSS custom-property key. */
const THEME_VARIABLE_KEY_RE = /^--[a-zA-Z0-9_-]{1,64}$/u

/** Forbidden substrings inside a custom-property value. */
const UNSAFE_VARIABLE_VALUE_RE = /[;{}<>]|url\s*\(|expression\s*\(|javascript:/iu

/**
 * Keep only safe CSS custom properties and bounded values from an untrusted map.
 *
 * @param vars - Candidate theme variable map.
 * @returns A plain object with validated, trimmed custom-property entries.
 */
export function sanitizeThemeVariables(vars: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, rawValue] of Object.entries(vars)) {
    if (!THEME_VARIABLE_KEY_RE.test(key)) continue
    const value = rawValue.trim().slice(0, MAX_THEME_VARIABLE_VALUE_CHARS)
    if (value === '' || UNSAFE_VARIABLE_VALUE_RE.test(value)) continue
    out[key] = value
  }
  return out
}
