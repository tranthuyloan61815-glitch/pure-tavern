/**
 * 角色卡的 CSS 声明过滤、深浅背景文字颜色回退和样式表作用域限定。
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/sanitizer-css
 */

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

/**
 * 为 HTML 链接和 CSS 值的检查解码一层数字实体与常见命名实体。
 * @param raw - 原始属性值或声明值。
 * @returns 解码后的检查文本。
 */
export function decodeEntities(raw: string): string {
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

/**
 * 清理行内样式和样式表共用的声明列表，按需为纯色背景补充文字颜色。
 * @param raw - 以分号分隔的 CSS 声明。
 * @returns 清理后的声明列表，无可用声明时返回空字符串。
 */
export function sanitizeInlineStyle(raw: string): string {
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
  // 角色卡只设背景时，避免继承主题中与背景过于接近的文字颜色。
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
    /* v8 ignore next -- 循环条件已保证索引有效 */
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
 * 清理角色卡样式表，并将保留的选择器限定在指定容器内。
 * @param rawCss - 角色卡提供的样式表。
 * @param scopeSelector - 渲染容器的选择器。
 * @returns 过滤并限定作用范围后的样式表。
 */
export function sanitizeTavernCss(rawCss: string, scopeSelector: string): string {
  const cleaned = rawCss.replace(/\/\*[\s\S]*?\*\//gu, '')
  const out: string[] = []
  let i = 0
  while (i < cleaned.length) {
    /* v8 ignore next -- 循环条件已保证索引有效 */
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
      /* v8 ignore next -- 循环条件已保证索引有效 */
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
      // 单独匹配 url 函数，避免字符类误删包含 u、r 或 l 的媒体查询。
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
