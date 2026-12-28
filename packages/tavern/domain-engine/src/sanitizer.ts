/**
 * Strict, recursive, zero-dependency HTML/SVG/CSS sanitizer for rendering
 * rich SillyTavern character card HTML blocks & status widgets safely.
 *
 * Unlike shallow DOM filters, every tag depth is scanned and scrubbed:
 * - Blocked active containers (`script`, `iframe`, `object`, `embed`, `svg`, `math`,
 *   `style`, `form`, `input`, `textarea`, `select`, `button`, `link`, `meta`, `base`,
 *   `noscript`, `template`, `slot`) drop both their tags and full inner content cleanly.
 * - Unrecognized custom/unknown wrapper tags are stripped while continuing to sanitize
 *   nested descendants recursively so `<section><img onerror=...>` or nested tags can
 *   never bypass filtering.
 * - Every `on*` handler attribute, `srcdoc`, `formaction`, and HTML-entity obfuscated
 *   `javascript:` / `vbscript:` / `data:text/html` / `data:image/svg+xml` URL is removed.
 * - Inline `style` declarations allow only benign visual typography/layout CSS properties.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/sanitizer
 */

const BLOCK_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'base',
  'meta',
  'link',
  'form',
  'input',
  'textarea',
  'select',
  'button',
  'noscript',
  'template',
  'slot',
])

const ALLOWED_TAGS = new Set([
  'div',
  'span',
  'p',
  'br',
  'hr',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'small',
  'sub',
  'sup',
  'code',
  'pre',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'details',
  'summary',
  'section',
  'article',
  'header',
  'footer',
  'aside',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'ruby',
  'rt',
  'rp',
  'a',
  'img',
])

const VOID_TAGS = new Set(['br', 'hr', 'img'])

const ALLOWED_STYLE_PROPS = new Set([
  'color',
  'background-color',
  'font-size',
  'font-weight',
  'font-style',
  'font-family',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-decoration',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-color',
  'border-radius',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'display',
  'flex-direction',
  'justify-content',
  'align-items',
  'gap',
  'row-gap',
  'column-gap',
  'width',
  'min-width',
  'max-width',
  'height',
  'min-height',
  'max-height',
  'opacity',
  'white-space',
  'word-break',
  'overflow-wrap',
  'background',
  'background-image',
  'box-shadow',
  'box-sizing',
  'overflow',
  'overflow-x',
  'overflow-y',
  'flex',
  'flex-wrap',
  'flex-grow',
  'flex-shrink',
  'grid-template-columns',
  'cursor',
  'text-transform',
  'vertical-align',
  'list-style',
  'border-collapse',
  'border-spacing',
  'font',
])

const BLOCK_HTML_OPEN_RE = /^<(div|details|table|section|article|aside|header|footer|figure|pre|ul|ol|blockquote|h[1-6]|style)\b/iu
const INLINE_HTML_RE = new RegExp(
  '<(?:div|details|summary|table|section|span|p|blockquote|ruby|rt|rp|'
  + 'strong|em|b|i|u|s|mark|small|sub|sup|a|img|br|hr|h[1-6])\\b[^>]*>',
  'iu',
)
const SAFE_ID_RE = /^[a-zA-Z][\w:-]*$/u

const UNESCAPED_AMP_RE = /&(?!(?:#\d{1,7}|#x[0-9a-fA-F]{1,6}|amp|lt|gt|quot|apos|nbsp|mdash|ndash|hellip|middot|bull);)/gu

function escapeHtmlText(text: string): string {
  return text
    .replace(UNESCAPED_AMP_RE, '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/** Decode numeric and common named HTML entities once for protocol-scheme inspection. */
function decodeEntities(raw: string): string {
  return raw
    .replace(/&#(\d{1,7});?/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-fA-F]{1,6});?/gu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&colon;/giu, ':')
    .replace(/&tab;/giu, '\t')
    .replace(/&newline;/giu, '\n')
    .replace(/&amp;/giu, '&')
}

function normalizeUrlCandidate(raw: string): string {
  // Strip C0 controls and whitespace across protocol prefix obfuscation (`j\ta\nvascript:`).
  return decodeEntities(raw).replace(/[\u0000-\u0020\u007f]+/gu, '').trim()
}

function isSafeHref(raw: string): boolean {
  const norm = normalizeUrlCandidate(raw)
  if (!norm) return false
  if (norm.startsWith('#') || (norm.startsWith('/') && !norm.startsWith('//'))) return true
  const lower = norm.toLowerCase()
  return lower.startsWith('https://') || lower.startsWith('http://') || lower.startsWith('mailto:')
}

function isSafeImgSrc(raw: string): boolean {
  const norm = normalizeUrlCandidate(raw)
  if (!norm) return false
  if (norm.startsWith('/') && !norm.startsWith('//')) return true
  const lower = norm.toLowerCase()
  if (lower.startsWith('https://') || lower.startsWith('http://')) return true
  return /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[a-z0-9+/=]+$/iu.test(norm)
}

function sanitizeCssDeclaration(propRaw: string, valueRaw: string): string | null {
  const prop = propRaw.trim().toLowerCase()
  const value = valueRaw.trim()
  const isCustomVar = prop.startsWith('--') && /^--[a-z0-9-]+$/u.test(prop)
  if ((!isCustomVar && !ALLOWED_STYLE_PROPS.has(prop)) || !value) return null
  const normVal = decodeEntities(value).toLowerCase()
  if (
    normVal.includes('url(')
    || normVal.includes('expression(')
    || normVal.includes('javascript:')
    || normVal.includes('vbscript:')
    || normVal.includes('@import')
    || normVal.includes('behavior:')
    || normVal.includes('-moz-binding')
    || normVal.includes('<')
    || normVal.includes('>')
    || normVal.includes('{')
    || normVal.includes('}')
  ) {
    return null
  }
  return `${prop}: ${value.replace(/["<>]/g, '')}`
}

const NAMED_LIGHT_COLORS = new Set([
  'white', 'snow', 'ivory', 'floralwhite', 'ghostwhite', 'whitesmoke', 'seashell',
  'beige', 'oldlace', 'linen', 'antiquewhite', 'papayawhip', 'blanchedalmond',
  'bisque', 'cornsilk', 'lemonchiffon', 'lightyellow', 'mintcream', 'honeydew',
  'aliceblue', 'azure', 'lavenderblush', 'mistyrose', 'lavender', 'gainsboro',
])

const NAMED_DARK_COLORS = new Set([
  'black', 'navy', 'darkblue', 'midnightblue', 'indigo', 'maroon',
  'darkred', 'darkgreen', 'darkslategray', 'darkslategrey',
])

function parseSolidBackgroundLuminance(rawValue: string): number | null {
  const value = rawValue.trim().toLowerCase()
  if (!value || value.includes('gradient(') || value.includes('var(')) return null
  const hexMatch = /(?:^|[\s,(])#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b/u.exec(value)
  if (hexMatch !== null) {
    const hex = hexMatch[1] ?? ''
    if (hex.length === 3 || hex.length === 4) {
      const h0 = hex.charAt(0)
      const h1 = hex.charAt(1)
      const h2 = hex.charAt(2)
      const h3 = hex.charAt(3)
      const r = Number.parseInt(h0 + h0, 16)
      const g = Number.parseInt(h1 + h1, 16)
      const b = Number.parseInt(h2 + h2, 16)
      const a = hex.length === 4 ? Number.parseInt(h3 + h3, 16) / 255 : 1
      return a >= 0.5 ? (0.299 * r + 0.587 * g + 0.114 * b) / 255 : null
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16)
      const g = Number.parseInt(hex.slice(2, 4), 16)
      const b = Number.parseInt(hex.slice(4, 6), 16)
      const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1
      return a >= 0.5 ? (0.299 * r + 0.587 * g + 0.114 * b) / 255 : null
    }
  }
  const rgbMatch = /rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)/u.exec(value)
  if (rgbMatch !== null) {
    const r = Math.min(255, Number(rgbMatch[1]))
    const g = Math.min(255, Number(rgbMatch[2]))
    const b = Math.min(255, Number(rgbMatch[3]))
    const a = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1
    return Number.isFinite(a) && a >= 0.5 ? (0.299 * r + 0.587 * g + 0.114 * b) / 255 : null
  }
  for (const token of value.split(/\s+/u)) {
    if (NAMED_LIGHT_COLORS.has(token)) return 0.95
    if (NAMED_DARK_COLORS.has(token)) return 0.05
  }
  return null
}

function sanitizeInlineStyle(raw: string): string {
  const cleaned = raw.replace(/\/\*[\s\S]*?\*\//gu, '')
  const safeDecls: string[] = []
  let hasExplicitColor = false
  let lastBgValue: string | null = null
  for (const part of cleaned.split(';')) {
    const colon = part.indexOf(':')
    if (colon <= 0) continue
    const propRaw = part.slice(0, colon)
    const valRaw = part.slice(colon + 1)
    const decl = sanitizeCssDeclaration(propRaw, valRaw)
    if (decl !== null) {
      safeDecls.push(decl)
      const prop = propRaw.trim().toLowerCase()
      if (prop === 'color') hasExplicitColor = true
      if (prop === 'background' || prop === 'background-color') lastBgValue = valRaw
    }
  }
  // Character cards authored for light pages often style boxes with a bright
  // background (`#fbf3f6`) without declaring `color`, which becomes unreadable
  // white-on-white in dark mode. Inject a contrasting ink fallback automatically.
  if (!hasExplicitColor && lastBgValue !== null) {
    const lum = parseSolidBackgroundLuminance(lastBgValue)
    if (lum !== null) {
      if (lum >= 0.6) safeDecls.push('color: #2b2428')
      else if (lum <= 0.2) safeDecls.push('color: #f0ece6')
    }
  }
  return safeDecls.join('; ')
}

function splitCssSelectors(raw: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: '"' | "'" | null = null
  let start = 0
  for (let i = 0; i < raw.length; i++) {
    // The loop condition bounds `i` below the string length.
    /* v8 ignore next -- in-range index always yields a character */
    const ch = raw[i] ?? ''
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[') depth++
    else if ((ch === ')' || ch === ']') && depth > 0) depth--
    else if (ch === ',' && depth === 0) {
      const part = raw.slice(start, i).trim()
      if (part) out.push(part)
      start = i + 1
    }
  }
  const tail = raw.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

function scopeCssSelector(rawSelector: string, scopeSelector: string): string | null {
  const sel = rawSelector.trim()
  if (!sel || /[<>;{}]/u.test(sel)) return null
  if (/^(?::root|html|body)(?=($|[\s.:#[>~+]))/iu.test(sel)) {
    const replaced = sel.replace(/^(?::root|html|body)/iu, scopeSelector)
    return replaced === scopeSelector ? scopeSelector : replaced
  }
  return `${scopeSelector} ${sel}`
}

/**
 * Sanitize and scope untrusted SillyTavern stylesheet rules strictly inside `scopeSelector`,
 * preventing global leakage and blocking URL/expression/import/script vectors.
 */
export function sanitizeTavernCss(rawCss: string, scopeSelector: string): string {
  const cleaned = rawCss.replace(/\/\*[\s\S]*?\*\//gu, '')
  const out: string[] = []
  let i = 0
  while (i < cleaned.length) {
    // The loop condition bounds `i` below the string length.
    /* v8 ignore next -- in-range index always yields a character */
    while (i < cleaned.length && /\s|;/u.test(cleaned[i] ?? '')) i++
    if (i >= cleaned.length) break
    const brace = cleaned.indexOf('{', i)
    if (brace < 0) break
    const prelude = cleaned.slice(i, brace).trim()
    // 寻找到与当前 '{' 成对的 '}'，同时安全跳过字符串引号内字符
    let depth = 1
    let j = brace + 1
    let quote: '"' | "'" | null = null
    while (j < cleaned.length && depth > 0) {
      // The loop condition bounds `j` below the string length.
      /* v8 ignore next -- in-range index always yields a character */
      const ch = cleaned[j] ?? ''
      if (quote !== null) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '{') {
        depth++
      } else if (ch === '}') {
        depth--
      }
      j++
    }
    const body = cleaned.slice(brace + 1, depth === 0 ? j - 1 : cleaned.length)
    i = j
    if (prelude.startsWith('@')) {
      const lowerPrelude = prelude.toLowerCase()
      // Reject a prelude that could break out of the rule or reference an external
      // resource. The character class must stay a class: spelling `url(` inside one
      // rejects any prelude containing u, r, or l, which drops every @media rule.
      if (lowerPrelude.startsWith('@media') && !/[<>;]/u.test(prelude) && !/\burl\s*\(/iu.test(prelude)) {
        const inner = sanitizeTavernCss(body, scopeSelector)
        if (inner) out.push(`${prelude} {\n${inner}\n}`)
      }
      continue
    }
    const safeDecls = sanitizeInlineStyle(body)
    if (!safeDecls) continue
    const scopedSelectors = splitCssSelectors(prelude)
      .map(s => scopeCssSelector(s, scopeSelector))
      .filter((s): s is string => s !== null)
    if (scopedSelectors.length > 0) {
      out.push(`${scopedSelectors.join(', ')} { ${safeDecls}; }`)
    }
  }
  return out.join('\n')
}

interface ParsedAttr {
  readonly name: string
  readonly value: string
}

function parseAttributes(rawAttrs: string): ParsedAttr[] {
  const attrs: ParsedAttr[] = []
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gu
  let match: RegExpExecArray | null
  while ((match = re.exec(rawAttrs)) !== null) {
    // The pattern's first group is required, and an all-separator run cannot
    // match the name class at all.
    /* v8 ignore next -- the required name group always captures */
    const name = (match[1] ?? '').trim().toLowerCase()
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    /* v8 ignore next -- a captured name is never empty */
    if (name !== '') attrs.push({ name, value })
  }
  return attrs
}

function sanitizeAttributes(tag: string, rawAttrs: string): string {
  const attrs = parseAttributes(rawAttrs)
  const kept: string[] = []
  let sawHref = false

  for (const attr of attrs) {
    // Unconditionally strip every event handler (`on*`), srcdoc, formaction, etc.
    const cleanName = attr.name.replace(/[\u0000-\u0020/]/gu, '')
    if (
      cleanName.startsWith('on')
      || cleanName === 'srcdoc'
      || cleanName === 'formaction'
      || cleanName === 'xlink:href'
    ) {
      continue
    }

    if (cleanName === 'style') {
      const safeCss = sanitizeInlineStyle(attr.value)
      if (safeCss !== '') kept.push(`style="${escapeHtmlAttr(safeCss)}"`)
      continue
    }

    if (
      cleanName === 'class'
      || cleanName === 'dir'
      || cleanName === 'title'
      || cleanName === 'role'
      || cleanName === 'aria-label'
    ) {
      kept.push(`${cleanName}="${escapeHtmlAttr(attr.value)}"`)
      continue
    }

    if (cleanName === 'id' && SAFE_ID_RE.test(attr.value.trim())) {
      kept.push(`id="${escapeHtmlAttr(attr.value.trim())}"`)
      continue
    }

    if (tag === 'details' && cleanName === 'open') {
      kept.push('open')
      continue
    }

    if ((tag === 'td' || tag === 'th') && (cleanName === 'colspan' || cleanName === 'rowspan')) {
      const span = Number.parseInt(attr.value, 10)
      if (Number.isInteger(span) && span >= 1 && span <= 24) {
        kept.push(`${cleanName}="${span}"`)
      }
      continue
    }

    if (tag === 'a' && cleanName === 'href') {
      if (isSafeHref(attr.value)) {
        kept.push(`href="${escapeHtmlAttr(attr.value.trim())}"`)
        sawHref = true
      }
      continue
    }

    if (tag === 'img') {
      if (cleanName === 'src' && isSafeImgSrc(attr.value)) {
        kept.push(`src="${escapeHtmlAttr(attr.value.trim())}"`)
      } else if (cleanName === 'alt') {
        kept.push(`alt="${escapeHtmlAttr(attr.value)}"`)
      } else if ((cleanName === 'width' || cleanName === 'height') && /^\d{1,4}(?:px|%)?$/iu.test(attr.value.trim())) {
        kept.push(`${cleanName}="${escapeHtmlAttr(attr.value.trim())}"`)
      }
    }
  }

  if (tag === 'a' && sawHref) {
    kept.push('target="_blank"', 'rel="noopener noreferrer"')
  }
  return kept.length > 0 ? ` ${kept.join(' ')}` : ''
}

/**
 * Find the end `>` of a tag token respecting single/double quoted attribute values.
 * Returns `-1` when unclosed before EOF.
 */
function findTagClose(html: string, ltIndex: number): number {
  let quote: '"' | "'" | null = null
  for (let i = ltIndex + 1; i < html.length; i++) {
    // The loop condition bounds `i` below the string length.
    /* v8 ignore next -- in-range index always yields a character */
    const ch = html[i] ?? ''
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

/**
 * Sanitize untrusted SillyTavern HTML markup recursively for safe innerHTML /
 * iframe-free inline card rendering.
 *
 * @param rawHtml - Model-generated or character-card authored HTML snippet.
 * @returns Strictly sanitized HTML string safe to mount into DOM containers.
 */
export function sanitizeTavernHtml(rawHtml: string): string {
  const input = rawHtml
  if (input === '') return ''

  let out = ''
  let i = 0
  let blockedTag: string | null = null
  let blockedDepth = 0

  while (i < input.length) {
    const lt = input.indexOf('<', i)
    if (lt < 0) {
      if (blockedTag === null) out += escapeHtmlText(input.slice(i))
      break
    }

    if (blockedTag === null && lt > i) {
      out += escapeHtmlText(input.slice(i, lt))
    }

    // HTML comments are discarded cleanly.
    if (input.startsWith('<!--', lt)) {
      const commentEnd = input.indexOf('-->', lt + 4)
      i = commentEnd < 0 ? input.length : commentEnd + 3
      continue
    }

    const gt = findTagClose(input, lt)
    if (gt < 0) {
      // Unclosed `<` at tail -> escape literally unless already inside a blocked subtree.
      if (blockedTag === null) out += escapeHtmlText(input.slice(lt))
      break
    }

    const inner = input.slice(lt + 1, gt).trim()
    i = gt + 1
    if (inner === '' || inner.startsWith('!') || inner.startsWith('?')) {
      continue
    }

    const isClose = inner.startsWith('/')
    const tokenBody = isClose ? inner.slice(1).trim() : inner
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)/u.exec(tokenBody)
    if (nameMatch === null) {
      if (blockedTag === null) out += `&lt;${escapeHtmlText(inner)}&gt;`
      continue
    }

    // The name pattern requires one or more characters, so its group always captures.
    /* v8 ignore next -- the required name group always captures */
    const tagName = (nameMatch[1] ?? '').toLowerCase()
    const rest = tokenBody.slice(nameMatch[0].length)
    const selfClosing = !isClose && rest.trimEnd().endsWith('/')

    // Inside a blocked container (`<script>`, `<svg>`, `<iframe>`, etc.): drop until balanced close.
    if (blockedTag !== null) {
      if (tagName === blockedTag) {
        if (!isClose && !selfClosing) blockedDepth++
        else if (isClose) {
          blockedDepth--
          if (blockedDepth <= 0) {
            blockedTag = null
            blockedDepth = 0
          }
        }
      }
      continue
    }

    if (BLOCK_SUBTREE_TAGS.has(tagName)) {
      if (!isClose && !selfClosing) {
        blockedTag = tagName
        blockedDepth = 1
      }
      continue
    }

    if (!ALLOWED_TAGS.has(tagName)) {
      // Unknown tag wrapper is removed while inner text/children continue recursive sanitization.
      continue
    }

    if (isClose) {
      if (!VOID_TAGS.has(tagName)) out += `</${tagName}>`
      continue
    }

    const attrText = selfClosing ? rest.replace(/\/\s*$/u, '') : rest
    const safeAttrs = sanitizeAttributes(tagName, attrText)
    out += VOID_TAGS.has(tagName) ? `<${tagName}${safeAttrs} />` : `<${tagName}${safeAttrs}>`
  }

  return out
}

/**
 * Determine whether a message string contains block HTML suitable for toggling rich sanitized view.
 * @param text - Assistant or greeting text.
 * @returns True if structural HTML tags are present outside inline code.
 */
export function hasRichTavernHtml(text: string): boolean {
  return /<(?:div|details|summary|table|section|style|span|p|blockquote|ruby)\b[^>]*>/iu.test(text)
}

/**
 * Remove standalone `<mvu-status/>` placeholder markers and inline MVU protocol
 * blocks (`<initvar>...</initvar>`, `<UpdateVariable>...</UpdateVariable>`, `<mvu>...</mvu>`)
 * from display text.
 *
 * Cards author a rich HTML status panel for the prompt-side regex to swap in
 * for `<mvu-status/>` and embed `<initvar>{...}</initvar>` inside greetings;
 * without stripping them, raw JSON and markers leak into the story view.
 * Fenced blocks and inline code keep their text verbatim.
 * @param text - assistant or greeting text about to be displayed.
 * @returns the text without protocol blocks or placeholder markers outside code.
 */
const MVU_DISPLAY_PROTOCOL_RE = new RegExp(
  '(```[\\s\\S]*?```|`[^`\\n]*`)'
  + '|<\\s*mvu-status(?:\\s[^>]*)?\\/\\s*>'
  + '|<\\s*(?:initvar|UpdateVariable|mvu)(?=[\\s>])[^>]*>[\\s\\S]*?<\\/\\s*(?:initvar|UpdateVariable|mvu)\\s*>'
  + '|<\\s*(?:initvar|UpdateVariable|mvu)(?=[\\s>])[^>]*>[\\s\\S]*$',
  'giu',
)

export function stripMvuStatusMarkers(text: string): string {
  return text.replace(
    MVU_DISPLAY_PROTOCOL_RE,
    (_whole, code: string | undefined) => (code !== undefined ? code : ''),
  )
}

/** Ordered visual render unit produced by {@link sanitizeTavernRichContent}. */
export type TavernRichSegment =
  | { readonly kind: 'markdown'; readonly text: string }
  | { readonly kind: 'html'; readonly html: string }

/** Output of mixed Markdown + scoped-HTML sanitization for one Tavern message block. */
export interface SanitizedTavernRichContent {
  readonly scopedCss: string
  readonly segments: readonly TavernRichSegment[]
}

function splitParagraphsPreservingFences(text: string): string[] {
  const paragraphs: string[] = []
  const lines = text.split('\n')
  let inFence = false
  let buf: string[] = []

  const flush = () => {
    const joined = buf.join('\n').trim()
    if (joined) paragraphs.push(joined)
    buf = []
  }

  for (const line of lines) {
    if (/^\s*```/u.test(line)) inFence = !inFence
    if (!inFence && line.trim() === '') {
      flush()
    } else {
      buf.push(line)
    }
  }
  flush()
  return paragraphs
}

function consumeBalancedHtmlElement(input: string, startIndex: number, tagName: string): number {
  const firstClose = findTagClose(input, startIndex)
  if (firstClose < 0) return input.length
  const firstInner = input.slice(startIndex + 1, firstClose).trim()
  if (firstInner.endsWith('/') || VOID_TAGS.has(tagName)) return firstClose + 1

  let depth = 1
  let pos = firstClose + 1
  const lowerTag = tagName.toLowerCase()
  while (pos < input.length && depth > 0) {
    if (lowerTag === 'style') {
      const styleEnd = input.slice(pos).search(/<\/style\s*>/iu)
      return styleEnd < 0 ? input.length : pos + styleEnd + input.slice(pos + styleEnd).indexOf('>') + 1
    }
    const lt = input.indexOf('<', pos)
    if (lt < 0) return input.length
    if (input.startsWith('<!--', lt)) {
      const cEnd = input.indexOf('-->', lt + 4)
      pos = cEnd < 0 ? input.length : cEnd + 3
      continue
    }
    const gt = findTagClose(input, lt)
    if (gt < 0) return input.length
    const inner = input.slice(lt + 1, gt).trim()
    pos = gt + 1
    const isClose = inner.startsWith('/')
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)/u.exec(isClose ? inner.slice(1).trim() : inner)
    if (nameMatch?.[1]?.toLowerCase() === lowerTag) {
      const selfClosing = !isClose && inner.endsWith('/')
      if (!selfClosing && !VOID_TAGS.has(lowerTag)) {
        depth += isClose ? -1 : 1
      }
    }
  }
  return pos
}

/**
 * Split mixed SillyTavern prose + HTML cards into Markdown segments and HTML segments,
 * extracting any `<style>` blocks safely into `scopedCss` under `scopeSelector`.
 * Pure prose separated by blank lines keeps native Markdown paragraph structure intact.
 */
export function sanitizeTavernRichContent(rawText: string, scopeSelector: string): SanitizedTavernRichContent {
  const cssBlocks: string[] = []
  const rawChunks: Array<{ kind: 'text' | 'html'; content: string }> = []

  // 先剔除文档外壳标签与 MVU 展示协议块（<!doctype>/<html>/<head>/<body>/<initvar>/<mvu-status/>），
  // 避免整个正文被包裹在单块 HTML 里失去段落分隔或把初始化 JSON 暴露在正文中
  const normalized = stripMvuStatusMarkers(rawText)
    .replace(/<!doctype\b[^>]*>/giu, '')
    .replace(/<\/?(?:html|head|body)\b[^>]*>/giu, '')

  let i = 0
  let inFence = false
  let textStart = 0

  while (i < normalized.length) {
    if ((i === 0 || normalized[i - 1] === '\n') && /^[ \t]*```/u.test(normalized.slice(i, i + 20))) {
      inFence = !inFence
      const nextNl = normalized.indexOf('\n', i)
      i = nextNl < 0 ? normalized.length : nextNl + 1
      continue
    }
    if (!inFence && normalized[i] === '<') {
      const rest = normalized.slice(i)
      const openMatch = BLOCK_HTML_OPEN_RE.exec(rest)
      const hrMatch = /^<hr\b[^>]*>/iu.exec(rest)
      const metaMatch = /^<(?:meta|link|title)\b[^>]*>/iu.exec(rest)
      if (metaMatch !== null) {
        if (i > textStart) rawChunks.push({ kind: 'text', content: normalized.slice(textStart, i) })
        const end = normalized.indexOf('>', i)
        // The pattern already matched a `>`, so the search always finds one.
        /* v8 ignore next -- a matched meta tag always carries its `>` */
        i = end < 0 ? normalized.length : end + 1
        textStart = i
        continue
      }
      if (openMatch !== null) {
        // The alternation captures the tag name, and the pattern requires it.
        /* v8 ignore next -- the required tag group always captures */
        const tag = (openMatch[1] ?? '').toLowerCase()
        if (i > textStart) rawChunks.push({ kind: 'text', content: normalized.slice(textStart, i) })
        const end = consumeBalancedHtmlElement(normalized, i, tag)
        const slice = normalized.slice(i, end)
        if (tag === 'style') {
          const openClose = slice.indexOf('>')
          const closeStart = slice.search(/<\/style\s*>$/iu)
          if (openClose >= 0) {
            const innerCss = closeStart > openClose ? slice.slice(openClose + 1, closeStart) : slice.slice(openClose + 1)
            const scoped = sanitizeTavernCss(innerCss, scopeSelector)
            if (scoped) cssBlocks.push(scoped)
          }
        } else {
          rawChunks.push({ kind: 'html', content: slice })
        }
        i = end
        textStart = end
        continue
      }
      if (hrMatch !== null && (i === 0 || normalized[i - 1] === '\n')) {
        if (i > textStart) rawChunks.push({ kind: 'text', content: normalized.slice(textStart, i) })
        const end = i + hrMatch[0].length
        rawChunks.push({ kind: 'html', content: hrMatch[0] })
        i = end
        textStart = end
        continue
      }
    }
    i++
  }
  if (textStart < normalized.length) {
    rawChunks.push({ kind: 'text', content: normalized.slice(textStart) })
  }

  const segments: TavernRichSegment[] = []
  const pushMarkdown = (md: string) => {
    const trimmed = md.trim()
    // The paragraph splitter already dropped every blank paragraph, and a chunk
    // that trims away contributes none.
    /* v8 ignore next -- the splitter emits only non-blank paragraphs */
    if (!trimmed) return
    const prev = segments.at(-1)
    if (prev?.kind === 'markdown') {
      segments[segments.length - 1] = { kind: 'markdown', text: `${prev.text}\n\n${trimmed}` }
    } else {
      segments.push({ kind: 'markdown', text: trimmed })
    }
  }
  const pushHtml = (unsafeHtml: string) => {
    const safe = sanitizeTavernHtml(unsafeHtml).trim()
    // Every chunk reaching here is a matched block element or an `<hr>`, and a
    // block element's own tag always survives sanitization.
    /* v8 ignore next -- a block element's own tag always survives */
    if (!safe) return
    const prev = segments.at(-1)
    if (prev?.kind === 'html') {
      segments[segments.length - 1] = { kind: 'html', html: `${prev.html}\n${safe}` }
    } else {
      segments.push({ kind: 'html', html: safe })
    }
  }

  for (const chunk of rawChunks) {
    if (chunk.kind === 'html') {
      pushHtml(chunk.content)
      continue
    }
    for (const para of splitParagraphsPreservingFences(chunk.content)) {
      const withoutFences = para.replace(/```[\s\S]*?```/gu, '')
      if (INLINE_HTML_RE.test(withoutFences)) {
        // 含行内 HTML（如 <span class="txt">）的自然段包裹为独立 <p>，既生效卡片样式又保留段落空行
        pushHtml(`<p class="tavern-prose">${para.replace(/\r?\n/gu, '<br />')}</p>`)
      } else {
        pushMarkdown(para)
      }
    }
  }

  return { scopedCss: cssBlocks.join('\n'), segments }
}
